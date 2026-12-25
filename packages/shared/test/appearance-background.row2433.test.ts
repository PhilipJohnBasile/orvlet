import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeAppearancePreferences } from "../src/appearance-preferences.js";
import { normalizeBackgroundImage, resolveBackgroundOpacity } from "../src/appearance-background.js";

const rgb = (r: number, g: number, b: number) => ({ r, g, b, a: 1 });

test("a stored background image is validated and clamped to a usable opacity", () => {
  assert.deepEqual(normalizeBackgroundImage({ path: "/Users/me/Pictures/a.PNG", opacity: 0.5 }), { path: "/Users/me/Pictures/a.PNG", opacity: 0.5 });
  assert.equal(normalizeBackgroundImage({ path: "/x/a.png", opacity: 9 })!.opacity, 1);
  assert.equal(normalizeBackgroundImage({ path: "/x/a.png", opacity: 0 })!.opacity, 0.05);
  assert.equal(normalizeBackgroundImage({ path: "/x/a.png" })!.opacity, 0.25);
  for (const bad of [null, "a", { path: "relative.png" }, { path: "/x/a.svg" }, { path: "/x/a.png\0" }, { path: 5 }, []]) assert.equal(normalizeBackgroundImage(bad), undefined);
});

test("it round-trips through the appearance preferences and drops junk", () => {
  const kept = normalizeAppearancePreferences({ backgroundImage: { path: "/x/a.jpg", opacity: 0.4 } });
  assert.deepEqual(kept.backgroundImage, { path: "/x/a.jpg", opacity: 0.4 });
  assert.equal(normalizeAppearancePreferences({ backgroundImage: { path: "nope" } }).backgroundImage, undefined);
  assert.equal(normalizeAppearancePreferences({}).backgroundImage, undefined);
});

test("opacity is lowered until text keeps AA contrast over the image's brightest pixels", () => {
  const theme = { text: rgb(20, 20, 20), surface: rgb(255, 255, 255), base: rgb(255, 255, 255) };
  const dark = { imageDarkest: rgb(0, 0, 0), imageBrightest: rgb(40, 40, 40) };
  const lowered = resolveBackgroundOpacity({ path: "/x/a.png", opacity: 1 }, theme, dark);
  assert.equal(lowered.clamped, true);
  assert.ok(lowered.opacity < 1);
  const light = { imageDarkest: rgb(230, 230, 230), imageBrightest: rgb(255, 255, 255) };
  assert.deepEqual(resolveBackgroundOpacity({ path: "/x/a.png", opacity: 0.8 }, theme, light), { opacity: 0.8, clamped: false });
});
