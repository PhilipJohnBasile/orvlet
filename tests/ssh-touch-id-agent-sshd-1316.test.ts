// Run with: pnpm exec tsx --test tests/ssh-touch-id-agent-sshd-1316.test.ts
// Touch ID for SSH keys (specs/touch-id-ssh-auth.md, "Verification"): real SSH public-key
// authentication through the gating agent. OpenSSH sftp (scratch key, -F /dev/null, scratch known
// hosts) → gating agent (fake Touch ID decision) → counting proxy → real scratch ssh-agent, against an
// unprivileged sshd on 127.0.0.1 with ForceCommand internal-sftp (no user shell runs). The user's
// ~/.ssh, agent and Remote Login are never used, and no Touch ID prompt is shown.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startSshTouchIdAgent, type SshApprovalResult } from "../packages/desktop/src/main/sshTouchIdAgent.ts";
import { sshdAvailable, startTestSshd, type TestSshd } from "./support/unprivilegedSshd.ts";

const haveOpenSsh = sshdAvailable && ["ssh-agent", "ssh-add", "ssh-keygen", "sftp"].every((tool) => spawnSync("/usr/bin/which", [tool]).status === 0);

/** Counts SIGN_REQUEST (13) messages the gate forwards to the real agent. */
async function countingProxy(listenPath: string, agentPath: string): Promise<{ signs: () => number; server: Server }> {
  let signs = 0;
  const server = createServer((client) => {
    const upstream = createConnection(agentPath);
    let buffered = Buffer.alloc(0);
    client.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 5 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
        if (buffered[4] === 13) signs += 1;
        buffered = buffered.subarray(4 + buffered.readUInt32BE(0));
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => client.write(chunk));
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("close", close);
    upstream.on("close", close);
    client.on("error", close);
    upstream.on("error", close);
  });
  await new Promise<void>((done) => server.listen(listenPath, done));
  return { signs: () => signs, server };
}

async function setup(t: test.TestContext) {
  const sshd = await startTestSshd({ extraConfig: ["ForceCommand internal-sftp"] });
  const home = await mkdtemp(join(tmpdir(), "orvlet-sshgate-"));
  t.after(async () => {
    await sshd.stop();
    await rm(home, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: home };
  const agentPath = join(home, "agent.sock");
  const agent: ChildProcess = spawn("ssh-agent", ["-D", "-a", agentPath], { env, stdio: "ignore" });
  t.after(() => void agent.kill("SIGTERM"));
  for (let index = 0; index < 100 && !(await stat(agentPath).then(() => true, () => false)); index += 1) {
    await new Promise((done) => setTimeout(done, 20));
  }
  // The server's own client key is the protected key; a second key is an ordinary key.
  const ordinaryKey = join(home, "id_ordinary");
  assert.equal(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "ordinary key", "-f", ordinaryKey], { env }).status, 0);
  await appendFile(join(sshd.dir, "authorized_keys"), await readFile(`${ordinaryKey}.pub`));
  for (const key of [sshd.clientKey, ordinaryKey]) {
    assert.equal(spawnSync("ssh-add", [key], { env: { ...env, SSH_AUTH_SOCK: agentPath } }).status, 0);
    // The client offers the public key only, so it must come from the agent through the gate.
    spawnSync("chmod", ["600", `${key}.pub`]);
  }
  const fingerprint = (key: string) => spawnSync("ssh-keygen", ["-l", "-E", "sha256", "-f", `${key}.pub`], { env }).stdout.toString().split(" ")[1]!;
  const proxy = await countingProxy(join(home, "count.sock"), agentPath);
  t.after(() => new Promise<void>((done) => proxy.server.close(() => done())));
  return { sshd, home, env, proxy, protectedKey: sshd.clientKey, ordinaryKey, fingerprint };
}

/** Authenticates with one agent key through `agentSocket` and runs an sftp `pwd`. */
function sftpLogin(sshd: TestSshd, home: string, env: NodeJS.ProcessEnv, agentSocket: string, key: string): Promise<{ status: number | null; stderr: string }> {
  return new Promise((done) => {
    const child = spawn("sftp", [
      "-F", "/dev/null", "-P", String(sshd.port), "-b", "-",
      "-o", `UserKnownHostsFile=${join(home, "known_hosts")}`, "-o", "GlobalKnownHostsFile=/dev/null",
      "-o", "StrictHostKeyChecking=accept-new", "-o", `IdentityAgent=${agentSocket}`,
      "-o", `IdentityFile=${key}.pub`, "-o", "IdentitiesOnly=yes", "-o", "PasswordAuthentication=no",
      "-o", "KbdInteractiveAuthentication=no", "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "LogLevel=ERROR",
      "127.0.0.1",
    ], { env: { ...env, SSH_AUTH_SOCK: agentSocket }, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, stderr });
    });
    child.stdin.end("pwd\nbye\n");
  });
}

test("SSH authentication to a real sshd signs through the gate only after approval", { skip: !haveOpenSsh }, async (t) => {
  const { sshd, home, env, proxy, protectedKey } = await setup(t);
  let decision: SshApprovalResult = true;
  const asked: string[] = [];
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "count.sock"),
    approve: async ({ fingerprint }) => {
      asked.push(fingerprint);
      return decision;
    },
  });
  t.after(() => gate.close());

  const approved = await sftpLogin(sshd, home, env, gate.socketPath, protectedKey);
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(asked.length, 1, "one authentication asks the gate once");
  assert.equal(proxy.signs(), 1, "the approved challenge was signed by the real agent");
  assert.match(sshd.log(), /Accepted publickey/u);

  for (const refused of ["declined", "unavailable", false] as const) {
    decision = refused;
    const failed = await sftpLogin(sshd, home, env, gate.socketPath, protectedKey);
    assert.notEqual(failed.status, 0, `a ${String(refused)} gate fails authentication`);
    assert.match(failed.stderr, /Permission denied/u);
  }
  assert.equal(proxy.signs(), 1, "no refused challenge reached the agent");
});

test("a gate that never answers times out; the agent signs nothing", { skip: !haveOpenSsh }, async (t) => {
  const { sshd, home, env, proxy, protectedKey } = await setup(t);
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "count.sock"),
    approve: () => new Promise<SshApprovalResult>(() => {}),
    gateTimeoutMs: 500,
  });
  t.after(() => gate.close());
  const result = await sftpLogin(sshd, home, env, gate.socketPath, protectedKey);
  assert.notEqual(result.status, 0);
  assert.equal(proxy.signs(), 0);
});

test("with chosen keys, an ordinary key authenticates without the gate while the listed key is locked out", { skip: !haveOpenSsh }, async (t) => {
  const { sshd, home, env, proxy, protectedKey, ordinaryKey, fingerprint } = await setup(t);
  const asked: string[] = [];
  const listed = fingerprint(protectedKey);
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "count.sock"),
    requiresApproval: (candidate) => candidate === listed,
    approve: async ({ fingerprint: candidate }) => {
      asked.push(candidate);
      return "unavailable";
    },
  });
  t.after(() => gate.close());

  const ordinary = await sftpLogin(sshd, home, env, gate.socketPath, ordinaryKey);
  assert.equal(ordinary.status, 0, ordinary.stderr);
  assert.equal(asked.length, 0, "an ordinary key never asks for Touch ID");
  assert.equal(proxy.signs(), 1);

  const locked = await sftpLogin(sshd, home, env, gate.socketPath, protectedKey);
  assert.notEqual(locked.status, 0, "the listed key fails closed while Touch ID is locked");
  assert.deepEqual(asked, [listed]);
  assert.equal(proxy.signs(), 1, "the locked-out challenge was never signed");
});

test("closing the gate while a signature waits fails that login without signing; a restarted gate serves the next one, also over a killed gate's socket", { skip: !haveOpenSsh }, async (t) => {
  const { sshd, home, env, proxy, protectedKey } = await setup(t);
  const socketPath = join(home, "run", "agent.sock");
  let releaseLate: (value: SshApprovalResult) => void = () => {};
  let markAsked: () => void = () => {};
  const asked = new Promise<void>((done) => (markAsked = done));
  const first = await startSshTouchIdAgent({
    socketPath,
    upstreamPath: join(home, "count.sock"),
    approve: () => {
      markAsked();
      return new Promise<SshApprovalResult>((done) => (releaseLate = done));
    },
  });
  const waiting = sftpLogin(sshd, home, env, socketPath, protectedKey);
  await asked;
  await first.close();
  releaseLate(true);
  const interrupted = await waiting;
  assert.notEqual(interrupted.status, 0, "the login fails when the gate closes under it");
  assert.equal(proxy.signs(), 0, "a late approval of a closed gate is ignored");

  // A gate process that is killed leaves its socket file behind; the next start replaces it.
  const crashed = spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => console.log("up"))`], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  await new Promise<void>((done) => crashed.stdout!.once("data", () => done()));
  crashed.kill("SIGKILL");
  await new Promise((done) => crashed.once("exit", done));
  assert.ok((await stat(socketPath)).isSocket(), "the killed gate left its socket");

  const restarted = await startSshTouchIdAgent({ socketPath, upstreamPath: join(home, "count.sock"), approve: async () => true });
  t.after(() => restarted.close());
  const again = await sftpLogin(sshd, home, env, socketPath, protectedKey);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(proxy.signs(), 1);
});
