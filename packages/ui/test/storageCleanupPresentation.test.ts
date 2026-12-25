// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
// specs/storage-cleanup.md: selection defaults, sizes and outcomes of the cleanup preview.
import assert from "node:assert/strict";
import test from "node:test";
import { STORAGE_CLEANUP_GROUP_IDS, type StorageCleanupPreview, type StorageCleanupProgress } from "@orvlet/shared";
import enUS from "../src/i18n/locales/en-US.js";
import {
  defaultStorageCleanupSelection,
  selectedStorageCleanupBytes,
  storageCleanupGroupDescriptionId,
  storageCleanupGroupTitleId,
  storageCleanupOutcome,
  storageCleanupPercent,
  storageCleanupRunGroups,
} from "../src/resource-manager/storage/storageCleanupPresentation.js";

const preview: StorageCleanupPreview = {
  previewId: "p1",
  createdAt: 0,
  totalBytes: 600,
  errors: [],
  groups: [
    { id: "caches", bytes: 100, fileCount: 2, entries: [], moreEntryCount: 0, selectedByDefault: true },
    { id: "oldLogs", bytes: 0, fileCount: 0, entries: [], moreEntryCount: 0, selectedByDefault: true },
    { id: "tempExports", bytes: 200, fileCount: 1, entries: [], moreEntryCount: 0, selectedByDefault: true },
    { id: "staleRuntimeCopies", bytes: 0, fileCount: 0, entries: [], moreEntryCount: 0, selectedByDefault: true },
    { id: "orphanedWorktrees", bytes: 300, fileCount: 9, entries: [], moreEntryCount: 0, selectedByDefault: false },
  ],
};

const progress = (patch: Partial<StorageCleanupProgress>): StorageCleanupProgress => ({
  runId: "r",
  previewId: "p1",
  status: "complete",
  processedCount: 3,
  totalCount: 3,
  freedBytes: 300,
  deletedCount: 3,
  skippedCount: 0,
  failures: [],
  ...patch,
});

test("non-empty groups start selected except orphaned worktrees", () => {
  const selection = defaultStorageCleanupSelection(preview);
  assert.deepEqual([...selection].sort(), ["caches", "tempExports"]);
  assert.equal(selectedStorageCleanupBytes(preview, selection), 300);
  selection.add("orphanedWorktrees");
  selection.add("oldLogs");
  // Empty groups are never sent to a run.
  assert.deepEqual(storageCleanupRunGroups(preview, selection), ["caches", "tempExports", "orphanedWorktrees"]);
});

test("progress and outcome", () => {
  assert.equal(storageCleanupPercent(progress({ status: "running", processedCount: 1, totalCount: 4 })), 25);
  assert.equal(storageCleanupPercent(progress({ status: "running", totalCount: 0, processedCount: 0 })), 0);
  assert.equal(storageCleanupOutcome(progress({})), "freed");
  assert.equal(storageCleanupOutcome(progress({ deletedCount: 0 })), "nothing");
  assert.equal(storageCleanupOutcome(progress({ failures: [{ path: "a", code: "EPERM" }] })), "partial");
  assert.equal(storageCleanupOutcome(progress({ status: "cancelled" })), "cancelled");
  assert.equal(storageCleanupOutcome(progress({ status: "failed" })), "failed");
});

test("every group and outcome has English copy", () => {
  const messages = enUS as Record<string, string>;
  for (const id of STORAGE_CLEANUP_GROUP_IDS) {
    assert.ok(messages[storageCleanupGroupTitleId(id)], id);
    assert.ok(messages[storageCleanupGroupDescriptionId(id)], id);
  }
  for (const outcome of ["nothing", "freed", "partial", "cancelled", "failed"]) {
    assert.ok(messages[`resourceManager.storage.cleanup.outcome.${outcome}`], outcome);
  }
  assert.doesNotMatch(messages["resourceManager.storage.categoryDescription.toolOutputs"] ?? "", /not cleanable yet/);
});
