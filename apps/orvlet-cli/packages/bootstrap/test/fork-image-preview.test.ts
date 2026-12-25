import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { synthesizeEventsFromMessages } from "../src/orvlet-protocol-v4/transcript-hydration.ts";
import { ConversationV4GatewayBinaryCacheMethods } from "../src/orvlet-protocol-v4/v4-gateway-leaf-binary-cache.ts";

const sessionId = "child";
const image = "orvlet-artifact://parent/tool-result-image";
const unrelated = "orvlet-artifact://parent/tool-result-other";
const original = "/workspace/pick.png";
const pick = { ref: original, fileName: "pick.png", mime: "image/png", bytes: 3 };

function fixture() {
  const intent = {
    sourceCommandId: "send", queueItemId: "queued", clientId: "desktop", kind: "sendText",
    text: "Show this", attachments: [{ ...pick }], order: { admissionSeq: 1 }, admittedAt: 1,
    delivery: { requested: "auto", admitted: "startNow" }, steer: { state: "notRequested" },
    dispatch: { state: "drained" },
  };
  const origin = { sessionId: "parent", messageId: "source-user" };
  const file = {
    id: "file", type: "file", sessionID: sessionId, messageID: "user", url: image, mime: pick.mime,
    filename: pick.fileName, source: { type: "file", path: original, text: { value: original, start: 0, end: original.length } },
    metadata: { originalUrl: original, storageKind: "artifact", artifactUri: image, recoverability: "provider_ready" },
  };
  const user = {
    info: {
      id: "user", role: "user", sessionID: sessionId, time: { created: 1 }, agent: "agent",
      semantics: { origin: "real_user", kind: "user_prompt", uiVisibility: "visible", providerVisibility: "visible", transcriptVisibility: "visible" },
      metadata: { forkOrigin: origin, conversationInputIntent: intent },
    },
    parts: [{ id: "prompt", sessionID: sessionId, messageID: "user", type: "text", text: intent.text }, file],
  };
  const answer = {
    info: { id: "answer", sessionID: sessionId, role: "assistant", parentID: "user", time: { created: 2, completed: 3 } },
    parts: [{ id: "reply", sessionID: sessionId, messageID: "answer", type: "text", text: `![pick](${image}) ![other](${unrelated})` }],
  };
  const notice = {
    info: {
      id: "notice", sessionID: sessionId, role: "assistant", time: { created: 4, completed: 4 },
      semantics: { origin: "system", kind: "timeline_event", uiVisibility: "visible", providerVisibility: "hidden", transcriptVisibility: "visible" },
      metadata: { forkOrigin: { parentSessionId: "parent", targetMessageId: "source-answer" } },
    },
    parts: [{ id: "marker", sessionID: sessionId, messageID: "notice", type: "timeline", timelineType: "session_fork",
      parentSessionId: "parent", targetMessageId: "source-answer", status: "completed", display: "separator" }],
  };
  const messages = [user, answer, notice] as unknown as MessageWithParts[];
  const reads: string[] = [];
  function reopen() {
    const projection = new ProductProjection(sessionId, "cold");
    for (const event of synthesizeEventsFromMessages(messages, { sessionId })) projection.applyEvent(event);
    const rows = projection.getSnapshot().rows.window;
    const row = rows.find((candidate) => candidate.kind === "userInput");
    assert.ok(row?.kind === "userInput");
    assert.ok(rows.some((candidate) => candidate.kind === "assistantText" && candidate.text.includes(unrelated)));
    const gateway: ConversationV4GatewayBinaryCacheMethods = Object.assign(
      Object.create(ConversationV4GatewayBinaryCacheMethods.prototype),
      {
        readyFlights: new Map([[sessionId, Promise.resolve(projection)]]),
        now: () => 1, binaryReadCache: new Map(), binaryReadCacheBytes: 0,
        host: { async readSessionAttachment(id: string, input: { ref: string }) {
          assert.equal(id, sessionId);
          reads.push(input.ref);
          return { bytes: Uint8Array.of(1, 2, 3), mediaType: pick.mime };
        } },
      },
    );
    const read = (ref: string) => gateway.attachmentRead({ sessionId, ref, offset: 0, limit: 16 });
    return { attachment: row.attachments?.[0], read };
  }
  return { reopen, reads, intent, origin, file, user, notice, messages };
}

test("cold fork reads only the retained image through the copied user row", async () => {
  const f = fixture();
  const { attachment, read } = f.reopen();
  assert.deepEqual(f.intent.attachments, [pick]);
  assert.deepEqual(attachment, { ...pick, previewRef: image });
  assert.equal((await read(image)).dataBase64, "AQID");
  await assert.rejects(read(unrelated), /previewRefNotAuthorized/u);
  await assert.rejects(read(original), /previewRefNotAuthorized/u);
  assert.deepEqual(f.reads, [image]);
});

test("Markdown and retention alone cannot grant a fork access to an image", async () => {
  for (const mismatch of ["notice", "order", "marker", "origin", "owner", "message", "path", "index", "uri", "parent"]) {
    const f = fixture();
    if (mismatch === "notice") f.messages.pop();
    if (mismatch === "order") f.messages.unshift(f.messages.pop()!);
    if (mismatch === "marker") f.notice.parts[0]!.parentSessionId = "another";
    if (mismatch === "origin") f.origin.sessionId = "other";
    if (mismatch === "owner") f.file.sessionID = "other";
    if (mismatch === "message") f.file.messageID = "other";
    if (mismatch === "path") f.file.metadata.originalUrl = "/workspace/other.png";
    if (mismatch === "index") {
      f.intent.attachments.unshift({ ...pick, ref: "/workspace/other.png" });
      f.user.parts.push({ ...f.file, id: "other", source: { ...f.file.source, path: "/workspace/other.png" } });
    }
    if (mismatch === "uri") f.file.metadata.artifactUri = unrelated;
    if (mismatch === "parent") f.file.url = f.file.metadata.artifactUri = "orvlet-artifact://other/image";
    const { attachment, read } = f.reopen();
    assert.equal(attachment?.previewRef, undefined, mismatch);
    await assert.rejects(read(image), /previewRefNotAuthorized/u);
    assert.deepEqual(f.reads, [], mismatch);
  }
});
