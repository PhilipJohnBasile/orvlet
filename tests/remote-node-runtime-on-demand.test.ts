// The pinned Node.js runtime for remote hosts, downloaded on demand (specs/ssh-remote-workspaces.md,
// "Node.js runtime on demand"): manifest validation, the signed SHASUMS256.txt evidence, download from
// a loopback mirror, verification, caching, offline refusal, updates and the deploy wiring. No test
// here contacts nodejs.org.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import test from "node:test";
import {
  REMOTE_NODE_RUNTIME_MANIFEST,
  REMOTE_NODE_RUNTIME_PLATFORMS,
  isAllowedRemoteNodeDistBaseUrl,
  parseRemoteNodeRuntimeManifest,
  type RemoteNodeRuntimeManifest,
} from "../packages/server/src/remote/remoteNodeRuntimeManifest.ts";
import {
  RemoteNodeRuntimeOfflineError,
  ensureRemoteNodeRuntime,
  remoteNodeRuntimeDir,
  remoteNodeRuntimeManifestDigest,
  remoteNodeRuntimeRevisionDir,
  removeRemoteNodeRuntimeRevision,
} from "../packages/server/src/remote/remoteNodeRuntimeCache.ts";
import { deployServer } from "../packages/server/src/remote/deploy.ts";
import type { IRemoteBackend, RemoteEnvironment, StdioStream } from "../packages/server/src/remote/backend.ts";
import { REMOTE_AGENT_OFFICIAL_PLUGIN_REQUIRED_RELATIVE_PATHS } from "../packages/server/src/remote/orvletAgentOfficialPluginAssets.ts";
import { ORVLET_VERSION } from "../packages/shared/src/version.ts";
import { getRemoteRuntimeToolsForPlatform } from "../packages/shared/src/runtime-tool-runtime.ts";
import { compareManifestWithShasums, verifyShasumsSignature, distEvidenceDir } from "../scripts/pin-remote-node-runtimes.mjs";
import { REMOTE_NODE_STAGING_PINS } from "../scripts/prepare-prebuilds.mjs";

const exec = promisify(execFile);
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const PLATFORM = "linux-x64";

interface Fixture {
  root: string;
  manifest: RemoteNodeRuntimeManifest;
  archive: Buffer;
  binary: Buffer;
}

/** A real .tar.xz with the official layout (node-v<version>-<platform>/bin/node, LICENSE). */
async function buildArchiveFixture(version: string, binaryText: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-node-mirror-"));
  const member = `node-v${version}-${PLATFORM}`;
  const source = join(root, "src");
  await mkdir(join(source, member, "bin"), { recursive: true });
  const binary = Buffer.from(`#!/bin/sh\necho ${binaryText}\n`);
  await writeFile(join(source, member, "bin", "node"), binary);
  await chmod(join(source, member, "bin", "node"), 0o755);
  await writeFile(join(source, member, "LICENSE"), "Node.js license fixture\n");
  await writeFile(join(source, member, "README.md"), "not extracted\n");
  const dist = join(root, "dist", `v${version}`);
  await mkdir(dist, { recursive: true });
  const archivePath = join(dist, `${member}.tar.xz`);
  await exec("/usr/bin/tar", ["-cJf", archivePath, "-C", source, member]);
  const archive = await readFile(archivePath);
  const pin = { archive: `${member}.tar.xz`, archiveBytes: archive.length, archiveSha256: sha256(archive), binarySha256: sha256(binary) };
  const platforms = Object.fromEntries(
    REMOTE_NODE_RUNTIME_PLATFORMS.map((platform) =>
      platform === PLATFORM ? [platform, pin] : [platform, { ...REMOTE_NODE_RUNTIME_MANIFEST.platforms[platform], archive: `node-v${version}-${platform}.tar.xz` }],
    ),
  );
  const manifest = parseRemoteNodeRuntimeManifest({ ...REMOTE_NODE_RUNTIME_MANIFEST, version, platforms });
  return { root, manifest, archive, binary };
}

interface Mirror {
  url: string;
  requests: string[];
  close(): Promise<void>;
}

/** Loopback mirror; `override` may replace the response for a request. */
async function startMirror(distDir: string, override?: (req: IncomingMessage, res: ServerResponse) => boolean): Promise<Mirror> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(String(req.url));
    if (override?.(req, res)) return;
    readFile(join(distDir, decodeURIComponent(String(req.url))))
      .then((body) => {
        res.writeHead(200, { "content-length": body.length, "content-type": "application/x-xz" });
        res.end(body);
      })
      .catch(() => {
        res.writeHead(404);
        res.end();
      });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((done) => server.close(() => done())) };
}

test("the shipped manifest validates and every archive pin equals the signed SHASUMS256.txt", async () => {
  const manifest = parseRemoteNodeRuntimeManifest(REMOTE_NODE_RUNTIME_MANIFEST);
  assert.equal(manifest.version, "26.12.0");
  assert.equal(manifest.distBaseUrl, "https://nodejs.org/dist");
  assert.deepEqual(Object.keys(manifest.platforms).sort(), [...REMOTE_NODE_RUNTIME_PLATFORMS].sort());
  const shasums = await readFile(join(distEvidenceDir, "SHASUMS256.txt"), "utf8");
  assert.deepEqual(compareManifestWithShasums(shasums), []);
  // The development staging script must stage exactly the pinned runtimes.
  assert.equal(REMOTE_NODE_STAGING_PINS.version, `v${manifest.version}`);
  for (const platform of REMOTE_NODE_RUNTIME_PLATFORMS) {
    assert.equal(REMOTE_NODE_STAGING_PINS.archiveSha256[platform], manifest.platforms[platform].archiveSha256);
  }
});

test("SHASUMS256.txt carries a good signature from the Node.js release keyring (gpgv, offline)", async (t) => {
  const result = await verifyShasumsSignature();
  if (result.unavailable) {
    t.skip("gpgv is not installed");
    return;
  }
  assert.equal(result.ok, true, result.output);
  assert.match(result.output, /Good signature/u);
});

test("a tampered SHASUMS256.txt or manifest does not compare equal", async () => {
  const shasums = await readFile(join(distEvidenceDir, "SHASUMS256.txt"), "utf8");
  const pin = REMOTE_NODE_RUNTIME_MANIFEST.platforms["linux-arm64"];
  assert.ok(compareManifestWithShasums(shasums.replace(pin.archiveSha256, "0".repeat(64))).length > 0);
  const tampered = structuredClone(REMOTE_NODE_RUNTIME_MANIFEST);
  tampered.platforms["linux-arm64"].archiveSha256 = "f".repeat(64);
  assert.ok(compareManifestWithShasums(shasums, tampered).some((problem) => problem.includes("linux-arm64")));
});

test("manifest validation refuses anything malformed", () => {
  const base = structuredClone(REMOTE_NODE_RUNTIME_MANIFEST);
  const cases: Array<[string, (value: Record<string, any>) => void]> = [
    ["schemaVersion", (m) => (m.schemaVersion = 2)],
    ["version", (m) => (m.version = "latest")],
    ["http to another host", (m) => (m.distBaseUrl = "http://mirror.example/dist")],
    ["credentials in URL", (m) => (m.distBaseUrl = "https://user:pw@nodejs.org/dist")],
    ["short sha", (m) => (m.platforms["linux-x64"].archiveSha256 = "abc")],
    ["upper-case sha", (m) => (m.platforms["linux-x64"].binarySha256 = "A".repeat(64))],
    ["archive name", (m) => (m.platforms["linux-x64"].archive = "node-v26.12.0-linux-x64.tar.gz")],
    ["size", (m) => (m.platforms["linux-x64"].archiveBytes = 0)],
    ["missing platform", (m) => delete m.platforms["darwin-arm64"]],
    ["retired intel mac platform", (m) => (m.platforms["darwin-x64"] = m.platforms["darwin-arm64"])],
    ["unknown platform", (m) => (m.platforms["win-x64"] = m.platforms["linux-x64"])],
  ];
  for (const [label, mutate] of cases) {
    const value = structuredClone(base) as Record<string, any>;
    mutate(value);
    assert.throws(() => parseRemoteNodeRuntimeManifest(value), /invalid manifest/u, label);
  }
  assert.equal(isAllowedRemoteNodeDistBaseUrl("http://127.0.0.1:8080/dist"), true);
  assert.equal(isAllowedRemoteNodeDistBaseUrl("http://localhost/dist"), true);
  assert.equal(isAllowedRemoteNodeDistBaseUrl("http://192.168.1.5/dist"), false);
  assert.equal(isAllowedRemoteNodeDistBaseUrl("file:///tmp/dist"), false);
});

test("download from a mirror, verify, cache, reuse offline and share concurrent requests", async () => {
  const fixture = await buildArchiveFixture("26.12.0", "fixture-node");
  const mirror = await startMirror(join(fixture.root, "dist"));
  const cacheDir = join(fixture.root, "cache");
  try {
    const logs: string[] = [];
    const options = { platformArch: PLATFORM, cacheDir, manifest: fixture.manifest, distBaseUrl: mirror.url, isOffline: () => false, log: (m: string) => logs.push(m) };
    const [first, second] = await Promise.all([ensureRemoteNodeRuntime(options), ensureRemoteNodeRuntime(options)]);
    assert.equal(mirror.requests.length, 1, "two concurrent connections share one download");
    assert.equal(first.source, "download");
    assert.equal(second.binaryPath, first.binaryPath);
    assert.equal(first.url, `${mirror.url}/v26.12.0/node-v26.12.0-${PLATFORM}.tar.xz`);
    assert.equal(first.binaryPath, join(remoteNodeRuntimeDir(cacheDir, "26.12.0", PLATFORM), "node"));
    assert.deepEqual(await readFile(first.binaryPath), fixture.binary);
    // The name is a link into the content-addressed revisions store (row 2286).
    assert.equal((await lstat(remoteNodeRuntimeDir(cacheDir, "26.12.0", PLATFORM))).isSymbolicLink(), true);
    const record = JSON.parse(await readFile(join(dirname(first.binaryPath), "runtime.json"), "utf8"));
    const digest = remoteNodeRuntimeManifestDigest(record);
    assert.equal(await readlink(remoteNodeRuntimeDir(cacheDir, "26.12.0", PLATFORM)), join("..", ".revisions", digest));
    assert.deepEqual(await readdir(remoteNodeRuntimeRevisionDir(cacheDir, digest)).then((names) => names.sort()), ["LICENSE", "node", "runtime.json"]);
    assert.deepEqual((await readdir(dirname(first.binaryPath))).sort(), ["LICENSE", "node", "runtime.json"]);
    assert.equal(record.archiveSha256, fixture.manifest.platforms[PLATFORM].archiveSha256);
    assert.equal(record.url, first.url);
    assert.ok(logs.some((m) => m.startsWith("Downloading Node.js 26.12.0 for linux-x64 from http://127.0.0.1:")));
    assert.ok(logs.some((m) => /^download progress: Node\.js 26\.12\.0 linux-x64 [\d.]+\/[\d.]+ MB \(100%\)$/u.test(m)));
    assert.ok(logs.some((m) => m.includes("verified (SHA-256")));
    // No staging folder is left behind.
    assert.deepEqual((await readdir(join(cacheDir, "node"))).filter((name) => name.startsWith(".staging")), []);

    // Offline afterwards: the cached copy is reused without any request.
    const cached = await ensureRemoteNodeRuntime({ ...options, isOffline: () => true });
    assert.equal(cached.source, "cache");
    assert.equal(mirror.requests.length, 1);
  } finally {
    await mirror.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Work offline refuses a missing runtime before any request", async () => {
  const fixture = await buildArchiveFixture("26.12.0", "fixture-node");
  const mirror = await startMirror(join(fixture.root, "dist"));
  try {
    await assert.rejects(
      ensureRemoteNodeRuntime({ platformArch: PLATFORM, cacheDir: join(fixture.root, "cache"), manifest: fixture.manifest, distBaseUrl: mirror.url, isOffline: () => true }),
      (error: Error) =>
        error instanceof RemoteNodeRuntimeOfflineError &&
        error.message.startsWith("Work offline is on, so Orvlet did not download Node.js 26.12.0 for linux-x64"),
    );
    assert.deepEqual(mirror.requests, []);
  } finally {
    await mirror.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a wrong checksum, a wrong size, a redirect or a tampered binary is never installed", async () => {
  const fixture = await buildArchiveFixture("26.12.0", "fixture-node");
  const cacheDir = join(fixture.root, "cache");
  const pin = fixture.manifest.platforms[PLATFORM];
  const flipped = Buffer.from(fixture.archive);
  flipped[flipped.length - 20] ^= 0xff;
  let mode: "flip" | "short" | "redirect" | "ok" = "flip";
  const mirror = await startMirror(join(fixture.root, "dist"), (_req, res) => {
    if (mode === "flip") {
      res.writeHead(200, { "content-length": flipped.length });
      res.end(flipped);
      return true;
    }
    if (mode === "short") {
      res.writeHead(200, { "content-length": pin.archiveBytes - 1 });
      res.end(fixture.archive.subarray(0, pin.archiveBytes - 1));
      return true;
    }
    if (mode === "redirect") {
      res.writeHead(302, { location: "https://nodejs.org/dist/" });
      res.end();
      return true;
    }
    return false;
  });
  const options = { platformArch: PLATFORM, cacheDir, manifest: fixture.manifest, distBaseUrl: mirror.url, isOffline: () => false };
  try {
    await assert.rejects(ensureRemoteNodeRuntime(options), /does not match the pinned SHA-256/u);
    mode = "short";
    await assert.rejects(ensureRemoteNodeRuntime(options), /pinned size is/u);
    mode = "redirect";
    await assert.rejects(ensureRemoteNodeRuntime(options), /HTTP 302 \(redirects are not followed\)/u);
    assert.equal(mirror.requests.length, 3, "each attempt is one request; nothing is retried");
    assert.equal(existsSync(remoteNodeRuntimeDir(cacheDir, "26.12.0", PLATFORM)), false);
    assert.deepEqual(await readdir(join(cacheDir, "node")), []);

    // A cached binary that no longer matches its pin is discarded and downloaded again.
    mode = "ok";
    const installed = await ensureRemoteNodeRuntime(options);
    await writeFile(installed.binaryPath, "tampered");
    const again = await ensureRemoteNodeRuntime(options);
    assert.equal(again.source, "download");
    assert.deepEqual(await readFile(again.binaryPath), fixture.binary);
  } finally {
    await mirror.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a new pinned version (an Orvlet update) installs a second revision and removal keeps the other", async () => {
  const oldFixture = await buildArchiveFixture("26.12.0", "old-node");
  const newFixture = await buildArchiveFixture("26.13.0", "new-node");
  const distRoot = await mkdtemp(join(tmpdir(), "orvlet-node-mirror-both-"));
  await exec("/bin/cp", ["-R", join(oldFixture.root, "dist", "v26.12.0"), join(newFixture.root, "dist", "v26.13.0"), distRoot]);
  const mirror = await startMirror(distRoot);
  const cacheDir = join(distRoot, "cache");
  try {
    const old = await ensureRemoteNodeRuntime({ platformArch: PLATFORM, cacheDir, manifest: oldFixture.manifest, distBaseUrl: mirror.url, isOffline: () => false });
    assert.equal(old.version, "26.12.0");
    const oldDigest = remoteNodeRuntimeManifestDigest(JSON.parse(await readFile(join(dirname(old.binaryPath), "runtime.json"), "utf8")));
    const updated = await ensureRemoteNodeRuntime({ platformArch: PLATFORM, cacheDir, manifest: newFixture.manifest, distBaseUrl: mirror.url, isOffline: () => false });
    assert.equal(updated.source, "download");
    assert.equal(updated.version, "26.13.0");
    assert.deepEqual(await readFile(updated.binaryPath), newFixture.binary);
    // Both revisions coexist: the update does not delete the runtime the earlier version installed.
    assert.deepEqual(await readdir(join(cacheDir, "node")), [".revisions", "26.12.0", "26.13.0"]);
    assert.equal((await readdir(join(cacheDir, "node", ".revisions"))).length, 2);
    assert.deepEqual(await readFile(old.binaryPath), oldFixture.binary);
    const newDigest = remoteNodeRuntimeManifestDigest(JSON.parse(await readFile(join(dirname(updated.binaryPath), "runtime.json"), "utf8")));
    assert.notEqual(newDigest, oldDigest);
    // Removing one revision deletes only its own directory and link.
    await removeRemoteNodeRuntimeRevision(cacheDir, oldDigest);
    assert.equal(existsSync(remoteNodeRuntimeDir(cacheDir, "26.12.0", PLATFORM)), false);
    assert.deepEqual(await readdir(join(cacheDir, "node")), [".revisions", "26.13.0"]);
    assert.deepEqual(await readdir(join(cacheDir, "node", ".revisions")), [newDigest]);
    assert.deepEqual(await readFile(updated.binaryPath), newFixture.binary);
    assert.deepEqual(mirror.requests, ["/v26.12.0/node-v26.12.0-linux-x64.tar.xz", "/v26.13.0/node-v26.13.0-linux-x64.tar.xz"]);
  } finally {
    await mirror.close();
    for (const dir of [oldFixture.root, newFixture.root, distRoot]) await rm(dir, { recursive: true, force: true });
  }
});

test("a pre-row-2286 version/platform folder is verified and moved into the revisions store", async () => {
  const fixture = await buildArchiveFixture("26.12.0", "fixture-node");
  const mirror = await startMirror(join(fixture.root, "dist"));
  const cacheDir = join(fixture.root, "cache");
  try {
    const installed = await ensureRemoteNodeRuntime({ platformArch: PLATFORM, cacheDir, manifest: fixture.manifest, distBaseUrl: mirror.url, isOffline: () => false });
    const record = JSON.parse(await readFile(join(dirname(installed.binaryPath), "runtime.json"), "utf8"));
    const digest = remoteNodeRuntimeManifestDigest(record);
    const link = remoteNodeRuntimeDir(cacheDir, "26.12.0", PLATFORM);
    // Recreate the old layout: a real folder where the link used to be.
    const legacy = join(cacheDir, "legacy-runtime");
    await rename(remoteNodeRuntimeRevisionDir(cacheDir, digest), legacy);
    await rm(link, { force: true });
    await rename(legacy, link);
    assert.equal((await lstat(link)).isDirectory(), true);
    const cached = await ensureRemoteNodeRuntime({ platformArch: PLATFORM, cacheDir, manifest: fixture.manifest, distBaseUrl: mirror.url, isOffline: () => false });
    assert.equal(cached.source, "cache");
    assert.equal((await lstat(link)).isSymbolicLink(), true);
    assert.equal(await readlink(link), join("..", ".revisions", digest));
    assert.deepEqual(await readFile(cached.binaryPath), fixture.binary);
    assert.deepEqual(await readdir(join(cacheDir, "node", ".revisions")), [digest]);
    assert.equal(mirror.requests.length, 1, "migration needs no network");
  } finally {
    await mirror.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

// --- deployServer wiring ----------------------------------------------------------------------

const ENV: RemoteEnvironment = { platform: "linux", arch: "x64" };

class FakeRemoteBackend implements IRemoteBackend {
  readonly uploads: Array<{ localPath: string; remotePath: string; content: Buffer }> = [];
  readonly commands: string[] = [];
  private readonly files = new Set<string>();
  async detect(): Promise<RemoteEnvironment> {
    return ENV;
  }
  async upload(localPath: string, remotePath: string): Promise<void> {
    this.uploads.push({ localPath, remotePath, content: await readFile(localPath) });
    this.files.add(remotePath);
  }
  async exec(command: string): Promise<StdioStream> {
    this.commands.push(command);
    for (const match of command.matchAll(/command mv -f '([^']+)' '([^']+)'/gu)) this.files.add(match[2]!);
    const closed = new EventEmitter();
    const stream: StdioStream = {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      onClose: (listener) => {
        closed.on("close", listener);
        return { dispose: () => closed.off("close", listener) };
      },
    };
    setImmediate(() => {
      (stream.stdout as PassThrough).end();
      (stream.stderr as PassThrough).end();
      closed.emit("close", 0);
    });
    return stream;
  }
  async exists(remotePath: string): Promise<boolean> {
    return this.files.has(remotePath);
  }
  async readFile(remotePath: string): Promise<string> {
    throw Object.assign(new Error(`not found: ${remotePath}`), { code: "ENOENT" });
  }
  dispose(): void {}
}

/** A packaged-style release: everything except node/. */
async function createReleaseWithoutNode(root: string): Promise<string> {
  const releaseDir = join(root, "release");
  const put = async (relativePath: string) => {
    const target = join(releaseDir, ...relativePath.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, "fixture");
  };
  await put("server/orvlet-server.cjs");
  await put(`node-pty/${PLATFORM}/pty.node`);
  await put(`orvlet/${PLATFORM}/orvlet.cjs`);
  for (const relativePath of REMOTE_AGENT_OFFICIAL_PLUGIN_REQUIRED_RELATIVE_PATHS) await put(`orvlet/${PLATFORM}/packages/${relativePath}`);
  for (const { runtime } of getRemoteRuntimeToolsForPlatform(ENV.platform)) {
    await put(`tools/${PLATFORM}/${runtime.bundledResourceDir}/${runtime.resolveEntrySegments(ENV.platform).at(-1)!}`);
  }
  await writeFile(join(releaseDir, `manifest-${PLATFORM}.json`), JSON.stringify({ schemaVersion: 1, appVersion: ORVLET_VERSION, platformArch: PLATFORM, components: [] }));
  return releaseDir;
}

test("deployServer uploads the downloaded runtime when the release has no node/, and fails clearly without a cache", async () => {
  const fixture = await buildArchiveFixture("26.12.0", "fixture-node");
  const mirror = await startMirror(join(fixture.root, "dist"));
  const previousDevBundle = process.env.ORVLET_REMOTE_DEV_AGENT_BUNDLE;
  process.env.ORVLET_REMOTE_DEV_AGENT_BUNDLE = "0";
  try {
    const releaseDir = await createReleaseWithoutNode(fixture.root);
    const cacheDir = join(fixture.root, "user-data", "remote-runtimes");
    // Two hosts of the same platform (the remote install-root lock path runs in the SSH acceptance).
    for (const deployLockMode of ["caller-serialized", "caller-serialized"] as const) {
      const backend = new FakeRemoteBackend();
      await deployServer(backend, ENV, {
        localAssetReleaseDir: releaseDir,
        remoteNodeRuntimeCacheDir: cacheDir,
        remoteNodeRuntimeDistBaseUrl: mirror.url,
        remoteNodeRuntimeManifest: fixture.manifest,
        deployLockMode,
      });
      const nodeUpload = backend.uploads.find(({ remotePath }) => remotePath.startsWith("~/.orvlet/server/node.new-"));
      assert.ok(nodeUpload, `${deployLockMode}: the runtime is uploaded`);
      assert.equal(nodeUpload.localPath, join(remoteNodeRuntimeDir(cacheDir, "26.12.0", PLATFORM), "node"));
      assert.deepEqual(nodeUpload.content, fixture.binary);
      assert.ok(
        backend.commands.some((command) => command.includes("node-runtime") && command.includes("v26.12.0")),
        "the remote node-runtime marker records the pinned version",
      );
      assert.equal(backend.commands.some((command) => /\b(curl|wget)\b/u.test(command)), false, "the remote host downloads nothing");
    }
    assert.equal(mirror.requests.length, 1, "the second host reuses the cached runtime");

    await assert.rejects(
      deployServer(new FakeRemoteBackend(), ENV, { localAssetReleaseDir: releaseDir, deployLockMode: "caller-serialized" }),
      (error: Error) => error.message.includes("not available on this computer") && error.message.includes(`node/${PLATFORM}/node`),
    );
  } finally {
    if (previousDevBundle === undefined) delete process.env.ORVLET_REMOTE_DEV_AGENT_BUNDLE;
    else process.env.ORVLET_REMOTE_DEV_AGENT_BUNDLE = previousDevBundle;
    await mirror.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});
