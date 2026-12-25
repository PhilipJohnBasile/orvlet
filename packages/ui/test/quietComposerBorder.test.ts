// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/quietComposerBorder.test.ts
// Owner-approved 2026-12-13 (DESIGN.md "Controls", specs/composer-controls.md "Composer visual hierarchy"): the composer
// card and the draft suggestion chips carry the quiet control-border at rest; the composer is still found by its fill,
// shadow and placeholder and takes input-border plus the 2px focus outline while its editor has focus. Outline buttons
// and chips hover to the opaque control-hover fill. The Clean theme picker thumbnails are flat token miniatures.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BUILT_IN_THEME_DEFINITIONS, contrastRatio, parseThemeColor, type Rgba } from "@orvlet/shared/color-themes";
import { resolveThemeStageBackdropUrl } from "../src/lib/themeBackdrops.js";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
// Unquoted attribute value: Tailwind scans the raw source, so `\"true\"` inside a JS string became a class name with
// backslashes and a selector for the value `"true"` (quotes included) that never matched, and no focus outline showed.
const FOCUS = "has-[[contenteditable=true]:focus-visible]:";
const APPEARANCES = ["light", "dim", "dark"] as const;
const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };

function color(value: string | undefined): Rgba {
  const parsed = value ? parseThemeColor(value) : undefined;
  assert.ok(parsed, `parse ${value}`);
  return parsed;
}

// color-mix(in oklab, a p, b) for opaque sRGB inputs, as the browser computes --color-control-hover.
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
function toOklab({ r, g, b }: Rgba): [number, number, number] {
  const [lr, lg, lb] = [r, g, b].map((v) => toLinear(v / 255)) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
function fromOklab([L, A, B]: [number, number, number]): Rgba {
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  const channel = (v: number) => Math.round(Math.min(1, Math.max(0, toGamma(v))) * 255);
  return {
    r: channel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: channel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: channel(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    a: 1,
  };
}
function mixOklab(a: Rgba, share: number, b: Rgba): Rgba {
  const [x, y] = [toOklab(a), toOklab(b)];
  return fromOklab([0, 1, 2].map((i) => x[i]! * share + y[i]! * (1 - share)) as [number, number, number]);
}
const withAlpha = (c: Rgba, a: number): Rgba => ({ ...c, a });

function themeBlock(css: string): string {
  const start = css.indexOf("@theme {");
  return css.slice(start, css.indexOf("\n}", start));
}

test("control-hover is an opaque foreground step on the card, defined once in @theme", async () => {
  const theme = themeBlock(await read("../src/styles.css"));
  assert.match(theme, /--color-control-hover: color-mix\(in oklab, var\(--color-foreground\) 12%, var\(--color-card\)\);/u);
});

test("control-hover is perceptible on the card in Light, Dim and Dark and keeps AA text", () => {
  for (const appearance of APPEARANCES) {
    const tokens = BUILT_IN_THEME_DEFINITIONS.clean[appearance] as Record<string, string>;
    const base = appearance === "light" ? WHITE : BLACK;
    const card = color(tokens.card);
    const canvas = color(tokens.background);
    const hover = mixOklab(color(tokens.foreground), 0.12, card);
    const step = contrastRatio(hover, card, base);
    assert.ok(step >= 1.3, `${appearance} hover vs card ${step.toFixed(3)}`);
    assert.ok(contrastRatio(color(tokens.foreground), hover, base) >= 7, `${appearance} foreground on hover`);
    assert.ok(contrastRatio(color(tokens["foreground-subtle"]), hover, base) >= 4.5, `${appearance} subtle text on hover`);
    assert.ok(contrastRatio(hover, canvas, base) >= 1.15, `${appearance} hover also reads against the canvas`);
  }
});

test("the quiet composer card stays findable: edge, fill, placeholder and focus outline numbers", () => {
  for (const appearance of APPEARANCES) {
    const tokens = BUILT_IN_THEME_DEFINITIONS.clean[appearance] as Record<string, string>;
    const base = appearance === "light" ? WHITE : BLACK;
    const card = color(tokens.card);
    const canvas = color(tokens.background);
    const foreground = color(tokens.foreground);
    // Resting perimeter: foreground at 20% (control-border). Quiet, but more than a decorative hairline.
    const edge = contrastRatio(withAlpha(foreground, 0.2), canvas, base);
    assert.ok(edge >= 1.5 && edge < 3, `${appearance} resting edge ${edge.toFixed(2)}`);
    // The card fill sits above the canvas (monotonic elevation); the shadow adds the rest.
    assert.ok(contrastRatio(card, canvas, base) >= 1.07, `${appearance} card fill vs canvas`);
    // Placeholder ink identifies the field at rest.
    assert.ok(contrastRatio(color(tokens["foreground-subtle"]), card, base) >= 7, `${appearance} placeholder on card`);
    // Focused: input-border edge >= 3:1 and the 2px ring >= 3:1 against both canvas and card.
    assert.ok(contrastRatio(color(tokens["input-border"]), canvas, base) >= 3, `${appearance} focused edge`);
    for (const [name, surface] of [["canvas", canvas], ["card", card]] as const) {
      const ring = contrastRatio(color(tokens.ring), surface, base);
      assert.ok(ring >= 3, `${appearance} focus ring vs ${name} ${ring.toFixed(2)}`);
    }
  }
});

test("composer card, editor shell and suggestion chips use the quiet border and keep the focus outline", async () => {
  const composer = await read("../src/v4/ConversationComposer.tsx");
  const outer = /"rounded-2xl border border-control-border bg-card shadow-sm(?:[^"\\]|\\.)*"/u.exec(composer)?.[0] ?? "";
  assert.ok(outer.includes("hover:border-control-border-hover"), `draft card hover: ${outer}`);
  for (const cls of ["border-input-border", "outline-2", "outline-offset-1", "outline-ring"]) {
    assert.ok(outer.includes(`${FOCUS}${cls}`), `draft card focus has ${cls}: ${outer}`);
  }
  assert.doesNotMatch(composer, /rounded-2xl border border-input-border bg-card/u, "the draft card no longer rests on input-border");
  assert.ok(composer.includes(`rounded-t-none border-0 border-t border-border shadow-none`), "header divider is a decorative hairline");
  assert.ok(composer.includes(`${FOCUS}outline-0`), "the inner shell does not draw a second focus outline in the draft card");

  const editor = await read("../src/prompt-editor/ChatPromptEditor.tsx");
  assert.ok(editor.includes("rounded-2xl border border-control-border bg-card"), "editor shell rests on control-border");
  assert.ok(editor.includes("hover:border-control-border-hover"), "editor shell hover");
  for (const cls of ["border-input-border", "outline-2", "outline-offset-1", "outline-ring"]) {
    assert.ok(editor.includes(`${FOCUS}${cls}`), `editor shell focus has ${cls}`);
  }
  assert.ok(
    editor.indexOf("shellClassName,") < editor.indexOf('"border-brand bg-input-focused inset-ring-1 inset-ring-brand"'),
    "a full inset brand edge survives the context header's border-0 without resizing the editor",
  );

  const chips = await read("../src/v4/composer/ProjectPromptSuggestions.tsx");
  assert.match(chips, /border border-control-border bg-card [^"]*hover:border-control-border-hover hover:bg-control-hover/u);
  assert.doesNotMatch(chips, /border-input-border/u);
});

test("composer focus variants never put escaped quotes inside a Tailwind arbitrary variant", async () => {
  for (const path of ["../src/v4/ConversationComposer.tsx", "../src/prompt-editor/ChatPromptEditor.tsx"]) {
    const source = await read(path);
    assert.doesNotMatch(source, /has-\[\[[^\]]*\\"/u, `${path} has an escaped quote in a has-[...] variant`);
  }
});

test("Clean theme picker thumbnails are flat miniatures of the current Clean tokens", async () => {
  for (const [variant, appearance] of [["light", "light"], ["dark", "dark"]] as const) {
    const xml = await readFile(fileURLToPath(resolveThemeStageBackdropUrl("clean", appearance)), "utf8");
    const tokens = BUILT_IN_THEME_DEFINITIONS.clean[appearance] as Record<string, string>;
    assert.doesNotMatch(xml, /Gradient/u, `clean-${variant}.svg has no panoramic gradients`);
    for (const name of ["background", "sidebar", "card", "primary"]) {
      assert.ok(xml.toUpperCase().includes(`FILL="${tokens[name]!.toUpperCase()}"`), `clean-${variant}.svg paints ${name} ${tokens[name]}`);
    }
  }
});
