import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyAppBackground,
  backgroundThemeColors,
  clearAppBackground,
  imageMimeTypeFromPath,
  resolveBackgroundOpacityForTheme,
  sampleRgbaPixels,
  type AppBackgroundRoot,
} from "../src/lib/appBackground.js";

function fakeRoot() {
  const attributes = new Map<string, string>();
  const properties = new Map<string, string>();
  const root: AppBackgroundRoot = {
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
    style: {
      setProperty: (name, value) => properties.set(name, value),
      removeProperty: (name) => properties.delete(name),
    },
  };
  return { root, attributes, properties };
}

test("the sampled extremes are the darkest and brightest opaque pixels", () => {
  const pixels = new Uint8ClampedArray([
    0, 0, 0, 255,
    255, 255, 255, 255,
    120, 120, 120, 255,
    0, 0, 0, 0,
  ]);
  assert.deepEqual(sampleRgbaPixels(pixels), {
    imageDarkest: { r: 0, g: 0, b: 0, a: 1 },
    imageBrightest: { r: 255, g: 255, b: 255, a: 1 },
  });
});

test("a fully transparent image samples as black instead of failing", () => {
  assert.deepEqual(sampleRgbaPixels(new Uint8ClampedArray([1, 2, 3, 0, 4, 5, 6, 0])), {
    imageDarkest: { r: 0, g: 0, b: 0, a: 1 },
    imageBrightest: { r: 0, g: 0, b: 0, a: 1 },
  });
});

test("only the supported image extensions are accepted", () => {
  assert.equal(imageMimeTypeFromPath("/x/a.PNG"), "image/png");
  assert.equal(imageMimeTypeFromPath("/x/a.jpeg"), "image/jpeg");
  assert.equal(imageMimeTypeFromPath("/x/a.webp"), "image/webp");
  assert.equal(imageMimeTypeFromPath("/x/a.gif"), "image/gif");
  assert.equal(imageMimeTypeFromPath("/x/a.svg"), undefined);
  assert.equal(imageMimeTypeFromPath("/x/a.png.exe"), undefined);
});

test("a white image at full opacity is lowered for dark-theme text", () => {
  const colors = backgroundThemeColors({ colorTheme: "default" }, "dark");
  const resolved = resolveBackgroundOpacityForTheme(
    { path: "/x/white.png", opacity: 1 },
    {
      imageDarkest: { r: 255, g: 255, b: 255, a: 1 },
      imageBrightest: { r: 255, g: 255, b: 255, a: 1 },
    },
    colors,
  );
  assert.equal(resolved.clamped, true);
  assert.ok(resolved.opacity > 0);
  assert.ok(resolved.opacity < 0.5, `opacity ${resolved.opacity} stays below 50%`);
});

test("a dark image keeps a modest requested opacity without clamping", () => {
  const colors = backgroundThemeColors({ colorTheme: "default" }, "dark");
  const resolved = resolveBackgroundOpacityForTheme(
    { path: "/x/dark.png", opacity: 0.2 },
    {
      imageDarkest: { r: 10, g: 10, b: 10, a: 1 },
      imageBrightest: { r: 30, g: 30, b: 30, a: 1 },
    },
    colors,
  );
  assert.deepEqual(resolved, { opacity: 0.2, clamped: false });
});

test("applying and clearing the layer only touches its own root state", () => {
  const { root, attributes, properties } = fakeRoot();
  applyAppBackground(root, "blob:orvlet/background", 0.18);
  assert.equal(attributes.get("data-app-background"), "image");
  assert.equal(properties.get("--app-background-image"), 'url("blob:orvlet/background")');
  assert.equal(properties.get("--app-background-opacity"), "0.18");
  clearAppBackground(root);
  assert.equal(attributes.has("data-app-background"), false);
  assert.equal(properties.size, 0);
});
