// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The compaction retry label and its countdown (row 2177). Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/compactRetryLabel.row2177.test.tsx
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "KeyboardEvent", "MouseEvent", "Event", "MutationObserver", "Element", "Text", "localStorage", "IS_REACT_ACT_ENVIRONMENT", "getComputedStyle"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { createRoot } = await import("react-dom/client");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { CompactRetryLabel, retryCountdownSeconds } = await import("../src/v4/CompactRetryLabel.js");

test("the countdown counts whole seconds up to the retry and never goes negative", () => {
  assert.equal(retryCountdownSeconds(undefined, 1000), null);
  assert.equal(retryCountdownSeconds(5000, 1000), 4);
  assert.equal(retryCountdownSeconds(5000, 4001), 1);
  assert.equal(retryCountdownSeconds(5000, 9000), 0);
});

test("the label names summarization with the attempt and the time left", () => {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(createElement(OrvletIntlProvider as never, { initialLocale: "en-US" }, createElement(CompactRetryLabel as never, { attempt: 2, maxAttempts: 3, retryAt: Date.now() + 2_000 })));
  });
  assert.match(container.textContent ?? "", /^Retrying summarization \(2\/3\) · next attempt in [12]s$/u);
  // The countdown timer stops with the component, so the test process can exit.
  act(() => root.unmount());
});

test("without a retry time only the label shows", () => {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  act(() => {
    createRoot(container).render(createElement(OrvletIntlProvider as never, { initialLocale: "en-US" }, createElement(CompactRetryLabel as never, { attempt: 3, maxAttempts: 3 })));
  });
  assert.equal(container.textContent, "Retrying summarization (3/3)");
});
