import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { IOrvletAgentService } from "@orvlet/services";
import { V4_WIRE_PROTOCOL_VERSION } from "@orvlet/shared/orvlet-protocol-v4";
import { TASK_SHARE_MAX_ATTACHMENT_BYTES } from "@orvlet/shared/taskShare";
import { createAgentConversationTransport } from "../src/v4/agentConversationTransport.js";

test("row 3152: sharing reads use the generic row-authorized route and reject oversized totals", async () => {
  assert.ok(testDom.window);
  const calls: unknown[] = [];
  let totalBytes = 3;
  const service = {
    async helloConversationV4() {
      return { kind: "hello", protocolVersion: V4_WIRE_PROTOCOL_VERSION, connectionId: "share-test",
        clientMode: "desktop-continuous", deliveryProfile: "continuous", serverTime: 1,
        capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" }, auth: {} };
    },
    async initializeConversationV4() {},
    async attachmentReadV4() { throw new Error("Media preview route must not be used for sharing"); },
    async conversationAttachmentReadV4(params: unknown) {
      calls.push(params);
      return { dataBase64: btoa("zip"), mediaType: "application/zip", totalBytes, nextOffset: null };
    },
  } as unknown as IOrvletAgentService;
  const transport = createAgentConversationTransport(service, {
    workspacePath: "/same/path", workspaceIdentity: "remote:ssh:box:22:user:/same/path",
  });
  const params = { sessionId: "task", ref: "orvlet-artifact://task/attachment", target: { rowId: 1, entityId: "message" },
    attachmentIndex: 0, readOnlyShare: true };
  const answer = await transport.attachmentRead(params);
  assert.ok("bytes" in answer);
  if (!("bytes" in answer)) throw new Error("Expected attachment bytes");
  assert.equal(new TextDecoder().decode(answer.bytes), "zip");
  assert.deepEqual(calls[0], { workspacePath: "/same/path", workspaceIdentity: "remote:ssh:box:22:user:/same/path",
    sessionId: "task", ref: params.ref, target: params.target, attachmentIndex: 0, offset: 0, limit: 512 * 1024 });
  totalBytes = TASK_SHARE_MAX_ATTACHMENT_BYTES + 1;
  await assert.rejects(transport.attachmentRead(params), /too large/u);
  await assert.rejects(transport.attachmentRead({ ...params, target: undefined }), /authorized sharing target/u);
});

test("row3152: stateless pages and bound ranges preserve remote identity and use the authorized generic route", async () => {
  const calls: unknown[] = [];
  const service = {
    async helloConversationV4() { return { kind: "hello", protocolVersion: V4_WIRE_PROTOCOL_VERSION, connectionId: "share-range-test", clientMode: "desktop-continuous", deliveryProfile: "continuous", serverTime: 1, capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" }, auth: {} }; },
    async initializeConversationV4() {},
    async conversationRowsRangeV4(params: unknown) { calls.push(params); return { rows: [], atSeq: 1, atRevision: 1, atLogEpoch: "epoch", hasMore: false }; },
    async attachmentReadV4() { throw new Error("Preview route must not receive sharing ranges"); },
    async conversationAttachmentReadV4(params: unknown) { calls.push(params); return { dataBase64: btoa("abc"), mediaType: "application/zip", totalBytes: 9 * 1024 * 1024, binding: "same-artifact", nextOffset: 524291 }; },
  } as unknown as IOrvletAgentService;
  const workspace = { workspacePath: "/same/path", workspaceIdentity: "remote:ssh:box:22:user:/same/path" };
  const transport = createAgentConversationTransport(service, workspace);
  const cursor = { epoch: "epoch", revision: 1, seq: 1, upperRowId: 100, rowId: 1, textOffset: 8000, attachmentOffset: 20 };
  await transport.rowsRange({ sessionId: "task", limit: 1, sharePage: { cursor } });
  assert.deepEqual(calls[0], { ...workspace, sessionId: "task", limit: 1, sharePage: { cursor } });
  const answer = await transport.attachmentReadRange({ sessionId: "task", ref: "orvlet-artifact://task/a", target: { rowId: 1, entityId: "message" }, attachmentIndex: 23, offset: 524288, limit: 524288, readOnlyShare: true, binding: "same-artifact" });
  assert.equal(answer.binding, "same-artifact"); assert.equal(answer.totalBytes, 9 * 1024 * 1024);
  assert.deepEqual(calls[1], { ...workspace, sessionId: "task", ref: "orvlet-artifact://task/a", target: { rowId: 1, entityId: "message" }, attachmentIndex: 23, offset: 524288, limit: 524288, readOnlyShare: true, binding: "same-artifact" });
  await assert.rejects(transport.attachmentReadRange({ sessionId: "task", ref: "/arbitrary", readOnlyShare: true, offset: 0, limit: 1 }), /authorized sharing target/u);
});
