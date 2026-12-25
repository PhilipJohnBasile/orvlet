// specs/review-and-diff.md "Image diff": rendering of the three modes, single-side states, mode
// storage and the swipe math.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/imageDiff.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { GitImageDiffResult } from "@orvlet/shared";
import { ImageDiffView } from "../src/GitPane/GitPaneImageDiff.js";
import {
  IMAGE_DIFF_MODE_STORAGE_KEY,
  describeImageSide,
  effectiveImageDiffMode,
  readImageDiffMode,
  storeImageDiffMode,
  swipePercentFromKey,
  swipePercentFromPointer,
  type ImageDiffMode,
} from "../src/GitPane/imageDiff.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>').toString("base64");
const both: GitImageDiffResult = {
  path: "/repo/logo.png",
  before: { kind: "image", mimeType: "image/png", base64: PNG, byteLength: 70 },
  after: { kind: "image", mimeType: "image/svg+xml", base64: SVG, byteLength: 60 },
};

function render(result: GitImageDiffResult, mode: ImageDiffMode): Document {
  const html = renderToStaticMarkup(createElement(ImageDiffView, { result, mode, onModeChange: () => undefined }));
  return new JSDOM(`<body>${html}</body>`).window.document;
}

test("side by side shows both images from data: URLs", () => {
  const doc = render(both, "side-by-side");
  const root = doc.querySelector('[data-testid="git-pane-image-diff"]');
  assert.equal(root?.getAttribute("data-image-diff-mode"), "side-by-side");
  const images = [...doc.querySelectorAll("img")].map((img) => img.getAttribute("src"));
  assert.deepEqual(images, [`data:image/png;base64,${PNG}`, `data:image/svg+xml;base64,${SVG}`]);
  assert.ok(doc.querySelector('[data-image-diff-side="before"]'));
  assert.ok(doc.querySelector('[data-image-diff-side="after"]'));
  const checked = doc.querySelector('[role="radio"][aria-checked="true"]');
  assert.equal(checked?.textContent, "Side by side");
});

test("swipe clips the after image at the handle and offers a keyboard slider", () => {
  const doc = render(both, "swipe");
  assert.ok(doc.querySelector("[data-image-diff-swipe]"));
  const after = doc.querySelectorAll("img")[1] as HTMLImageElement;
  assert.match(after.getAttribute("style") ?? "", /clip-path:\s*inset\(0 50% 0 0\)/);
  const slider = doc.querySelector('[role="slider"]');
  assert.equal(slider?.getAttribute("aria-valuenow"), "50");
});

test("onion skin overlays the after image at 50 % with a slider", () => {
  const doc = render(both, "onion-skin");
  assert.ok(doc.querySelector("[data-image-diff-onion]"));
  const after = doc.querySelectorAll("img")[1] as HTMLImageElement;
  assert.match(after.getAttribute("style") ?? "", /opacity:\s*0\.5/);
  assert.equal(doc.querySelector('input[type="range"]')?.getAttribute("value"), "50");
});

test("difference mode blends the after image over the before image with the difference operator (row 2092)", () => {
  const doc = render(both, "difference");
  assert.ok(doc.querySelector("[data-image-diff-difference]"));
  assert.equal(doc.querySelector('[data-testid="git-pane-image-diff"]')?.getAttribute("data-image-diff-mode"), "difference");
  const after = doc.querySelectorAll("img")[1] as HTMLImageElement;
  assert.match(after.getAttribute("style") ?? "", /mix-blend-mode:\s*difference/);
  const labels = [...doc.querySelectorAll('[role="radio"]')].map((node) => node.textContent);
  assert.deepEqual(labels, ["Side by side", "Swipe", "Onion skin", "Difference"]);
  const single = render({ ...both, before: null }, "difference");
  assert.equal(single.querySelector('[data-testid="git-pane-image-diff"]')?.getAttribute("data-image-diff-mode"), "side-by-side");
});

test("one side only: added and deleted fall back to side by side", () => {
  const added = render({ ...both, before: null }, "swipe");
  assert.equal(added.querySelector('[data-testid="git-pane-image-diff"]')?.getAttribute("data-image-diff-mode"), "side-by-side");
  assert.match(added.querySelector('[data-image-diff-side="before"]')?.textContent ?? "", /Added/);
  const swipeButton = [...added.querySelectorAll('[role="radio"]')].find((node) => node.textContent === "Swipe");
  assert.ok(swipeButton?.hasAttribute("disabled"));
  const deleted = render({ ...both, after: null }, "onion-skin");
  assert.match(deleted.querySelector('[data-image-diff-side="after"]')?.textContent ?? "", /Deleted/);
  const large = render({ ...both, after: { kind: "too-large", byteLength: 20 * 1024 * 1024 } }, "side-by-side");
  assert.match(large.querySelector('[data-image-diff-side="after"]')?.textContent ?? "", /Too large to preview \(20\.0 MB\)/);
  assert.equal(large.querySelectorAll("img").length, 1);
});

test("mode storage, effective mode and swipe math", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  assert.equal(readImageDiffMode(storage), "side-by-side");
  storeImageDiffMode("difference", storage);
  assert.equal(readImageDiffMode(storage), "difference");
  storeImageDiffMode("onion-skin", storage);
  assert.equal(store.get(IMAGE_DIFF_MODE_STORAGE_KEY), "onion-skin");
  assert.equal(readImageDiffMode(storage), "onion-skin");
  store.set(IMAGE_DIFF_MODE_STORAGE_KEY, "bogus");
  assert.equal(readImageDiffMode(storage), "side-by-side");
  assert.equal(effectiveImageDiffMode("swipe", both.before, both.after), "swipe");
  assert.equal(effectiveImageDiffMode("swipe", null, both.after), "side-by-side");
  assert.equal(swipePercentFromPointer(150, 100, 200), 25);
  assert.equal(swipePercentFromPointer(500, 100, 200), 100);
  assert.equal(swipePercentFromPointer(0, 100, 200), 0);
  assert.equal(swipePercentFromKey(50, "ArrowLeft"), 45);
  assert.equal(swipePercentFromKey(98, "ArrowRight"), 100);
  assert.equal(swipePercentFromKey(50, "Home"), 0);
  assert.equal(swipePercentFromKey(50, "x"), null);
  assert.equal(describeImageSide({ kind: "not-image", byteLength: 3 }, "after"), "Not an image");
});
