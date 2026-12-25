// Settings A–Z index model (specs/feature-discoverability.md): completeness against the typed
// homes record, stable A–Z order, and title/note filtering. Run: node --import tsx --test tests/settings-index.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { buildSettingsIndexRows, filterSettingsIndexRows, groupSettingsIndexRows } from "../packages/ui/src/lib/settingsIndex.ts";
import { SETTINGS_SECTION_HOMES } from "../packages/ui/src/lib/settingsRedirects.ts";
import type { SettingsSectionId } from "../packages/ui/src/lib/settingsNavigation.ts";

const everySection = (Object.keys(SETTINGS_SECTION_HOMES) as SettingsSectionId[]).map((id) => ({
  id,
  title: id,
}));

test("every section with a home appears exactly once in the index", () => {
  const rows = buildSettingsIndexRows(everySection);
  assert.equal(rows.length, everySection.length);
  assert.equal(new Set(rows.map((row) => row.sectionId)).size, everySection.length);
  for (const row of rows) assert.deepEqual(row.home, SETTINGS_SECTION_HOMES[row.sectionId]);
});

test("rows are sorted A-Z by title with a stable tiebreak", () => {
  const rows = buildSettingsIndexRows([
    { id: "voice", title: "Voice" },
    { id: "general", title: "General" },
    { id: "advanced", title: "General" },
    { id: "appearance", title: "Appearance" },
  ]);
  assert.deepEqual(
    rows.map((row) => row.sectionId),
    ["appearance", "advanced", "general", "voice"],
  );
});

test("filter matches titles and home notes, case-insensitively", () => {
  const rows = buildSettingsIndexRows(everySection);
  const byNote = filterSettingsIndexRows(rows, "composer microphone");
  assert.deepEqual(byNote.map((row) => row.sectionId), ["voice"]);
  const byTitle = filterSettingsIndexRows(rows, "VOICE");
  assert.ok(byTitle.some((row) => row.sectionId === "voice"));
  assert.equal(filterSettingsIndexRows(rows, "   ").length, rows.length);
  assert.equal(filterSettingsIndexRows(rows, "no-such-setting-xyz").length, 0);
});

test("rows group under sentence-case headings: pages first, then surfaces, every row once", () => {
  const rows = buildSettingsIndexRows(everySection);
  const groups = groupSettingsIndexRows(rows);
  assert.equal(groups.reduce((count, group) => count + group.rows.length, 0), rows.length);
  assert.equal(groups[0]?.label, "General", "the first page group leads");
  for (const group of groups) {
    assert.ok(group.label.length > 1 && group.label !== group.label.toUpperCase(), `a word heading, not a letter: ${group.label}`);
    // Each page group puts its own primary section first, then sorts remaining rows A-Z.
    const rest = group.rows[0]?.home.kind === "page" && group.rows[0].sectionId === group.rows[0].home.page
      ? group.rows.slice(1)
      : group.rows;
    assert.deepEqual(rest.map((row) => row.title), rest.map((row) => row.title).toSorted((a, b) => a.localeCompare(b)), "A-Z inside a group");
  }
  const voice = groups.find((group) => group.rows.some((row) => row.sectionId === "voice"));
  assert.equal(voice?.label, "Composer");
});
