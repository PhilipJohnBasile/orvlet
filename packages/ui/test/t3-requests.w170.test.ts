// Run with: pnpm exec tsx --test packages/ui/test/t3-requests.w170.test.ts
// Lane w170 (specs/t3-community-requests.md): assistant reply size, full-width composer,
// compact sidebar rows and the ignored-file reveal.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ASSISTANT_FONT_SIZE_MAX_PX,
  ASSISTANT_FONT_SIZE_MIN_PX,
  DEFAULT_APPEARANCE_PREFERENCES,
  appearancePreferencesPatchSchema,
  normalizeAppearancePreferences,
  normalizeAssistantFontSize,
} from "@orvlet/shared/appearance-preferences";
import { withoutIgnoredWorkspaceFileTreeNodes } from "../src/workspace-file-tree/model.js";

test("assistant reply size is independent, bounded and absent by default", () => {
  assert.equal(DEFAULT_APPEARANCE_PREFERENCES.assistantFontSize, undefined);
  assert.equal(normalizeAssistantFontSize(undefined), undefined);
  assert.equal(normalizeAssistantFontSize("16"), undefined);
  assert.equal(normalizeAssistantFontSize(Number.NaN), undefined);
  assert.equal(normalizeAssistantFontSize(8), ASSISTANT_FONT_SIZE_MIN_PX);
  assert.equal(normalizeAssistantFontSize(99), ASSISTANT_FONT_SIZE_MAX_PX);
  assert.equal(normalizeAssistantFontSize(16.4), 16);
  assert.equal(normalizeAppearancePreferences({ assistantFontSize: 18 }).assistantFontSize, 18);
  assert.equal(
    normalizeAppearancePreferences({ assistantFontSize: 99 }).assistantFontSize,
    ASSISTANT_FONT_SIZE_MAX_PX,
  );
  assert.equal(
    normalizeAppearancePreferences({ assistantFontSize: null }).assistantFontSize,
    undefined,
    "Reset clears the override instead of pinning a size",
  );
});

test("the three layout switches default off and only the on value is stored", () => {
  const defaults = normalizeAppearancePreferences({});
  assert.equal(defaults.fullWidthComposer, undefined);
  assert.equal(defaults.compactSidebarRows, undefined);
  assert.equal(defaults.showIgnoredFiles, undefined);
  const on = normalizeAppearancePreferences({
    fullWidthComposer: true,
    compactSidebarRows: true,
    showIgnoredFiles: true,
  });
  assert.equal(on.fullWidthComposer, true);
  assert.equal(on.compactSidebarRows, true);
  assert.equal(on.showIgnoredFiles, true);
  const off = normalizeAppearancePreferences({
    fullWidthComposer: false,
    compactSidebarRows: false,
    showIgnoredFiles: false,
  });
  assert.equal(off.fullWidthComposer, undefined);
  assert.equal(off.compactSidebarRows, undefined);
  assert.equal(off.showIgnoredFiles, undefined);
});

test("the settings patch accepts the new fields and refuses an out-of-range size", () => {
  const valid = appearancePreferencesPatchSchema.safeParse({
    ...normalizeAppearancePreferences({
      assistantFontSize: 17,
      fullWidthComposer: true,
      compactSidebarRows: true,
      showIgnoredFiles: true,
    }),
  });
  assert.equal(valid.success, true);
  const invalid = appearancePreferencesPatchSchema.safeParse({
    ...DEFAULT_APPEARANCE_PREFERENCES,
    assistantFontSize: 30,
  });
  assert.equal(invalid.success, false);
});

test("the default tree drops ignored children and their subtrees", () => {
  const root = "/repo";
  const children = new Map([
    [
      root,
      [
        { path: `${root}/.git`, name: ".git", type: "directory" as const, depth: 0 },
        { path: `${root}/src`, name: "src", type: "directory" as const, depth: 0 },
        { path: `${root}/dist`, name: "dist", type: "directory" as const, depth: 0 },
        { path: `${root}/README.md`, name: "README.md", type: "file" as const, depth: 0 },
        { path: `${root}/debug.log`, name: "debug.log", type: "file" as const, depth: 0 },
      ],
    ],
    [
      `${root}/dist`,
      [{ path: `${root}/dist/app.js`, name: "app.js", type: "file" as const, depth: 1 }],
    ],
  ]);
  const filtered = withoutIgnoredWorkspaceFileTreeNodes(
    children,
    new Set([`${root}/dist`, `${root}/debug.log`]),
  );
  assert.deepEqual(
    filtered.get(root)?.map((entry) => entry.name),
    ["src", "README.md"],
  );
  assert.deepEqual(
    filtered.get(`${root}/dist`)?.map((entry) => entry.name),
    ["app.js"],
    "an ignored directory's own children stay loaded; the directory row is what hides the subtree",
  );
});

test("the appearance CSS hooks stay scoped to replies, the composer dock and sidebar rows", () => {
  const css = readFileSync(new URL("../src/appearance-preferences.css", import.meta.url), "utf8");
  assert.match(css, /html\[data-assistant-font-size\] \[data-assistant-reply\]/u);
  assert.match(css, /html\[data-full-width-composer="on"\] \[data-v4-composer-dock-content\]/u);
  assert.match(css, /html\[data-compact-sidebar-rows="on"\] \[data-grouped-task-key\]/u);
  assert.match(css, /html\[data-compact-sidebar-rows="on"\] \[data-task-item-key\]/u);
});
