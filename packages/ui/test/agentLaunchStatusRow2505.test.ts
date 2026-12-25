// Run from packages/ui with: pnpm exec tsx --test test/agentLaunchStatusRow2505.test.ts
// Ledger row 2505: the subagent status row shows its model and state (specs/subagent-status-row.md).
import assert from "node:assert/strict";
import test from "node:test";
import { getAgentLaunchState, getAgentModelLabel } from "../src/ToolCallBlocks/renderers/agentHelpers.js";

const call = (extra: Record<string, unknown>) => ({ toolId: "t", status: "running", ...extra }) as never;

test("model comes from runtime meta first, then output, then input; never guessed", () => {
  assert.equal(getAgentModelLabel(call({ raw: { _meta: { orvlet: { model: "meta-m" } } }, input: { model: "in-m" } })), "meta-m");
  assert.equal(getAgentModelLabel(call({ input: { model: "in-m" } })), "in-m");
  assert.equal(getAgentModelLabel(call({ output: { model_id: "out-m" }, input: { model: "in-m" } })), "out-m");
  assert.equal(getAgentModelLabel(call({ input: { prompt: "x" } })), undefined);
});

test("launch state is working, waiting, done or failed", () => {
  assert.equal(getAgentLaunchState({ status: "running", isRunning: true, isQueued: false }), "working");
  assert.equal(getAgentLaunchState({ status: "running", isRunning: true, isQueued: true }), "waiting");
  assert.equal(getAgentLaunchState({ status: "completed", isRunning: false, isQueued: false }), "done");
  assert.equal(getAgentLaunchState({ status: "failed", isRunning: false, isQueued: false }), "failed");
});
