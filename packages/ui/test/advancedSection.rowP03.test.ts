// specs/ui-redesign.md "P0-3". Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/advancedSection.rowP03.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { ADVANCED_ROWS, filterAdvancedRows } from "../src/settings/AdvancedSection.js";
import { SETTINGS_SECTION_HOMES } from "../src/lib/settingsRedirects.js";

test("the page lists the stacked Advanced sections in page order", () => {
  assert.deepEqual(
    ADVANCED_ROWS.map((row) => row.section),
    ["engineApi", "shareSetup", "agentBehavior", "auditLog", "experimental", "hooks", "appCli", "sidecars", "diagnostics", "learnedShortcuts"],
  );
});

test("every listed row has its new home on the Advanced page", () => {
  for (const row of ADVANCED_ROWS) {
    const home = SETTINGS_SECTION_HOMES[row.section];
    assert.equal(home.kind, "page", row.section);
    assert.ok(home.kind === "page" && home.page === "advanced", row.section);
  }
});

test("search filters by title and description words", () => {
  assert.deepEqual(filterAdvancedRows("hooks").map((row) => row.section), ["hooks"]);
  assert.ok(filterAdvancedRows("log").some((row) => row.section === "auditLog"));
  assert.deepEqual(filterAdvancedRows("zzz"), []);
  assert.equal(filterAdvancedRows("").length, ADVANCED_ROWS.length);
});
