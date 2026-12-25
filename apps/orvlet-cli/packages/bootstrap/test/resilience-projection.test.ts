// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/resilience-projection.test.ts
// Projection of the interrupted-turn state (specs/interrupted-turns.md), the advisor model
// (specs/advisor-model.md) and reasoning summaries (specs/transcript-views.md), live and hydrated.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type MessageWithParts, type SessionEvent } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { synthesizeEventsFromMessages } from "../src/orvlet-protocol-v4/transcript-hydration.ts";

const SESSION = "sess_resilience";
let sequence = 0;

function event(type: SessionEventType, payload: Record<string, unknown>, turnId = "turn_1"): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: SESSION,
    turnId,
    type,
    timestamp: new Date(1_790_000_000_000 + sequence * 1_000),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

const INTERRUPTION = {
  anchorMessageId: "msg_user_1",
  reason: "ended" as const,
  interruptedAt: 1_790_000_000_000,
  unknownToolCalls: [{ toolCallId: "c1", toolName: "Bash", title: "npm install" }],
  pendingModelStep: false,
};

test("the interruption is set by its event, cleared by Resume/Discard and by any new turn", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  assert.equal(projection.getSnapshot().interruption, null);
  const set = projection.applyEvent(event(SessionEventType.TurnInterruptionChanged, { interruption: INTERRUPTION }));
  assert.deepEqual(projection.getSnapshot().interruption, INTERRUPTION);
  assert.ok(set.some((delta) => delta.op === "state.updated" && "interruption" in delta.patch));
  projection.applyEvent(event(SessionEventType.TurnInterruptionChanged, { interruption: null }));
  assert.equal(projection.getSnapshot().interruption, null);
  // Clearing twice sends nothing.
  assert.deepEqual(projection.applyEvent(event(SessionEventType.TurnInterruptionChanged, { interruption: null })), []);

  projection.seedInterruption(INTERRUPTION);
  assert.deepEqual(projection.getSnapshot().interruption, INTERRUPTION);
  const deltas = projection.applyEvent(
    event(SessionEventType.TurnStarted, { turnNumber: 2, input: "next", messageId: "msg_user_2" }, "turn_2"),
  );
  assert.equal(projection.getSnapshot().interruption, null);
  assert.ok(deltas.some((delta) => delta.op === "state.updated" && delta.patch.interruption === null));
});

test("a live interruption event carries the terminal receipt into the snapshot (specs/interrupted-terminal-scrollback-v153-row-1230.md)", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  const terminals = { capturedAt: 7, tabs: [{ terminalId: "t1", label: "Dev server", outputTail: "ready on :3000", truncated: false }] };
  projection.applyEvent(event(SessionEventType.TurnInterruptionChanged, { interruption: { ...INTERRUPTION, terminals } }));
  assert.deepEqual(projection.getSnapshot().interruption?.terminals, terminals);
  // An empty receipt is not shown.
  projection.applyEvent(event(SessionEventType.TurnInterruptionChanged, { interruption: { ...INTERRUPTION, terminals: { capturedAt: 8, tabs: [] } } }));
  assert.equal(projection.getSnapshot().interruption?.terminals, undefined);
});

test("the advisor model appears in config from the seed and follows its event", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.seedConfig({ advisorModel: { providerId: "cloud", modelId: "big" } });
  assert.deepEqual(projection.getSnapshot().config.advisorModel, { providerId: "cloud", modelId: "big" });
  projection.applyEvent(event(SessionEventType.AdvisorModelChanged, { modelSelection: null }));
  assert.equal(projection.getSnapshot().config.advisorModel, undefined);
  // A later seed does not undo what an event decided.
  projection.seedConfig({ advisorModel: { providerId: "cloud", modelId: "big" } });
  assert.equal(projection.getSnapshot().config.advisorModel, undefined);
  projection.applyEvent(event(SessionEventType.AdvisorModelChanged, { modelSelection: { providerId: "local", modelId: "m" } }));
  assert.deepEqual(projection.getSnapshot().config.advisorModel, { providerId: "local", modelId: "m" });
});

test("a reasoning block the provider marked as a summary is a summary row, live and after hydration", () => {
  const live = new ProductProjection(SESSION, "epoch");
  live.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "q", messageId: "msg_user_1" }));
  live.applyEvent(event(SessionEventType.ModelStreaming, { kind: "reasoning_start", delta: "", done: false, assistantMessageId: "a1", partId: "p1", reasoningFormat: "summary" }));
  live.applyEvent(event(SessionEventType.ModelStreaming, { kind: "reasoning_delta", delta: "Plan: read files.", done: false, partId: "p1" }));
  const liveRow = live.getSnapshot().rows.window.find((row) => row.kind === "reasoning");
  assert.equal(liveRow?.kind === "reasoning" ? liveRow.format : undefined, "summary");

  const messages = [
    {
      info: { id: "msg_user_1", sessionID: SESSION, role: "user", time: { created: 1 } },
      parts: [{ id: "u1p", sessionID: SESSION, messageID: "msg_user_1", type: "text", text: "q" }],
    },
    {
      info: {
        id: "a1",
        sessionID: SESSION,
        role: "assistant",
        time: { created: 2, completed: 3 },
        parentID: "msg_user_1",
        mode: "build",
        agent: "orvlet",
        path: { cwd: "/w", root: "/w" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "stop",
      },
      parts: [
        { id: "r1", sessionID: SESSION, messageID: "a1", type: "reasoning", text: "Plan: read files.", time: { start: 2, end: 3 }, metadata: { openai: { itemId: "rs_1" } } },
        { id: "r2", sessionID: SESSION, messageID: "a1", type: "reasoning", text: "Full thought.", time: { start: 2, end: 3 }, metadata: { anthropic: { signature: "x" } } },
        { id: "t1", sessionID: SESSION, messageID: "a1", type: "text", text: "Done." },
      ],
    },
  ] as unknown as MessageWithParts[];
  const cold = new ProductProjection(SESSION, "epoch");
  for (const synthesized of synthesizeEventsFromMessages(messages, { sessionId: SESSION })) {
    cold.applyEvent(synthesized);
  }
  const reasoningRows = cold.getSnapshot().rows.window.filter((row) => row.kind === "reasoning");
  assert.deepEqual(
    reasoningRows.map((row) => (row.kind === "reasoning" ? row.format ?? "full" : "")),
    ["summary", "full"],
  );
});
