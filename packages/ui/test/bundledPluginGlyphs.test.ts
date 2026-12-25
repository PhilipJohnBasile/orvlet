// specs/provider-neutral-models.md, "Bundled plugin and document glyphs": the official plugin icons
// and the store's example-prompt document icons are original glyphs drawn in code, and no raster
// image without a recorded origin is left under packages/ui/src/assets.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import {
  bundledPluginGlyphSvg,
  bundledPluginGlyphUrl,
  type BundledPluginGlyph,
} from "../src/lib/bundledPluginGlyphs.js";
import { isTrustedPluginIconSource, resolvePluginIconSource } from "../src/lib/pluginIconSource.js";

const GLYPHS: BundledPluginGlyph[] = ["documents", "imageSearch", "pdf", "pluginCreator", "presentations", "spreadsheets"];
const OFFICIAL_IDS = ["documents", "image-search", "pdf", "plugin-creator", "presentations", "spreadsheets"].map(
  (name) => `${name}@orvlet-plugins-official`,
);

test("every glyph is a distinct, self-contained SVG data URL", () => {
  const urls = GLYPHS.map(bundledPluginGlyphUrl);
  assert.equal(new Set(urls).size, GLYPHS.length);
  for (const glyph of GLYPHS) {
    const svg = bundledPluginGlyphSvg(glyph);
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 24 24"/);
    assert.ok(svg.endsWith("</svg>"));
    // Nothing is fetched: no external references, scripts or embedded rasters.
    assert.doesNotMatch(svg, /href|<script|<image|url\(/i);
    assert.equal(decodeURIComponent(bundledPluginGlyphUrl(glyph).split(",")[1]!), svg);
  }
});

test("official plugins resolve to their glyph and the glyph passes the trusted-icon check", () => {
  for (const pluginId of OFFICIAL_IDS) {
    const icon = resolvePluginIconSource(pluginId, "https://example.invalid/other.png");
    assert.ok(icon?.startsWith("data:image/svg+xml"), pluginId);
    assert.equal(isTrustedPluginIconSource(icon), true, pluginId);
  }
  // Any other data URL is still refused; only the bundled glyphs are trusted.
  assert.equal(isTrustedPluginIconSource("data:image/svg+xml,<svg/>"), false);
  assert.equal(resolvePluginIconSource("other@market", "data:image/png;base64,AAAA"), undefined);
});

test("no raster image is left under packages/ui/src/assets", () => {
  const assetsDir = new URL("../src/assets/", import.meta.url);
  const rasters = (readdirSync(assetsDir, { recursive: true }) as string[]).filter((file) =>
    /\.(png|jpe?g|gif|webp|ico|bmp)$/i.test(file),
  );
  assert.deepEqual(rasters, []);
});
