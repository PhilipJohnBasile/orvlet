// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidebarCustomization.test.ts
// specs/sidebar-organization.md, "Customize sidebar": order, visibility and pinned shortcuts are
// persisted per profile, read tolerantly, seeded once from the legacy order, and reset.
import assert from "node:assert/strict";
import test from "node:test";
import {
  SIDEBAR_CUSTOMIZATION_STORAGE_KEY,
  defaultSidebarCustomization,
  moveSidebarSection,
  moveSidebarShortcut,
  normalizeSidebarCustomization,
  readSidebarCustomization,
  reorderSidebarSection,
  resetSidebarCustomization,
  setSidebarSectionHidden,
  setSidebarShortcutPinned,
  writeSidebarCustomization,
  type SidebarCustomizationStorage,
} from "../src/lib/sidebarCustomization.js";

function memoryStorage(initial: Record<string, string> = {}): SidebarCustomizationStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

test("changes persist and read back in the same profile", () => {
  const storage = memoryStorage();
  let value = readSidebarCustomization(storage);
  assert.deepEqual(value, defaultSidebarCustomization());
  value = moveSidebarSection(value, "pinned", 1);
  value = setSidebarSectionHidden(value, "conversations", true);
  value = setSidebarShortcutPinned(value, "automations", false);
  value = moveSidebarShortcut(value, "plugins", -1);
  writeSidebarCustomization(storage, value);
  const reread = readSidebarCustomization(storage);
  assert.deepEqual(reread.sectionOrder, ["projects", "pinned", "conversations"]);
  assert.deepEqual(reread.hiddenSections, ["conversations"]);
  assert.deepEqual(reread.pinnedShortcuts, ["plugins", "agentManager"]);
  // Pinning adds the shortcut after the pinned ones; pinning a pinned one changes nothing.
  assert.deepEqual(setSidebarShortcutPinned(reread, "automations", true).pinnedShortcuts, ["plugins", "agentManager", "automations"]);
  assert.equal(setSidebarShortcutPinned(reread, "plugins", true), reread);
  // Moving past either end changes nothing; showing a section again removes it from the hidden list.
  assert.equal(moveSidebarSection(reread, "projects", -1), reread);
  assert.deepEqual(setSidebarSectionHidden(reread, "conversations", false).hiddenSections, []);
});

test("drag reordering moves a section to the target's place", () => {
  const value = defaultSidebarCustomization();
  assert.deepEqual(reorderSidebarSection(value, "conversations", "projects").sectionOrder, ["pinned", "conversations", "projects"]);
  assert.deepEqual(reorderSidebarSection(value, "pinned", "conversations").sectionOrder, ["projects", "conversations", "pinned"]);
  assert.equal(reorderSidebarSection(value, "bogus", "projects"), value);
});

test("stored values are read tolerantly", () => {
  assert.deepEqual(
    normalizeSidebarCustomization({ sectionOrder: ["conversations", "bogus", "conversations"], hiddenSections: ["x", "pinned"], pinnedShortcuts: ["plugins", "nope"] }),
    { version: 1, sectionOrder: ["conversations", "pinned", "projects"], hiddenSections: ["pinned"], pinnedShortcuts: ["plugins"] },
  );
  assert.deepEqual(normalizeSidebarCustomization("garbage"), defaultSidebarCustomization());
  assert.deepEqual(normalizeSidebarCustomization({ pinnedShortcuts: "all" }).pinnedShortcuts, [
    "agentManager",
    "automations",
    "plugins",
  ]);
  const broken = memoryStorage({ [SIDEBAR_CUSTOMIZATION_STORAGE_KEY]: "{ not json" });
  assert.deepEqual(readSidebarCustomization(broken), defaultSidebarCustomization());
  assert.deepEqual(readSidebarCustomization(null), defaultSidebarCustomization());
});

test("the earlier Projects / No project order seeds the order once, and Reset forgets everything", () => {
  const storage = memoryStorage({
    "orvlet-sidebar-purpose-section-preferences": JSON.stringify({ sectionOrder: ["conversations", "projects"] }),
  });
  assert.deepEqual(readSidebarCustomization(storage).sectionOrder, ["pinned", "conversations", "projects"]);
  writeSidebarCustomization(storage, setSidebarSectionHidden(readSidebarCustomization(storage), "pinned", true));
  assert.deepEqual(readSidebarCustomization(storage).hiddenSections, ["pinned"]);
  assert.deepEqual(resetSidebarCustomization(storage), defaultSidebarCustomization());
  assert.equal(storage.data.has(SIDEBAR_CUSTOMIZATION_STORAGE_KEY), false);
});
