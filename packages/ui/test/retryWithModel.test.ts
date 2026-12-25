// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/retryWithModel.test.ts
// specs/model-routing-and-review-loops.md "Refusal retry": Retry with another model resends the
// latest retryable turn on the chosen model, and once the agent accepts it the composer's model picker
// shows that model (it is the task's model from now on). A refused or failed retry leaves the picker.
import assert from "node:assert/strict";
import test from "node:test";
import { findRetryTarget, retryWithModel } from "../src/v4/retryWithModel.js";

const rows = [
  { rowId: 1, entityId: "u1", actions: { canRetry: false } },
  { rowId: 4, entityId: "a2", actions: { canRetry: true } },
  { rowId: 6, actions: { canRetry: true } },
  { rowId: 7, entityId: "m7", actions: null },
];
const choice = { providerId: "retry", modelId: "p9/retry" };

test("the latest retryable row with an entity is the target", () => {
  assert.deepEqual(findRetryTarget(rows), { rowId: 4, entityId: "a2" });
  assert.equal(findRetryTarget([{ rowId: 1, entityId: "x" }]), undefined);
});

test("an accepted retry moves the composer's picker to the chosen model", async () => {
  const sent: unknown[] = [];
  const picked: string[] = [];
  const outcome = await retryWithModel({
    rows,
    choice,
    dispatch: async (payload) => {
      sent.push(payload);
      assert.equal(picked.length, 0, "the picker changes only after the agent accepted");
      return { commandId: "c", status: "accepted", revisionAtDecision: 3 };
    },
    selectComposerModel: (providerId, modelId) => picked.push(`${providerId}|${modelId}`),
  });
  assert.deepEqual(outcome, { status: "accepted" });
  assert.deepEqual(sent, [{ target: { rowId: 4, entityId: "a2" }, modelSelection: choice }]);
  assert.deepEqual(picked, ["retry|p9/retry"]);
});

test("a rejected retry or a missing target leaves the picker alone", async () => {
  const picked: string[] = [];
  const rejected = await retryWithModel({
    rows,
    choice,
    dispatch: async () => ({ commandId: "c", status: "failed", revisionAtDecision: 3, message: "retry/p9/retry is not a configured model in this workspace." }),
    selectComposerModel: (providerId) => picked.push(providerId),
  });
  assert.deepEqual(rejected, { status: "rejected", message: "retry/p9/retry is not a configured model in this workspace." });
  const none = await retryWithModel({
    rows: [],
    choice,
    dispatch: async () => {
      throw new Error("must not send");
    },
    selectComposerModel: (providerId) => picked.push(providerId),
  });
  assert.deepEqual(none, { status: "noTarget" });
  assert.deepEqual(picked, []);
});
