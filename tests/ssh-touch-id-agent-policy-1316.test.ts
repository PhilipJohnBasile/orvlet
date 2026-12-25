// Run with: pnpm exec tsx --test tests/ssh-touch-id-agent-policy-1316.test.ts
// Touch ID for SSH keys (specs/touch-id-ssh-auth.md, "Which keys need Touch ID" and "Touch ID
// unavailable or locked"): Main's gate controller with a fake Touch ID port in front of a real
// OpenSSH ssh-agent on a scratch socket with scratch keys. No Touch ID prompt is shown; the user's
// ~/.ssh and agent are never used.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SSH_AUTH_SOCK_GATE_ENV } from "../packages/shared/src/sshTouchIdAgent.ts";
import { createSshTouchIdGateController, type TouchIdPort } from "../packages/desktop/src/main/sshTouchIdGateController.ts";

const haveOpenSsh = ["ssh-agent", "ssh-add", "ssh-keygen"].every((tool) => spawnSync("/usr/bin/which", [tool]).status === 0);

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr });
    });
  });
}

async function scratchAgent(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ssh-policy-"));
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: home };
  const upstream = join(home, "up.sock");
  const agent: ChildProcess = spawn("ssh-agent", ["-D", "-a", upstream], { env, stdio: "ignore" });
  t.after(async () => {
    agent.kill("SIGTERM");
    await rm(home, { recursive: true, force: true });
  });
  for (let index = 0; index < 100 && !(await stat(upstream).then(() => true, () => false)); index += 1) {
    await new Promise((done) => setTimeout(done, 20));
  }
  const keys: Record<"protected" | "ordinary", { path: string; fingerprint: string }> = {} as never;
  for (const [name, comment] of [["protected", "production deploy key"], ["ordinary", "ci key"]] as const) {
    const path = join(home, `id_${name}`);
    assert.equal(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", path], { env }).status, 0);
    assert.equal(spawnSync("ssh-add", [path], { env: { ...env, SSH_AUTH_SOCK: upstream } }).status, 0);
    const fingerprint = spawnSync("ssh-keygen", ["-l", "-E", "sha256", "-f", `${path}.pub`], { env }).stdout.toString().split(" ")[1]!;
    keys[name] = { path, fingerprint };
  }
  const message = join(home, "message.txt");
  await writeFile(message, "release approval\n");
  return { home, env, upstream, keys, message };
}

class FakeTouchId implements TouchIdPort {
  available = true;
  prompts: string[] = [];
  next: "approve" | "decline" | "lockout" | "hang" = "approve";
  canPrompt(): boolean {
    return this.available;
  }
  async prompt(reason: string): Promise<void> {
    this.prompts.push(reason);
    if (this.next === "approve") return;
    if (this.next === "lockout") this.available = false;
    if (this.next === "hang") return new Promise(() => {});
    throw new Error("Touch ID failed");
  }
}

const logger = { info: () => {}, warn: () => {} };

test("Touch ID unavailable at start still starts the gate: listed keys fail closed without a prompt, ordinary keys sign", { skip: !haveOpenSsh }, async (t) => {
  const { home, env, upstream, keys, message } = await scratchAgent(t);
  const touchId = new FakeTouchId();
  touchId.available = false;
  const processEnv: Record<string, string | undefined> = {};
  const controller = createSshTouchIdGateController({
    socketPath: join(home, "run", "agent.sock"), upstreamPath: upstream, platform: "darwin", touchId, logger, env: processEnv,
  });
  t.after(() => controller.dispose());
  await controller.apply(true);
  const status = controller.status();
  assert.equal(status.running, true, "the gate runs although Touch ID cannot prompt");
  assert.equal(status.touchIdAvailable, false);
  assert.equal(processEnv[SSH_AUTH_SOCK_GATE_ENV], status.socketPath, "Orvlet's later commands use the gate, not the ungated agent");
  const gated = { ...env, SSH_AUTH_SOCK: status.socketPath };

  const refused = await run("ssh-keygen", ["-Y", "sign", "-f", `${keys.protected.path}.pub`, "-n", "file", message], gated);
  assert.notEqual(refused.status, 0, "every key needs Touch ID by default, so the signature fails closed");
  assert.equal(touchId.prompts.length, 0, "no prompt is attempted while Touch ID cannot prompt");
  assert.equal(controller.status().lastOutcome, "unavailable");

  controller.setKeyScope("selected", [keys.protected.fingerprint]);
  const ordinary = await run("ssh-keygen", ["-Y", "sign", "-f", `${keys.ordinary.path}.pub`, "-n", "file", message], gated);
  assert.equal(ordinary.status, 0, ordinary.stderr);
  const verified = spawnSync("ssh-keygen", ["-Y", "check-novalidate", "-n", "file", "-s", `${message}.sig`], { env, input: await readFile(message) });
  assert.equal(verified.status, 0, "the ordinary key's signature is a real signature");
  await rm(`${message}.sig`, { force: true });
  const stillRefused = await run("ssh-keygen", ["-Y", "sign", "-f", `${keys.protected.path}.pub`, "-n", "file", message], gated);
  assert.notEqual(stillRefused.status, 0, "the listed key still fails closed");
  assert.equal(touchId.prompts.length, 0);
});

test("a failed prompt after which Touch ID cannot prompt is the lockout case; later signatures do not prompt", { skip: !haveOpenSsh }, async (t) => {
  const { home, env, upstream, keys, message } = await scratchAgent(t);
  const touchId = new FakeTouchId();
  const controller = createSshTouchIdGateController({
    socketPath: join(home, "run", "agent.sock"), upstreamPath: upstream, platform: "darwin", touchId, logger, env: {},
  });
  t.after(() => controller.dispose());
  await controller.apply(true);
  const gated = { ...env, SSH_AUTH_SOCK: controller.status().socketPath };
  const sign = () => run("ssh-keygen", ["-Y", "sign", "-f", `${keys.protected.path}.pub`, "-n", "file", message], gated);

  touchId.next = "decline";
  assert.notEqual((await sign()).status, 0);
  assert.equal(controller.status().lastOutcome, "declined");
  assert.equal(touchId.prompts.length, 1);
  assert.match(touchId.prompts[0]!, /production deploy key/u, "the prompt names the key");

  touchId.next = "lockout";
  assert.notEqual((await sign()).status, 0);
  assert.equal(controller.status().lastOutcome, "unavailable", "Touch ID locked itself while prompting");
  assert.equal(controller.status().touchIdAvailable, false);
  assert.equal(touchId.prompts.length, 2);
  assert.notEqual((await sign()).status, 0);
  assert.equal(touchId.prompts.length, 2, "no further prompt while Touch ID is locked");

  touchId.available = true;
  touchId.next = "approve";
  const signed = await sign();
  assert.equal(signed.status, 0, signed.stderr);
  assert.equal(controller.status().lastOutcome, "approved");
});

test("a prompt that never answers times out and fails closed", { skip: !haveOpenSsh }, async (t) => {
  const { home, env, upstream, keys, message } = await scratchAgent(t);
  const touchId = new FakeTouchId();
  touchId.next = "hang";
  const controller = createSshTouchIdGateController({
    socketPath: join(home, "run", "agent.sock"), upstreamPath: upstream, platform: "darwin", touchId, logger, env: {}, gateTimeoutMs: 300,
  });
  t.after(() => controller.dispose());
  await controller.apply(true);
  const result = await run("ssh-keygen", ["-Y", "sign", "-f", `${keys.protected.path}.pub`, "-n", "file", message], {
    ...env,
    SSH_AUTH_SOCK: controller.status().socketPath,
  });
  assert.notEqual(result.status, 0);
  assert.equal(controller.status().lastOutcome, "timed out");
});

test("Settings lists the agent's public keys with the scope; a chosen key the agent no longer holds is reported missing", { skip: !haveOpenSsh }, async (t) => {
  const { home, upstream, keys } = await scratchAgent(t);
  const controller = createSshTouchIdGateController({
    socketPath: join(home, "run", "agent.sock"), upstreamPath: upstream, platform: "darwin", touchId: new FakeTouchId(), logger, env: {},
  });
  t.after(() => controller.dispose());
  const all = await controller.listKeys();
  assert.equal(all.error, undefined);
  assert.deepEqual(
    all.keys.map((key) => [key.comment, key.type, key.fingerprint, key.requiresTouchId]).sort(),
    [
      ["ci key", "ssh-ed25519", keys.ordinary.fingerprint, true],
      ["production deploy key", "ssh-ed25519", keys.protected.fingerprint, true],
    ],
  );
  const gone = "SHA256:" + "A".repeat(43);
  controller.setKeyScope("selected", [keys.protected.fingerprint, gone]);
  const selected = await controller.listKeys();
  assert.deepEqual(
    Object.fromEntries(selected.keys.map((key) => [key.comment, key.requiresTouchId])),
    { "ci key": false, "production deploy key": true },
  );
  assert.deepEqual(selected.missing, [gone]);
  assert.ok(!JSON.stringify(selected).includes("PRIVATE KEY"), "only public facts are listed");
});

test("turning the gate off restores Orvlet's commands to their own agent; other platforms never start it", { skip: !haveOpenSsh }, async (t) => {
  const { home, upstream } = await scratchAgent(t);
  const processEnv: Record<string, string | undefined> = {};
  const controller = createSshTouchIdGateController({
    socketPath: join(home, "run", "agent.sock"), upstreamPath: upstream, platform: "darwin", touchId: new FakeTouchId(), logger, env: processEnv,
  });
  await controller.apply(true);
  const socketPath = controller.status().socketPath;
  assert.ok(await stat(socketPath).then(() => true, () => false));
  await controller.apply(false);
  assert.equal(processEnv[SSH_AUTH_SOCK_GATE_ENV], undefined);
  assert.equal(controller.status().running, false);
  assert.equal(await stat(socketPath).then(() => true, () => false), false, "the socket is removed");

  const linuxEnv: Record<string, string | undefined> = {};
  const linux = createSshTouchIdGateController({
    socketPath: join(home, "run2", "agent.sock"), upstreamPath: upstream, platform: "linux", touchId: new FakeTouchId(), logger, env: linuxEnv,
  });
  await linux.apply(true);
  assert.deepEqual(
    { supported: linux.status().supported, running: linux.status().running, touchIdAvailable: linux.status().touchIdAvailable },
    { supported: false, running: false, touchIdAvailable: false },
  );
  assert.equal(linuxEnv[SSH_AUTH_SOCK_GATE_ENV], undefined);
});
