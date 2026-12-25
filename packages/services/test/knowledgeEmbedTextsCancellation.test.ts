// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/knowledgeEmbedTextsCancellation.test.ts
// specs/memory-auto-recall.md, "Bounds, cost and failure behavior": when the agent gives up on an
// `interaction/embedTexts` request (the recall deadline, Stop) it sends
// `interaction/embedTextsCancelled`; the Host aborts the encoder request it runs for that exact
// connection, workspace, session and request, and sends no late answer. Other requests, other
// sessions and other workspace identities with the same path are untouched.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { OrvletEmbedTextsResponse, OrvletProtocolMessage } from "@orvlet/shared";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { OrvletAgentProcessManager } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import { OrvletProtocolClient } from "../src/orvlet-agent/orvletProtocolClient.js";
import type { OrvletProtocolTransport, OrvletProtocolTransportClosedEvent } from "../src/orvlet-agent/orvletProtocolTransport.js";

const owner = { workspacePath: "/private/owned", workspaceIdentity: "remote:ssh:box:/private/owned", remoteSessionId: "remote-1", workspaceKey: "remote:ssh:box:/private/owned" };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function memoryClient() {
  const incoming = new Emitter<OrvletProtocolMessage>();
  const closed = new Emitter<OrvletProtocolTransportClosedEvent>();
  const sent: OrvletProtocolMessage[] = [];
  const transport: OrvletProtocolTransport = {
    kind: "memory",
    onMessage: incoming.event,
    onClose: closed.event,
    async send(message) {
      sent.push(message);
      if ("method" in message && "id" in message && message.method === "session/list") {
        queueMicrotask(() => incoming.fire({ id: message.id, result: { sessions: [] } }));
      }
    },
    dispose() {
      incoming.dispose();
      closed.dispose();
    },
  };
  return { client: new OrvletProtocolClient(transport), incoming, closed, sent };
}

test("the Host aborts only the cancelled encoder request and sends no late answer", async () => {
  const c = memoryClient();
  const other = memoryClient();
  let current = c.client;
  const existing = mock.method(OrvletAgentProcessManager.prototype, "getExistingClient", () => current);
  const running = new Map<string, { signal: AbortSignal | undefined; finish(): void }>();
  const service = createOrvletAgentService({
    embedTexts: (request) =>
      new Promise<OrvletEmbedTextsResponse>((resolve) => {
        running.set(request.texts[0]!, {
          signal: request.signal,
          finish: () => resolve({ ok: true, identity: "local-embed", vectors: request.texts.map(() => [1, 0]) }),
        });
      }),
  });
  const embed = (wireId: string, requestId: string, text: string, sessionId = "sess_1") =>
    c.incoming.fire({ id: wireId, method: "interaction/embedTexts", params: { requestId, sessionId, workspace: owner, texts: [text] } });
  const cancel = (client: ReturnType<typeof memoryClient>, requestId: string, sessionId = "sess_1", workspace: Record<string, string> = owner) =>
    client.incoming.fire({ method: "interaction/embedTextsCancelled", params: { requestId, sessionId, workspace } });
  const answered = (wireId: string) => c.sent.filter((message) => "id" in message && message.id === wireId && "result" in message).length;
  try {
    await service.listSessions({ workspacePath: owner.workspacePath, workspaceIdentity: owner.workspaceIdentity, remoteSessionId: owner.remoteSessionId, runtimePolicy: "existing-only" });
    current = other.client;
    await service.listSessions({ workspacePath: "/private/other", runtimePolicy: "existing-only" });
    current = c.client;

    embed("wire-1", "req-1", "first");
    embed("wire-2", "req-2", "second");
    await tick();
    assert.ok(running.get("first")?.signal, "the encoder request gets an abort signal");

    // Wrong session, wrong identity with the same path, unknown request, another connection: no effect.
    cancel(c, "req-1", "sess_other");
    cancel(c, "req-1", "sess_1", { workspacePath: owner.workspacePath, workspaceKey: owner.workspacePath });
    cancel(c, "req-unknown");
    cancel(other, "req-1");
    await tick();
    assert.equal(running.get("first")?.signal?.aborted, false);

    cancel(c, "req-1");
    await tick();
    assert.equal(running.get("first")?.signal?.aborted, true, "the cancelled request's encoder is aborted");
    assert.equal(running.get("second")?.signal?.aborted, false, "another request keeps running");

    running.get("first")!.finish();
    running.get("second")!.finish();
    await tick();
    await tick();
    assert.equal(answered("wire-1"), 0, "no late answer for a cancelled request");
    assert.equal(answered("wire-2"), 1);
  } finally {
    existing.mock.restore();
    c.client.dispose();
    other.client.dispose();
    await service.disposeAllAndWait();
  }
});
