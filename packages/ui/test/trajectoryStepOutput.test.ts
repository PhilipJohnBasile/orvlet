// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/trajectoryStepOutput.test.ts
// specs/trajectory-time-travel-row3408.md: a point's terminal output and tool results come from the
// conversation's tool-call rows, matched by assistant message, masked like the tool card and bounded.
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow, ToolCallRow, V4ConversationRowsRangeParams } from "@orvlet/shared/orvlet-protocol-v4";
import type { TrajectoryPoint } from "../src/v4/trajectoryRetry.js";
import {
  readTrajectoryToolRows,
  STEP_OUTPUT_MAX_CALLS,
  STEP_OUTPUT_MAX_CHARS,
  STEP_OUTPUT_MAX_PAGES,
  STEP_OUTPUT_MASK_WINDOW_CHARS,
  stepToolOutputs,
} from "../src/v4/trajectoryStepOutput.js";

const tool = (rowId: number, message: string, toolName: string, input: Record<string, unknown>, output: string, status: ToolCallRow["status"] = "success"): ToolCallRow =>
  ({
    kind: "toolCall", rowId, turnId: "t", createdAt: rowId, createdAtSeq: rowId, assistantResponseId: message, toolCallId: `call-${rowId}`, toolName, status,
    inputText: JSON.stringify(input), input,
    ...(status === "error" ? { error: { code: "failed", message: output } } : { output: { text: output } }),
  }) as unknown as ToolCallRow;
const point = (messageIds: string[] | undefined): TrajectoryPoint =>
  ({ kind: "step", id: "step:c1", depth: 1, turnIndex: 1, stepIndex: 1, createdAt: 1, toolNames: ["Bash"], files: [], unreadableFileCount: 0, ...(messageIds ? { messageIds } : {}) }) as TrajectoryPoint;

test("a step shows the terminal output of its own assistant message, with secrets masked like the tool card", () => {
  const rows = [
    tool(1, "A1", "Write", { file_path: "a.txt", content: "x" }, "Wrote a.txt"),
    tool(2, "A2", "Bash", { command: "npm test" }, "tests passed: 3\nAPI_TOKEN=fixture-secret-value-4f9a2c7e81\n"),
    tool(3, "A2", "Bash", { command: "false" }, "exit code 1", "error"),
  ];
  const result = stepToolOutputs(rows, point(["A2"]));
  assert.deepEqual(result.calls.map((call) => [call.toolName, call.summary, call.isError]), [["Bash", "npm test", false], ["Bash", "false", true]]);
  assert.match(result.calls[0]!.text, /tests passed: 3/u);
  assert.doesNotMatch(result.calls[0]!.text, /fixture-secret-value/u);
  assert.match(result.calls[0]!.text, /API_TOKEN=•+/u);
  assert.equal(result.calls[1]!.text, "exit code 1");
  assert.deepEqual(stepToolOutputs(rows, point(undefined)), { calls: [], moreCalls: 0 }, "an older host without messageIds shows nothing");
});

test("every bound holds: calls per point, characters per result, the mask window and pages read", async () => {
  const many = Array.from({ length: STEP_OUTPUT_MAX_CALLS + 3 }, (_, index) => tool(index + 1, "A", "Bash", { command: `echo ${index}` }, `${index}`));
  const capped = stepToolOutputs(many, point(["A"]));
  assert.equal(capped.calls.length, STEP_OUTPUT_MAX_CALLS);
  assert.equal(capped.moreCalls, 3);

  const long = stepToolOutputs([tool(1, "A", "Bash", { command: "yes" }, "y\n".repeat(STEP_OUTPUT_MAX_CHARS))], point(["A"])).calls[0]!;
  assert.equal(long.text.length, STEP_OUTPUT_MAX_CHARS);
  assert.ok(long.omittedChars > 0);

  const huge = stepToolOutputs([tool(1, "A", "Bash", { command: "cat" }, "z".repeat(STEP_OUTPUT_MASK_WINDOW_CHARS + 1))], point(["A"])).calls[0]!;
  assert.equal(huge.tooLong, true);
  assert.equal(huge.text, "");

  const calls: V4ConversationRowsRangeParams[] = [];
  const rows = await readTrajectoryToolRows(async (params) => {
    calls.push(params);
    const top = params.beforeRowId ?? 100_000;
    const page = [top - 2, top - 1].map((rowId) => (rowId % 2 === 0 ? tool(rowId, "A", "Bash", {}, "") : ({ kind: "assistantText", rowId } as unknown as ConversationRow)));
    return { rows: page as ConversationRow[], hasMore: true, atSeq: 0, atRevision: 0, atLogEpoch: "e" };
  }, "sess");
  assert.equal(calls.length, STEP_OUTPUT_MAX_PAGES, "never more than the page bound");
  assert.equal(calls[0]!.beforeRowId, undefined);
  assert.equal(calls[1]!.beforeRowId, 100_000 - 2);
  assert.equal(rows.length, STEP_OUTPUT_MAX_PAGES);
  assert.ok(rows.every((row, index) => index === 0 || rows[index - 1]!.rowId < row.rowId), "rows are in rowId order");
});
