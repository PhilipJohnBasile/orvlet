// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/layoutPresets.row2101.test.tsx
// Named window layout presets (specs/layout-presets.md, ledger row 2101).
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BALANCED_PRESET_ID,
  BUILT_IN_LAYOUT_PRESETS,
  MAX_USER_LAYOUT_PRESETS,
  appliedLayoutPresetId,
  deleteUserLayoutPreset,
  layoutFramesMatch,
  resolveLayoutPreset,
  sanitizeUserLayoutPresets,
  saveUserLayoutPreset,
} from "../src/lib/layoutPresets.js";
import {
  DEFAULT_SIDE_PANE_REGION_LAYOUT,
  useSidePaneRegionLayoutStore,
  type SidePaneRegionLayout,
} from "../src/lib/sidePaneRegionLayoutStore.js";
import { LayoutPresetsGroup } from "../src/settings/LayoutPresetsGroup.js";

const withFrame = (frame: Partial<SidePaneRegionLayout>): SidePaneRegionLayout => ({
  ...DEFAULT_SIDE_PANE_REGION_LAYOUT,
  ...frame,
});

test("three built-in presets exist and the default layout is Balanced", () => {
  assert.deepEqual(BUILT_IN_LAYOUT_PRESETS.map((preset) => preset.name), ["Balanced", "Focus", "Review"]);
  assert.equal(appliedLayoutPresetId(DEFAULT_SIDE_PANE_REGION_LAYOUT, []), BALANCED_PRESET_ID);
});

test("the applied mark follows the live layout, including saved presets", () => {
  const focus = BUILT_IN_LAYOUT_PRESETS[1]!.frame;
  assert.equal(appliedLayoutPresetId(withFrame({ ...focus }), []), "focus");
  assert.equal(appliedLayoutPresetId(withFrame({ lowerRatio: 0.66 }), []), null);
  const saved = saveUserLayoutPreset([], "Wide", withFrame({ lowerRatio: 0.66 }), () => "u1");
  assert.ok(saved.ok);
  assert.equal(appliedLayoutPresetId(withFrame({ lowerRatio: 0.66 }), saved.presets), "u1");
  // The suggestion flag and lower-kind order do not affect matching.
  assert.ok(
    layoutFramesMatch(
      { dock: "right", direction: "vertical", lowerRatio: 0.5, lowerKinds: ["git", "browser"] },
      { dock: "right", direction: "vertical", lowerRatio: 0.5, lowerKinds: ["browser", "git"] },
    ),
  );
});

test("saving validates names, duplicates and the bound", () => {
  assert.equal(saveUserLayoutPreset([], "   ", DEFAULT_SIDE_PANE_REGION_LAYOUT, () => "x").ok, false);
  assert.equal(saveUserLayoutPreset([], "balanced", DEFAULT_SIDE_PANE_REGION_LAYOUT, () => "x").ok, false);
  const first = saveUserLayoutPreset([], "  Mine   one ", DEFAULT_SIDE_PANE_REGION_LAYOUT, () => "a");
  assert.ok(first.ok);
  assert.equal(first.presets[0]!.name, "Mine one");
  assert.equal(saveUserLayoutPreset(first.presets, "MINE ONE", DEFAULT_SIDE_PANE_REGION_LAYOUT, () => "b").ok, false);
  let full: ReturnType<typeof sanitizeUserLayoutPresets> = [];
  for (let index = 0; index < MAX_USER_LAYOUT_PRESETS; index += 1) {
    const result = saveUserLayoutPreset(full, `P${index}`, DEFAULT_SIDE_PANE_REGION_LAYOUT, () => `id${index}`);
    assert.ok(result.ok);
    full = result.presets;
  }
  assert.equal(saveUserLayoutPreset(full, "One more", DEFAULT_SIDE_PANE_REGION_LAYOUT, () => "z").ok, false);
  assert.equal(deleteUserLayoutPreset(full, "id0").length, MAX_USER_LAYOUT_PRESETS - 1);
});

test("stored presets are sanitized and unusable entries dropped", () => {
  const cleaned = sanitizeUserLayoutPresets([
    { id: "a", name: "Ok", frame: { dock: "left", direction: "horizontal", lowerKinds: ["git", "nope"], lowerRatio: 9 } },
    { id: "a", name: "Duplicate id", frame: {} },
    { id: "", name: "No id", frame: {} },
    { id: "c", name: "", frame: {} },
    "junk",
  ]);
  assert.equal(cleaned.length, 1);
  assert.deepEqual(cleaned[0]!.frame, { dock: "left", direction: "horizontal", lowerKinds: ["git"], lowerRatio: 0.8 });
  assert.deepEqual(sanitizeUserLayoutPresets("nope"), []);
  assert.equal(resolveLayoutPreset([], "review")?.name, "Review");
  assert.equal(resolveLayoutPreset([], "missing"), null);
});

test("applyFrame replaces the frame and keeps the suggestion flag", () => {
  const store = useSidePaneRegionLayoutStore;
  store.getState().markSuggestionOffered();
  store.getState().applyFrame(BUILT_IN_LAYOUT_PRESETS[2]!.frame);
  const state = store.getState();
  assert.equal(state.dock, "left");
  assert.deepEqual(state.lowerKinds, ["bash-output", "background-tasks"]);
  assert.equal(state.suggestionOffered, true);
  assert.equal(appliedLayoutPresetId(state, []), "review");
  store.getState().applyFrame(BUILT_IN_LAYOUT_PRESETS[0]!.frame);
  assert.equal(appliedLayoutPresetId(store.getState(), []), BALANCED_PRESET_ID);
});

test("Settings renders the three cards and marks the applied one", () => {
  useSidePaneRegionLayoutStore.getState().applyFrame(BUILT_IN_LAYOUT_PRESETS[0]!.frame);
  const html = renderToStaticMarkup(createElement(LayoutPresetsGroup));
  for (const name of ["Balanced", "Focus", "Review"]) assert.match(html, new RegExp(name));
  assert.match(html, /data-layout-preset="balanced" data-applied=""/);
  assert.doesNotMatch(html, /data-layout-preset="focus" data-applied/);
  assert.match(html, /Save current layout/);
  assert.match(html, /Reset layout/);
});
