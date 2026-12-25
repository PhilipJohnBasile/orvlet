// Highlighted chat fence (specs/highlight-pipeline.md, row 2111).
// Run with: cd packages/ui && pnpm exec tsx --test test/highlightedFence.row2111.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { HighlightedFence, HIGHLIGHTED_FENCE_DEBOUNCE_MS } from "../src/components/ai-elements/highlighted-fence.js";

void testDom;

test("plain text shows at once; a streamed tail stays plain and the whole fence is highlighted when it settles", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const show = (code: string) => act(async () => root.render(<HighlightedFence code={code} language="text" wrapLongLines={false} fontSizePx={13} />));
  await show("first line\n");
  assert.equal(host.querySelector('[data-testid="highlighted-fence"]')!.getAttribute("data-highlighted"), "false");
  assert.match(host.textContent ?? "", /first line/u);
  await act(async () => new Promise((resolve) => setTimeout(resolve, HIGHLIGHTED_FENCE_DEBOUNCE_MS + 80)));
  assert.equal(host.querySelector('[data-testid="highlighted-fence"]')!.getAttribute("data-highlighted"), "true");
  await show("first line\nstreamed tai");
  const fence = host.querySelector('[data-testid="highlighted-fence"]')!;
  assert.equal(fence.getAttribute("data-highlighted"), "false");
  assert.equal(host.querySelector('[data-testid="highlighted-fence-tail"]')!.textContent, "streamed tai");
  assert.match(fence.textContent ?? "", /first line/u);
  await act(async () => new Promise((resolve) => setTimeout(resolve, HIGHLIGHTED_FENCE_DEBOUNCE_MS + 80)));
  assert.equal(host.querySelector('[data-testid="highlighted-fence"]')!.getAttribute("data-highlighted"), "true");
  assert.equal(host.querySelector('[data-testid="highlighted-fence-tail"]'), null);
  await act(async () => root.unmount());
});
