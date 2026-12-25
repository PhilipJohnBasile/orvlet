// Run with: pnpm exec tsx --test packages/ui/src/lib/__tests__/gitChangeRows.test.ts
// Row 2218 — changed-file display rows: list order preserved, tree grouping (folders first,
// alphabetical, root files last), nesting depth, collapsed subtrees hidden with summed totals.
import assert from "node:assert/strict";
import test from "node:test";
import { buildGitChangeRows, gitChangeFolderOf } from "../gitChangeRows.js";

function change(workspaceRelativePath: string, added = 0, removed = 0) {
  return { workspaceRelativePath, added, removed };
}

const changes = [
  change("README.md", 2, 0),
  change("src/b.ts", 5, 1),
  change("src/a.ts", 3, 2),
  change("src/nested/deep.ts", 4, 4),
  change("docs/guide.md", 1, 0),
];

function summarize(rows: ReturnType<typeof buildGitChangeRows<(typeof changes)[number]>>) {
  return rows.map((row) =>
    row.kind === "folder"
      ? `folder:${row.folderPath}@${row.depth} n=${row.fileCount} +${row.added} -${row.removed}${row.collapsed ? " (collapsed)" : ""}`
      : `file:${row.change.workspaceRelativePath}@${row.depth}`,
  );
}

test("folder extraction handles root files and backslashes", () => {
  assert.equal(gitChangeFolderOf("README.md"), "");
  assert.equal(gitChangeFolderOf("src/a/b.ts"), "src/a");
  assert.equal(gitChangeFolderOf("src\\a\\b.ts"), "src/a");
  assert.equal(gitChangeFolderOf("./src/a.ts"), "src");
});

test("list mode keeps the input order untouched", () => {
  assert.deepEqual(summarize(buildGitChangeRows(changes, { mode: "list" })), [
    "file:README.md@0",
    "file:src/b.ts@0",
    "file:src/a.ts@0",
    "file:src/nested/deep.ts@0",
    "file:docs/guide.md@0",
  ]);
});

test("tree mode groups by folder with totals; root files come last", () => {
  assert.deepEqual(summarize(buildGitChangeRows(changes, { mode: "tree" })), [
    "folder:docs@0 n=1 +1 -0",
    "file:docs/guide.md@1",
    "folder:src@0 n=3 +12 -7",
    "file:src/b.ts@1",
    "file:src/a.ts@1",
    "folder:src/nested@1 n=1 +4 -4",
    "file:src/nested/deep.ts@2",
    "file:README.md@0",
  ]);
});

test("a collapsed folder keeps its row with totals and hides its subtree", () => {
  const rows = buildGitChangeRows(changes, {
    mode: "tree",
    collapsedFolders: new Set(["src"]),
  });
  assert.deepEqual(summarize(rows), [
    "folder:docs@0 n=1 +1 -0",
    "file:docs/guide.md@1",
    "folder:src@0 n=3 +12 -7 (collapsed)",
    "file:README.md@0",
  ]);
});

test("collapsing a nested folder hides only that subtree", () => {
  const rows = buildGitChangeRows(changes, {
    mode: "tree",
    collapsedFolders: new Set(["src/nested"]),
  });
  assert.deepEqual(summarize(rows), [
    "folder:docs@0 n=1 +1 -0",
    "file:docs/guide.md@1",
    "folder:src@0 n=3 +12 -7",
    "file:src/b.ts@1",
    "file:src/a.ts@1",
    "folder:src/nested@1 n=1 +4 -4 (collapsed)",
    "file:README.md@0",
  ]);
});
