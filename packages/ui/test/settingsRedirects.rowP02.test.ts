// specs/ui-redesign.md "P0-2". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/settingsRedirects.rowP02.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  NEW_SETTINGS_PAGES,
  SETTINGS_HOME_SURFACES,
  NEW_PAGE_ENTRY_SECTIONS,
  SETTINGS_SECTION_HOMES,
  sectionsForNewPage,
  normalizeUiLayout,
  resolveSettingsDeepLink,
} from "../src/lib/settingsRedirects.js";

const navigationSource = readFileSync(new URL("../src/lib/settingsNavigation.ts", import.meta.url), "utf8");
const sectionIds = [...navigationSource.slice(0, navigationSource.indexOf("type SettingsPluginTabTarget")).matchAll(/"(\w+)"/gu)].map((m) => m[1]!);

test("every settings section id has a home (parsed from settingsNavigation.ts)", () => {
  assert.ok(sectionIds.length >= 50, `parsed ${sectionIds.length} ids`);
  for (const id of sectionIds) assert.ok(SETTINGS_SECTION_HOMES[id as keyof typeof SETTINGS_SECTION_HOMES], `no home for ${id}`);
  assert.equal(Object.keys(SETTINGS_SECTION_HOMES).length, new Set(sectionIds).size, "no home for an id that does not exist");
});

test("every home is one of the six pages or a known surface, with a note", () => {
  for (const [id, home] of Object.entries(SETTINGS_SECTION_HOMES)) {
    assert.ok(home.note.length > 0, id);
    if (home.kind === "page") assert.ok((NEW_SETTINGS_PAGES as readonly string[]).includes(home.page), id);
    else assert.ok((SETTINGS_HOME_SURFACES as readonly string[]).includes(home.surface), id);
  }
});

test("the new layout opens the home; unknown ids open General", () => {
  for (const id of sectionIds) {
    const target = resolveSettingsDeepLink(id, "new");
    assert.notEqual(target.kind, "section", id);
  }
  assert.deepEqual(resolveSettingsDeepLink("modelLibrary", "new"), { kind: "surface", surface: "models", from: "modelLibrary", note: "Models: Get models" });
  assert.deepEqual(resolveSettingsDeepLink("hooks", "new"), { kind: "page", page: "advanced", from: "hooks" });
  assert.deepEqual(resolveSettingsDeepLink("no-such-section", "new"), { kind: "page", page: "general", from: "no-such-section" });
});

test("P6-3: every stored layout value, valid or not, reads as new", () => {
  for (const value of ["new", "classic", undefined, null, "", "NEW", 1, {}]) assert.equal(normalizeUiLayout(value), "new");
});

test("P6-1: every previous section id is reachable in the new layout (on a page or on a surface)", () => {
  const stacked = new Set<string>(NEW_SETTINGS_PAGES.flatMap((page) => sectionsForNewPage(page)));
  for (const id of sectionIds) {
    const target = resolveSettingsDeepLink(id, "new");
    if (target.kind === "page") assert.ok(stacked.has(id), `${id} is not stacked on page ${target.page}`);
    else assert.equal(target.kind, "surface", id);
  }
  // A page stacks only sections whose home is that page, once each.
  const all = NEW_SETTINGS_PAGES.flatMap((page) => sectionsForNewPage(page));
  assert.equal(all.length, new Set(all).size);
  for (const page of NEW_SETTINGS_PAGES) {
    assert.equal(sectionsForNewPage(page)[0], NEW_PAGE_ENTRY_SECTIONS[page]);
    for (const id of sectionsForNewPage(page)) assert.deepEqual(resolveSettingsDeepLink(id, "new"), { kind: "page", page, from: id });
  }
});

test("the new layout lands retired sections on their page's section; surfaces stay put", async () => {
  const { newLayoutLandingSection } = await import("../src/lib/settingsRedirects.js");
  assert.equal(newLayoutLandingSection("hooks"), "advanced");
  assert.equal(newLayoutLandingSection("shortcuts"), "shortcuts");
  assert.equal(newLayoutLandingSection("dataStorage"), "privacy");
  assert.equal(newLayoutLandingSection("whatsNew"), "whatsNew");
  assert.equal(newLayoutLandingSection("modelLibrary"), "modelLibrary");
  assert.equal(newLayoutLandingSection("advanced"), "advanced");
});

import { consumeUsageChipRequest, observeUsageChipRequest, requestOpenUsageChip } from "../src/lib/usageChipRequest.js";
import { redirectsToUsageChip } from "../src/lib/settingsRedirects.js";

test("row 2945: only the usage section redirects to the chip, only in the new layout", () => {
  assert.equal(redirectsToUsageChip("usage", "new"), true);
  assert.equal(redirectsToUsageChip("usage", "classic"), false);
  assert.equal(redirectsToUsageChip("general", "new"), false);
  assert.equal(redirectsToUsageChip("hooks", "new"), false);
  assert.equal(redirectsToUsageChip("terminal", "new"), false);
});

test("row 2945: the usage chip request is one-shot and notifies observers", () => {
  assert.equal(consumeUsageChipRequest(), false);
  let calls = 0;
  const stop = observeUsageChipRequest(() => {
    calls += 1;
  });
  requestOpenUsageChip();
  assert.equal(calls, 1);
  assert.equal(consumeUsageChipRequest(), true);
  assert.equal(consumeUsageChipRequest(), false);
  stop();
  requestOpenUsageChip();
  assert.equal(calls, 1);
  assert.equal(consumeUsageChipRequest(), true);
});

import {
  consumeTerminalSettingsRequest,
  hasTerminalSettingsRequest,
  observeTerminalSettingsRequest,
  requestOpenTerminalSettings,
} from "../src/lib/terminalSettingsRequest.js";
import { redirectsToTerminalMenu } from "../src/lib/settingsRedirects.js";

test("row 2942: only the terminal section redirects to the terminal menu, only in the new layout", () => {
  assert.equal(redirectsToTerminalMenu("terminal", "new"), true);
  assert.equal(redirectsToTerminalMenu("terminal", "classic"), false);
  assert.equal(redirectsToTerminalMenu("browser", "new"), false);
  assert.equal(redirectsToTerminalMenu("usage", "new"), false);
  assert.equal(redirectsToTerminalMenu("general", "new"), false);
});

test("row 2942: the terminal settings request is one-shot, peekable and notifies observers", () => {
  assert.equal(consumeTerminalSettingsRequest(), false);
  let calls = 0;
  const stop = observeTerminalSettingsRequest(() => {
    calls += 1;
  });
  requestOpenTerminalSettings();
  assert.equal(calls, 1);
  assert.equal(hasTerminalSettingsRequest(), true);
  assert.equal(consumeTerminalSettingsRequest(), true);
  assert.equal(consumeTerminalSettingsRequest(), false);
  stop();
  requestOpenTerminalSettings();
  assert.equal(calls, 1);
  assert.equal(consumeTerminalSettingsRequest(), true);
});
