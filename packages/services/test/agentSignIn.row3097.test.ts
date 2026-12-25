// Run with: pnpm exec tsx --test packages/services/test/agentSignIn.row3097.test.ts
// Row 3097: Settings drives an external ACP agent's own sign-in. A fake agent proves the methods list, success only after the agent
// answers, the agent's own failure message, Cancel stopping the wait and the agent, a device code shown while waiting, and sign-out.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentSignInManager } from "../src/external-agents/agentSignIn.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-signin-agent.mjs", import.meta.url));
const launch = (mode: string, extra: Record<string, string> = {}) => ({
  title: "Fake Agent", command: process.execPath, args: [FAKE], env: { PATH: process.env.PATH ?? "", FAKE_MODE: mode, ...extra },
});
async function until<T>(read: () => T | undefined, label: string): Promise<T> {
  for (let i = 0; i < 80; i += 1) { const value = read(); if (value !== undefined) return value; await sleep(50); }
  throw new Error(`Timed out: ${label}`);
}

test("lists the agent's methods, kinds and the terminal command line", async (t) => {
  const manager = createAgentSignInManager();
  t.after(() => manager.closeAll());
  const state = await manager.open(launch("ok"));
  assert.equal(state.phase, "ready");
  assert.deepEqual(state.methods.map((method) => [method.id, method.kind]), [["login", "browser"], ["term", "terminal"]]);
  assert.match(state.methods[1]!.commandLine ?? "", /auth login$/u);
  assert.throws(() => manager.authenticate(state.sessionId, "nope"), /offers no sign-in method named nope/u);
});

test("success is reported only after the agent answers; a failure shows the agent's own message and Retry works", async (t) => {
  const manager = createAgentSignInManager();
  t.after(() => manager.closeAll());
  const ok = await manager.open(launch("ok"));
  assert.equal(manager.authenticate(ok.sessionId, "login").phase, "waiting");
  const done = await until(() => { const s = manager.state(ok.sessionId); return s.phase === "signedIn" ? s : undefined; }, "signed in");
  assert.match(done.message ?? "", /confirmed the sign-in/u);
  const failing = await manager.open(launch("fail"));
  manager.authenticate(failing.sessionId, "login");
  const failed = await until(() => { const s = manager.state(failing.sessionId); return s.phase === "failed" ? s : undefined; }, "failed");
  assert.equal(failed.message, "Login failed: wrong account");
  assert.equal(manager.authenticate(failing.sessionId, "login").phase, "waiting", "Retry starts the method again");
});

test("Cancel stops the wait and the agent; the session is gone afterwards", async (t) => {
  const manager = createAgentSignInManager();
  t.after(() => manager.closeAll());
  const slow = await manager.open(launch("slow"));
  manager.authenticate(slow.sessionId, "login");
  await sleep(150);
  assert.equal(manager.state(slow.sessionId).phase, "waiting", "no success without the agent's answer");
  const cancelled = manager.cancel(slow.sessionId);
  assert.equal(cancelled.phase, "cancelled");
  assert.match(cancelled.message ?? "", /cancelled/u);
  assert.throws(() => manager.state(slow.sessionId), /no longer open/u);
});

test("a device code and link the agent prints while waiting are shown; nothing is stored", async (t) => {
  const manager = createAgentSignInManager();
  t.after(() => manager.closeAll());
  const device = await manager.open(launch("device"));
  manager.authenticate(device.sessionId, "login");
  const shown = await until(() => { const s = manager.state(device.sessionId); return s.codes.length > 0 ? s : undefined; }, "code shown");
  assert.deepEqual(shown.codes, ["ABCD-EFGH"]);
  assert.deepEqual(shown.urls, ["https://example.test/device"]);
  assert.equal(shown.phase, "waiting");
  await until(() => (manager.state(device.sessionId).phase === "signedIn" ? true : undefined), "signed in after the code");
});

test("sign-out calls the agent's own logout only when it announced one", async (t) => {
  const manager = createAgentSignInManager();
  t.after(() => manager.closeAll());
  const without = await manager.open(launch("ok"));
  await assert.rejects(manager.signOut(without.sessionId), /no sign-out Orvlet can call/u);
  const withLogout = await manager.open(launch("ok", { FAKE_LOGOUT: "1" }));
  assert.equal(withLogout.canSignOut, true);
  assert.match((await manager.signOut(withLogout.sessionId)).message ?? "", /signed out/u);
});

test("an agent that does not answer initialize is reported, not hung", async () => {
  const manager = createAgentSignInManager({ startTimeoutMs: 300 });
  await assert.rejects(manager.open({ title: "Silent", command: process.execPath, args: ["-e", "setTimeout(()=>{},5000)"], env: { PATH: process.env.PATH ?? "" } }), /Could not start Silent/u);
});

test("a terminal method runs the agent's own executable with the method's arguments, prepared for an Orvlet terminal tab and taken once", async (t) => {
  const { createAgentSessionOps } = await import("../src/external-agents/agentSessionOps.ts");
  const ops = createAgentSessionOps({
    resolveInstalled: async () => ({ entry: { id: "fake", title: "Fake Agent", env: [] }, command: process.execPath, args: [FAKE], executablePath: process.execPath, protocol: "acp" }) as never,
    env: () => ({ PATH: process.env.PATH ?? "" }) as never,
    importsPath: () => "/nonexistent/imports.json",
  });
  const started = await ops.startAgentSignIn({ id: "fake" });
  t.after(() => ops.closeAgentSignIn({ sessionId: started.sessionId }));
  await assert.rejects(ops.prepareSignInTerminal({ id: "fake", sessionId: started.sessionId, methodId: "login", cwd: process.cwd() }), /no terminal sign-in method named login/u);
  const prepared = await ops.prepareSignInTerminal({ id: "fake", sessionId: started.sessionId, methodId: "term", cwd: process.cwd() });
  assert.match(prepared.commandLine, /auth login$/u);
  const launch = ops.takeSignInLaunch(prepared.launchId);
  assert.equal(launch?.file, process.execPath);
  assert.deepEqual(launch?.args, ["auth", "login"]);
  assert.equal(launch?.agentId, "fake");
  assert.equal(launch?.cwd, process.cwd());
  assert.equal(ops.takeSignInLaunch(prepared.launchId), null, "a launch is taken once");
});
