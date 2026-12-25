import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AcpExternalAgent } from "../src/external-agent/acp-external-agent.ts";
import { agentCapabilitiesOf } from "../src/external-agent/acp-wire.ts";
import type { ExternalAgentPort } from "@orvlet/contracts";

const fixture = fileURLToPath(new URL("./fixtures/fake-kiro-acp.row3111.mjs", import.meta.url));
async function setup(t: test.TestContext, extensions: boolean | "absent" | "empty" = true) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-kiro-row3111-"));
  const log = join(dir, "wire.jsonl");
  const agent = new AcpExternalAgent({
    binding: { version: 1, agentId: "kiro", title: "Kiro", useWorktree: false },
    workspacePath: dir, directoryExists: async () => true, clientVersion: "test",
    resolveLaunch: async () => ({ command: process.execPath, args: [fixture], env: { PATH: process.env.PATH ?? "", HOME: dir, KIRO_TEST_LOG: log, KIRO_TEST_EXTENSIONS: String(extensions) }, installHint: "test" }),
  });
  t.after(async () => { await agent.close(); await rm(dir, { recursive: true, force: true }); });
  return { agent, dir, wire: async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)) };
}

test("Kiro extension negotiation validates data and never infers features from the agent name", () => {
  const caps = agentCapabilitiesOf({ protocolVersion: 1, agentInfo: { name: "kiro-cli" }, agentCapabilities: { _meta: { kiro: { extensionMethods: [null, 12, "_session/steer", "_kiro/session/compact"] } } } });
  assert.equal(caps.steer, true);
  assert.equal(caps.kiroCompact, true);
  assert.equal(caps.loadSession, false);
  assert.equal(caps.image, false);
  assert.equal(agentCapabilitiesOf({ agentInfo: { name: "kiro-cli" } }).steer, false);
});

test("configured Kiro without an extension namespace never receives generic compact", async t => {
  for (const shape of ["absent", "empty"] as const) {
    const { agent, wire } = await setup(t, shape);
    await agent.discoverSessionOptions();
    assert.equal((await agent.compactContext()).supported, false);
    assert.equal((await wire()).some(m => /compact/u.test(m.method ?? "")), false);
  }
});

test("Kiro advertises agent/model/reasoning controls; exact choices and compact route reach its native session", async t => {
  const { agent, wire } = await setup(t);
  const options = await agent.discoverSessionOptions();
  assert.deepEqual(options.options.map(o => o.id), ["mode", "model", "effortLevel", "autopilot"]);
  await agent.setSessionOption("mode", "reviewer");
  await agent.setSessionOption("effortLevel", "high");
  await agent.setSessionOption("model", "plain");
  assert.equal(agent.sessionOptions()?.options.some(o => o.id === "effortLevel"), false);
  await assert.rejects(agent.setSessionOption("model", "unavailable"));
  assert.equal((await agent.compactContext()).supported, true);
  const calls = await wire();
  assert.equal(calls.filter(m => m.method === "_kiro/session/compact").length, 1);
  assert.equal(calls.some(m => m.method === "session/compact"), false);
  assert.equal(calls.some(m => m.method === "session/prompt"), false);
});

test("Kiro text steering joins one running prompt; idle steering and unadvertised extensions fail closed", async t => {
  const { agent, dir, wire } = await setup(t);
  await agent.discoverSessionOptions();
  const port: ExternalAgentPort = agent;
  assert.equal(await port.steerTurn?.("idle"), false);
  let ready!: () => void;
  const started = new Promise<void>(r => { ready = r; });
  const run = agent.runTurn({ prompt: [{ type: "text", text: "wait" }], cwd: dir, signal: new AbortController().signal, handlers: { onNotice() {}, onUpdate(u) { if (u.type === "text") ready(); }, requestPermission: async () => "reject" } });
  await started;
  assert.equal(agent.capabilities().turn.steer, true);
  assert.equal(await port.steerTurn?.("change direction"), true);
  assert.equal((await run).stopReason, "end_turn");
  assert.equal(await port.steerTurn?.("late"), false);
  const calls = await wire();
  assert.equal(calls.filter(m => m.method === "session/prompt").length, 1);
  assert.equal(calls.filter(m => m.method === "_session/steer").length, 1);
  assert.equal(calls.some(m => m.method === "session/cancel"), false);
  const missing = await setup(t, false);
  await missing.agent.discoverSessionOptions();
  assert.equal(missing.agent.capabilities().turn.steer, false);
  assert.equal((await missing.agent.compactContext()).supported, false);
  assert.equal((await missing.wire()).some(m => /compact|steer/u.test(m.method ?? "")), false);
});


test("Kiro opt-in Supervised/Full access sets only advertised Autopilot values before a prompt", async t => {
  const { agent, dir, wire } = await setup(t);
  agent.followsPermissionMode = async () => true;
  const run = (mode: string) => agent.runTurn({ mode, prompt: [{ type: "text", text: "finish" }], cwd: dir, signal: new AbortController().signal, handlers: { onNotice() {}, onUpdate() {}, requestPermission: async () => "reject" } });
  await run("build");
  await run("yolo");
  await assert.rejects(run("edit"), /Supervised or Full access/u);
  const calls = await wire();
  assert.deepEqual(calls.filter(m => m.method === "session/set_config_option" && m.params.configId === "autopilot").map(m => m.params.value), ["off", "on"]);
  assert.equal(calls.filter(m => m.method === "session/prompt").length, 2);
  assert.deepEqual(agent.binding().selectedOptions, undefined, "transient permission mapping does not become a saved user option");
});


test("removing all config options clears stale reasoning rather than retaining an old menu", async () => {
  const { AcpSessionState } = await import("../src/external-agent/acp-session-state.ts");
  const state = new AcpSessionState("Kiro");
  state.replaceFromSessionResult({ configOptions: [{ id: "effortLevel", currentValue: "high", category: "thought_level", options: [{ value: "high" }] }] });
  assert.equal(state.snapshot().options.length, 1);
  state.onUpdate({ sessionUpdate: "config_option_update", configOptions: [] });
  assert.deepEqual(state.snapshot().options, []);
});
