// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
// specs/storage-cleanup.md "Per-category Clean": no category is deleted by one click.
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import {
  storageCategoryCleanAction,
  storageCategoryConfirmDescriptionId,
} from "../src/resource-manager/storage/storageCategoryPresentation.js";

test("every cleanable category asks for confirmation first", () => {
  assert.equal(storageCategoryCleanAction({ cleanability: "safe", bytes: 1024 }), "confirm");
  assert.equal(storageCategoryCleanAction({ cleanability: "confirm", bytes: 1024 }), "confirm");
  assert.equal(storageCategoryCleanAction({ cleanability: "none", bytes: 1024 }), "none");
  assert.equal(storageCategoryCleanAction({ cleanability: "safe", bytes: 0 }), "none");
  assert.equal(storageCategoryCleanAction(undefined), "none");
});

test("each cleanable category has a confirmation description", () => {
  const messages = enUS as Record<string, string>;
  for (const id of ["subagentTranscripts", "modelTrajectory", "devTraces", "logs", "backups", "exports"] as const) {
    const message = messages[storageCategoryConfirmDescriptionId(id)];
    assert.ok(message && /cannot be undone/.test(message), id);
  }
});
