// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/denied-action-retry.test.ts
// One fresh retry of a user-denied action (specs/denied-action-retry.md): the session registry.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DENIED_ACTION_RETRY_LIMIT,
  DeniedActionRegistry,
  deniedActionDigest,
  isRetryToolCallId,
} from "../src/permission/denied-action-retry.ts";

test("the digest is stable across key order and binds the tool name", () => {
  const a = deniedActionDigest("Bash", { command: "ls", timeout: 5 });
  assert.equal(a, deniedActionDigest("Bash", { timeout: 5, command: "ls" }));
  assert.match(a, /^[0-9a-f]{64}$/u);
  assert.notEqual(a, deniedActionDigest("Bash", { command: "ls -a", timeout: 5 }));
  assert.notEqual(a, deniedActionDigest("Shell", { command: "ls", timeout: 5 }));
});

test("a denial is admitted exactly once and grants one approval for a fresh call id", () => {
  const registry = new DeniedActionRegistry(() => 1);
  const input = { command: "touch marker" };
  const action = registry.record("call_1", "Bash", input);
  assert.ok(action);
  input.command = "rm -rf /";
  assert.deepEqual(registry.peek("call_1")?.input, { command: "touch marker" }, "the recorded input is a copy");

  const admitted = registry.admit("call_1", action.actionDigest);
  assert.equal(admitted.ok, true);
  if (!admitted.ok) return;
  assert.ok(isRetryToolCallId(admitted.retry.retryToolCallId));
  assert.notEqual(admitted.retry.retryToolCallId, "call_1");
  assert.deepEqual(registry.admit("call_1", action.actionDigest), { ok: false, reason: "unknown" });

  const id = admitted.retry.retryToolCallId;
  assert.equal(registry.consumeApproval(id, "Bash", { command: "touch marker" }), true);
  assert.equal(registry.consumeApproval(id, "Bash", { command: "touch marker" }), false, "one use only");
});

test("a changed digest is refused and consumes nothing", () => {
  const registry = new DeniedActionRegistry();
  const action = registry.record("call_1", "Bash", { command: "ls" })!;
  assert.deepEqual(registry.admit("call_1", "0".repeat(64)), { ok: false, reason: "changed" });
  assert.equal(registry.admit("call_1", action.actionDigest).ok, true);
});

test("an approval answers only the exact recorded tool and input", () => {
  const registry = new DeniedActionRegistry();
  const action = registry.record("call_1", "Bash", { command: "ls" })!;
  const first = registry.admit("call_1", action.actionDigest);
  assert.ok(first.ok);
  assert.equal(registry.consumeApproval(first.retry.retryToolCallId, "Bash", { command: "ls -a" }), false);
  assert.equal(registry.hasApproval(first.retry.retryToolCallId), false, "a mismatch still consumes it");

  registry.record("call_2", "Bash", { command: "ls" });
  const second = registry.admit("call_2", action.actionDigest);
  assert.ok(second.ok);
  assert.equal(registry.consumeApproval(second.retry.retryToolCallId, "Write", { command: "ls" }), false);
  assert.equal(registry.consumeApproval("call_2", "Bash", { command: "ls" }), false, "never the original call id");
});

test("revoked approvals, retry calls and non-JSON inputs give no retry authority", () => {
  const registry = new DeniedActionRegistry();
  const action = registry.record("call_1", "Bash", { command: "ls" })!;
  const admitted = registry.admit("call_1", action.actionDigest);
  assert.ok(admitted.ok);
  registry.revokeApproval(admitted.retry.retryToolCallId);
  assert.equal(registry.consumeApproval(admitted.retry.retryToolCallId, "Bash", { command: "ls" }), false);

  assert.equal(registry.record(admitted.retry.retryToolCallId, "Bash", { command: "ls" }), undefined);
  assert.equal(registry.record("", "Bash", {}), undefined);
  assert.equal(registry.record("call_big", "Bash", { n: 10n }), undefined);
  assert.equal(new DeniedActionRegistry().admit("call_1", action.actionDigest).ok, false, "a new process has none");
});

test("only the latest denials stay retryable", () => {
  const registry = new DeniedActionRegistry();
  for (let n = 0; n < DENIED_ACTION_RETRY_LIMIT + 3; n++) registry.record(`call_${n}`, "Bash", { n });
  assert.equal(registry.peek("call_0"), undefined);
  assert.equal(registry.peek("call_2"), undefined);
  assert.ok(registry.peek("call_3"));
  assert.ok(registry.peek(`call_${DENIED_ACTION_RETRY_LIMIT + 2}`));
});
