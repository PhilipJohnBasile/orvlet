import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type MessageWithParts, type SessionEvent, type SessionEntryInfo } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { synthesizeEventsFromMessages } from "../src/orvlet-protocol-v4/transcript-hydration.ts";
import { coldTurnBriefEvents } from "../src/orvlet-protocol-v4/turn-briefs.ts";
import { turnBriefSchema, TURN_BRIEF_ENTRY } from "@orvlet/shared/turn-briefs";

const messages = [
  { info: { id: "u", sessionID: "s", role: "user", time: { created: 1 } }, parts: [{ id: "up", sessionID: "s", messageID: "u", type: "text", text: "Fix it" }] },
  { info: { id: "a", sessionID: "s", role: "assistant", parentID: "u", time: { created: 2, completed: 3 }, mode: "build", agent: "orvlet", path: { cwd: "/w", root: "/w" }, cost: 0, tokens: { input: 10, output: 4, reasoning: 0, cache: { read: 0, write: 0 } }, finish: "stop" }, parts: [{ id: "ap", sessionID: "s", messageID: "a", type: "text", text: "Final answer stays unchanged." }] },
] as unknown as MessageWithParts[];
const brief = turnBriefSchema.parse({ version: 1, attemptId: "attempt", startMessageId: "u", endMessageId: "a", turnId: "t", branchGeneration: 0, status: "ready", providerId: "local", modelId: "m", modelSource: "recorded", startedAt: 5, updatedAt: 6, text: "Fixed the error.", inputTruncated: false });
function entry(value = brief): SessionEntryInfo { return { id: "brief", sessionID: "s", type: TURN_BRIEF_ENTRY, touchSession: false, time: { created: 5, updated: 6 }, data: value } as SessionEntryInfo; }
function change(payload: unknown): SessionEvent { return { id: "e", sessionId: "s", type: SessionEventType.TurnBriefChanged, payload, timestamp: new Date(), traceId: "trace", sequenceNumber: 100 } as SessionEvent; }
function projection() {
  const value = new ProductProjection("s", "epoch");
  for (const event of synthesizeEventsFromMessages(messages, { sessionId: "s" })) value.applyEvent(event);
  return value;
}

test("live brief updates only the finished header; cold restoration preserves it without another turn", () => {
  const p = projection();
  const before = structuredClone(p.getSnapshot());
  const deltas = p.applyEvent(change({ brief }));
  assert.equal(deltas.filter((delta) => delta.op === "row.upserted").length, 1);
  assert.ok(deltas.every((delta) => delta.op === "row.upserted" || (delta.op === "state.updated" && Object.keys(delta.patch).every((key) => key === "revision"))));
  const after = p.getSnapshot();
  assert.deepEqual(after.control, before.control);
  assert.equal(after.rows.window.length, before.rows.window.length);
  assert.equal(after.rows.window.find((row) => row.kind === "turnHeader")?.brief?.text, brief.text);
  assert.deepEqual(after.rows.window.filter((row) => row.kind === "assistantText"), before.rows.window.filter((row) => row.kind === "assistantText"));
  const cold = projection();
  for (const event of coldTurnBriefEvents("s", messages, [entry()], [])) cold.applyEvent(event);
  assert.equal(cold.getSnapshot().rows.window.find((row) => row.kind === "turnHeader")?.brief?.text, brief.text);
});

test("removed anchors and abandoned pending attempts are handled without model calls; live pending remains live", () => {
  assert.equal(coldTurnBriefEvents("s", messages.slice(0, 1), [entry()], []).length, 0);
  const pending = { ...brief, status: "pending" as const, text: undefined };
  const events = coldTurnBriefEvents("s", messages, [entry(pending)], []);
  assert.equal((events[0]!.payload as { brief: { status: string } }).brief.status, "interrupted");
  assert.equal(coldTurnBriefEvents("s", messages, [entry(pending)], [change({ brief: pending })], [pending.attemptId]).length, 0);
});

test("newest attempt wins even when an older owner's completion arrives later; preferences do not overwrite activity", () => {
  const p = projection();
  p.applyEvent(change({ brief: { ...brief, attemptId: "new", startedAt: 20, updatedAt: 21, text: "New recap." } }));
  p.applyEvent(change({ brief: { ...brief, updatedAt: 99 } }));
  assert.equal(p.getSnapshot().rows.window.find((row) => row.kind === "turnHeader")?.brief?.text, "New recap.");
  p.seedConfig({ turnBriefs: { enabled: false } });
  p.applyEvent(change({ preferences: { enabled: true } }));
  p.seedConfig({ turnBriefs: { enabled: false } });
  assert.equal(p.getSnapshot().config.turnBriefs?.enabled, true);
});


test("a durable terminal result supersedes an older live pending event after publication interruption", () => {
  const pending = { ...brief, status: "pending" as const, updatedAt: 5, text: undefined };
  const events = coldTurnBriefEvents("s", messages, [entry()], [change({ brief: pending })]);
  assert.equal(events.length, 1);
  assert.equal((events[0]!.payload as { brief: { status: string } }).brief.status, "ready");
});


test("restored pending events without a live owner become interrupted even when the event journal retained them", () => {
  const pending = { ...brief, status: "pending" as const, text: undefined };
  const events = coldTurnBriefEvents("s", messages, [entry(pending)], [change({ brief: pending })]);
  assert.equal((events[0]!.payload as { brief: { status: string } }).brief.status, "interrupted");
});
