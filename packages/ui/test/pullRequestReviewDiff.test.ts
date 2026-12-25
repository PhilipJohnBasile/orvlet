import assert from "node:assert/strict";
import test from "node:test";
import {
  parsePullRequestReviewDiff,
  pullRequestReviewDraftKey,
} from "@/git-action-menu/pullRequestReviewDiff.js";

test("maps added, removed, and context hunk lines to GitHub line sides", () => {
  const lines = parsePullRequestReviewDiff(
    [
      "@@ -10,3 +10,4 @@ function update()",
      " keep()",
      "-remove()",
      "+replace()",
      "+append()",
      " tail()",
      "\\ No newline at end of file",
      "@@ -40 +41,2 @@",
      "-old()",
      "+new()",
      "+extra()",
    ].join("\n"),
  );

  assert.deepEqual(lines, [
    { line: 10, side: "RIGHT", kind: "context", content: "keep()" },
    { line: 11, side: "LEFT", kind: "removed", content: "remove()" },
    { line: 11, side: "RIGHT", kind: "added", content: "replace()" },
    { line: 12, side: "RIGHT", kind: "added", content: "append()" },
    { line: 13, side: "RIGHT", kind: "context", content: "tail()" },
    { line: 40, side: "LEFT", kind: "removed", content: "old()" },
    { line: 41, side: "RIGHT", kind: "added", content: "new()" },
    { line: 42, side: "RIGHT", kind: "added", content: "extra()" },
  ]);
});

test("does not expose lines outside hunks or line zero", () => {
  assert.deepEqual(
    parsePullRequestReviewDiff(
      ["diff --git a/new.ts b/new.ts", "new file mode 100644", "@@ -0,0 +1 @@", "+first()"].join("\n"),
    ),
    [{ line: 1, side: "RIGHT", kind: "added", content: "first()" }],
  );
  assert.deepEqual(parsePullRequestReviewDiff(null), []);
  assert.deepEqual(parsePullRequestReviewDiff(""), []);
});

test("draft keys keep equal line numbers on different sides distinct", () => {
  assert.notEqual(
    pullRequestReviewDraftKey("src/file.ts", 12, "LEFT"),
    pullRequestReviewDraftKey("src/file.ts", 12, "RIGHT"),
  );
  assert.notEqual(
    pullRequestReviewDraftKey("src/a.ts", 12, "RIGHT"),
    pullRequestReviewDraftKey("src/b.ts", 12, "RIGHT"),
  );
});
