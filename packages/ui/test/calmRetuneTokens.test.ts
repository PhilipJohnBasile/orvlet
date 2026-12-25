// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/calmRetuneTokens.test.ts
// Calm retune (2026-12-13, DESIGN.md and specs/clean-pro-ui.md "Calm retune"): the derived control border, the
// five-step type ramp with line-height companions, the Clean first-paint blocks matching the shared palette, and the
// flat Clean workspace stage.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { BUILT_IN_THEME_DEFINITIONS, parseThemeColor } from "@orvlet/shared/color-themes";
import enUS from "../src/i18n/locales/en-US.js";
import { syncThemeStageBackdrop } from "../src/lib/themeBackdrops.js";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

function themeBlock(css: string): string {
  const start = css.indexOf("@theme {");
  assert.notEqual(start, -1, "styles.css has an @theme block");
  return css.slice(start, css.indexOf("\n}", start));
}

test("control-border is derived from the foreground in @theme and increased contrast maps it to input-border", async () => {
  const css = await read("../src/styles.css");
  const theme = themeBlock(css);
  assert.match(theme, /--color-control-border: color-mix\(in oklab, var\(--color-foreground\) 20%, transparent\);/u);
  assert.match(theme, /--color-control-border-hover: color-mix\(in oklab, var\(--color-foreground\) 32%, transparent\);/u);
  const override = /html\[data-contrast="more"\],\s*html\[data-color-theme="high-contrast"\] \{([^}]*)\}/u.exec(css)?.[1] ?? "";
  assert.match(override, /--color-control-border: var\(--color-input-border\);/u);
  assert.match(override, /--color-control-border-hover: var\(--color-input-border-hover\);/u);
  // The native select is a labelled control: quiet border at rest and on hover.
  assert.match(css, /select:not\(\[multiple\]\):not\(\[size\]\) \{[^}]*border: 1px solid var\(--color-control-border\);/u);
  assert.match(css, /select:not\(\[multiple\]\):not\(\[size\]\):hover:not\(:disabled\) \{\s*border-color: var\(--color-control-border-hover\);/u);
});

test("the type ramp is 20 / 16 / 14 / 13 / 12 and every text-ui token has a line-height companion", async () => {
  const theme = themeBlock(await read("../src/styles.css"));
  assert.match(theme, /--text-ui-lg: calc\(var\(--ui-font-size\) \+ 2px\);/u);
  assert.match(theme, /--text-ui-sm: max\(12px, calc\(var\(--ui-font-size\) - 1px\)\);/u);
  const expected: Record<string, string> = {
    xl: "1.4",
    lg: "1.5",
    base: "1.4286",
    caption: "1.3846",
    sm: "1.3846",
    xs: "1.3333",
    "2xs": "1.3333",
  };
  const sizes = [...theme.matchAll(/--text-ui-([a-z0-9]+):/gu)].map((match) => match[1]!);
  assert.deepEqual([...new Set(sizes)].sort(), Object.keys(expected).sort(), "no text-ui token without a role");
  for (const [name, lineHeight] of Object.entries(expected)) {
    const value = new RegExp(`--text-ui-${name}--line-height: ([^;]+);`, "u").exec(theme)?.[1];
    assert.equal(value, lineHeight, `text-ui-${name} line height`);
  }
});

// Every Clean token this retune changed, per appearance. Values must agree between the shared palette (applied as
// inline variables) and the `.theme-orvlet-*` first-paint blocks, or the change would flash or not show.
const CHANGED: Record<"light" | "dim" | "dark", readonly string[]> = {
  light: ["foreground-subtle", "foreground-subtlest", "border", "border-hover", "card-border", "popover-border", "input-border", "input-border-hover", "selected"],
  dim: ["foreground-subtle", "foreground-subtlest", "menu-hover", "border", "border-hover", "card-border", "popover-border", "input-border", "input-border-hover"],
  dark: ["foreground-subtle", "foreground-subtlest", "menu-hover", "border", "border-hover", "card-border", "popover-border", "input-border", "input-border-hover"],
};

test("the .theme-orvlet-* blocks equal the shared Clean palette for every retuned token", async () => {
  const css = await read("../src/styles.css");
  for (const appearance of ["light", "dim", "dark"] as const) {
    const selector = `.theme-orvlet-${appearance} {`;
    const start = css.indexOf(selector);
    assert.notEqual(start, -1, selector);
    const block = css.slice(start, css.indexOf("\n}", start));
    const tokens = BUILT_IN_THEME_DEFINITIONS.clean[appearance] as Record<string, string | undefined>;
    for (const name of CHANGED[appearance]) {
      const cssValue = new RegExp(`--color-${name}:\\s*([^;]+);`, "u").exec(block)?.[1]?.trim();
      const shared = tokens[name];
      assert.ok(cssValue && shared, `${appearance} ${name} defined in both places`);
      assert.deepEqual(parseThemeColor(cssValue), parseThemeColor(shared), `${appearance} ${name}: css ${cssValue} vs shared ${shared}`);
    }
  }
});

test("the retuned Clean values are the approved ones", () => {
  const { light, dim, dark } = BUILT_IN_THEME_DEFINITIONS.clean;
  assert.equal(light["foreground-subtle"], "#52525C");
  assert.equal(light["foreground-subtlest"], "#5A5A64");
  assert.equal(light["card-border"], "rgba(24, 24, 27, 0.10)");
  assert.equal(light.selected, "rgba(24, 24, 27, 0.12)");
  assert.equal(dark!["foreground-subtle"], "#B4B4BF");
  assert.equal(dark!["foreground-subtlest"], "#A3A3B0");
  assert.equal(dark!["menu-hover"], "#323747");
  assert.equal(dim!["foreground-subtle"], "#C0C7D2");
  assert.equal(dim!["foreground-subtlest"], "#B4BCC8");
  assert.equal(dim!["menu-hover"], "#434A5A");
  assert.equal(dim!["card-border"], "rgba(234, 236, 239, 0.12)", "the Dim card hairline is no longer a near-control edge");
  assert.equal(dim!["input-border"], "rgba(234, 236, 239, 0.42)");
});

function stageBackdrop(themeId: string, appearance: "light" | "dim" | "dark"): string | undefined {
  const vars = new Map<string, string>();
  syncThemeStageBackdrop({ getAttribute: () => null, style: { setProperty: (k, v) => vars.set(k, v) } }, themeId, appearance);
  return vars.get("--theme-stage-backdrop");
}

test("Clean draws a flat workspace stage; other named themes keep their backdrop", async () => {
  for (const appearance of ["light", "dim", "dark"] as const) {
    assert.equal(stageBackdrop("clean", appearance), "none", `clean ${appearance}`);
    assert.equal(stageBackdrop("custom", appearance), "none", `custom falls back to Clean (${appearance})`);
  }
  assert.match(stageBackdrop("odyssey", "light") ?? "", /^url\(".+odyssey-light\.svg"\)$/u);
  const appearanceCss = await read("../src/appearance-preferences.css");
  assert.doesNotMatch(appearanceCss, /clean-(light|dark)\.svg/u, "the first-paint fallback is flat too");
  assert.match(appearanceCss, /var\(--theme-stage-backdrop, none\)/u);
});

test("the draft heading is a plain sentence-case h1 with one default line", async () => {
  const source = await read("../src/v4/ConversationDraftEmptyState.tsx");
  assert.doesNotMatch(source, /OrvletAppIcon|Local-first AI workspace|ResizeObserver/u);
  assert.match(source, /data-v4-draft-greeting="true"/u);
  const messages = enUS as Record<string, string>;
  const greetingIds = Object.keys(messages).filter((id) => id.startsWith("chat.empty.greeting.")).sort();
  assert.deepEqual(greetingIds, ["chat.empty.greeting.default", "chat.empty.greeting.office"]);
  assert.equal(messages["chat.empty.greeting.default"], "What are we working on?");
  assert.equal(messages["chat.empty.greeting.office"], "What should we get done today?");
});
