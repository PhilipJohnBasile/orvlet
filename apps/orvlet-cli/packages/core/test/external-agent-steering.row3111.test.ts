import assert from "node:assert/strict";
import test from "node:test";
import { InMemorySessionEventStore, SessionEventType, type ExternalAgentPort, type SessionId } from "@orvlet/contracts";
import { externalAgentCapabilities } from "@orvlet/shared/ai-participants";
import { configureExternalAgentOptions } from "../src/runtime/methods/external-agent-options.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";

function setup() {
  const store = new InMemorySessionEventStore();
  const runtime = new AgentRuntime("row3111" as SessionId, { mcp: { enabled: false }, workingDirectory: "/synthetic/row3111" } as never, { eventStore: store, modelFactory: () => { throw new Error("No model authorized"); } }) as unknown as AgentRuntimeInternal;
  const sent: string[] = [];
  const events: Array<{ type: string; payload: any }> = [];
  runtime.subscribeEvents({ onSessionEvent: event => { events.push(event); } });
  const port = { agentId: "kiro", title: "Kiro", binding: () => ({ version: 1 as const, agentId: "kiro", title: "Kiro", useWorktree: false }), capabilities: () => externalAgentCapabilities("reported", { steer: true, taskPermissionModes: ["build", "yolo"] }), steerTurn: async (text: string) => { sent.push(text); return true; } } as ExternalAgentPort;
  runtime.externalAgent = port;
  const active = runtime.beginActiveTurn("turn-row3111" as never, runtime.rootTraceContext, "regular", true);
  return { runtime, active, port, sent, events, close: async () => { runtime.finishActiveTurn(active); runtime.externalAgent = undefined; runtime.beginShutdown(); } };
}

test("admitted Kiro guide is persisted and dispatched once through the runtime owner, ordinary queue waits", async () => {
  const f = setup();
  try {
    await f.runtime.steerTurn({ input: "later", delivery: "queue", inputPresentation: "user_steer" });
    const result = await f.runtime.steerTurn({ input: "new direction", delivery: "guide", inputPresentation: "user_steer", expectedTurnId: f.active.turnId });
    assert.equal(result.kind, "queued");
    assert.deepEqual(f.sent, ["new direction"]);
    assert.deepEqual(f.active.pendingInputs.map(input => input.input), ["later"]);
    assert.equal(f.events.filter(e => e.type === SessionEventType.TurnSteerDrained).length, 1);
  } finally { await f.close(); }
});

test("stale turn and restricted/attached inputs cannot reach Kiro text steering", async () => {
  const f = setup();
  try {
    assert.equal((await f.runtime.steerTurn({ input: "stale", delivery: "guide", expectedTurnId: "other" as never })).kind, "rejected");
    await f.runtime.steerTurn({ input: "restricted", delivery: "guide", toolDisallowlist: ["Bash"] });
    await f.runtime.steerTurn({ input: "image", delivery: "guide", attachments: [{}] as never });
    assert.deepEqual(f.sent, []);
    assert.equal(f.active.pendingInputs.length, 2);
  } finally { await f.close(); }
});

test("uncertain native steering fails visibly without a second prompt or automatic resend", async () => {
  const f = setup();
  try {
    let attempts = 0;
    f.port.steerTurn = async () => { attempts++; throw new Error("Wire acknowledgement lost"); };
    await assert.rejects(f.runtime.steerTurn({ input: "one guide", delivery: "guide", inputPresentation: "user_steer" }), /acknowledgement lost/u);
    assert.equal(attempts, 1);
    assert.equal(f.active.pendingInputs.length, 0);
    assert.equal(f.events.filter(e => e.type === SessionEventType.TurnSteerDrained).length, 1);
  } finally { await f.close(); }
});


test("explicit options discovery publishes Kiro task capabilities before the first prompt", async () => {
  const f = setup();
  try {
    f.runtime.finishActiveTurn(f.active);
    f.port.discoverSessionOptions = async () => ({ options: [], commands: [] });
    f.port.setSessionOption = async () => ({ options: [], commands: [] });
    await configureExternalAgentOptions.call(f.runtime, { agentId: "kiro" });
    const published = f.events.find(event => event.type === SessionEventType.AiChanged);
    assert.deepEqual(published?.payload.capabilities.approvals.taskModes, ["build", "yolo"]);
    assert.deepEqual(f.sent, []);
  } finally { await f.close(); }
});
