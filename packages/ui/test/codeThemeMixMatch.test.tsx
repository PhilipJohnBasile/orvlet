// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/codeThemeMixMatch.test.tsx
// End-to-end tests for App + Code Theme Mix-and-Match (specs/themes.md):
// - Settings schema validation & normalization (`codeTheme`, `codeThemeAppearance`)
// - Root `--code-*` / `--code-syntax-*` projection & cross-polarity pairing
// - Boot theme snapshot & desktop boot-theme.js round-trip of `--code-*` and `data-code-*`
// - Worker-safe Shiki `"orvlet-code"` CSS-variable tokenization
// - Live mixed App + Code `ThemeWorkspaceMiniature` and `CodeThemeSettings` UI persistence.
import "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  BUILT_IN_THEME_DEFINITIONS,
  resolveThemeTokens,
} from "@orvlet/shared/color-themes";
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
} from "@orvlet/shared/appearance-preferences";
import { appSettingsPatchSchema, appSettingsSchema } from "@orvlet/shared/validationAppSettings";
import { applyAppearancePreferences } from "../src/lib/appearancePreferences.js";
import {
  BOOT_THEME_STORAGE_KEY,
  applyBootThemeRecord,
  snapshotBootThemeRecord,
} from "../src/lib/bootTheme.js";
import { createHighlightWorkerHighlighter } from "../src/lib/highlightWorkerHighlighter.js";
import { ORVLET_CODE_SHIKI_THEME } from "../src/lib/orvletShikiTheme.js";
import { ThemeWorkspaceMiniature } from "../src/settings/ThemeWorkspaceMiniature.js";
import { CodeThemeSettings } from "../src/settings/CodeThemeSettings.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { testDom } from "./domGlobals.js";

test("appSettingsSchema and appSettingsPatchSchema persist codeTheme and codeThemeAppearance cleanly", () => {
  const validPatch = appSettingsPatchSchema.parse({
    appearancePreferences: {
      ...DEFAULT_APPEARANCE_PREFERENCES,
      colorTheme: "clean",
      codeTheme: "tokyo-ink",
      codeThemeAppearance: "dark",
    },
  });
  assert.equal(validPatch.appearancePreferences?.codeTheme, "tokyo-ink");
  assert.equal(validPatch.appearancePreferences?.codeThemeAppearance, "dark");

  const parsed = appSettingsSchema.parse({
    appearancePreferences: {
      ...DEFAULT_APPEARANCE_PREFERENCES,
      colorTheme: "midnight",
      codeTheme: "solstice-teal",
      codeThemeAppearance: "light",
    },
  });
  assert.equal(parsed.appearancePreferences?.colorTheme, "midnight");
  assert.equal(parsed.appearancePreferences?.codeTheme, "solstice-teal");
  assert.equal(parsed.appearancePreferences?.codeThemeAppearance, "light");

  // Unknown codeTheme drops cleanly without resetting other preferences.
  const corrupted = normalizeAppearancePreferences({
    colorTheme: "nordic-frost",
    accent: "green",
    codeTheme: "does-not-exist",
    codeThemeAppearance: "sepia",
  });
  assert.equal(corrupted.colorTheme, "nordic-frost");
  assert.equal(corrupted.accent, "green");
  assert.equal(corrupted.codeTheme, undefined);
  assert.equal(corrupted.codeThemeAppearance, undefined);
});

test("applyAppearancePreferences projects independent --code-* tokens and boot-theme round-trips them", () => {
  const root = testDom.window.document.documentElement;
  root.className = "theme-orvlet-light";
  root.setAttribute("data-theme-appearance", "light");

  // Clean Light App + Tokyo Ink Dark Code (cross-polarity Mix-and-Match).
  applyAppearancePreferences(
    normalizeAppearancePreferences({
      colorTheme: "clean",
      codeTheme: "tokyo-ink",
      codeThemeAppearance: "dark",
    }),
    root,
  );

  assert.equal(root.getAttribute("data-color-theme"), "clean");
  assert.equal(root.getAttribute("data-code-theme"), "tokyo-ink");
  assert.equal(root.getAttribute("data-code-appearance"), "dark");
  assert.equal(root.getAttribute("data-code-theme-independent"), "true");
  assert.equal(root.style.getPropertyValue("--color-background").toUpperCase(), "#F6F6F7");
  assert.equal(
    root.style.getPropertyValue("--code-bg").toLowerCase(),
    BUILT_IN_THEME_DEFINITIONS["tokyo-ink"].dark.background?.toLowerCase(),
  );
  assert.equal(
    root.style.getPropertyValue("--code-syntax-keyword").toLowerCase(),
    BUILT_IN_THEME_DEFINITIONS["tokyo-ink"].dark["syntax-keyword"]?.toLowerCase(),
  );

  // Snapshot and restore via bootTheme and desktop boot-theme.js.
  const record = snapshotBootThemeRecord(root);
  assert.equal(record.attributes["data-code-theme"], "tokyo-ink");
  assert.equal(record.attributes["data-code-appearance"], "dark");
  assert.equal(record.attributes["data-code-theme-independent"], "true");
  assert.equal(
    record.variables["--code-bg"]?.toLowerCase(),
    BUILT_IN_THEME_DEFINITIONS["tokyo-ink"].dark.background?.toLowerCase(),
  );

  const fresh = testDom.window.document.createElement("html");
  applyBootThemeRecord(fresh, record);
  assert.equal(fresh.getAttribute("data-code-theme"), "tokyo-ink");
  assert.equal(fresh.getAttribute("data-code-appearance"), "dark");
  assert.ok((fresh.getAttribute("data-code-theme-vars") ?? "").includes("--code-bg"));

  const bootScript = readFileSync(
    new URL("../../desktop/src/renderer/public/boot-theme.js", import.meta.url),
    "utf8",
  );
  const vmRoot = testDom.window.document.createElement("html");
  const storage = new Map<string, string>([
    ["orvlet-theme", "orvlet-light"],
    [BOOT_THEME_STORAGE_KEY, JSON.stringify(record)],
  ]);
  runInNewContext(bootScript, {
    document: { documentElement: vmRoot },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
    },
    window: { matchMedia: () => ({ matches: false }) },
  });
  assert.equal(vmRoot.getAttribute("data-code-theme"), "tokyo-ink");
  assert.ok((vmRoot.getAttribute("data-code-theme-vars") ?? "").includes("--code-syntax-keyword"));

  // Switching back to Match App removes data-code-theme-independent and aligns --code-bg with Clean Light.
  applyAppearancePreferences(normalizeAppearancePreferences({ colorTheme: "clean" }), root);
  assert.equal(root.getAttribute("data-code-theme"), "clean");
  assert.equal(root.getAttribute("data-code-appearance"), "light");
  assert.equal(root.getAttribute("data-code-theme-independent"), null);
  assert.equal(root.style.getPropertyValue("--code-bg").toUpperCase(), "#F6F6F7");
});

test("orvlet-code Shiki theme tokenizes TypeScript with --code-syntax-* CSS variables", async () => {
  const highlighter = await createHighlightWorkerHighlighter(["ts"], [ORVLET_CODE_SHIKI_THEME]);
  const result = highlighter.codeToTokens(
    'const label = "Orvlet"; // comment\nfunction greet(n: number) { return n + 1; }',
    { lang: "ts", theme: ORVLET_CODE_SHIKI_THEME as never },
  );
  const flat = result.tokens.flat();
  const findColor = (text: string) => flat.find((token) => token.content.trim() === text)?.color ?? "";
  assert.match(findColor("const"), /--code-syntax-keyword/u);
  assert.match(findColor('"Orvlet"'), /--code-syntax-string/u);
  assert.match(findColor("// comment"), /--code-syntax-comment/u);
  assert.match(findColor("greet"), /--code-syntax-function/u);
  assert.match(findColor("1"), /--code-syntax-value/u);
});

test("ThemeWorkspaceMiniature and CodeThemeSettings preview and update App + Code Mix-and-Match", async () => {
  const { document } = testDom.window;
  document.documentElement.className = "theme-orvlet-light";
  document.documentElement.setAttribute("data-theme-appearance", "light");

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let storedPrefs = normalizeAppearancePreferences({
    colorTheme: "clean",
    codeTheme: "vampire-plum",
    codeThemeAppearance: "dark",
  });
  const updates: unknown[] = [];
  const mockServices = {
    settingService: {
      get: async () => ({ appearancePreferences: storedPrefs }),
      update: async (patch: { appearancePreferences?: unknown }) => {
        updates.push(patch);
        if (patch.appearancePreferences) {
          storedPrefs = normalizeAppearancePreferences(patch.appearancePreferences);
        }
        return { appearancePreferences: storedPrefs };
      },
    },
    broadcastService: {
      send: async () => {},
    },
    orvletAgentService: {
      syncAppRuntimePreferences: async () => {},
    },
  };
  const mockPlatform = {
    syncAppSettings: () => {},
    onSettingsChanged: () => () => {},
  };

  try {
    // 1. Standalone mixed ThemeWorkspaceMiniature shows Light App chrome + Dark Code pane.
    await act(async () => {
      root.render(
        <ThemeWorkspaceMiniature
          appearance="light"
          tokens={resolveThemeTokens("clean", undefined, "light")}
          codeAppearance="dark"
          codeTokens={resolveThemeTokens("vampire-plum", undefined, "dark")}
        />,
      );
    });
    const mini = container.querySelector<HTMLElement>('[data-testid="theme-workspace-miniature"]')!;
    const codePane = container.querySelector<HTMLElement>('[data-testid="theme-workspace-miniature-code"]')!;
    assert.equal(mini.getAttribute("data-theme-appearance"), "light");
    assert.equal(codePane.getAttribute("data-code-appearance"), "dark");
    assert.equal(mini.style.getPropertyValue("--color-background").toUpperCase(), "#F6F6F7");
    assert.equal(
      mini.style.getPropertyValue("--code-bg").toLowerCase(),
      BUILT_IN_THEME_DEFINITIONS["vampire-plum"].dark.background?.toLowerCase(),
    );

    // 2. CodeThemeSettings displays the mixed caption and resets back to Match app on click.
    await act(async () => {
      root.render(
        <PlatformProvider platform={mockPlatform as never}>
          <ServiceProvider services={mockServices as never}>
            <CodeThemeSettings />
          </ServiceProvider>
        </PlatformProvider>,
      );
    });
    // Flush async settingService.get() refresh.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const summary = container.querySelector('[data-testid="settings-code-theme-summary"]')?.textContent ?? "";
    assert.match(summary, /App: Clean \(Light\) · Code: Vampire Plum \(Dark\)/u);

    const resetBtn = container.querySelector<HTMLButtonElement>('[data-testid="settings-code-theme-reset"]')!;
    assert.ok(resetBtn, "Match app reset button should render when independent");
    await act(async () => {
      resetBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.ok(updates.length >= 1, "reset persists updated appearancePreferences");
    assert.equal(storedPrefs.codeTheme, undefined);
    assert.equal(storedPrefs.codeThemeAppearance, undefined);
    assert.equal(document.documentElement.getAttribute("data-code-theme"), "clean");
    assert.equal(document.documentElement.getAttribute("data-code-theme-independent"), null);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
