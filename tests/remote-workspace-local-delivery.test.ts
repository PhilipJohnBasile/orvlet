import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { deployServer } from "../packages/server/src/remote/deploy.ts";
import type {
  IRemoteBackend,
  RemoteEnvironment,
  StdioStream,
} from "../packages/server/src/remote/backend.ts";
import { REMOTE_AGENT_OFFICIAL_PLUGIN_REQUIRED_RELATIVE_PATHS } from "../packages/server/src/remote/orvletAgentOfficialPluginAssets.ts";
import { ORVLET_VERSION } from "../packages/shared/src/version.ts";
import { getRemoteRuntimeToolsForPlatform } from "../packages/shared/src/runtime-tool-runtime.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { remoteTargetSchema } from "../packages/shared/src/validation.ts";

// Remote workspace delivery must be local-upload only ("Remote workspace agent delivery" in
// specs/vendor-service-removal.md): no HTTP request from this process and no download command on the host.

const ENV: RemoteEnvironment = { platform: "linux", arch: "x64" };
const PLATFORM_ARCH = "linux-x64";
const DOWNLOAD_COMMAND = /\b(curl|wget)\b/u;

class FakeRemoteBackend implements IRemoteBackend {
  readonly commands: string[] = [];
  readonly uploads: Array<{ localPath: string; remotePath: string }> = [];
  private readonly remoteFiles = new Set<string>();

  async detect(): Promise<RemoteEnvironment> {
    return ENV;
  }

  async upload(localPath: string, remotePath: string): Promise<void> {
    this.uploads.push({ localPath, remotePath });
    this.remoteFiles.add(remotePath);
  }

  async exec(command: string): Promise<StdioStream> {
    this.commands.push(command);
    // Model the moves the installer issues so later existence checks see the installed files.
    for (const match of command.matchAll(/command mv -f '([^']+)' '([^']+)'/gu)) {
      this.remoteFiles.add(match[2]!);
    }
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
    return this.remoteFiles.has(remotePath);
  }

  async readFile(remotePath: string): Promise<string> {
    throw Object.assign(new Error(`not found: ${remotePath}`), { code: "ENOENT" });
  }

  dispose(): void {}
}

async function writeFixtureFile(root: string, relativePath: string, content = "fixture"): Promise<void> {
  const target = join(root, ...relativePath.split("/"));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

async function createLocalRelease(): Promise<string> {
  const releaseDir = await mkdtemp(join(tmpdir(), "orvlet-remote-release-"));
  const sha = (seed: string) => seed.repeat(64).slice(0, 64);
  const tools = getRemoteRuntimeToolsForPlatform(ENV.platform);
  await writeFixtureFile(releaseDir, `node/${PLATFORM_ARCH}/node`);
  await writeFixtureFile(releaseDir, "server/orvlet-server.cjs");
  await writeFixtureFile(releaseDir, `node-pty/${PLATFORM_ARCH}/pty.node`);
  await writeFixtureFile(releaseDir, `orvlet/${PLATFORM_ARCH}/orvlet.cjs`);
  for (const relativePath of REMOTE_AGENT_OFFICIAL_PLUGIN_REQUIRED_RELATIVE_PATHS) {
    await writeFixtureFile(releaseDir, `orvlet/${PLATFORM_ARCH}/packages/${relativePath}`);
  }
  for (const { runtime } of tools) {
    const binaryName = runtime.resolveEntrySegments(ENV.platform).at(-1)!;
    await writeFixtureFile(releaseDir, `tools/${PLATFORM_ARCH}/${runtime.bundledResourceDir}/${binaryName}`);
  }
  const component = (id: string, mount: string, seed: string) => ({
    id,
    version: `v1+${sha(seed).slice(0, 12)}`,
    sha256: sha(seed),
    artifactPath: `components/${PLATFORM_ARCH}/${id}/v1.tar.gz`,
    mount,
  });
  await writeFile(
    join(releaseDir, `manifest-${PLATFORM_ARCH}.json`),
    JSON.stringify({
      schemaVersion: 1,
      appVersion: ORVLET_VERSION,
      platformArch: PLATFORM_ARCH,
      components: [
        component("server-bundle", "server", "a"),
        component("node-runtime", `node/${PLATFORM_ARCH}`, "b"),
        component("node-pty", `node-pty/${PLATFORM_ARCH}`, "c"),
        component("orvlet", `orvlet/${PLATFORM_ARCH}`, "d"),
      ],
    }),
  );
  return releaseDir;
}

async function withNetworkForbidden<T>(run: (fetchCalls: string[]) => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalDevBundle = process.env.ORVLET_REMOTE_DEV_AGENT_BUNDLE;
  const fetchCalls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls.push(String(input instanceof Request ? input.url : input));
    throw new Error("network access is forbidden during remote deploy");
  }) as typeof fetch;
  // The development shortcut uploads the checkout's agent bundle; this test covers the release path.
  process.env.ORVLET_REMOTE_DEV_AGENT_BUNDLE = "0";
  try {
    return await run(fetchCalls);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalDevBundle === undefined) delete process.env.ORVLET_REMOTE_DEV_AGENT_BUNDLE;
    else process.env.ORVLET_REMOTE_DEV_AGENT_BUNDLE = originalDevBundle;
  }
}

test("deployServer uploads every component from the local release and never fetches or downloads", async () => {
  const releaseDir = await createLocalRelease();
  try {
    await withNetworkForbidden(async (fetchCalls) => {
      const backend = new FakeRemoteBackend();
      const deployed = await deployServer(backend, ENV, {
        localAssetReleaseDir: releaseDir,
        deployLockMode: "caller-serialized",
      });

      assert.equal(deployed, true);
      assert.deepEqual(fetchCalls, []);
      assert.deepEqual(
        backend.commands.filter((command) => DOWNLOAD_COMMAND.test(command)),
        [],
      );

      const uploadedTargets = backend.uploads.map(({ remotePath }) => remotePath.replace(/\.(new|tar\.gz)-.*$/u, ""));
      for (const expected of [
        "~/.orvlet/server/node",
        "~/.orvlet/server/orvlet-server.cjs",
        "~/.orvlet/server/build/Release/pty.node",
        "~/.orvlet/server/agents/orvlet/orvlet.cjs",
        "~/.orvlet/server/agents/orvlet/packages",
      ]) {
        assert.ok(uploadedTargets.includes(expected), `expected an upload to ${expected}`);
      }
      // Every upload source is a local release file or a tarball staged from one in the temp dir.
      for (const { localPath } of backend.uploads) {
        assert.ok(
          localPath.startsWith(releaseDir) || localPath.startsWith(tmpdir()),
          `unexpected upload source ${localPath}`,
        );
      }
    });
  } finally {
    await rm(releaseDir, { recursive: true, force: true });
  }
});

test("a missing local release fails before any upload with an actionable English error", async () => {
  const emptyDir = await mkdtemp(join(tmpdir(), "orvlet-remote-release-empty-"));
  try {
    await withNetworkForbidden(async (fetchCalls) => {
      const backend = new FakeRemoteBackend();
      await assert.rejects(
        deployServer(backend, ENV, {
          localAssetReleaseDir: emptyDir,
          deployLockMode: "caller-serialized",
        }),
        (error: Error) =>
          error.message.includes("not available on this computer") &&
          error.message.includes("never downloads") &&
          error.message.includes("pnpm prepare:remote-assets") &&
          // The server bundle is checked first; the Node.js runtime may come from the on-demand
          // cache instead of the release (specs/ssh-remote-workspaces.md).
          error.message.includes("server/orvlet-server.cjs"),
      );
      assert.deepEqual(backend.uploads, []);
      assert.deepEqual(fetchCalls, []);
      assert.deepEqual(
        backend.commands.filter((command) => DOWNLOAD_COMMAND.test(command)),
        [],
      );
    });
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
  }
});

test("saved SSH targets with the retired install mode still parse and keep their other fields", () => {
  const target = {
    kind: "ssh",
    host: "build.example",
    port: 2222,
    username: "dev",
    privateKeyPath: "~/.ssh/id_ed25519",
    assetInstallMode: "remote-download",
  };
  const parsedTarget = remoteTargetSchema.parse(target);
  assert.deepEqual(parsedTarget, {
    kind: "ssh",
    host: "build.example",
    port: 2222,
    username: "dev",
    privateKeyPath: "~/.ssh/id_ed25519",
  });

  const settings = appSettingsSchema.parse({
    lastWorkspaceSession: [
      {
        kind: "remote",
        workspacePath: "/srv/project",
        workspaceIdentity: "remote:ssh:build.example:2222:dev:/srv/project",
        target,
        lastOpenedAt: 1,
        lastConnectionStatus: "connected",
      },
    ],
  }) as { lastWorkspaceSession?: Array<Record<string, unknown>> };
  const [entry] = settings.lastWorkspaceSession ?? [];
  assert.ok(entry, "the remote workspace entry is kept");
  assert.equal(entry.workspaceIdentity, "remote:ssh:build.example:2222:dev:/srv/project");
  assert.deepEqual(entry.target, parsedTarget);
});
