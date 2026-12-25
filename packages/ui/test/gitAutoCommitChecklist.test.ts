// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/gitAutoCommitChecklist.test.ts
// specs/auto-commit.md "Validation checklist": the settings rows that are saved, and the per-item
// results shown after an automatic commit's outcome.
import assert from "node:assert/strict";
import test from "node:test";
import { autoCommitSettingsSchema } from "@orvlet/shared";
import { checklistForSave, describeAutoCommitChecks } from "../src/settings/GitAutoCommitSection.js";

test("only filled rows are saved, trimmed, and they pass the Host's schema", () => {
  const saved = checklistForSave([
    { name: " schema ", command: " node scripts/check-schema.mjs " },
    { name: "", command: "pnpm lint" },
    { name: "tests", command: "pnpm test" },
  ]);
  assert.deepEqual(saved, [
    { name: "schema", command: "node scripts/check-schema.mjs" },
    { name: "tests", command: "pnpm test" },
  ]);
  assert.ok(autoCommitSettingsSchema.safeParse({ enabled: true, checklist: saved }).success);
  assert.ok(!autoCommitSettingsSchema.safeParse({ enabled: true, checklist: [...saved, ...saved] }).success, "duplicate names");
  // The single check is reported as "check": no checklist item may share that name beside it.
  assert.ok(autoCommitSettingsSchema.safeParse({ enabled: true, checklist: [{ name: "check", command: "true" }] }).success);
  assert.ok(
    !autoCommitSettingsSchema.safeParse({ enabled: true, verifyCommand: "pnpm test", checklist: [{ name: "check", command: "true" }] }).success,
    "a checklist item named check beside the single check",
  );
});

test("each item's result is described after the outcome", () => {
  assert.equal(
    describeAutoCommitChecks([
      { name: "schema", status: "passed", exitCode: 0 },
      { name: "lint", status: "failed", exitCode: 1 },
      { name: "tests", status: "not-run" },
    ]),
    "schema passed · lint failed (exit 1) · tests not run",
  );
});
