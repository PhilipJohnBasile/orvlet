// Design-system extraction from SCSS variables, component rules, layout patterns and design sources
// (specs/design-mode.md, row 2893). Run with:
// cd packages/shared && pnpm exec tsx --test test/design-system-extract-sources.row2893.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { extractDesignTokens } from "../src/design-system-extract.js";

const SCSS = `$brand: #3366ff;
$ink: #111111;
$paper: #ffffff;
$radius-card: 14px;
$dark-ink: #f4f4f5;

.card {
  background: $paper;
  color: $ink;
  border-radius: $radius-card;
  padding: 16px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
}
.nav-bar {
  display: flex;
  gap: 12px;
  align-items: center;
}
button.primary {
  background: $brand;
  color: $paper;
  border-radius: 8px;
}
.external {
  background: url(https://example.com/a.png);
  color: red;
}
`;

test("SCSS $variables become tokens with their sources, and dark names get dark mode", () => {
  const result = extractDesignTokens([{ path: "src/theme.scss", content: SCSS }]);
  const brand = result.tokens.find((token) => token.name === "color-accent");
  assert.equal(brand?.value, "#3366ff");
  assert.equal(brand?.source.path, "src/theme.scss");
  assert.equal(brand?.source.line, 1);
  assert.ok(result.tokens.some((token) => token.name === "color-text" && token.value === "#111111"));
  assert.ok(result.tokens.some((token) => token.name === "color-text-dark" && token.value === "#f4f4f5"));
  assert.ok(result.tokens.some((token) => token.kind === "radius" && token.value === "14px"));
});

test("components and layout patterns are inferred, with $variables resolved and unsafe rules dropped", () => {
  const result = extractDesignTokens([{ path: "src/components.scss", content: SCSS }]);
  const card = result.components.find((component) => component.name === "card");
  assert.ok(card, "the card rule becomes a component");
  assert.equal(card?.kind, "component");
  assert.match(card!.css, /background: #ffffff;/u);
  assert.match(card!.css, /border-radius: 14px;/u);
  const nav = result.components.find((component) => component.name === "layout-nav-bar");
  assert.equal(nav?.kind, "layout");
  assert.match(nav!.css, /display: flex;/u);
  assert.ok(result.components.some((component) => component.name === "primary"));
  assert.ok(!result.components.some((component) => component.name === "external"), "a rule with url() is not published");
});

test("colours and fonts read from images, decks, palettes and design files become tokens", () => {
  const result = extractDesignTokens(
    [],
    [
      { path: "assets/logo.svg", kind: "image", colors: ["#ff6600", "#3366ff"], fonts: ["Fraunces"] },
      { path: "decks/pitch.pptx", kind: "deck", colors: ["#0b0b0c"], fonts: ["Inter"] },
      { path: "palettes/brand.aco", kind: "palette", colors: ["#cc0000"] },
    ],
  );
  assert.ok(result.tokens.some((token) => token.value === "#ff6600" && token.source.path === "assets/logo.svg"));
  assert.ok(result.tokens.some((token) => token.value === "#3366ff"));
  assert.ok(result.tokens.some((token) => token.kind === "font" && /Fraunces/u.test(token.value)));
  assert.ok(result.tokens.some((token) => token.value === "#0b0b0c" && token.source.path === "decks/pitch.pptx"));
  assert.ok(result.tokens.some((token) => token.value === "#cc0000" && token.source.path === "palettes/brand.aco"));
});
