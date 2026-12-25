import assert from "node:assert/strict";
import test from "node:test";
import { commandPayloadSchemas } from "@orvlet/shared/orvlet-protocol-v4";
import { OpenCodeTaskEvents } from "../../adapters/src/external-agent/opencode-task-events.ts";
import { createProtocolOpenCodeTaskTransport } from "../src/orvlet-protocol/opencode-task-transport.ts";
import { requestProtocolClient } from "../src/orvlet-protocol/server-client-request.ts";

function reversePeer() {
  let id = 0; let disconnected: Error | undefined;
  const pendingClientRequests = new Map<string, any>();
  const owner = {
    pendingClientRequests, disconnectError: () => disconnected, nextRequestId: () => ++id,
    sink: () => (_message: unknown) => {},
    cleanupClientRequest(p: any) { clearTimeout(p.timeout); clearTimeout(p.reannounceTimer); if (p.abortHandler) p.signal?.removeEventListener("abort", p.abortHandler); for (const key of p.requestKeys) pendingClientRequests.delete(key); },
  };
  const transport = createProtocolOpenCodeTaskTransport({ requestClient: (...args: any[]) => (requestProtocolClient as any)(owner, ...args) } as any, { workspaceKey: "/synthetic", workspacePath: "/synthetic" }, "sess_synthetic");
  return { transport, pendingClientRequests, disconnect() { disconnected = new Error("synthetic stdio disconnected"); for (const p of new Set(pendingClientRequests.values())) p.reject(disconnected); } };
}
test("fresh tasks expose validated discovery and selection commands", () => {
  assert.ok(Object.hasOwn(commandPayloadSchemas, "discoverExternalAgentOptions"));
  assert.ok(Object.hasOwn(commandPayloadSchemas, "setExternalAgentOption"));
});
test("production reverse transport can wait beyond 190 seconds and receive a result", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const peer = reversePeer(); let settled = false;
  const waiting = peer.transport.request({ op: "next", token: "synthetic" }).finally(() => { settled = true; });
  const rejection = waiting.catch(() => undefined);
  t.mock.timers.tick(190_001); await Promise.resolve(); await Promise.resolve();
  assert.equal(settled, false);
  const p = [...peer.pendingClientRequests.values()][0]; p.resolve(p.resultSchema.parse({ event: { type: "late-result" } }));
  assert.deepEqual(await waiting, { event: { type: "late-result" } }); await rejection;
  assert.equal(peer.pendingClientRequests.size, 0);
});
test("v1 interleaved declared reasoning and answer deltas keep their lanes without duplication", async () => {
  const updates: any[] = []; const notices: string[] = [];
  const events = new OpenCodeTaskEvents({ url: "http://127.0.0.1:1", line: "1", sessionID: "ses_1", workspaceKey: "/synthetic", directory: "/synthetic" }, "msg_prompt", { onUpdate: u => { updates.push(u); }, onNotice: n => { notices.push(n); }, requestPermission: async () => "reject" }, async () => {}, async () => {}, async () => {});
  const signal = new AbortController().signal;
  const send = (type: string, properties: unknown) => events.accept({ type, properties }, signal);
  await send("message.updated", { info: { id: "msg_answer", sessionID: "ses_1", role: "assistant", parentID: "msg_prompt" } });
  const part = (id: string, type: string, text: string) => send("message.part.updated", { part: { id, type, text, sessionID: "ses_1", messageID: "msg_answer" } });
  const delta = (partID: string, delta: string) => send("message.part.delta", { partID, delta, field: "text", sessionID: "ses_1", messageID: "msg_answer" });
  await part("reason", "reasoning", ""); await part("answer", "text", "");
  await delta("reason", "Think"); await delta("answer", "Ans");
  await delta("reason", "ing."); await delta("answer", "wer.");
  await part("reason", "reasoning", "Thinking."); await part("answer", "text", "Answer.");
  assert.deepEqual(updates, [{ type: "reasoning", text: "Think" }, { type: "text", text: "Ans" }, { type: "reasoning", text: "ing." }, { type: "text", text: "wer." }]);
  await delta("unknown", "Never guess."); assert.equal(updates.length, 4); assert.equal(notices.length, 1);
  await part("unknown", "reasoning", "Never guess.");
  assert.deepEqual(updates.at(-1), { type: "reasoning", text: "Never guess." });
  await assert.rejects(part("reason", "text", "Thinking."), /identity or type/u);
});

for (const outcome of ["expiry", "disconnect", "cancel"] as const) test(`production reverse next settles on ${outcome} without retained requests`, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const peer = reversePeer(); const abort = new AbortController();
  const waiting = peer.transport.request({ op: "next", token: "synthetic" }, abort.signal);
  const failed = assert.rejects(waiting, outcome === "expiry" ? /timed out/u : outcome === "cancel" ? /cancelled/u : /disconnected/u);
  t.mock.timers.tick(190_001);
  assert.equal(peer.pendingClientRequests.size, 1);
  if (outcome === "expiry") t.mock.timers.tick(30 * 60_000 + 10_000 - 190_001);
  else if (outcome === "cancel") abort.abort();
  else peer.disconnect();
  await failed; assert.equal(peer.pendingClientRequests.size, 0);
});
test("ordinary reverse operations retain their original bounded deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); const peer = reversePeer();
  const waiting = peer.transport.request({ op: "close", token: "synthetic" });
  const failed = assert.rejects(waiting, /timed out/u); t.mock.timers.tick(190_000); await failed;
  assert.equal(peer.pendingClientRequests.size, 0);
});
