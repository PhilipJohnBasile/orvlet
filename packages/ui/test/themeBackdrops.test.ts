// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/themeBackdrops.test.ts
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BUILT_IN_COLOR_THEMES } from "@orvlet/shared/color-themes";
import { SEASONAL_THEME_IDS } from "@orvlet/shared/seasonal-themes";
import {
  THEME_STAGE_BACKDROPS,
  resolveThemeStageBackdropUrl,
  syncThemeStageBackdrop,
} from "../src/lib/themeBackdrops.js";

test("every built-in and seasonal color theme resolves unique existing light and dark scalable SVG backdrops", () => {
  const allNamedIds = [...BUILT_IN_COLOR_THEMES, ...SEASONAL_THEME_IDS];
  assert.deepEqual(Object.keys(THEME_STAGE_BACKDROPS).sort(), [...allNamedIds].sort());

  const seenUrls = new Set<string>();
  for (const id of allNamedIds) {
    for (const appearance of ["light", "dark"] as const) {
      const url = resolveThemeStageBackdropUrl(id, appearance);
      assert.equal(url.endsWith(".svg"), true, `Expected scalable .svg backdrop for ${id} (${appearance}), got ${url}`);
      const filePath = fileURLToPath(url);
      assert.equal(existsSync(filePath), true, `Missing ${appearance} SVG backdrop for ${id}`);
      const xml = readFileSync(filePath, "utf8");
      assert.equal(xml.includes("<svg "), true, `Invalid SVG root for ${id} (${appearance})`);
      assert.equal(xml.includes('viewBox="0 0 3200 1200"'), true, `Missing panoramic viewBox for ${id} (${appearance})`);
      assert.equal(xml.includes('preserveAspectRatio="xMidYMax slice"'), true, `Missing slice preserveAspectRatio for ${id} (${appearance})`);
      assert.equal(/<image\b/i.test(xml), false, `Raster <image> embed disallowed in ${id} (${appearance})`);
      seenUrls.add(url);
    }
    assert.notEqual(resolveThemeStageBackdropUrl(id, "light"), resolveThemeStageBackdropUrl(id, "dark"));
  }
  assert.equal(seenUrls.size, allNamedIds.length * 2);
});

test("custom or unknown theme ids fall back to Clean and sync --theme-stage-backdrop", () => {
  assert.equal(resolveThemeStageBackdropUrl("custom", "light"), resolveThemeStageBackdropUrl("clean", "light"));
  assert.equal(resolveThemeStageBackdropUrl("custom", "dark"), resolveThemeStageBackdropUrl("clean", "dark"));

  const vars = new Map<string, string>();
  syncThemeStageBackdrop(
    {
      getAttribute: () => null,
      style: { setProperty: (k, v) => vars.set(k, v) },
    },
    "odyssey",
    "dark",
  );
  assert.equal(
    vars.get("--theme-stage-backdrop")?.includes(resolveThemeStageBackdropUrl("odyssey", "dark")),
    true,
  );
});

test("theme and custom backdrops persist across Draft, active chats/agents, Settings, and full-page views", () => {
  const css = readFileSync(new URL("../src/appearance-preferences.css", import.meta.url), "utf8");
  assert.match(css, /\[data-workspace-surface="chat"\]:not\(:has\(\[data-v4-draft-cosmic-stage="true"\]\)\)/u);
  assert.match(css, /\[data-testid="settings-page"\],\s*[\r\n]+\s*html[^\n]*\[data-workspace-surface="full-page"\]/u);
  assert.match(css, /\[data-settings-host="true"\]/u);
  assert.match(css, /#content\[data-workspace-visible="false"\]\s*\{\s*visibility: hidden;/u);
  assert.doesNotMatch(
    css,
    /\[data-workspace-shell="true"\]:has\(#content:not\(\[data-workspace-visible="false"\]\) \[data-v4-draft-cosmic-stage="true"\]\) \[data-workspace-sidebar-panel="true"\] > aside/u,
    "frosted sidebar should stay active across Settings, active chats, and agents, not only Draft",
  );
  const shell = readFileSync(new URL("../src/app-shell/WorkspaceShellLayout.tsx", import.meta.url), "utf8");
  assert.match(shell, /w-\[var\(--workspace-sidebar-panel-width\)\]/u);
  assert.doesNotMatch(shell, /left-\[calc\(var\(--workspace-sidebar-panel-width\)\+0\.25rem\)\]/u);
});

