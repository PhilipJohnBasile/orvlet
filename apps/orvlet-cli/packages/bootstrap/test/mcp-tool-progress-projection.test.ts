// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-tool-progress-projection.test.ts
// Orvlet Protocol v4 projection of MCP tool progress (specs/mcp-tool-progress.md): a validated
// report sets `mcpProgress` on a running MCP tool row; anything else is ignored; settling clears it.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { toolCallRowSchema, type ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  clearSettledOutputPreviews,
  projectToolActivity,
} from "../src/orvlet-protocol-v4/product-projection-bash-progress.js";

function mcpRow(overrides: Partial<ToolCallRow> = {}): ToolCallRow {
  return {
    kind: "toolCall",
    rowId: 1,
    createdAt: 1_000,
    createdAtSeq: 1,
    turnId: "turn-1",
    toolCallId: "call-1",
    toolName: "mcp__fixture__build",
    status: "running",
    inputText: "{}",
    display: { kind: "mcp_tool", serverName: "fixture", toolName: "build" },
    ...overrides,
  } as ToolCallRow;
}

function progressEvent(mcpProgress: unknown): SessionEvent {
  return {
    id: "event-1",
    sessionId: "session-1",
    turnId: "turn-1",
    type: SessionEventType.ToolCallProgress,
    timestamp: new Date(1_000),
    traceId: "trace-1",
    sequenceNumber: 1,
    payload: { toolCallId: "call-1", toolName: "mcp__fixture__build", mcpProgress },
  } as unknown as SessionEvent;
}

test("a valid report sets mcpProgress on the running MCP row", () => {
  const deltas = projectToolActivity(progressEvent({ progress: 2, total: 5, message: "step 2" }), mcpRow());
  assert.equal(deltas.length, 1);
  const delta = deltas[0]!;
  assert.equal(delta.op, "row.upserted");
  const row = (delta as { row: ToolCallRow }).row;
  assert.deepEqual(row.mcpProgress, { progress: 2, total: 5, message: "step 2" });
  const parsedRow = toolCallRowSchema.safeParse(row);
  assert.ok(parsedRow.success, JSON.stringify(parsedRow.error?.issues));
});

test("invalid reports, settled rows and other tools are ignored", () => {
  assert.deepEqual(projectToolActivity(progressEvent({ progress: "2" }), mcpRow()), []);
  assert.deepEqual(projectToolActivity(progressEvent({ progress: 1, message: "x".repeat(201) }), mcpRow()), []);
  assert.deepEqual(projectToolActivity(progressEvent({ progress: 1 }), mcpRow({ status: "success" })), []);
  const { display: _display, ...withoutDisplay } = mcpRow();
  assert.deepEqual(
    projectToolActivity(progressEvent({ progress: 1 }), { ...withoutDisplay, toolName: "Read" } as ToolCallRow),
    [],
  );
});

test("the schema refuses a malformed mcpProgress", () => {
  assert.equal(toolCallRowSchema.safeParse(mcpRow({ mcpProgress: { progress: Number.NaN } as never })).success, false);
});

test("settling the row removes mcpProgress", () => {
  const settled = clearSettledOutputPreviews([
    { op: "row.upserted", row: mcpRow({ status: "success", mcpProgress: { progress: 5, total: 5 } }) },
  ]);
  assert.equal((settled[0] as { row: ToolCallRow }).row.mcpProgress, undefined);
  const running = clearSettledOutputPreviews([{ op: "row.upserted", row: mcpRow({ mcpProgress: { progress: 1 } }) }]);
  assert.deepEqual((running[0] as { row: ToolCallRow }).row.mcpProgress, { progress: 1 });
});

test("an Agent row shows the waiting line of a queued launch (row 2406); a settled one does not", () => {
  const { display: _display, ...base } = mcpRow();
  const agent = { ...base, toolName: "Agent" } as ToolCallRow;
  const message = "Waiting for a free subagent slot (1 of 1 running, 1 waiting)";
  const deltas = projectToolActivity(progressEvent({ progress: 0, message }), agent);
  assert.equal(deltas.length, 1);
  assert.deepEqual((deltas[0] as { row: ToolCallRow }).row.mcpProgress, { progress: 0, message });
  assert.deepEqual(projectToolActivity(progressEvent({ progress: 0, message }), { ...agent, status: "success" } as ToolCallRow), []);
});
