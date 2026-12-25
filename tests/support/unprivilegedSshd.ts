// An unprivileged OpenSSH server for tests: /usr/sbin/sshd -D on 127.0.0.1 (high port) with its own
// host key, an authorized client key and a scratch HOME set for the session. Nothing touches ~/.ssh,
// Remote Login or any system setting. Base folder: ORVLET_TEST_SSHD_DIR, else the temp folder.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const sshdAvailable = existsSync("/usr/sbin/sshd") && existsSync("/usr/libexec/sftp-server");

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

export interface TestSshd {
  dir: string;
  port: number;
  home: string;
  clientKey: string;
  hostKeyPub: string;
  /** Replaces the server's host key and restarts sshd on the same port. */
  rotateHostKey(): Promise<void>;
  /** Stops the listener but keeps its folder, keys and HOME (the machine became unreachable). */
  pause(): Promise<void>;
  /** Starts the listener again on the same port with the same host key. */
  resume(): Promise<void>;
  /** The server's current host key as `ssh-keygen -l` prints its fingerprint. */
  fingerprint(): Promise<string>;
  /** The `type base64` part of the current public host key. */
  publicKeyLine(): Promise<string>;
  log(): string;
  /** PID of the running listener (changes when the host key is rotated). */
  processPid(): number;
  stop(): Promise<void>;
}

export async function startTestSshd(options: { extraConfig?: string[] } = {}): Promise<TestSshd> {
  const base = process.env.ORVLET_TEST_SSHD_DIR?.trim() || tmpdir();
  await mkdir(base, { recursive: true });
  const dir = await realpath(await mkdtemp(join(base, "sshd-")));
  const home = join(dir, "remote-home");
  await mkdir(home, { recursive: true });
  const hostKey = join(dir, "host_ed25519");
  await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey]);
  await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "client_ed25519")]);
  await writeFile(join(dir, "authorized_keys"), await readFile(join(dir, "client_ed25519.pub")), { mode: 0o600 });
  const port = await freePort();
  await writeFile(
    join(dir, "sshd_config"),
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${hostKey}`,
      `PidFile ${join(dir, "sshd.pid")}`,
      `AuthorizedKeysFile ${join(dir, "authorized_keys")}`,
      "PubkeyAuthentication yes",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "StrictModes no",
      "AllowTcpForwarding yes",
      "Subsystem sftp /usr/libexec/sftp-server",
      // Shells on the test server (screen/tmux sessions included) read rc files and write history
      // only in the scratch HOME, never in the real user's zsh/bash files.
      `SetEnv HOME=${home} ZDOTDIR=${home} HISTFILE=${home}/.shell_history`,
      ...(options.extraConfig ?? []),
      "",
    ].join("\n"),
  );
  let child: ChildProcess | undefined;
  let log = "";
  const start = async () => {
    const current = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", join(dir, "sshd_config")], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    child = current;
    let own = "";
    current.stderr!.on("data", (chunk: Buffer) => {
      own += chunk.toString("utf8");
      log += chunk.toString("utf8");
    });
    for (let attempt = 0; attempt < 50 && !own.includes("Server listening"); attempt += 1) {
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.match(own, /Server listening on 127\.0\.0\.1/u, own);
  };
  const stopProcess = async () => {
    const current = child;
    child = undefined;
    if (!current || current.exitCode !== null) return;
    const exited = new Promise((done) => current.once("exit", done));
    current.kill("SIGTERM");
    await exited;
  };
  await start();
  return {
    dir,
    port,
    home,
    clientKey: join(dir, "client_ed25519"),
    hostKeyPub: `${hostKey}.pub`,
    rotateHostKey: async () => {
      await stopProcess();
      await rm(hostKey, { force: true });
      await rm(`${hostKey}.pub`, { force: true });
      await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey]);
      await start();
    },
    pause: stopProcess,
    resume: start,
    fingerprint: async () => (await exec("ssh-keygen", ["-l", "-E", "sha256", "-f", `${hostKey}.pub`])).stdout.split(/\s+/u)[1]!,
    publicKeyLine: async () => (await readFile(`${hostKey}.pub`, "utf8")).trim().split(/\s+/u).slice(0, 2).join(" "),
    log: () => log,
    processPid: () => child!.pid!,
    stop: async () => {
      await stopProcess();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Runs `body` without the user's SSH agent, so its keys are never offered to a test server. */
export async function withoutSshAgent<T>(body: () => Promise<T>): Promise<T> {
  const saved = process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AUTH_SOCK;
  try {
    return await body();
  } finally {
    if (saved !== undefined) process.env.SSH_AUTH_SOCK = saved;
  }
}
