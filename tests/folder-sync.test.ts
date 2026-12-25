import test from "node:test";
import assert from "node:assert/strict";
import {
  type FileMeta,
  type FolderSyncOptions,
  matchesSkipRules,
  generateFolderSyncPlan,
  filterSyncPlanEntries,
} from "../packages/shared/src/folderSync.js";

test("matchesSkipRules: matches extensions and directories accurately", () => {
  const rules = [".git", "node_modules", "*.tmp", "*.log"];
  assert.equal(matchesSkipRules("node_modules/package/index.js", rules), true);
  assert.equal(matchesSkipRules(".git/HEAD", rules), true);
  assert.equal(matchesSkipRules("scratch/dump.tmp", rules), true);
  assert.equal(matchesSkipRules("src/index.ts", rules), false);
});

test("generateFolderSyncPlan: creates, updates, skips, and deletes accurately", () => {
  const sourceFiles: FileMeta[] = [
    { relativePath: "src/new-file.ts", size: 500, mtimeMs: 2000 },
    { relativePath: "src/changed.ts", size: 1200, mtimeMs: 3000 },
    { relativePath: "src/same.ts", size: 800, mtimeMs: 1000 },
    { relativePath: "temp.tmp", size: 100, mtimeMs: 1000 },
  ];

  const destFiles: FileMeta[] = [
    { relativePath: "src/changed.ts", size: 1000, mtimeMs: 1500 },
    { relativePath: "src/same.ts", size: 800, mtimeMs: 1000 },
    { relativePath: "orphan.ts", size: 250, mtimeMs: 500 },
  ];

  const options: FolderSyncOptions = {
    direction: "source-to-destination",
    deleteOrphans: true,
    skipRules: ["*.tmp"],
  };

  const plan = generateFolderSyncPlan("/src", "/dst", sourceFiles, destFiles, options);

  assert.equal(plan.summary.filesToCreate, 1); // new-file.ts
  assert.equal(plan.summary.filesToUpdate, 1); // changed.ts
  assert.equal(plan.summary.filesToDelete, 1); // orphan.ts
  assert.equal(plan.summary.filesSkipped, 2); // same.ts and temp.tmp
  assert.equal(plan.summary.bytesToTransfer, 1700); // 500 + 1200

  const createEntry = plan.entries.find((e) => e.relativePath === "src/new-file.ts");
  assert.ok(createEntry);
  assert.equal(createEntry.action, "create");

  const deleteEntry = plan.entries.find((e) => e.relativePath === "orphan.ts");
  assert.ok(deleteEntry);
  assert.equal(deleteEntry.action, "delete");
});

test("filterSyncPlanEntries: filters by action and search query", () => {
  const entries = [
    { relativePath: "src/one.ts", action: "create" as const, reason: "new" },
    { relativePath: "src/two.ts", action: "update" as const, reason: "changed" },
    { relativePath: "docs/readme.md", action: "skip" as const, reason: "same" },
  ];

  const createdOnly = filterSyncPlanEntries(entries, "", "create");
  assert.equal(createdOnly.length, 1);
  assert.equal(createdOnly[0].relativePath, "src/one.ts");

  const searchTwo = filterSyncPlanEntries(entries, "two", "all");
  assert.equal(searchTwo.length, 1);
  assert.equal(searchTwo[0].relativePath, "src/two.ts");
});
