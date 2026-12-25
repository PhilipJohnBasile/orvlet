// specs/subagent-limits.md, "Waiting launches" (row 2406): an Agent tool row that carries the waiting
// progress line shows it as the row's secondary text; any other progress is not shown there.
import assert from "node:assert/strict";
import test from "node:test";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { getAgentLaunchWaitingText } from "../src/ToolCallBlocks/renderers/agentHelpers.js";
import { toolCallRowToLegacyNode } from "../src/v4/toolCallRowAdapter.js";

const row = (mcpProgress: unknown) =>
  ({
    kind: "toolCall",
    rowId: 1,
    createdAt: 1,
    createdAtSeq: 1,
    turnId: "turn-1",
    toolCallId: "call-1",
    toolName: "Agent",
    status: "running",
    inputText: "{}",
    mcpProgress,
  }) as ToolCallRow;

test("the waiting line of a queued Agent launch reaches the renderer's helper", () => {
  const message = "Waiting for a free subagent slot (1 of 1 running, 1 waiting)";
  const node = toolCallRowToLegacyNode(row({ progress: 0, message }));
  assert.equal(getAgentLaunchWaitingText(node.toolCall.raw), message);
});

test("other progress, invalid progress and rows without progress show no waiting line", () => {
  assert.equal(getAgentLaunchWaitingText(toolCallRowToLegacyNode(row({ progress: 1, message: "step 2" })).toolCall.raw), undefined);
  assert.equal(getAgentLaunchWaitingText(toolCallRowToLegacyNode(row(undefined)).toolCall.raw), undefined);
  assert.equal(getAgentLaunchWaitingText({ mcpProgress: { progress: "x" } }), undefined);
  assert.equal(getAgentLaunchWaitingText(undefined), undefined);
});
