// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/permission-action-digest.row1967.test.ts
// The protocol broker stamps an allow answer with the digest of the request it answered, and a client
// echo of another request's digest is refused (specs/tool-approvals.md, "Approvals bound to the exact action").
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionBrokerRequest } from "@orvlet/contracts";
import { requestPermission } from "../src/orvlet-protocol/interaction-permission.ts";
import { V4InteractionRegistry } from "../src/orvlet-protocol-v4/interaction-registry.ts";

function setup() {
  const v4Interactions = new V4InteractionRegistry();
  const context = {
    v4Interactions,
    sessions: new Map(),
    requestClient: (_method: string, _params: unknown, _schema: unknown, options?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      }),
  } as never;
  const request = {
    requestId: "perm_a",
    sessionId: "sess_1",
    toolCallId: "call_1",
    toolName: "Bash",
    input: { command: "ls" },
    mode: "build",
    ruleId: "x",
    reason: "r",
    riskLevel: "low",
    requestedAt: new Date(),
    traceId: "t",
    actionDigest: "digest-a",
  } as unknown as PermissionBrokerRequest;
  return { context, request, v4Interactions };
}

test("an allow answer carries the digest of its own request", async () => {
  const { context, request, v4Interactions } = setup();
  const pending = requestPermission(context, request);
  assert.equal(v4Interactions.resolve("perm_a", { optionId: "allowOnce" }), true);
  const result = await pending;
  assert.equal(result.decision, "allow");
  assert.equal(result.actionDigest, "digest-a");
});

test("a client echoing another request's digest is refused", async () => {
  const { context, request, v4Interactions } = setup();
  const pending = requestPermission(context, request);
  v4Interactions.resolve("perm_a", { optionId: "allowOnce", content: { actionDigest: "digest-b" } });
  const result = await pending;
  assert.equal(result.decision, "deny");
  assert.equal(result.actionDigest, undefined);
});

test("a dialog echo of the exact digest is accepted", async () => {
  const { context, request, v4Interactions } = setup();
  const pending = requestPermission(context, request);
  v4Interactions.resolve("perm_a", { optionId: "allowOnce", content: { actionDigest: "digest-a" } });
  const result = await pending;
  assert.equal(result.decision, "allow");
  assert.equal(result.actionDigest, "digest-a");
});

test("a reviewer approval echoes the digest of the request it answered", async () => {
  const { context, request, v4Interactions } = setup();
  const pending = requestPermission(context, request);
  assert.equal(
    v4Interactions.resolveByReviewer("perm_a", "sess_1", { risk: "low", reason: "A read-only lookup." }),
    true,
  );
  const result = await pending;
  assert.equal(result.decision, "allow");
  assert.equal(result.reviewerApproval?.reason, "A read-only lookup.");
  assert.equal(result.actionDigest, "digest-a");
});

test("a stale answer to an already settled interaction is a no-op", async () => {
  const { context, request, v4Interactions } = setup();
  const pending = requestPermission(context, request);
  assert.equal(v4Interactions.resolve("perm_a", { optionId: "allowOnce" }), true);
  assert.equal(v4Interactions.resolve("perm_a", { optionId: "allowOnce", content: { actionDigest: "digest-a" } }), false);
  const result = await pending;
  assert.equal(result.decision, "allow");
  assert.equal(result.actionDigest, "digest-a");
});
