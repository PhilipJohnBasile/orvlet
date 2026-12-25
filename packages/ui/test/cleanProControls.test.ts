// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/cleanProControls.test.ts
// Clean pro controls (DESIGN.md "Clean pro direction", specs/clean-pro-ui.md phases 1b and 1c): the type tokens,
// the glass material with its opaque fallbacks, press feedback under reduced motion, and the accent focus ring.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { BUILT_IN_THEME_DEFINITIONS, contrastRatio, parseThemeColor } from "@orvlet/shared/color-themes";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

test("interface text is the system sans at 14px; Jost is scoped to the brand utility, not the draft heading", async () => {
  const css = await read("../src/styles.css");
  assert.match(css, /--ui-font-size:\s*14px;/u);
  const sans = /:root \{[^}]*--font-sans:\s*([^;]+);/u.exec(css)?.[1] ?? "";
  assert.doesNotMatch(sans, /Jost/u, "the interface stack no longer starts with Jost");
  assert.match(sans, /-apple-system/u);
  assert.match(css, /--font-brand:\s*"Jost"/u);
  const font = await read("../src/lib/uiFontSize.ts");
  assert.match(font, /DEFAULT_UI_FONT_SIZE_PX = 14;/u);
  const greeting = await read("../src/v4/ConversationDraftEmptyState.tsx");
  assert.doesNotMatch(greeting, /font-brand/u, "the draft heading uses the system sans (calm retune)");
  assert.doesNotMatch(greeting, /uppercase|tracking-/u, "the draft heading is sentence case with no letter-spacing");
  assert.match(greeting, /text-ui-xl font-semibold/u);
});

test("glass menus, popovers and dialogs fall back to an opaque surface", async () => {
  const css = await read("../src/styles.css");
  const glass = css.slice(css.indexOf("@layer components {\n  .glass-menu"));
  assert.match(glass, /blur\(12px\) saturate\(1\.14\)/u);
  assert.match(glass, /blur\(16px\) saturate\(1\.08\)/u, "dark uses the stronger blur");
  assert.match(glass, /var\(--color-foreground\) 10%/u, "1px border at 10% foreground");
  assert.match(glass, /html\[data-contrast="more"\] :is\(\.glass-menu/u, "opaque for increased contrast");
  assert.match(glass, /@media \(prefers-reduced-transparency: reduce\)/u, "opaque for reduced transparency");
  assert.match(glass, /@supports not/u, "opaque when backdrop-filter is unsupported");
  for (const file of ["dropdown-menu", "context-menu", "select", "popover", "dialog", "alert-dialog"]) {
    assert.match(await read(`../src/components/ui/${file}.tsx`), /glass-(menu|popover|dialog)/u, file);
  }
});

test("buttons press with a scale that reduced motion removes", async () => {
  const button = await read("../src/components/ui/button.tsx");
  assert.match(button, /active:scale-\[0\.97\]/u);
  assert.match(button, /"ghost-muted"/u);
  assert.match(button, /xs: "h-6 /u, "compact buttons are 24px minimum");
  const css = await read("../src/styles.css");
  assert.match(css, /html\[data-reduce-motion="reduce"\] \[data-slot="button"\] \{\s*transform: none !important;/u);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-slot="button"\] \{\s*transform: none !important;/u);
});

test("the focus ring is the accent, never HAL red, in the default theme", async () => {
  const css = await read("../src/styles.css");
  assert.match(css, /outline: 2px solid var\(--color-ring\);/u);
  assert.match(css, /--color-ring: color-mix\(in oklab, var\(--color-brand\) 95%, transparent\);/u);
  for (const appearance of ["light", "dim", "dark"] as const) {
    const tokens = BUILT_IN_THEME_DEFINITIONS.clean[appearance];
    assert.doesNotMatch(tokens.ring ?? "", /200, 15, 36|255, 82, 101/u);
    assert.notEqual(tokens["input-border-focused"], "#C80F24");
  }
});

const RESTING = ["background", "card", "popover", "sidebar", "panel", "header", "menu", "input"] as const;
const rgba = (value: string) => parseThemeColor(value)!;

test("Clean: secondary and tertiary text clear 4.5:1 on every resting surface in all appearances", () => {
  for (const appearance of ["light", "dim", "dark"] as const) {
    const tokens = BUILT_IN_THEME_DEFINITIONS.clean[appearance];
    const base = rgba(tokens.background!);
    for (const surface of RESTING) {
      for (const text of ["foreground", "foreground-subtle", "foreground-subtlest"] as const) {
        const ratio = contrastRatio(rgba(tokens[text]!), rgba(tokens[surface]!), base);
        assert.ok(ratio >= 4.5, `${appearance} ${text} on ${surface}: ${ratio.toFixed(2)}:1`);
      }
    }
  }
});

test("Clean: selection is louder than hover, in the theme and in the stylesheet foundation", async () => {
  for (const appearance of ["light", "dim", "dark"] as const) {
    const tokens = BUILT_IN_THEME_DEFINITIONS.clean[appearance];
    assert.ok(rgba(tokens.selected!).a > rgba(tokens.hover!).a, `${appearance} theme`);
  }
  const css = await read("../src/styles.css");
  for (const selector of [".theme-orvlet-light", ".theme-orvlet-dim", ".theme-orvlet-dark"]) {
    const start = css.indexOf(`${selector} {`);
    const block = css.slice(start, css.indexOf("\n}", start));
    const alpha = (name: string) => rgba(new RegExp(`--color-${name}:\\s*([^;]+);`, "u").exec(block)![1]!.trim()).a;
    assert.ok(alpha("selected") > alpha("hover"), `${selector} selected must be louder than hover`);
  }
});

test("Clean: the light surface ladder separates canvas, sidebar and card", () => {
  const light = BUILT_IN_THEME_DEFINITIONS.clean.light;
  const lum = (value: string) => {
    const { r, g, b } = rgba(value);
    const channel = (v: number) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const step = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  assert.ok(step(light.card!, light.background!) >= 1.08, "page vs card was 1.06:1");
  assert.ok(step(light.background!, light.sidebar!) >= 1.04);
  assert.notEqual(light.background, light.sidebar);
  assert.notEqual(light.background, light.card);
});

test("the type ramp has five steps (20 / 16 / 14 / 13 / 12) and keeps the 12px floor", async () => {
  const css = await read("../src/styles.css");
  assert.match(css, /--text-ui-xl: calc\(var\(--ui-font-size\) \+ 6px\);/u);
  assert.match(css, /--text-ui-lg: calc\(var\(--ui-font-size\) \+ 2px\);/u, "pane and section titles are 16px at the 14px base");
  assert.match(css, /--text-ui-base: var\(--ui-font-size\);/u);
  assert.match(css, /--text-ui-sm: max\(12px, calc\(var\(--ui-font-size\) - 1px\)\);/u, "helper text is 13px at the 14px base and never below 12px");
  // Nothing below 12px: the xs (badges, counters, key hints) and 2xs (graph axes) steps share the floor.
  assert.match(css, /--text-ui-xs: max\(12px, calc\(var\(--ui-font-size\) - 2px\)\);/u);
  assert.match(css, /--text-ui-2xs: max\(12px, calc\(var\(--ui-font-size\) - 2px\)\);/u);
});

test("product chrome has no uppercase or letter-spacing utilities (phase 1d)", async () => {
  const { readdir } = await import("node:fs/promises");
  const root = new URL("../src/", import.meta.url);
  const allowed = new Set([
    "settings/RemoteControlSection.tsx", // pairing code digits
    "project-share/ProjectShareDialog.tsx",
    "collab/CollabDialog.tsx",
    "lib/startupShellSnapshot.ts", // class allowlist regex, not a style
    "design-canvas/designOutputs.ts", // generated user artifact HTML
  ]);
  const offenders: string[] = [];
  const walk = async (dir: URL, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) await walk(new URL(`${entry.name}/`, dir), `${rel}/`);
      else if (/\.(tsx|ts)$/u.test(entry.name) && !allowed.has(rel)) {
        const lines = (await readFile(new URL(rel, root), "utf8")).split("\n");
        lines.forEach((line, index) => {
          const code = line.trim();
          if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*") || code.startsWith("{/*")) return;
          if (/(?<![\w:\-[])uppercase(?![\w-])/u.test(line) || /(?<![\w:-])tracking-(\[|tight|wide|widest|wf-label)/u.test(line)) {
            offenders.push(`${rel}:${index + 1}`);
          }
        });
      }
    }
  };
  await walk(root, "");
  assert.deepEqual(offenders, []);
});
