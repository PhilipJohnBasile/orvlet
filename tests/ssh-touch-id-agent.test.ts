// Run with: pnpm exec tsx --test tests/ssh-touch-id-agent.test.ts
// Touch ID for SSH keys (specs/touch-id-ssh-auth.md): the gating agent with a fake Touch ID gate in
// front of a real OpenSSH ssh-agent on a scratch socket with a scratch key. HOME is a scratch
// folder: the user's ~/.ssh and agent are never used. No Touch ID prompt is shown.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startSshTouchIdAgent, type SshSignApproval } from "../packages/desktop/src/main/sshTouchIdAgent.ts";

const haveOpenSsh = ["ssh-agent", "ssh-add", "ssh-keygen"].every(
  (tool) => spawnSync("/usr/bin/which", [tool]).status === 0,
);

/** Runs a tool without blocking this process's event loop (the gating agent answers from it). */
function run(command: string, args: string[], options: { env: NodeJS.ProcessEnv; input?: Buffer }): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(command, args, { env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr });
    });
    child.stdin.end(options.input ?? "");
  });
}

async function setup(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-gate-"));
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: home };
  const upstream = join(home, "up.sock");
  const agent: ChildProcess = spawn("ssh-agent", ["-D", "-a", upstream], { env, stdio: "ignore" });
  t.after(async () => {
    agent.kill("SIGTERM");
    await rm(home, { recursive: true, force: true });
  });
  for (let index = 0; index < 100; index += 1) {
    if (await stat(upstream).then(() => true, () => false)) break;
    await new Promise((done) => setTimeout(done, 20));
  }
  const key = join(home, "id_test");
  assert.equal(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "work laptop key", "-f", key], { env }).status, 0);
  const added = spawnSync("ssh-add", [key], { env: { ...env, SSH_AUTH_SOCK: upstream } });
  assert.equal(added.status, 0, added.stderr.toString());
  const fingerprint = spawnSync("ssh-keygen", ["-l", "-E", "sha256", "-f", `${key}.pub`], { env }).stdout.toString().split(" ")[1]!;
  return { home, env, upstream, key, fingerprint };
}

test("identities pass through; every signature asks the gate once; a decline never reaches the key", { skip: !haveOpenSsh }, async (t) => {
  const { home, env, upstream, key, fingerprint } = await setup(t);
  const asked: SshSignApproval[] = [];
  let allow = true;
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: upstream,
    approve: async (request) => {
      asked.push(request);
      return allow;
    },
  });
  t.after(() => gate.close());
  const gated = { ...env, SSH_AUTH_SOCK: gate.socketPath };
  assert.equal((await stat(gate.socketPath)).mode & 0o777, 0o600);
  assert.equal((await stat(join(home, "run"))).mode & 0o777, 0o700);

  const listed = await run("ssh-add", ["-l"], { env: gated });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /work laptop key/u);
  assert.equal(asked.length, 0, "listing keys needs no Touch ID");

  const message = join(home, "message.txt");
  await writeFile(message, "deploy approval\n");
  const signed = await run("ssh-keygen", ["-Y", "sign", "-f", `${key}.pub`, "-n", "file", message], { env: gated });
  assert.equal(signed.status, 0, signed.stderr);
  assert.deepEqual(asked, [{ fingerprint, comment: "work laptop key" }]);
  const signature = await readFile(`${message}.sig`);
  const check = await run("ssh-keygen", ["-Y", "check-novalidate", "-n", "file", "-s", `${message}.sig`], {
    env,
    input: await readFile(message),
  });
  assert.equal(check.status, 0, check.stderr);
  assert.ok(signature.length > 0);

  allow = false;
  await rm(`${message}.sig`, { force: true });
  const refused = await run("ssh-keygen", ["-Y", "sign", "-f", `${key}.pub`, "-n", "file", message], { env: gated });
  assert.notEqual(refused.status, 0, "a declined gate fails the signature");
  assert.equal(asked.length, 2);
  assert.equal(await stat(`${message}.sig`).then(() => true, () => false), false);

  // Keys cannot be managed through the gate.
  const other = join(home, "id_other");
  await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", other], { env });
  assert.notEqual((await run("ssh-add", [other], { env: gated })).status, 0);
  assert.equal((await run("ssh-add", ["-l"], { env: { ...env, SSH_AUTH_SOCK: upstream } })).stdout.split("\n").filter(Boolean).length, 1);
});

test("an oversized message closes the connection; the gate refuses to front itself", { skip: !haveOpenSsh }, async (t) => {
  const { home, upstream } = await setup(t);
  const gate = await startSshTouchIdAgent({ socketPath: join(home, "run", "agent.sock"), upstreamPath: upstream, approve: async () => true });
  t.after(() => gate.close());
  const closed = await new Promise<boolean>((done) => {
    const socket = createConnection(gate.socketPath, () => {
      const header = Buffer.alloc(5);
      header.writeUInt32BE(512 * 1024, 0);
      header[4] = 11;
      socket.write(header);
    });
    const notClosed = setTimeout(() => done(false), 3_000);
    socket.on("close", () => (clearTimeout(notClosed), done(true)));
    socket.on("error", () => (clearTimeout(notClosed), done(true)));
  });
  assert.equal(closed, true);
  await assert.rejects(
    startSshTouchIdAgent({ socketPath: join(home, "loop", "agent.sock"), upstreamPath: join(home, "loop", "agent.sock"), approve: async () => true }),
    /gating agent itself/u,
  );
  await assert.rejects(
    startSshTouchIdAgent({ socketPath: gate.socketPath, upstreamPath: upstream, approve: async () => true }),
    /Another gating agent answers/u,
  );
});

test("Settings shows IdentityAgent lines for the socket and never writes them", async () => {
  const { sshTouchIdAgentConfigLines } = await import("../packages/shared/src/sshTouchIdAgent.ts");
  assert.equal(
    sshTouchIdAgentConfigLines("/Users/me/.orvlet/v2/run/ssh-agent/agent.sock", "/Users/me"),
    "Host *\n  IdentityAgent ~/.orvlet/v2/run/ssh-agent/agent.sock",
  );
  assert.equal(
    sshTouchIdAgentConfigLines("/Volumes/My Disk/agent.sock", "/Users/me"),
    'Host *\n  IdentityAgent "/Volumes/My Disk/agent.sock"',
  );
});

function agentFrame(type: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length + 1, 0);
  header[4] = type;
  return Buffer.concat([header, body]);
}

function sshString(value: Buffer | string): Buffer {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([length, bytes]);
}

/** A fake upstream agent: answers SUCCESS (6) to everything and records each connection's message types. */
async function fakeUpstream(path: string) {
  const connections: number[][] = [];
  const server = createServer((socket) => {
    const seen: number[] = [];
    connections.push(seen);
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
        const length = buffered.readUInt32BE(0);
        seen.push(buffered[4]!);
        buffered = buffered.subarray(4 + length);
        socket.write(agentFrame(6));
      }
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((done) => server.listen(path, done));
  return { connections, close: () => new Promise<void>((done) => server.close(() => done())) };
}

/** Sends messages one after another on one connection and collects each answer's type. */
function exchange(path: string, messages: Buffer[]): Promise<number[]> {
  return new Promise((done, reject) => {
    const socket = createConnection(path);
    const answers: number[] = [];
    let buffered = Buffer.alloc(0);
    socket.on("connect", () => socket.write(messages[0]!));
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
        answers.push(buffered[4]!);
        buffered = buffered.subarray(4 + buffered.readUInt32BE(0));
        if (answers.length === messages.length) {
          socket.end();
          return done(answers);
        }
        socket.write(messages[answers.length]!);
      }
    });
    socket.on("error", reject);
  });
}

test("each client connection keeps one upstream connection, so session-bind applies to its signature", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-conn-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const upstream = await fakeUpstream(join(home, "up.sock"));
  t.after(upstream.close);
  const gate = await startSshTouchIdAgent({ socketPath: join(home, "run", "agent.sock"), upstreamPath: join(home, "up.sock"), approve: async () => true });
  t.after(() => gate.close());
  const keyBlob = sshString("ssh-ed25519");
  const bind = agentFrame(27, Buffer.concat([sshString("session-bind@openssh.com"), sshString("host-key"), sshString("session-id"), sshString("sig"), Buffer.from([0])]));
  const sign = agentFrame(13, Buffer.concat([sshString(keyBlob), sshString("data"), Buffer.alloc(4)]));
  assert.deepEqual(await exchange(gate.socketPath, [agentFrame(11), bind, sign]), [6, 6, 6]);
  assert.deepEqual(upstream.connections, [[11, 27, 13]], "one upstream connection carried the bind and the signature");
  assert.deepEqual(await exchange(gate.socketPath, [sign]), [6]);
  assert.equal(upstream.connections.length, 2, "another client gets its own upstream connection");
  // Key management and unknown extensions never reach the upstream agent.
  assert.deepEqual(await exchange(gate.socketPath, [agentFrame(17, sshString("key")), agentFrame(27, sshString("other@example.com"))]), [5, 5]);
  assert.equal(upstream.connections.length, 2, "no upstream connection was even opened for them");
});

test("at most 8 signatures wait for Touch ID; a further one is refused at once", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-cap-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const upstream = await fakeUpstream(join(home, "up.sock"));
  t.after(upstream.close);
  let release: (() => void) | undefined;
  const held = new Promise<void>((done) => (release = done));
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "up.sock"),
    approve: async () => {
      await held;
      return false;
    },
  });
  t.after(() => gate.close());
  const sign = agentFrame(13, Buffer.concat([sshString(sshString("ssh-ed25519")), sshString("data"), Buffer.alloc(4)]));
  const waiting = Array.from({ length: 8 }, () => exchange(gate.socketPath, [sign]));
  await new Promise((done) => setTimeout(done, 100));
  const started = Date.now();
  assert.deepEqual(await exchange(gate.socketPath, [sign]), [5]);
  assert.ok(Date.now() - started < 1_000, "refused without waiting");
  release!();
  assert.deepEqual(await Promise.all(waiting), Array.from({ length: 8 }, () => [5]));
  assert.equal(upstream.connections.flat().length, 0, "declined signatures never reached the upstream agent");
});

test("Orvlet's spawned commands use the gate while it is on", async () => {
  const { buildRuntimeProcessEnvPatch } = await import("../packages/services/src/runtime-tools/runtimeCommandEnv.ts");
  const { buildExternalAgentEnv } = await import("../packages/shared/src/external-agents.ts");
  const { localAcpCommand, sshProcessEnv } = await import("../apps/orvlet-cli/packages/cli/src/serve/acp-launch.ts");
  const gateEnv = { PATH: "/usr/bin:/bin", HOME: "/Users/me", SSH_AUTH_SOCK: "/private/tmp/launchd/Listeners", ORVLET_SSH_AUTH_SOCK_GATE: "/Users/me/.orvlet/v2/run/ssh-agent/agent.sock" };
  const gate = gateEnv.ORVLET_SSH_AUTH_SOCK_GATE;
  assert.equal(buildRuntimeProcessEnvPatch(gateEnv, { PATH: "/usr/bin", SSH_AUTH_SOCK: "/login/shell/agent" }).SSH_AUTH_SOCK, gate);
  assert.equal(buildExternalAgentEnv(gateEnv, []).SSH_AUTH_SOCK, gate);
  assert.equal(localAcpCommand(gateEnv, undefined, "/work").env.SSH_AUTH_SOCK, gate);
  assert.equal(sshProcessEnv(gateEnv).SSH_AUTH_SOCK, gate);
  const off = { ...gateEnv, ORVLET_SSH_AUTH_SOCK_GATE: undefined };
  assert.equal(buildExternalAgentEnv(off, []).SSH_AUTH_SOCK, "/private/tmp/launchd/Listeners");
  assert.equal(sshProcessEnv(off).SSH_AUTH_SOCK, "/private/tmp/launchd/Listeners");
});

test("one connection may have at most 16 unanswered requests; pipelining more closes it", async (t) => {
  const { SSH_AGENT_MAX_PENDING_PER_CONNECTION } = await import("../packages/desktop/src/main/sshTouchIdAgent.ts");
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-pipeline-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const upstream = await fakeUpstream(join(home, "up.sock"));
  t.after(upstream.close);
  let release: (() => void) | undefined;
  const held = new Promise<void>((done) => (release = done));
  const gate = await startSshTouchIdAgent({
    socketPath: join(home, "run", "agent.sock"),
    upstreamPath: join(home, "up.sock"),
    approve: async () => {
      await held;
      return false;
    },
  });
  t.after(() => gate.close());
  assert.equal(SSH_AGENT_MAX_PENDING_PER_CONNECTION, 16);
  const sign = agentFrame(13, Buffer.concat([sshString(sshString("ssh-ed25519")), sshString("data"), Buffer.alloc(4)]));
  // 16 pipelined requests stay open while the first waits for Touch ID.
  const within = createConnection(gate.socketPath);
  await new Promise<void>((done) => within.once("connect", () => done()));
  let answers = 0;
  const allAnswered = new Promise<void>((done) => {
    within.on("data", (chunk: Buffer) => {
      answers += chunk.length / 5;
      if (answers >= 16) done();
    });
  });
  within.write(Buffer.concat(Array.from({ length: 16 }, () => sign)));
  // 17 pipelined requests close the connection without an answer.
  const beyond = createConnection(gate.socketPath);
  const closed = new Promise<{ bytes: number }>((done) => {
    let bytes = 0;
    beyond.on("data", (chunk: Buffer) => (bytes += chunk.length));
    beyond.on("error", () => undefined);
    beyond.once("close", () => done({ bytes }));
  });
  beyond.once("connect", () => beyond.write(Buffer.concat(Array.from({ length: 17 }, () => sign))));
  assert.deepEqual(await closed, { bytes: 0 });
  assert.equal(within.destroyed, false, "the connection within the cap stays open");
  release!();
  await allAnswered;
  within.end();
  assert.equal(answers, 16);
});

test("a Host's prepared environment gets the gate's state when it starts", async () => {
  const { applySshAuthSockGate, SSH_AUTH_SOCK_GATE_ENV } = await import("../packages/shared/src/sshTouchIdAgent.ts");
  const gate = "/Users/me/.orvlet/v2/run/ssh-agent/agent.sock";
  const own = "/private/tmp/launchd/Listeners";
  // Prepared before the gate started (the first window, at import): the gate now applies.
  assert.deepEqual(applySshAuthSockGate({ PATH: "/usr/bin", SSH_AUTH_SOCK: own }, { SSH_AUTH_SOCK: own, [SSH_AUTH_SOCK_GATE_ENV]: gate }, gate), {
    PATH: "/usr/bin",
    SSH_AUTH_SOCK: gate,
    [SSH_AUTH_SOCK_GATE_ENV]: gate,
  });
  // Prepared while the gate ran, started after it was turned off: back to the user's own agent.
  assert.deepEqual(applySshAuthSockGate({ PATH: "/usr/bin", SSH_AUTH_SOCK: gate, [SSH_AUTH_SOCK_GATE_ENV]: gate }, { SSH_AUTH_SOCK: own }, gate), {
    PATH: "/usr/bin",
    SSH_AUTH_SOCK: own,
  });
  // Gate off and no agent of its own: the stale gate value is removed.
  assert.deepEqual(applySshAuthSockGate({ SSH_AUTH_SOCK: gate }, {}, gate), {});
  // Gate off and the user's own agent in the patch: left alone.
  assert.deepEqual(applySshAuthSockGate({ SSH_AUTH_SOCK: "/login/shell/agent" }, { SSH_AUTH_SOCK: own }, gate), { SSH_AUTH_SOCK: "/login/shell/agent" });
});
