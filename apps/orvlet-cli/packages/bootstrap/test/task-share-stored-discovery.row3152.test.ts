import assert from "node:assert/strict";
import test from "node:test";
import { createAppAttachmentOperations } from "../src/app/app-attachment-operations.ts";
import { ConversationV4GatewayAttachmentPreviewsMethods } from "../src/orvlet-protocol-v4/v4-gateway-leaf-attachment-previews.ts";
import { ConversationV4GatewayJournalReadsMethods } from "../src/orvlet-protocol-v4/v4-gateway-leaf-journal-reads.ts";
import { ConversationTopicPublisherRowTargetReadsMethods } from "../src/orvlet-protocol-v4/conversation-topic-publisher-leaf-row-target-reads.ts";
import type { AppConstructionAccessors } from "../src/app/app-construction-accessors.ts";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";

function fixture() {
  const original = "orvlet-artifact://draft-upload/tool-result-upload";
  const canonical = "orvlet-artifact://task/tool-result-persisted";
  const snapshot = { sessionId: "task", logEpoch: "epoch", revision: 2, seq: 2, meta: { title: "Task" }, rows: { window: [{
    kind: "userInput", origin: "realUser", rowId: 1, entityId: "message", turnId: "turn", createdAt: 1, createdAtSeq: 1,
    text: "public fixture", attachments: [{ ref: original, fileName: "fixture.png", mime: "image/png", bytes: 68 }],
  }] } } as unknown as ConversationSnapshot;
  let storedRef: string | undefined = canonical; let storedUrl = "/legacy/or-upload-ref"; let storedSession = "task"; let storedMessage = "message"; let reads = 0; let ranges = 0;
  const operations = createAppAttachmentOperations({
    sessionStore: () => ({ messageWithParts: async () => { reads++; return { parts: [{ id: "part", sessionID: storedSession, messageID: storedMessage, type: "file", url: storedUrl, mime: "image/png", metadata: { artifactUri: storedRef, sizeBytes: 68 } }] }; } }),
    sessionId: () => "task", artifactStore: () => ({ readPromptArtifactRange: async (input: { uri: string }) => { ranges++; assert.equal(input.uri, storedRef ?? storedUrl); return { bytes: new Uint8Array([1]), mediaType: "image/png", totalBytes: 1, binding: "stable" }; } }),
    fileSystemPort: () => ({ readBinaryFile() { throw new Error("No path authority"); }, stat() { throw new Error("No path stat"); } }), traceContext: () => undefined,
  } as unknown as AppConstructionAccessors);
  const publisher = {
    projection: { getSnapshot: () => snapshot }, logEpoch: "epoch", getSnapshot: () => snapshot,
    getMessageIdForRow: () => "message",
    getRowsRange(params: unknown) { return ConversationTopicPublisherRowTargetReadsMethods.prototype.getRowsRange.call(this as never, params as never); },
  };
  const host = { readSessionAttachment: async (_sessionId: string, input: Parameters<typeof operations.readPromptAttachment>[0]) => operations.readPromptAttachment(input), resolveSessionStoredAttachmentReferences: async (_sessionId: string, input: { messageId: string; attachmentIndices: number[] }) => {
    return (operations as unknown as { resolvePromptAttachmentStoredReferences(input: { messageId: string; attachmentIndices: readonly number[] }): Promise<unknown> }).resolvePromptAttachmentStoredReferences(input);
  } };
  const owner = { readyFlights: new Map([["task", Promise.resolve(publisher)]]),
    publishers: new Map([["task", publisher]]), disposed: false, host };
  const read = ConversationV4GatewayJournalReadsMethods.prototype.rowsRange.bind(owner as never);
  const readAttachment = ConversationV4GatewayAttachmentPreviewsMethods.prototype.conversationAttachmentRead.bind(owner as never);
  const request = { sessionId: "task", ref: canonical, target: { rowId: 1, entityId: "message" }, attachmentIndex: 0, readOnlyShare: true, offset: 0, limit: 512 * 1024 };
  return { read, readAttachment, request, snapshot, original, canonical, host, operations, publisher, owner,
    setStored: (ref?: string) => { storedRef = ref; }, setUrl: (url: string) => { storedUrl = url; },
    setIdentity: (session: string, message: string) => { storedSession = session; storedMessage = message; },
    reads: () => reads, ranges: () => ranges };
}

test("row3152 public live upload: share discovers exact persisted canonical FilePart without rewriting intent", async () => {
  const f = fixture();
  const page = await f.read({ sessionId: "task", limit: 1, sharePage: {} });
  assert.equal(page.sharePage?.attachments.length, 1, "persisted canonical attachment must be advertised even when live ref belongs to upload session");
  assert.equal(page.shareAttachmentTargets?.[0]?.ref, f.canonical);
  assert.deepEqual(page.shareAttachmentTargets?.[0]?.target, { rowId: 1, entityId: "message" });
  assert.equal(f.snapshot.rows.window[0]?.kind === "userInput" && f.snapshot.rows.window[0].attachments?.[0]?.ref, f.original);
  assert.equal(f.reads(), 1);
  assert.equal(f.ranges(), 1, "discovery inspects the served artifact length");
});


test("row3152: metadata URI wins over canonical URL and its exact advertised copy downloads", async () => {
  const f = fixture(); f.setUrl("orvlet-artifact://task/url-copy");
  const page = await f.read({ sessionId: "task", limit: 1, sharePage: {} });
  assert.equal(page.shareAttachmentTargets?.[0]?.ref, f.canonical);
  assert.equal((await f.readAttachment(f.request)).totalBytes, 1); assert.equal(f.ranges(), 3);
  f.setStored(undefined);
  const urlPage = await f.read({ sessionId: "task", limit: 1, sharePage: {} });
  assert.equal(urlPage.shareAttachmentTargets?.[0]?.ref, "orvlet-artifact://task/url-copy");
  await f.readAttachment({ ...f.request, ref: "orvlet-artifact://task/url-copy" }); assert.equal(f.ranges(), 6);
});

for (const kind of ["legacy", "foreign", "foreign-part-session", "foreign-part-message"] as const) test(`row3152: ${kind} has no readable stored sharing authority`, async () => {
  const f = fixture();
  if (kind === "legacy") f.setStored(undefined);
  if (kind === "foreign") f.setStored("orvlet-artifact://other/stored");
  if (kind === "foreign-part-session") f.setIdentity("other", "message");
  if (kind === "foreign-part-message") f.setIdentity("task", "other");
  const page = await f.read({ sessionId: "task", limit: 1, sharePage: {} });
  if (kind === "legacy") {
    assert.deepEqual(page.sharePage?.attachments, [{
      id: "r1-0", fileName: "fixture.png", mime: "image/png", bytes: 68, available: false,
    }], "a persisted legacy part with no readable original is honestly unavailable");
  } else {
    assert.deepEqual(page.sharePage?.attachments, []);
  }
  await assert.rejects(f.readAttachment(f.request)); assert.equal(f.ranges(), 0);
});

test("row3152: private row and wrong row/entity/index never reach metadata or bytes", async () => {
  const f = fixture();
  for (const request of [{ ...f.request, target: { rowId: 2, entityId: "message" } },
    { ...f.request, target: { rowId: 1, entityId: "other" } }, { ...f.request, attachmentIndex: 1 }]) await assert.rejects(f.readAttachment(request));
  f.snapshot.rows.window[0]!.privateShell = true;
  const page = await f.read({ sessionId: "task", limit: 1, sharePage: {} });
  assert.deepEqual(page.sharePage?.attachments, []); await assert.rejects(f.readAttachment(f.request));
  assert.equal(f.reads(), 0); assert.equal(f.ranges(), 0);
});

test("row3152: changed canonical ref after advertising or during byte admission denies old download", async () => {
  const f = fixture(); await f.read({ sessionId: "task", limit: 1, sharePage: {} });
  const advertisedRanges = f.ranges();
  f.setStored("orvlet-artifact://task/replaced");
  await assert.rejects(f.readAttachment(f.request)); assert.equal(f.ranges(), advertisedRanges + 1);
  f.setStored(f.canonical);
  const readBytes = f.host.readSessionAttachment;
  f.host.readSessionAttachment = async (sessionId, input) => { f.setStored("orvlet-artifact://task/replaced"); return readBytes(sessionId, input); };
  await assert.rejects(f.readAttachment(f.request), /changed/u); assert.equal(f.ranges(), advertisedRanges + 2);
});

for (const fence of ["revision", "seq", "epoch"] as const) test(`row3152: ${fence} changes during metadata discovery deny page and download`, async () => {
  for (const purpose of ["page", "download"] as const) {
    const f = fixture(); const discover = f.host.resolveSessionStoredAttachmentReferences;
    f.host.resolveSessionStoredAttachmentReferences = async (sessionId, input) => {
      const result = await discover(sessionId, input);
      if (fence === "epoch") { f.publisher.logEpoch = "new-epoch"; f.snapshot.logEpoch = "new-epoch"; }
      else f.snapshot[fence]++;
      return result;
    };
    await assert.rejects(purpose === "page" ? f.read({ sessionId: "task", limit: 1, sharePage: {} }) : f.readAttachment(f.request), /changed/u);
    assert.equal(f.ranges(), 1);
  }
});

for (const fence of ["revision", "seq", "epoch"] as const) test(`row3152: ${fence} changes during range read deny returned bytes`, async () => {
  const f = fixture(); const readBytes = f.host.readSessionAttachment;
  f.host.readSessionAttachment = async (sessionId, input) => {
    const result = await readBytes(sessionId, input);
    if (fence === "epoch") f.snapshot.logEpoch = "new-epoch"; else f.snapshot[fence]++;
    return result;
  };
  await assert.rejects(f.readAttachment(f.request), /changed/u); assert.equal(f.ranges(), 2);
});

for (const transition of ["removed", "replaced", "disposed"] as const) {
  const invalidate = (f: ReturnType<typeof fixture>) => {
    if (transition === "removed") f.owner.publishers.delete("task");
    else if (transition === "replaced") f.owner.publishers.set("task", { ...f.publisher });
    else f.owner.disposed = true;
  };
  test(`row3152: ${transition} owner during discovery rejects page and download with unchanged old snapshot`, async () => {
    for (const purpose of ["page", "download"] as const) {
      const f = fixture(); const before = JSON.stringify(f.snapshot);
      const discover = f.host.resolveSessionStoredAttachmentReferences;
      f.host.resolveSessionStoredAttachmentReferences = async (sessionId, input) => {
        const references = await discover(sessionId, input); invalidate(f); return references;
      };
      await assert.rejects(purpose === "page" ? f.read({ sessionId: "task", limit: 1, sharePage: {} }) : f.readAttachment(f.request), /changed|no longer active/u);
      assert.equal(JSON.stringify(f.snapshot), before);
      assert.equal(f.ranges(), 1);
    }
  });
  test(`row3152: ${transition} owner during range read discards bytes with unchanged old snapshot`, async () => {
    const f = fixture(); const before = JSON.stringify(f.snapshot);
    const readBytes = f.host.readSessionAttachment;
    f.host.readSessionAttachment = async (sessionId, input) => {
      const result = await readBytes(sessionId, input); invalidate(f); return result;
    };
    await assert.rejects(f.readAttachment(f.request), /changed|no longer active/u);
    assert.equal(JSON.stringify(f.snapshot), before);
    assert.equal(f.ranges(), 2);
  });
  test(`row3152: ${transition} owner before ready continuation refuses sharing before discovery`, async () => {
    for (const purpose of ["page", "download"] as const) {
      const f = fixture(); invalidate(f);
      await assert.rejects(purpose === "page" ? f.read({ sessionId: "task", limit: 1, sharePage: {} }) : f.readAttachment(f.request), /changed|no longer active/u);
      assert.equal(f.reads(), 0); assert.equal(f.ranges(), 0);
    }
  });
}
