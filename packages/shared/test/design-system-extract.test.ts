// Design-system extraction from a codebase (specs/design-mode.md, row 2893). Run with:
// cd packages/shared && pnpm exec tsx --test test/design-system-extract.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { extractDesignTokens } from "../src/design-system-extract.js";

const CSS = `/* theme */
:root {
  --bg: #ffffff;
  --surface: #f6f6f6;
  --fg: #111111;
  --muted-foreground: #666666;
  --brand: #3366ff;
  --accent-hover: var(--brand);
  --danger: #cc0000;
  --font-sans: "Inter", system-ui, sans-serif;
  --text-lg: 1.25rem;
  --space-4: 16px;
  --radius-md: 8px;
  --shadow-md: 0 1px 3px rgba(0, 0, 0, 0.2);
  --ring: var(--missing);
}
.dark {
  --bg: #0b0b0c;
  --fg: #f4f4f5;
}
[data-theme="dark"] { --surface: #1c1c1e; }
`;

const TAILWIND = `/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        brand: { DEFAULT: "#ff6600", 500: "#ff8800", dark: { 700: "#aa4400" } },
        success: "hsl(var(--success))",
      },
      fontFamily: { display: ["Fraunces", "Georgia", "serif"] },
      spacing: { 18: "4.5rem" },
      borderRadius: { xl: "1rem" },
    },
  },
};
`;

const byName = (result: ReturnType<typeof extractDesignTokens>, name: string) => result.tokens.find((token) => token.name === name);

test("CSS variables map to semantic names with light and dark and their source line", () => {
  const result = extractDesignTokens([{ path: "src/theme.css", content: CSS }]);
  assert.equal(byName(result, "color-background")?.value, "#ffffff");
  assert.deepEqual(byName(result, "color-background")?.source, { path: "src/theme.css", line: 3 });
  assert.equal(byName(result, "color-background-dark")?.value, "#0b0b0c");
  assert.equal(byName(result, "color-text")?.value, "#111111");
  assert.equal(byName(result, "color-text-dark")?.value, "#f4f4f5");
  assert.equal(byName(result, "color-surface-dark")?.value, "#1c1c1e");
  assert.equal(byName(result, "color-muted")?.value, "#666666");
  assert.equal(byName(result, "color-accent")?.value, "#3366ff");
  assert.equal(byName(result, "color-danger")?.value, "#cc0000");
  assert.equal(byName(result, "font-family-sans")?.kind, "font");
  assert.equal(byName(result, "font-size-lg")?.value, "1.25rem");
  assert.equal(byName(result, "space-4")?.value, "16px");
  assert.equal(byName(result, "radius-md")?.value, "8px");
  assert.equal(byName(result, "shadow-md")?.kind, "shadow");
});

test("a variable that references another var() is resolved, and an undefined one is skipped with a warning", () => {
  const result = extractDesignTokens([{ path: "a.css", content: CSS }]);
  assert.equal(byName(result, "color-accent-hover")?.value, "#3366ff");
  assert.ok(result.warnings.some((warning) => warning.includes("--ring")));
  assert.equal(result.tokens.some((token) => token.name.includes("ring")), false);
});

test("a dark prefers-color-scheme block is grouped as dark", () => {
  const css = ":root { --background: 0 0% 100%; }\n@media (prefers-color-scheme: dark) {\n  :root { --background: 222 47% 11%; }\n}\n";
  const result = extractDesignTokens([{ path: "g.css", content: css }]);
  assert.equal(byName(result, "color-background")?.value, "hsl(0 0% 100%)");
  assert.equal(byName(result, "color-background-dark")?.value, "hsl(222 47% 11%)");
  assert.equal(byName(result, "color-background-dark")?.source.line, 3);
});

test("a Tailwind config yields nested colours, fonts, spacing and radii without being evaluated", () => {
  const result = extractDesignTokens([{ path: "tailwind.config.js", content: TAILWIND }]);
  assert.equal(byName(result, "color-accent")?.value, "#ff6600");
  assert.equal(byName(result, "color-brand-500")?.value, "#ff8800");
  assert.equal(byName(result, "color-brand-dark-700")?.value, "#aa4400");
  assert.equal(byName(result, "font-family-display")?.value, 'Fraunces, Georgia, serif');
  assert.equal(byName(result, "space-18")?.value, "4.5rem");
  assert.equal(byName(result, "radius-xl")?.value, "1rem");
  assert.equal(byName(result, "radius-xl")?.source.path, "tailwind.config.js");
  assert.ok(result.warnings.some((warning) => warning.includes("success")));
});

test("Tailwind var() colours resolve against the CSS variables of the scan", () => {
  const css = ":root { --success: #00aa55; }";
  const config = "export default { theme: { extend: { colors: { success: 'var(--success)' } } } };";
  const result = extractDesignTokens([
    { path: "tailwind.config.ts", content: config },
    { path: "x.css", content: css },
  ]);
  assert.equal(byName(result, "color-success")?.value, "#00aa55");
  assert.equal(byName(result, "color-success")?.source.path, "x.css");
});

test("theme.json and design-token JSON are read, with dark groups", () => {
  const json = JSON.stringify({ colors: { background: "#fafafa", dark: { background: "#101010" } }, radius: { sm: "4px" }, fontFamily: { body: { $value: "Georgia, serif" } } }, null, 2);
  const result = extractDesignTokens([{ path: "tokens.json", content: json }]);
  assert.equal(byName(result, "color-background")?.value, "#fafafa");
  assert.equal(byName(result, "color-background-dark")?.value, "#101010");
  assert.equal(byName(result, "radius-sm")?.value, "4px");
  assert.equal(byName(result, "font-family-body")?.value, "Georgia, serif");
  assert.ok((byName(result, "color-background")?.source.line ?? 0) > 1);
});

test("unsafe values, invalid files and an empty scan are reported, never thrown", () => {
  const result = extractDesignTokens([
    { path: "bad.css", content: ":root { --bg: url(https://x.test/a.png); --accent: #123456; }" },
    { path: "tokens.json", content: "{ nope" },
  ]);
  assert.equal(byName(result, "color-accent")?.value, "#123456");
  assert.ok(result.warnings.some((warning) => warning.includes("tokens.json")));
  const empty = extractDesignTokens([]);
  assert.deepEqual(empty.tokens, []);
  assert.ok(empty.warnings[0]?.includes("No design tokens"));
});
