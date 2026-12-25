// specs/ide-companion.md: task diffs use only successful, non-private file-diff rows in the loaded window.
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { projectIdeTaskDiff } from "../src/mcp-bridge/taskDiffProjection.js";

function row(input: Record<string, unknown>): ConversationRow {
  return input as unknown as ConversationRow;
}

test("projects successful recorded local diffs and omits failed, private and secret rows", () => {
  const rows = [
    row({
      kind: "toolCall",
      status: "success",
      output: {
        display: {
          kind: "file_diff",
          filePath: "/work/project/src/app.ts",
          additions: 1,
          deletions: 0,
          structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [" const answer = 42;", "+console.log(answer);"] }],
        },
      },
    }),
    row({
      kind: "toolCall",
      status: "error",
      output: { display: { kind: "file_diff", filePath: "/work/project/src/failed.ts", additions: 1, deletions: 0, structuredPatch: [{ lines: ["+failed"] }] } },
    }),
    row({
      kind: "toolCall",
      status: "success",
      privateShell: true,
      output: { display: { kind: "file_diff", filePath: "/work/project/src/private.ts", additions: 1, deletions: 0, structuredPatch: [{ lines: ["+private"] }] } },
    }),
    row({
      kind: "toolCall",
      status: "success",
      output: { display: { kind: "file_diff", filePath: "/work/project/.env", additions: 1, deletions: 0, structuredPatch: [{ lines: ["+TOKEN=value"] }] } },
    }),
    row({ kind: "assistantText" }),
  ];

  assert.deepEqual(projectIdeTaskDiff({ rows, totalRows: 8, taskId: "task-1", workspace: "/work/project", title: "Fix parser" }), {
    taskId: "task-1",
    title: "Fix parser",
    files: [
      {
        path: "src/app.ts",
        additions: 1,
        deletions: 0,
        patch: "@@ -1,1 +1,2 @@\n const answer = 42;\n+console.log(answer);",
      },
    ],
    omittedFiles: 1,
    olderRowsOmitted: true,
  });
});

test("caps task-diff count and patch text and discloses every omitted file", () => {
  const rows = Array.from({ length: 9 }, (_, index) =>
    row({
      kind: "toolCall",
      status: "success",
      output: {
        display: {
          kind: "file_diff",
          filePath: `/work/project/src/${index}.ts`,
          additions: 1,
          deletions: 0,
          structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["+small"] }],
        },
      },
    }),
  );
  rows.push(
    row({
      kind: "toolCall",
      status: "success",
      output: { display: { kind: "file_diffs", files: [], omittedFiles: 100_001 } },
    }),
    row({
      kind: "toolCall",
      status: "success",
      output: {
        display: {
          kind: "file_diff",
          filePath: "/work/project/src/large.ts",
          additions: 1,
          deletions: 0,
          structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["+" + "x".repeat(5_100)] }],
        },
      },
    }),
  );

  const result = projectIdeTaskDiff({ rows, totalRows: rows.length, taskId: "task-1", workspace: "/work/project", title: "Large" });
  assert.equal(result.files.length, 8);
  assert.equal(result.omittedFiles, 100_000);
  assert.equal(result.olderRowsOmitted, false);
});
