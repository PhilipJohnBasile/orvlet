// Run with: pnpm exec tsx --test packages/ui/test/visualKeep.test.ts
// Row 1850: every inline chart or diagram offers Copy as image, Download as SVG or HTML and Save as
// artifact; the HTML it downloads or keeps is a standalone page without scripts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { KEEP_VISUAL_ACTIONS, visualHtmlDocument } from "../src/visualization/visualKeep.js";

test("the keep actions are the four the row names", () => {
  assert.deepEqual(KEEP_VISUAL_ACTIONS.map((entry) => entry.label), ["Copy as image", "Download as SVG", "Download as HTML", "Save as artifact"]);
});

test("the HTML page holds the SVG as an image data URL and runs nothing", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><text>é</text></svg>';
  const html = visualHtmlDocument({ svg, title: 'Sales <b>"Q3"</b>', background: "#fff" });
  assert.match(html, /^<!doctype html>/);
  assert.doesNotMatch(html, /<script/i);
  assert.match(html, /<title>Sales &lt;b&gt;&quot;Q3&quot;&lt;\/b&gt;<\/title>/);
  const src = /src="data:image\/svg\+xml;base64,([^"]+)"/.exec(html)?.[1];
  assert.ok(src);
  assert.equal(Buffer.from(src!, "base64").toString("utf8"), svg);
  assert.doesNotMatch(html, /orvlet-capabilities/);
});

test("a background that could break out of the style is replaced", () => {
  const html = visualHtmlDocument({ svg: "<svg/>", background: "red;}</style><script>x()</script>" });
  assert.doesNotMatch(html, /<script/i);
  assert.match(html, /background:#ffffff/);
});

test("the export buttons are wired to the actions", () => {
  const source = readFileSync(new URL("../src/visualization/SvgExportActions.tsx", import.meta.url), "utf8");
  for (const label of ["Copy as image", "Download as SVG", "Download as HTML", "Save as artifact"]) assert.ok(source.includes(label), label);
  assert.match(source, /createVisualArtifact\(/);
});
