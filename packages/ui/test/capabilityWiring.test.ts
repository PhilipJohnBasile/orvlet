// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/capabilityWiring.test.ts
// Wiring rule (specs/ui-wiring-rule.md): each registered capability has a palette command or a home surface that exists.
import assert from "node:assert/strict";
import test from "node:test";
import { CAPABILITY_EXEMPTIONS, CAPABILITY_REGISTRY, findWiringGaps } from "../src/lib/capabilityRegistry.js";
import { createQuickPickCommands } from "../src/quickpick/quickPickCommands.js";
import { createSettingsPageConfig } from "../src/settings/settingsPageConfig.js";

const noop = () => {};
const handlers = new Proxy({}, { get: () => noop }) as never;
const paletteIds = new Set(
  createQuickPickCommands({
    allowOpenWorkspace: true,
    supportsExportLogs: true,
    isSidebarVisible: true,
    themeTarget: "dark",
    shortcuts: { newTask: "", openWorkspace: "", toggleSidebar: "", toggleTerminal: "" },
    handlers,
  }).map((command) => command.id),
);
const sectionIds = new Set<string>(
  createSettingsPageConfig({ isDesktop: true, isMacDesktop: true }).settingsSections.map((s) => s.id),
);

test("registry entries are unique", () => {
  const ids = CAPABILITY_REGISTRY.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("every capability has an existing palette command or home surface", () => {
  const exempt = new Set(CAPABILITY_EXEMPTIONS.map((e) => e.id));
  for (const entry of CAPABILITY_REGISTRY) {
    if (exempt.has(entry.id)) continue;
    assert.ok(entry.paletteCommandId || entry.homeSurface, `${entry.id} has no palette command or home surface`);
    if (entry.paletteCommandId) {
      assert.ok(paletteIds.has(entry.paletteCommandId), `${entry.id}: palette command ${entry.paletteCommandId} does not exist`);
    }
    if (entry.homeSurface) {
      assert.ok(sectionIds.has(entry.homeSurface.sectionId), `${entry.id}: settings section ${entry.homeSurface.sectionId} does not exist`);
    }
  }
});

test("every settings section is registered as a capability", () => {
  const registered = new Set(CAPABILITY_REGISTRY.map((entry) => entry.id));
  for (const id of sectionIds) assert.ok(registered.has(id), `settings section ${id} is missing from the capability registry`);
});

test("exemptions are few, justified and refer to registered capabilities", () => {
  assert.ok(CAPABILITY_EXEMPTIONS.length <= 5);
  const registered = new Set(CAPABILITY_REGISTRY.map((entry) => entry.id));
  for (const e of CAPABILITY_EXEMPTIONS) {
    assert.ok(e.reason.trim().length >= 20, `${e.id}: reason too short`);
    assert.ok(registered.has(e.id), `${e.id}: not registered`);
  }
});

test("the real registry has no wiring gaps", () => {
  assert.deepEqual(findWiringGaps(CAPABILITY_REGISTRY, CAPABILITY_EXEMPTIONS, paletteIds, sectionIds), []);
});

test("the rule fails when a capability loses its palette command and home surface, names a missing command, or a section is unregistered", () => {
  const broken = [
    ...CAPABILITY_REGISTRY.filter((entry) => entry.id !== "usage"),
    { id: "usage", paletteCommandId: null, homeSurface: null },
    { id: "ghost-command", paletteCommandId: "does-not-exist", homeSurface: null },
  ];
  const gaps = findWiringGaps(broken, CAPABILITY_EXEMPTIONS, paletteIds, sectionIds);
  assert.ok(gaps.some((gap) => gap.startsWith("usage has no palette command or home surface")), gaps.join("; "));
  assert.ok(gaps.some((gap) => gap.includes("does-not-exist")), gaps.join("; "));
  const missing = findWiringGaps(CAPABILITY_REGISTRY.filter((entry) => entry.id !== "general"), CAPABILITY_EXEMPTIONS, paletteIds, sectionIds);
  assert.ok(missing.some((gap) => gap.includes("section general is missing")), missing.join("; "));
});
