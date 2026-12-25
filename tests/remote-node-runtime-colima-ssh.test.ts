// SSH remote workspace acceptance for the on-demand Node.js runtime (specs/ssh-remote-workspaces.md,
// "Node.js runtime on demand"): a real OpenSSH server in a Linux container under Colima, reached
// through the production createRemoteBackend + connectRemote path with a remote asset release that
// has no node/ folder (as packaged). The runtime is downloaded once from a loopback mirror of the
// official archive (never from nodejs.org here), verified against the shipped pins, uploaded over
// SFTP and run by the remote server; a second, fresh host reuses the cache without a request.
// Opt-in:
//   ORVLET_TEST_COLIMA_SSH=1 ORVLET_TEST_NODE_MIRROR_DIR=<dir with v26.12.0/node-v26.12.0-linux-arm64.tar.xz> \
//   ORVLET_TEST_DOCKER_HOST=unix://$HOME/.colima/default/docker.sock \
//     pnpm exec tsx --test tests/remote-node-runtime-colima-ssh.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { RemoteConnection } from "../packages/server/src/remote/connect.ts";
import { withoutSshAgent } from "./support/unprivilegedSshd.ts";

const RELEASE_VERSION = (
  await import("../scripts/release-version.mjs")
).resolveReleaseIdentity(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).appVersion as string;
(globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = RELEASE_VERSION;
const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
const { connectRemote } = await import("../packages/server/src/remote/connect.ts");
const { SshKnownHosts } = await import("../packages/shared/src/node.ts");
const { REMOTE_NODE_RUNTIME_MANIFEST } = await import("../packages/server/src/remote/remoteNodeRuntimeManifest.ts");
const { remoteNodeRuntimeDir } = await import("../packages/server/src/remote/remoteNodeRuntimeCache.ts");

const exec = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const RELEASE_DIR = join(REPO_ROOT, "packages", "desktop", "remote-assets", "releases", RELEASE_VERSION);
const DOCKER_HOST = process.env.ORVLET_TEST_DOCKER_HOST?.trim() || `unix://${join(homedir(), ".colima", "default", "docker.sock")}`;
const MIRROR_DIR = process.env.ORVLET_TEST_NODE_MIRROR_DIR?.trim() ?? "";
const PLATFORM = "linux-arm64";
const PIN = REMOTE_NODE_RUNTIME_MANIFEST.platforms[PLATFORM];
const enabled =
  process.env.ORVLET_TEST_COLIMA_SSH === "1" &&
  existsSync(join(RELEASE_DIR, "server", "orvlet-server.cjs")) &&
  existsSync(join(MIRROR_DIR, `v${REMOTE_NODE_RUNTIME_MANIFEST.version}`, PIN.archive));
const skip = enabled ? false : "set ORVLET_TEST_COLIMA_SSH=1, ORVLET_TEST_NODE_MIRROR_DIR and build the remote asset release";
const IMAGE = "orvlet-node-runtime-ssh-test:1";

async function docker(args: string[], options: { input?: string } = {}): Promise<string> {
  const { stdout } = await exec("docker", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, DOCKER_HOST } });
  void options;
  return stdout;
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** The release as a packaged app ships it: every entry except node/. */
async function packagedReleaseView(root: string): Promise<string> {
  const view = join(root, "release-without-node");
  await mkdir(view);
  for (const entry of await readdir(RELEASE_DIR)) {
    if (entry === "node") continue;
    await symlink(join(RELEASE_DIR, entry), join(view, entry));
  }
  return view;
}

async function startMirror(): Promise<{ url: string; requests: string[]; close(): Promise<void> }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(String(req.url));
    readFile(join(MIRROR_DIR, decodeURIComponent(String(req.url).replace(/^\/+/u, ""))))
      .then((body) => {
        res.writeHead(200, { "content-length": body.length });
        res.end(body);
      })
      .catch(() => {
        res.writeHead(404);
        res.end();
      });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    requests,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

async function buildImage(root: string): Promise<{ clientKey: string; fingerprint: string }> {
  const context = join(root, "image");
  await mkdir(context);
  await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(context, "ssh_host_ed25519_key")]);
  await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(root, "client_ed25519")]);
  await writeFile(join(context, "authorized_keys"), await readFile(join(root, "client_ed25519.pub")));
  await writeFile(
    join(context, "Dockerfile"),
    [
      "FROM ubuntu:24.04",
      // Node.js 26 links libatomic.so.1 (specs/ssh-remote-workspaces.md, "Host requirements").
      "RUN apt-get update && apt-get install -y --no-install-recommends openssh-server libatomic1 && rm -rf /var/lib/apt/lists/*",
      "RUN useradd -m -s /bin/bash orvlet && mkdir -p /home/orvlet/.ssh /run/sshd && rm -f /etc/ssh/ssh_host_*",
      "COPY ssh_host_ed25519_key ssh_host_ed25519_key.pub /etc/ssh/",
      "COPY authorized_keys /home/orvlet/.ssh/authorized_keys",
      "RUN chmod 600 /etc/ssh/ssh_host_ed25519_key && chown -R orvlet:orvlet /home/orvlet/.ssh && chmod 700 /home/orvlet/.ssh && chmod 600 /home/orvlet/.ssh/authorized_keys",
      'CMD ["/usr/sbin/sshd", "-D", "-e", "-o", "PasswordAuthentication=no", "-o", "HostKey=/etc/ssh/ssh_host_ed25519_key"]',
      "",
    ].join("\n"),
  );
  await docker(["build", "-q", "-t", IMAGE, context]);
  const fingerprint = (await exec("ssh-keygen", ["-l", "-E", "sha256", "-f", join(context, "ssh_host_ed25519_key.pub")])).stdout.split(/\s+/u)[1]!;
  return { clientKey: join(root, "client_ed25519"), fingerprint };
}

async function startHost(): Promise<{ id: string; port: number }> {
  const id = (await docker(["run", "-d", "--rm", "-p", "127.0.0.1::22", IMAGE])).trim();
  const port = Number((await docker(["port", id, "22/tcp"])).trim().split(":").pop());
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const logs = await exec("docker", ["logs", id], { env: { ...process.env, DOCKER_HOST } }).catch(() => ({ stdout: "", stderr: "" }));
    if (`${logs.stdout}${logs.stderr}`.includes("Server listening")) return { id, port };
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error("sshd in the container did not start");
}

test(
  "SSH remote workspace on a Colima Linux host: Node.js runtime downloaded on demand from a mirror, cached and reused",
  { skip, timeout: 900_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "orvlet-node-runtime-ssh-"));
    const mirror = await startMirror();
    const hosts: string[] = [];
    const connections: RemoteConnection[] = [];
    const receipt: Record<string, unknown> = { date: new Date().toISOString(), releaseVersion: RELEASE_VERSION, platform: PLATFORM };
    try {
      const releaseView = await packagedReleaseView(root);
      assert.equal(existsSync(join(releaseView, "node")), false, "the release under test has no Node.js runtimes");
      const cacheDir = join(root, "user-data", "remote-runtimes");
      const { clientKey, fingerprint } = await buildImage(root);
      const knownHosts = new SshKnownHosts({ orvletStorePath: join(root, "orvlet-known_hosts"), readOnlyFiles: [] });
      const logs: string[] = [];
      const originalLog = console.log;
      console.log = (...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
        originalLog(...args);
      };

      const connectTo = async (label: string, deployLockMode: "caller-serialized" | "remote") => {
        const host = await startHost();
        hosts.push(host.id);
        const backend = await createRemoteBackend(
          {
            kind: "ssh",
            host: "127.0.0.1",
            port: host.port,
            username: "orvlet",
            privateKeyPath: clientKey,
            confirmedHostKeys: [{ host: "127.0.0.1", port: host.port, fingerprint }],
          } as Parameters<typeof createRemoteBackend>[0],
          { hostKeys: { knownHosts } },
        );
        const started = Date.now();
        const connection = await withoutSshAgent(() =>
          connectRemote(backend, {
            localAssetReleaseDir: releaseView,
            remoteNodeRuntimeCacheDir: cacheDir,
            remoteNodeRuntimeDistBaseUrl: mirror.url,
            clientId: `node-runtime-${label}`,
            deployLockMode,
          }),
        );
        connections.push(connection);
        const connectMs = Date.now() - started;
        const remoteNode = await docker(["exec", "-u", "orvlet", host.id, "sh", "-c", "~/.orvlet/server/node --version; sha256sum ~/.orvlet/server/node; uname -m"]);
        const [version, shaLine, machine] = remoteNode.trim().split("\n");
        const terminal = connection.services.terminalService;
        const shell = await terminal.create({ cols: 80, rows: 24 });
        let output = "";
        const subscription = terminal.onDynamicData(shell.id)((chunk: string) => (output += chunk));
        const marker = `ORVLET_NODE_${randomUUID().replaceAll("-", "")}`;
        await terminal.write({ id: shell.id, data: `echo ${marker.slice(0, 12)}""${marker.slice(12)}; ~/.orvlet/server/node -p process.version\n` });
        const deadline = Date.now() + 30_000;
        while (!(output.includes(marker) && output.includes("v26.12.0")) && Date.now() < deadline) {
          await new Promise((done) => setTimeout(done, 50));
        }
        subscription.dispose();
        await terminal.dispose({ id: shell.id }).catch(() => undefined);
        assert.ok(output.includes(marker) && output.includes("v26.12.0"), `remote terminal ran the uploaded node: ${output.slice(-500)}`);
        return { label, deployLockMode, connectMs, remoteNodeVersion: version, remoteNodeSha256: shaLine?.split(/\s+/u)[0], machine, mirrorRequestsSoFar: mirror.requests.length };
      };

      const first = await connectTo("first-host", "caller-serialized");
      assert.equal(first.remoteNodeVersion, "v26.12.0");
      assert.equal(first.remoteNodeSha256, PIN.binarySha256);
      assert.equal(first.machine, "aarch64");
      assert.deepEqual(mirror.requests, [`/v26.12.0/${PIN.archive}`]);
      const cachedBinary = join(remoteNodeRuntimeDir(cacheDir, "26.12.0", PLATFORM), "node");
      assert.equal(sha256(await readFile(cachedBinary)), PIN.binarySha256);

      // A second, fresh host of the same platform: the cached runtime is uploaded, no new request,
      // through the remote install-root lock path (the pre-lock prefetch).
      const second = await connectTo("second-host", "remote");
      assert.equal(second.remoteNodeSha256, PIN.binarySha256);
      assert.equal(mirror.requests.length, 1, "the second host reuses the cached runtime");
      console.log = originalLog;

      receipt.mirrorRequests = mirror.requests;
      receipt.cachedBinary = { path: cachedBinary.replace(root, "<scratch>"), sha256: PIN.binarySha256 };
      receipt.connections = [first, second];
      receipt.connectionLog = logs
        .map((line) => line.replace(/^\[[^\]]+\] \[pid:\d+\] /u, "").replaceAll(root, "<scratch>"))
        .filter((line) => /Node\.js|node runtime|download progress|upload required: component=node-runtime/u.test(line));
      const receiptPath = process.env.ORVLET_TEST_RECEIPT_PATH?.trim();
      if (receiptPath) await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    } finally {
      for (const connection of connections) await connection.disposeAndWait({ timeoutMs: 10_000 }).catch(() => undefined);
      for (const id of hosts) await docker(["rm", "-f", id]).catch(() => undefined);
      await docker(["rmi", "-f", IMAGE]).catch(() => undefined);
      await mirror.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
