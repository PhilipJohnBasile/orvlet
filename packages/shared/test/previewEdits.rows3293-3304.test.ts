import assert from "node:assert/strict";
import test from "node:test";
import { parseNotebook } from "../src/notebook-model.js";
import { setMarkdownTaskChecked, taskListMarkerOffset } from "@orvlet/shared/markdown-task-edits";

test("stream chunks fold to final progress frames and empty traceback retains the exception", () => {
  const result = parseNotebook(JSON.stringify({ cells: [{ cell_type: "code", outputs: [
    { output_type: "stream", text: ["1%\r20%", "\r100%\r\nnext\n"] },
    { output_type: "error", traceback: [], ename: "ValueError", evalue: "invalid value" },
  ] }] }));
  assert.deepEqual(result.cells[0]?.outputs, [{ type: "text", text: "100%\nnext\n" }, { type: "text", text: "ValueError: invalid value" }]);
});

test("parser offsets distinguish duplicate tasks and preserve CRLF and Unicode", () => {
  const source = "🧪\r\n- [ ] same\r\n  2. [X] same\r\n";
  const offset = taskListMarkerOffset(source, source.indexOf("2."));
  assert.equal(offset, source.indexOf("[X]"));
  assert.equal(setMarkdownTaskChecked(source, offset!, false), source.replace("[X]", "[ ]"));
  assert.equal(taskListMarkerOffset(source, -1), null);
  assert.equal(setMarkdownTaskChecked(source, 0, true), source);
});
