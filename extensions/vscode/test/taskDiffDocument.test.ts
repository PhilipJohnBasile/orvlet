import assert from "node:assert/strict";
import test from "node:test";
import { TASK_DIFF_SCHEME, TaskDiffContents, taskDiffDocument, type IdeTaskDiffResult } from "../src/taskDiffDocument.js";

function result(overrides: Partial<IdeTaskDiffResult> = {}): IdeTaskDiffResult {
  return {
    taskId: "task-1",
    title: "Fix parser",
    files: [{ path: "src/parser.ts", additions: 1, deletions: 1, patch: "@@ -2 +2 @@\n-old\n+new" }],
    omittedFiles: 0,
    olderRowsOmitted: false,
    ...overrides,
  };
}

test("task diff document includes only safe relative patch content", () => {
  const document = taskDiffDocument(result());
  assert.equal(document.language, "diff");
  assert.equal(document.visibleFiles, 1);
  assert.equal(document.omittedFiles, 0);
  assert.match(document.content, /--- a\/src\/parser\.ts/);
  assert.match(document.content, /\+new/);
});

test("unsafe, secret and oversized files are omitted with visible counts", () => {
  const document = taskDiffDocument(
    result({
      files: [
        { path: "../outside.ts", additions: 0, deletions: 1, patch: "secret" },
        { path: ".env", additions: 1, deletions: 0, patch: "TOKEN=secret" },
        { path: "src/large.ts", additions: 1, deletions: 0, patch: "x".repeat(5_001) },
      ],
    }),
  );
  assert.equal(document.visibleFiles, 0);
  assert.equal(document.omittedFiles, 3);
  assert.match(document.content, /3 diff file\(s\) were omitted/);
  assert.doesNotMatch(document.content, /TOKEN=secret/);
});

test("loaded-history boundary and bridge omissions are disclosed", () => {
  const document = taskDiffDocument(result({ olderRowsOmitted: true, omittedFiles: 2 }));
  assert.equal(document.omittedFiles, 2);
  assert.match(document.content, /older rows were omitted/);
  assert.match(document.content, /2 diff file\(s\) were omitted/);
});

test("task diff contents are served by path, end in .diff and keep only recent documents", () => {
  const contents = new TaskDiffContents();
  const document = taskDiffDocument(result());
  const path = contents.add("task-1", document);
  assert.match(path, /^\/task-1\/1\/Orvlet- Fix parser diff\.diff$/u);
  assert.equal(contents.get(path), document.content);
  assert.equal(TASK_DIFF_SCHEME, "orvlet-diff");
  for (let index = 0; index < 20; index += 1) contents.add("task-2", document);
  assert.match(contents.get(path), /no longer available/u);
  assert.match(contents.add("../escape?x", { ...document, title: "a/b\\c" }), /^\/\.\.%2Fescape%3Fx\/22\/a-b-c\.diff$/u);
});
