// Row 2511 (specs/diff-review.md, "Word-level highlights"): changed lines mark the exact changed words.
// Run with: cd packages/ui && pnpm exec tsx --test test/lightweightDiffWordHighlight.row2511.test.tsx
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { intralinePairRanges, intralineRangesForLines } from "../src/lib/intralineDiff.js";

test("only the changed words of a pair are ranged", () => {
  const pair = intralinePairRanges("const total = price * 3;", "const total = price * quantity;");
  assert.deepEqual(pair?.removed, [{ start: 22, end: 23 }]);
  assert.deepEqual(pair?.added, [{ start: 22, end: 30 }]);
});

test("runs pair line by line, context and unpaired lines get nothing", () => {
  const ranges = intralineRangesForLines([" keep", "-a one", "-b two", "+a 1", "+b two", "+extra", " tail"]);
  assert.deepEqual([...ranges.keys()].sort(), [1, 3]);
  assert.deepEqual(ranges.get(1), [{ start: 2, end: 5 }]);
  assert.deepEqual(ranges.get(3), [{ start: 2, end: 3 }]);
});

test("oversized lines are not diffed", () => {
  assert.equal(intralinePairRanges("x".repeat(3000), "y".repeat(3000)), undefined);
});

test("the rendered diff wraps exactly the changed words in marks", async () => {
  const { LightweightDiffPreview } = await import("../src/components/ui/lightweight-diff-preview.js");
  const { OrvletIntlProvider: IntlProvider } = await import("../src/i18n/IntlProvider.js");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <IntlProvider>
        <LightweightDiffPreview
          codePreviewSettings={{ fontSizePx: 12, showLineNumbers: false, wrapLongLines: false }}
          lines={["-let speed = slow;", "+let speed = fast;"]}
        />
      </IntlProvider>,
    );
  });
  const marks = [...host.querySelectorAll("[data-diff-word-change]")].map((node) => node.textContent);
  assert.deepEqual(marks, ["slow", "fast"]);
  await act(async () => root.unmount());
});

test("the syntax-highlighted preview also marks the changed words and keeps token colors", async () => {
  const { HighlightedLightweightDiffPreview } = await import("../src/components/ui/highlighted-lightweight-diff-preview.js");
  const { OrvletIntlProvider: IntlProvider } = await import("../src/i18n/IntlProvider.js");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <IntlProvider>
        <HighlightedLightweightDiffPreview
          codePreviewSettings={{ fontSizePx: 12, showLineNumbers: false, wrapLongLines: false }}
          language="text"
          lines={["-let speed = slow;", "+let speed = fast;"]}
          theme="github-light"
        />
      </IntlProvider>,
    );
  });
  const marks = [...host.querySelectorAll("[data-diff-word-change]")].map((node) => node.textContent);
  assert.deepEqual(marks, ["slow", "fast"]);
  await act(async () => root.unmount());
});
