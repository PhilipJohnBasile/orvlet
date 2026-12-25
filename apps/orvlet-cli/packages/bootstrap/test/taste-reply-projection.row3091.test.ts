import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionEventType, type MessageWithParts, type SessionEvent } from "@orvlet/contracts";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { synthesizeEventsFromMessages } from "../src/orvlet-protocol-v4/transcript-hydration.ts";
import { externalTasteAttribution } from "../../core/src/runtime/methods/taste-reply-attribution.ts";

const receipt = (text: string) => ({ version: 1 as const, source: "workspace-instructions" as const, instructionHash: text === "Original" ? "a".repeat(64) : "b".repeat(64), preferences: [{ id: "user-style", text }] });
const records = [receipt("Original"), receipt("Edited"), externalTasteAttribution(), undefined];
function transcript(session = "task"): MessageWithParts[] {
  return records.flatMap((tasteAttribution, i) => [
    { info: { id: `${session}-u${i}`, sessionID: session, role: "user", time: { created: 1000 + i * 100 } }, parts: [{ id: `${session}-up${i}`, sessionID: session, messageID: `${session}-u${i}`, type: "text", text: `Prompt ${i}` }] },
    { info: { id: `${session}-a${i}`, sessionID: session, parentID: `${session}-u${i}`, role: "assistant", time: { created: 1001 + i * 100, completed: 1002 + i * 100 }, mode: "build", agent: "orvlet", path: { cwd: "/w", root: "/w" }, cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, finish: "stop" },
      parts: [{ id: `${session}-s${i}`, sessionID: session, messageID: `${session}-a${i}`, type: "step-start", ...(tasteAttribution ? { tasteAttribution } : {}) }, { id: `${session}-ap${i}`, sessionID: session, messageID: `${session}-a${i}`, type: "text", text: `Reply ${i}` }] },
  ]) as unknown as MessageWithParts[];
}
function replyFacts(projection: ProductProjection) { return projection.getSnapshot().rows.window.flatMap((row) => row.kind === "assistantText" ? [{ text: row.text, tasteAttribution: row.tasteAttribution }] : []); }

test("cold hydration preserves different immutable receipts in one task, external none and legacy unknown", () => {
  const projection = new ProductProjection("task", "epoch");
  for (const event of synthesizeEventsFromMessages(transcript(), { sessionId: "task", baseTimestampMs: 1000 })) projection.applyEvent(event);
  assert.deepEqual(replyFacts(projection), records.map((tasteAttribution, i) => ({ text: `Reply ${i}`, tasteAttribution })));
});

test("live projection attaches each receipt to its own message, never the previous reply", () => {
  const projection = new ProductProjection("task", "epoch");
  let sequence = 0;
  for (const [i, tasteAttribution] of records.entries()) {
    const events = [
      { type: SessionEventType.TurnStarted, payload: { turnNumber: i + 1, input: `Prompt ${i}`, messageId: `u${i}` } },
      { type: SessionEventType.ModelStreaming, payload: { kind: "text_start", delta: "", done: false, assistantMessageId: `a${i}`, tasteAttribution } },
      { type: SessionEventType.ModelStreaming, payload: { kind: "text_delta", delta: `Reply ${i}`, done: false, assistantMessageId: `a${i}` } },
      { type: SessionEventType.TurnComplete, payload: { response: `Reply ${i}`, tokenCount: 1, toolCallCount: 0, duration: 3, resultType: "success" } },
    ];
    for (const event of events) projection.applyEvent({ ...event, id: `e${++sequence}`, sessionId: "task", turnId: `t${i}`, traceId: "test", timestamp: new Date(1000 + sequence), sequenceNumber: sequence } as SessionEvent);
  }
  assert.deepEqual(replyFacts(projection), records.map((tasteAttribution, i) => ({ text: `Reply ${i}`, tasteAttribution })));
});

test("actual SQLite close/reopen retains receipts, and distinct workspace sessions cannot relabel one another", async () => {
  const directory = await mkdtemp(join(tmpdir(), "taste-reply-"));
  const dbPath = join(directory, "session.db");
  let store = new SqliteSessionStore({ dbPath });
  try {
    for (const session of ["task", "foreign"]) {
      await store.createSession({ id: session, projectID: session, slug: session, directory, workspaceKey: `remote:${session}`, title: session, version: "test" } as never);
      for (const message of transcript(session)) {
        await store.saveMessage(message.info);
        for (const part of message.parts) await store.savePart(part);
      }
    }
    store.close(); store = new SqliteSessionStore({ dbPath });
    const projection = new ProductProjection("task", "restart");
    for (const event of synthesizeEventsFromMessages(await store.messages({ sessionID: "task" as never }), { sessionId: "task", baseTimestampMs: 1000 })) projection.applyEvent(event);
    assert.deepEqual(replyFacts(projection), records.map((tasteAttribution, i) => ({ text: `Reply ${i}`, tasteAttribution })));
    assert.ok((await store.messages({ sessionID: "foreign" as never })).every((message) => String(message.info.sessionID) === "foreign"));
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
