import assert from "node:assert/strict";
import test from "node:test";
import { ConversationTopicPublisherRowTargetReadsMethods } from "../src/orvlet-protocol-v4/conversation-topic-publisher-leaf-row-target-reads.ts";
import { ConversationV4GatewayAttachmentPreviewsMethods } from "../src/orvlet-protocol-v4/v4-gateway-leaf-attachment-previews.ts";
import { createAppAttachmentOperations } from "../src/app/app-attachment-operations.ts";
import type { AppConstructionAccessors } from "../src/app/app-construction-accessors.ts";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";

function snapshot() {
  return { sessionId: "task", revision: 2, seq: 2, meta: { title: "Owner history" }, rows: { window: Array.from({ length: 105 }, (_, i) => ({
    kind: "userInput", origin: "realUser", rowId: i + 1, entityId: `m-${i + 1}`, turnId: `t-${i + 1}`, createdAt: 1, createdAtSeq: 1,
    text: i === 0 ? "a".repeat(17001) : `message ${i + 1}`,
    attachments: i === 0 ? Array.from({ length: 25 }, (_, a) => ({ ref: `orvlet-artifact://task/a-${a}`, fileName: `${a}.bin`, mime: "application/octet-stream", bytes: 9 * 1024 * 1024 })) : [],
  })) } } as unknown as ConversationSnapshot;
}

test("row3152: production conversation owner serves full history without returning whole rows", () => {
  const s = snapshot(); const owner = { projection: { getSnapshot: () => s }, logEpoch: "host-epoch" };
  const read = ConversationTopicPublisherRowTargetReadsMethods.prototype.getRowsRange.bind(owner as never);
  let cursor; const text = new Map<number, string>(); const attachments = new Set<string>();
  do {
    const result = read({ limit: 1, sharePage: { cursor } });
    assert.deepEqual(result.rows, []); assert.ok(result.sharePage); const page = result.sharePage;
    for (const row of page.items) if (row.kind !== "tool") text.set(row.id, (text.get(row.id) ?? "") + row.text);
    for (const a of page.attachments) attachments.add(a.id);
    for (const target of result.shareAttachmentTargets ?? []) { assert.equal(target.target.rowId, 1); assert.equal(target.target.entityId, "m-1"); assert.ok(target.ref.startsWith("orvlet-artifact://task/")); }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.equal(text.size, 105); assert.equal(text.get(1), "a".repeat(17001)); assert.equal(attachments.size, 25);
});

test("row3152: production authorized attachment route forwards bounded stored range and rejects stale/private/foreign targets", async () => {
  const s = snapshot(); let calls = 0; let change = false;
  const publisher = { getSnapshot: () => s, getMessageIdForRow: () => "m-1" };
  const owner = { readyFlights: new Map([["task", Promise.resolve(publisher)]]),
    publishers: new Map([["task", publisher]]), disposed: false, host: {
    readSessionAttachment: async (_session: string, input: unknown) => {
      calls++; assert.deepEqual(input, { ref: "orvlet-artifact://task/a-23", mime: "application/octet-stream", maxBytes: 512 * 1024,
        messageId: "m-1", attachmentIndex: 23, range: { offset: 512 * 1024, limit: 512 * 1024, binding: "stable" } });
      if (change) s.revision++;
      return { bytes: new Uint8Array(512 * 1024), mediaType: "application/octet-stream", totalBytes: 9 * 1024 * 1024, binding: "stable" };
    },
  } };
  const read = ConversationV4GatewayAttachmentPreviewsMethods.prototype.conversationAttachmentRead.bind(owner as never);
  const params = { sessionId: "task", ref: "orvlet-artifact://task/a-23", target: { rowId: 1, entityId: "m-1" }, attachmentIndex: 23, readOnlyShare: true,
    offset: 512 * 1024, limit: 512 * 1024, binding: "stable" };
  const result = await read(params); assert.equal(result.totalBytes, 9 * 1024 * 1024); assert.equal(result.nextOffset, 1024 * 1024);
  await assert.rejects(read({ ...params, target: { rowId: 1, entityId: "other" } })); assert.equal(calls, 1);
  await assert.rejects(read({ ...params, ref: "orvlet-artifact://foreign/a-23" })); assert.equal(calls, 1);
  s.rows.window[0]!.privateShell = true;
  await assert.rejects(read(params), /Private/u); assert.equal(calls, 1);
  s.rows.window[0]!.privateShell = false; change = true;
  await assert.rejects(read(params), /changed/u);
});

test("row3152: prompt attachment owner prefers the persisted stored copy and refuses an unreadable legacy original", async () => {
  let durable: string | undefined = "orvlet-artifact://task/stored"; let reads = 0;
  const ports = {
    sessionStore: () => ({ messageWithParts: async () => ({ parts: [{ id: "part-1", sessionID: "task", messageID: "m-1", type: "file", mime: "application/octet-stream", url: "/legacy/path", metadata: durable ? { artifactUri: durable } : {} }] }) }),
    sessionId: () => "task", artifactStore: () => ({ readPromptArtifactRange: async (input: unknown) => { reads++; assert.deepEqual(input, { uri: durable, offset: 0, limit: 512 * 1024 }); return { bytes: new Uint8Array(1), mediaType: "application/octet-stream", totalBytes: 1, binding: "stable" }; } }),
    fileSystemPort: () => ({ readBinaryFile: () => { throw new Error("Path authority must never be used"); } }), traceContext: () => undefined,
  } as unknown as AppConstructionAccessors;
  const operations = createAppAttachmentOperations(ports);
  const params = { ref: "orvlet-artifact://task/stored", mime: "application/octet-stream", maxBytes: 512 * 1024, messageId: "m-1", attachmentIndex: 0, range: { offset: 0, limit: 512 * 1024 } };
  assert.equal((await operations.readPromptAttachment(params)).bytes.length, 1); assert.equal(reads, 1);
  durable = undefined; await assert.rejects(operations.readPromptAttachment(params), /stored sharing copy/u); assert.equal(reads, 1);
  durable = "orvlet-artifact://foreign/stored"; await assert.rejects(operations.readPromptAttachment(params), /stored sharing copy/u); assert.equal(reads, 1);
});

test("production streamed deltas invalidate sharing text/redaction cursors without changing command revision", async () => {
  const { ProductProjection } = await import("../src/orvlet-protocol-v4/product-projection.js");
  const { SessionEventType } = await import("@orvlet/contracts");
  const projection = new ProductProjection("task", "epoch"); let sequenceNumber = 0;
  const apply = (type: string, payload: Record<string, unknown>) => projection.applyEvent({ id: `e${++sequenceNumber}`, sessionId: "task", turnId: "turn", type, timestamp: new Date(), traceId: "trace", sequenceNumber, payload } as import("@orvlet/contracts").SessionEvent);
  apply(SessionEventType.TurnStarted, { turnNumber: 1, input: "Query", messageId: "u" });
  const stream = (kind: string, delta: string) => apply(SessionEventType.ModelStreaming, { kind, delta, done: false, assistantMessageId: "assistant", partId: "part" });
  stream("text_start", ""); stream("text_delta", "x".repeat(7990) + " sk-" + "a".repeat(8));
  const owner = { projection, logEpoch: "epoch" };
  const read = ConversationTopicPublisherRowTargetReadsMethods.prototype.getRowsRange.bind(owner as never);
  const first = read({ limit: 1, sharePage: {} }).sharePage!;
  const second = read({ limit: 1, sharePage: { cursor: first.nextCursor! } }).sharePage!;
  assert.ok(second.nextCursor, "long assistant text needs a continuation");
  const before = projection.getSnapshot(); const revision = before.revision; const seq = before.seq;
  stream("text_delta", "a".repeat(20));
  assert.equal(projection.getSnapshot().revision, revision);
  assert.ok(projection.getSnapshot().seq > seq);
  assert.throws(() => read({ limit: 1, sharePage: { cursor: second.nextCursor! } }), /changed/u);
  let cursor; let text = "";
  do {
    const page = read({ limit: 1, sharePage: { cursor } }).sharePage!;
    for (const item of page.items) if (item.kind === "assistant") text += item.text;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.equal(text, "x".repeat(7990) + " [REDACTED]");
});
