// Run with: CI=true pnpm exec tsx --test packages/ui/test/onboardingRuntime.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { ONBOARDING_RUNTIME_CHOICES, onboardingAdvancedTrioRows, onboardingModelRows } from "../src/onboarding/onboardingRuntime.js";

test("three runtime choices, engine needs no settings hint, and non-engine routes carry actionable Models destinations", () => {
  assert.deepEqual(ONBOARDING_RUNTIME_CHOICES.map((c) => c.id), ["engine", "ollama", "other"]);
  const [engine, ollama, other] = ONBOARDING_RUNTIME_CHOICES;
  assert.equal(engine!.settingsHint, null);
  assert.equal(engine!.settingsSection, null);
  assert.equal(engine!.settingsActionLabel, null);

  assert.equal(ollama!.settingsSection, "localModels");
  assert.equal(ollama!.settingsActionLabel, "Open Local models");
  assert.match(ollama!.settingsHint ?? "", /Models → Local models/u);
  assert.doesNotMatch(ollama!.settingsHint ?? "", /Settings →/u);

  assert.equal(other!.settingsSection, "modelProvider");
  assert.equal(other!.settingsActionLabel, "Open Model settings");
  assert.match(other!.settingsHint ?? "", /Models → Model settings/u);
  assert.doesNotMatch(other!.settingsHint ?? "", /Settings →/u);
});

test("model rows: only missing builds are downloadable", () => {
  const big = 128 * 1024 ** 3;
  const rows = onboardingModelRows({ modelIds: [], downloadingRepositories: ["RecursiveSI/flint-int4"], memoryTotalBytes: big });
  assert.equal(rows.length, 3);
  assert.equal(rows[0]!.state, "downloading");
  assert.equal(rows[0]!.canDownload, false);
  assert.equal(rows[1]!.state, "missing");
  assert.equal(rows[1]!.canDownload, true);
});

test("tiny memory marks builds unavailable with a note", () => {
  const rows = onboardingModelRows({ modelIds: [], downloadingRepositories: [], memoryTotalBytes: 4 * 1024 ** 3 });
  const unavailable = rows.filter((r) => r.state === "unavailable");
  assert.ok(unavailable.length > 0);
  assert.ok(unavailable.every((r) => !r.canDownload && r.note));
});

test("first-run rank 24: every trio row carries a size and a licence, and the Advanced rows leave out roles this Mac cannot run", () => {
  const big = onboardingModelRows({ modelIds: [], downloadingRepositories: [], memoryTotalBytes: 128 * 1024 ** 3 });
  assert.equal(onboardingAdvancedTrioRows(big).length, 3);
  for (const row of big) {
    assert.match(row.sizeLabel, /^about \d+(\.\d)? GB$/u);
    assert.ok(row.license.trim().length > 0);
  }
  const small = onboardingModelRows({ modelIds: [], downloadingRepositories: [], memoryTotalBytes: 16 * 1024 ** 3 });
  assert.deepEqual(onboardingAdvancedTrioRows(small), []);
  const mid = onboardingModelRows({ modelIds: [], downloadingRepositories: [], memoryTotalBytes: 64 * 1024 ** 3 });
  assert.deepEqual(onboardingAdvancedTrioRows(mid).map((row) => row.role), ["fast", "comparison"]);
});
