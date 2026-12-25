// Real SSH endpoints for herd remote-host tests (row 1439): unprivileged sshd on 127.0.0.1 with a
// scratch HOME, the deployed remote Host from a built remote asset release, and a terminal agent
// (an ad hoc signed copy of `sleep` named `claude`, which the foreground-process table identifies).
import "./herdSshVersion.ts";
import { execFile } from "node:child_process";
import { copyFile, mkdir, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import type { RemoteConnection } from "../../packages/server/src/remote/connect.ts";
import { sshdAvailable, startTestSshd, type TestSshd } from "./unprivilegedSshd.ts";

const exec = promisify(execFile);

export const herdSshReleaseDir = process.env.ORVLET_TEST_REMOTE_RELEASE?.trim() ?? "";
export const herdSshEnabled =
  process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable && herdSshReleaseDir !== "" && existsSync(herdSshReleaseDir);

export interface HerdSshEndpoint {
  key: string;
  sshd: TestSshd;
  workspace: string;
  connection: RemoteConnection | null;
  closed: boolean;
}

export async function createHerdSshEndpoint(key: string): Promise<HerdSshEndpoint> {
  const sshd = await startTestSshd();
  const workspace = await realpath(sshd.home);
  const agent = join(workspace, "bin", "claude");
  await mkdir(join(workspace, "bin"), { recursive: true });
  await copyFile("/bin/sleep", agent);
  await exec("chmod", ["755", agent]);
  // A copied system binary loses its signature on macOS and is killed; sign the copy ad hoc.
  if (process.platform === "darwin") await exec("codesign", ["-s", "-", "-f", agent]);
  return { key, sshd, workspace, connection: null, closed: false };
}

/** Connects (deploying the release on first use) and records remote stdio closure on the endpoint. */
export async function connectHerdSshEndpoint(endpoint: HerdSshEndpoint): Promise<RemoteConnection> {
  const { createRemoteBackend } = await import("../../packages/server/src/remote/create-backend.ts");
  const { connectRemote } = await import("../../packages/server/src/remote/connect.ts");
  const { SshKnownHosts } = await import("../../packages/shared/src/node.ts");
  const { sshd } = endpoint;
  const backend = await createRemoteBackend(
    {
      kind: "ssh",
      host: "127.0.0.1",
      port: sshd.port,
      username: userInfo().username,
      privateKeyPath: sshd.clientKey,
      confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint: await sshd.fingerprint() }],
    },
    { hostKeys: { knownHosts: new SshKnownHosts({ orvletStorePath: join(sshd.dir, "orvlet-known_hosts"), readOnlyFiles: [] }) } },
  );
  endpoint.closed = false;
  const connection = await connectRemote(backend, {
    localAssetReleaseDir: herdSshReleaseDir,
    clientId: `herd-ssh-${endpoint.key}`,
    onDidRemoteClose: () => {
      endpoint.closed = true;
    },
  });
  endpoint.connection = connection;
  return connection;
}

/** Opens a remote terminal in the endpoint's workspace that prints `marker` and runs the agent. */
export async function startHerdSshAgent(endpoint: HerdSshEndpoint, marker: string): Promise<string> {
  const terminals = endpoint.connection!.services.terminalService;
  const shell = await terminals.create({ cols: 100, rows: 30, cwd: endpoint.workspace });
  await terminals.write({ id: shell.id, data: `echo ${marker}; ${join(endpoint.workspace, "bin", "claude")} 600\n` });
  return shell.id;
}

/** Kills the endpoint's remote Host process abruptly (a lost host). */
export async function killHerdSshRemoteHost(endpoint: HerdSshEndpoint): Promise<void> {
  await exec("pkill", ["-9", "-f", `${endpoint.sshd.home}/.orvlet/server`]).catch(() => undefined);
}

export async function stopHerdSshEndpoint(endpoint: HerdSshEndpoint): Promise<void> {
  await endpoint.connection?.disposeAndWait({ timeoutMs: 10_000 }).catch(() => undefined);
  await killHerdSshRemoteHost(endpoint);
  await endpoint.sshd.stop();
}

export async function waitFor<T>(
  label: string,
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  ms = 30_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${String(last)}` : ""}`);
}
