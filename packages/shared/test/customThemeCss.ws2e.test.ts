// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/customThemeCss.ws2e.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  CUSTOM_THEME_CSS_MAX_BYTES,
  checkPublishedThemeContrast,
  isPublishableThemeId,
  publishedThemeFileSchema,
  sanitizeCustomThemeCss,
  validateCustomThemeCss,
} from "@orvlet/shared/custom-theme-css";

const TINY_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("accepts local-only CSS, var(--theme-background-image), #fragment refs, and raster data URIs", () => {
  const validCss = `
    :root {
      --radius: 0.75rem;
      background-image: var(--theme-background-image);
    }
    .panel {
      background-image: url("${TINY_PNG_DATA_URI}");
      filter: url(#soft-shadow);
    }
  `;
  const result = validateCustomThemeCss(validCss);
  assert.equal(result.ok, true);
  assert.equal(sanitizeCustomThemeCss(validCss), validCss);
});

test("statically blocks @import, remote URLs, protocol-relative URLs, escapes, expression(), image-set(), SVG data URIs, and </style>", () => {
  const blockedSamples = [
    `@import url("https://evil.example/a.css");`,
    `@\\69mport "https://evil.example/b.css";`,
    `body { background: url(https://evil.example/bg.png); }`,
    `body { background: url("http://evil.example/bg.png"); }`,
    `body { background: url(//evil.example/bg.png); }`,
    `body { background: url(file:///etc/passwd); }`,
    `body { background: url(javascript:alert(1)); }`,
    `body { background: url(data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=); }`,
    `body { background: \\75rl("https://evil.example/escaped.png"); }`,
    `body { width: expression(alert(1)); }`,
    `body { background: image-set("https://evil.example/a.png" 1x); }`,
    `body { background: src("https://evil.example/a.png"); }`,
    `body { behavior: url(#default#VML); }`,
    `body { -moz-binding: url(#x); }`,
    `body {} </style><script>alert(1)</script>`,
    `/* unterminated comment`,
    `body { content: "x"; }\0`,
  ];
  for (const sample of blockedSamples) {
    const res = validateCustomThemeCss(sample);
    assert.equal(res.ok, false, `Expected CSS to be rejected: ${sample}`);
  }
});

test("enforces 100 KB custom CSS cap", () => {
  const overLimit = `:root { --a: "${"x".repeat(CUSTOM_THEME_CSS_MAX_BYTES)}"; }`;
  const res = validateCustomThemeCss(overLimit);
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /100 KB/u);
});

test("validates publishable theme ids and publishedThemeFileSchema + contrast warnings", () => {
  assert.equal(isPublishableThemeId("midnight-custom"), true);
  assert.equal(isPublishableThemeId("clean"), false);
  assert.equal(isPublishableThemeId("custom"), false);
  assert.equal(isPublishableThemeId("default"), false);
  assert.equal(isPublishableThemeId("../escape"), false);
  assert.equal(isPublishableThemeId("UpperCase"), false);

  const lowContrast = publishedThemeFileSchema.parse({
    name: "Foggy",
    dark: { background: "#555555", foreground: "#666666" },
    css: `:root { --radius: 0.5rem; }`,
  });
  const warnings = checkPublishedThemeContrast(lowContrast);
  assert.ok(warnings.length > 0);
  assert.match(warnings[0]?.message ?? "", /Text on background \(dark\)/u);

  const badRemote = publishedThemeFileSchema.safeParse({
    name: "Bad",
    css: `body { background: url(https://cdn.example/a.png); }`,
  });
  assert.equal(badRemote.success, false);
});
