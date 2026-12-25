import assert from "node:assert/strict";
import test from "node:test";
import { applyTweaksToHtml, buildTweakApplyScript, parseTweakManifest, tweakCssValue } from "../src/design-canvas/designTweaks.js";

const manifest = [
  { id: "accent", label: "Accent colour", type: "color", var: "--accent", default: "#2a7a3b" },
  { id: "radius", label: "Corner radius", type: "range", var: "--radius", min: 0, max: 32, unit: "px", default: 8 },
  { id: "density", label: "Density", type: "select", var: "--pad", options: ["8px", "16px"], default: "16px" },
];
const page = `<!doctype html><head><style>:root{--accent:#2a7a3b;--radius:8px}</style><script type="application/json" id="orvlet-tweaks">${JSON.stringify(manifest)}</script></head><body>x</body>`;

test("parses 3 to 6 valid controls from the data block or a comment", () => {
  const controls = parseTweakManifest(page);
  assert.equal(controls.length, 3);
  assert.equal(parseTweakManifest(`<!-- orvlet-tweaks: ${JSON.stringify(manifest)} -->`).length, 3);
  assert.deepEqual(parseTweakManifest(`<script type="application/json" id="orvlet-tweaks">${JSON.stringify(manifest.slice(0, 2))}</script>`), []);
  assert.deepEqual(parseTweakManifest("<p>none</p>"), []);
  assert.deepEqual(parseTweakManifest(`<script type="application/json" id="orvlet-tweaks">{bad</script>`), []);
});

test("rejects unsafe variable names, colours and duplicates", () => {
  const bad = [{ ...manifest[0], var: "--a;b" }, { ...manifest[0], default: "red;}" }, manifest[1], manifest[2], manifest[2]];
  assert.deepEqual(parseTweakManifest(`<!-- orvlet-tweaks: ${JSON.stringify(bad)} -->`), []);
  const seven = Array.from({ length: 8 }, (_, i) => ({ ...manifest[1], id: `r${i}`, var: `--r${i}` }));
  assert.equal(parseTweakManifest(`<!-- orvlet-tweaks: ${JSON.stringify(seven)} -->`).length, 6);
});

test("values are sanitised and clamped", () => {
  const [accent, radius, density] = parseTweakManifest(page);
  assert.equal(tweakCssValue(accent!, "#FFF"), "#fff");
  assert.equal(tweakCssValue(accent!, "url(x)"), null);
  assert.equal(tweakCssValue(radius!, 99), "32px");
  assert.equal(tweakCssValue(radius!, "abc"), null);
  assert.equal(tweakCssValue(density!, "99px"), null);
  const script = buildTweakApplyScript([accent!, radius!], { accent: "#000000", radius: 12 });
  assert.match(script, /setProperty/u);
  assert.match(script, /\["--radius","12px"\]/u);
});

test("keep rewrites the :root block and the manifest defaults", () => {
  const controls = parseTweakManifest(page);
  const next = applyTweaksToHtml(page, controls, { accent: "#112233", radius: 20, density: "8px" });
  assert.match(next, /--accent:#112233/u);
  assert.match(next, /--radius:20px/u);
  assert.match(next, /<style>:root\{--pad:8px\}<\/style><\/head>/u);
  const reparsed = parseTweakManifest(next);
  assert.deepEqual(reparsed.map((c) => c.default), ["#112233", 20, "8px"]);
});
