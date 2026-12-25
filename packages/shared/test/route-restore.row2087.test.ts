// Run with: pnpm exec tsx --test packages/shared/test/route-restore.row2087.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyRestoreError, createPendingRestore, decideRouteRestore, type RestoreDecision, type RestoreTarget } from "../src/index.js";

const target: RestoreTarget = { workspaceIdentity: "ssh://host/ws", taskId: "t1", projectId: "p1" };

test("found opens; unavailable keeps the link and waits for reconnect", () => {
  assert.equal(decideRouteRestore(target, { status: "found" }, true).action, "open");
  for (const reason of ["timeout", "disconnected", "error"] as const) {
    const decision = decideRouteRestore(target, { status: "unavailable", reason }, true);
    assert.deepEqual(decision, { action: "keep-and-retry", target, retryOn: "reconnect" });
  }
});

test("only a confirmed absence falls back, dropping the task but keeping the workspace identity", () => {
  assert.deepEqual(decideRouteRestore(target, { status: "absent" }, true), { action: "fallback", to: "workspace", target: { workspaceIdentity: "ssh://host/ws", projectId: "p1" } });
  assert.equal((decideRouteRestore(target, { status: "absent" }, false) as { to: string }).to, "project");
});

test("errors classify: not-found codes are absent, timeouts and disconnects are unavailable", () => {
  assert.deepEqual(classifyRestoreError(Object.assign(new Error("x"), { code: "sessionNotFound" })), { status: "absent" });
  assert.deepEqual(classifyRestoreError(new Error("Request timed out")), { status: "unavailable", reason: "timeout" });
  assert.deepEqual(classifyRestoreError(new Error("Connection lost")), { status: "unavailable", reason: "disconnected" });
  assert.deepEqual(classifyRestoreError(new Error("boom")), { status: "unavailable", reason: "error" });
  assert.deepEqual(classifyRestoreError(undefined), { status: "unavailable", reason: "error" });
});

test("pending restore retries on reconnect until opened, and a newer navigation supersedes", async () => {
  const results: Array<ReturnType<typeof decideRouteRestore>> = [];
  const reads = [{ status: "unavailable", reason: "timeout" }, { status: "unavailable", reason: "disconnected" }, { status: "found" }] as const;
  let call = 0;
  const pending = createPendingRestore(async (t) => decideRouteRestore(t, reads[call++]!, true));
  results.push((await pending.start(target))!);
  assert.deepEqual(pending.pending, target);
  results.push((await pending.onReconnect())!);
  assert.deepEqual(pending.pending, target);
  results.push((await pending.onReconnect())!);
  assert.equal(pending.pending, null);
  assert.deepEqual(results.map((r) => r.action), ["keep-and-retry", "keep-and-retry", "open"]);
  assert.equal(await pending.onReconnect(), null);

  let release: (decision: RestoreDecision) => void = () => undefined;
  const slow = createPendingRestore(() => new Promise<RestoreDecision>((resolve) => (release = resolve)));
  const first = slow.start(target);
  slow.cancel();
  release({ action: "open", target });
  assert.equal(await first, null);
});
