// Run with: pnpm exec tsx --test packages/shared/test/workflow-runs-node-usage.row1581.test.ts
// specs/background-tasks.md: per-ask start, end and tokens carried by the workflowRuns reducer.
import assert from "node:assert/strict";
import test from "node:test";
import {
  reduceWorkflowRunsState,
  workflowRunSchema,
  type WorkflowRunProgressEnvelope,
  type WorkflowRunsState,
} from "../src/orvlet-protocol-v4/index.js";

const instance = { siteId: "review", ordinal: 0 };

function apply(
  state: WorkflowRunsState | undefined,
  eventType: string,
  payload: Record<string, unknown>,
  at?: number,
  sequence = 1,
): WorkflowRunsState {
  const envelope: WorkflowRunProgressEnvelope = {
    runId: "run-1",
    sequence,
    eventType,
    payload,
    ...(at === undefined ? {} : { at }),
  };
  const next = reduceWorkflowRunsState(state, envelope);
  assert.ok(next, `${eventType} changes the state`);
  return next;
}

test("a node carries start, end and the tokens attributed to it", () => {
  let state = apply(undefined, "node-queued", { instance, kind: "ask" }, 1_000, 1);
  state = apply(state, "node-dispatched", { instance }, 1_100, 2);
  state = apply(state, "usage-updated", { spentTokens: 300, instance, tokens: 300 }, 1_500, 3);
  state = apply(state, "usage-updated", { spentTokens: 450, instance, tokens: 150 }, 1_800, 4);
  state = apply(state, "node-settled", { instance, outcome: "ok" }, 2_000, 5);
  const run = state.runs[0]!;
  assert.equal(run.usage.spentTokens, 450);
  assert.deepEqual(run.nodes[0], {
    siteId: "review",
    ordinal: 0,
    kind: "ask",
    phase: "settled",
    outcome: "ok",
    startedAt: 1_000,
    endedAt: 2_000,
    tokens: 450,
  });
  assert.equal(workflowRunSchema.safeParse(run).success, true);
});

test("without event times and per-ask usage the fields stay absent, never zero", () => {
  let state = apply(undefined, "node-queued", { instance }, undefined, 1);
  state = apply(state, "usage-updated", { spentTokens: 10 }, undefined, 2);
  state = apply(state, "node-settled", { instance, outcome: "ok" }, undefined, 3);
  const node = state.runs[0]!.nodes[0]!;
  assert.equal(node.startedAt, undefined);
  assert.equal(node.endedAt, undefined);
  assert.equal(node.tokens, undefined);
  assert.equal(state.runs[0]!.usage.spentTokens, 10);
});

test("a re-queued ask starts over: start is reset, tokens are cleared, end is dropped", () => {
  let state = apply(undefined, "node-queued", { instance }, 1_000, 1);
  state = apply(state, "usage-updated", { spentTokens: 50, instance, tokens: 50 }, 1_200, 2);
  state = apply(state, "node-settled", { instance, outcome: "failed" }, 1_300, 3);
  state = apply(state, "node-queued", { instance }, 5_000, 4);
  const node = state.runs[0]!.nodes[0]!;
  assert.equal(node.startedAt, 5_000);
  assert.equal(node.endedAt, undefined);
  assert.equal(node.tokens, undefined);
});

test("usage naming an unknown ask only updates the run total", () => {
  let state = apply(undefined, "node-queued", { instance }, 1_000, 1);
  state = apply(
    state,
    "usage-updated",
    { spentTokens: 20, instance: { siteId: "other", ordinal: 3 }, tokens: 20 },
    1_100,
    2,
  );
  assert.equal(state.runs[0]!.usage.spentTokens, 20);
  assert.equal(state.runs[0]!.nodes[0]!.tokens, undefined);
  assert.equal(state.runs[0]!.nodes.length, 1);
});
