import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type MessageWithParts, type SessionEvent } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { synthesizeEventsFromMessages } from "../src/orvlet-protocol-v4/transcript-hydration.ts";

function messages(created?: number): MessageWithParts[] {
  return [
    { info: { id: "u", sessionID: "s", role: "user", time: { created } }, parts: [{ id: "up", sessionID: "s", messageID: "u", type: "text", text: "Prompt" }] },
    { info: { id: "a", sessionID: "s", role: "assistant", parentID: "u", time: { created: created ? created + 1000 : undefined }, mode: "build", agent: "orvlet", path: { cwd: "/w", root: "/w" }, cost: 0, tokens: { input: 10, output: 4, reasoning: 0, cache: { read: 0, write: 0 } }, finish: "stop" }, parts: [{ id: "ap", sessionID: "s", messageID: "a", type: "text", text: "Reply" }] },
  ] as unknown as MessageWithParts[];
}
test("hydration preserves actual message instants but never inferred creation/completion clocks", () => {
  for (const created of [1720000000000, undefined]) {
    const p = new ProductProjection("s", "epoch");
    const events = synthesizeEventsFromMessages(messages(created), { sessionId: "s", baseTimestampMs: 1700000000000 });
    for (const event of events) p.applyEvent(event);
    const rows = p.getSnapshot().rows.window;
    assert.equal(rows.find((r) => r.kind === "userInput")?.recordedAt, created);
    assert.equal(rows.find((r) => r.kind === "assistantText")?.recordedAt, created ? created + 1000 : undefined);
    const header = rows.find((r) => r.kind === "turnHeader")!;
    assert.equal(header.recordedEndedAt, undefined);
    assert.ok(header.endedAt! > 0, "legacy duration/ordering clock is retained independently");
    assert.deepEqual(JSON.parse(JSON.stringify(p.getSnapshot())).rows.window.map((r: { recordedAt?: number }) => r.recordedAt), rows.map((r) => r.recordedAt));
  }
});
test("live persisted events project exact creation and terminal instants", () => {
  const p = new ProductProjection("s", "epoch");
  const events = [
    { type: SessionEventType.TurnStarted, payload: { turnNumber: 1, input: "Prompt", messageId: "u" } },
    { type: SessionEventType.ModelStreaming, payload: { kind: "text_start", delta: "", done: false, assistantMessageId: "a", partId: "ap" } },
    { type: SessionEventType.ModelStreaming, payload: { kind: "text_delta", delta: "Reply", done: false, assistantMessageId: "a", partId: "ap" } },
    { type: SessionEventType.TurnComplete, payload: { response: "Reply", tokenCount: 1, toolCallCount: 0, duration: 3000, resultType: "success" } },
  ];
  events.forEach((e, i) => p.applyEvent({ ...e, id: `e${i}`, sessionId: "s", turnId: "t", traceId: "live", timestamp: new Date(1720000000000 + i * 1000), sequenceNumber: i + 1 } as SessionEvent));
  const rows = p.getSnapshot().rows.window;
  assert.equal(rows.find((r) => r.kind === "userInput")?.recordedAt, 1720000000000);
  assert.equal(rows.find((r) => r.kind === "assistantText")?.recordedAt, 1720000001000);
  assert.equal(rows.find((r) => r.kind === "turnHeader")?.recordedEndedAt, 1720000003000);
});
