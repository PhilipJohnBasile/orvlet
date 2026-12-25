// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/knowledge-search-port-embed.test.ts
// specs/memory-auto-recall.md, "Bounds, cost and failure behavior" and "Query and document forms":
// the agent's `interaction/embedTexts` request carries the purpose, and when the caller aborts it
// (the 4-second recall deadline, Stop) the agent tells the Host with `interaction/embedTextsCancelled`
// naming the same request, so the Host can stop the encoder instead of finishing unwanted work.
import assert from "node:assert/strict";
import test from "node:test";
import { orvletProtocolNotifications } from "@orvlet/shared";
import { createProtocolKnowledgeSearchPort } from "../src/orvlet-protocol/knowledge-search-port.ts";
import { ProtocolRequestError } from "../src/orvlet-protocol/server-types.ts";

const workspace = { workspacePath: "/projects/app", workspaceKey: "/projects/app" };

function context() {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const notifications: Array<{ method: string; params?: unknown }> = [];
  const value = {
    notify: (notification: { method: string; params?: unknown }) => {
      notifications.push(notification);
    },
    requestClient: (method: string, params: unknown, _schema: unknown, options?: { signal?: AbortSignal }) => {
      requests.push({ method, params: params as Record<string, unknown> });
      return new Promise((resolve, reject) => {
        const answer = { ok: true, identity: "local-embed", vectors: (params as { texts: string[] }).texts.map(() => [1, 0]) };
        if ((params as { texts: string[] }).texts[0] === "slow") {
          options?.signal?.addEventListener("abort", () => reject(new ProtocolRequestError(-32021, "Client request cancelled")), { once: true });
          return;
        }
        resolve(answer);
      });
    },
  };
  return { value, requests, notifications };
}

test("the purpose travels with the request", async () => {
  const c = context();
  const port = createProtocolKnowledgeSearchPort(c.value as never, workspace);
  const query = await port.embed!({ sessionId: "sess_1", texts: ["how do we ship"], purpose: "query" });
  assert.equal(query.ok, true);
  await port.embed!({ sessionId: "sess_1", texts: ["a memory"], purpose: "document" });
  await port.embed!({ sessionId: "sess_1", texts: ["no purpose"] });
  assert.deepEqual(
    c.requests.map((request) => request.params.purpose),
    ["query", "document", undefined],
  );
  assert.equal("purpose" in c.requests[2]!.params, false, "absent, not undefined, so an older Host's strict schema accepts it");
  assert.deepEqual(c.notifications, [], "a completed request is never cancelled");
});

test("an aborted request is cancelled at the Host with the same request id", async () => {
  const c = context();
  const port = createProtocolKnowledgeSearchPort(c.value as never, workspace);
  const controller = new AbortController();
  const pending = port.embed!({ sessionId: "sess_1", texts: ["slow"], purpose: "query", abortSignal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  const requestId = c.requests[0]!.params.requestId;
  assert.equal(typeof requestId, "string");
  assert.deepEqual(c.notifications, [
    { method: orvletProtocolNotifications.embedTextsCancelled, params: { requestId, sessionId: "sess_1", workspace } },
  ]);

  // Already aborted before the call: nothing is sent at all.
  const before = c.requests.length;
  const aborted = new AbortController();
  aborted.abort();
  const refused = await port.embed!({ sessionId: "sess_1", texts: ["slow"], abortSignal: aborted.signal });
  assert.equal(refused.ok, false);
  assert.equal(c.requests.length, before);
  assert.equal(c.notifications.length, 1);
});
