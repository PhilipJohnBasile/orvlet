// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The failed-turn notice and its Try again button (row 2165). Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/turnFailureNotice.row2165.test.tsx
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
const { TurnFailureNotice } = await import("../src/v4/TurnFailureNotice.js");

function mount(props: Record<string, unknown>) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  act(() => {
    createRoot(container).render(createElement(OrvletIntlProvider as never, { initialLocale: "en-US" }, createElement(TurnFailureNotice as never, props)));
  });
  return container;
}

test("the latest failed turn offers Try again; it re-sends its own prompt once", async () => {
  const sent: unknown[] = [];
  const container = mount({
    canRetry: true,
    promptTarget: { rowId: 3, entityId: "e3" },
    promptText: "do the thing",
    onRetry: async (target: unknown, text: string) => void sent.push([target, text]),
  });
  assert.match(container.textContent ?? "", /This turn failed/u);
  const button = container.querySelector<HTMLButtonElement>("[data-testid='turn-failure-retry']")!;
  assert.ok(button);
  await act(async () => {
    button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  assert.deepEqual(sent, [[{ rowId: 3, entityId: "e3" }, "do the thing"]], "one press sends one request");
  assert.equal(button.disabled, true);
});

test("a historical failure shows the notice without a button", () => {
  const container = mount({ canRetry: false, promptTarget: { rowId: 3, entityId: "e3" }, promptText: "x", onRetry: async () => undefined });
  assert.match(container.textContent ?? "", /This turn failed/u);
  assert.equal(container.querySelector("[data-testid='turn-failure-retry']"), null);
});

test("without a prompt row to re-send there is no button", () => {
  const container = mount({ canRetry: true });
  assert.equal(container.querySelector("[data-testid='turn-failure-retry']"), null);
});

test("a recorded failure with a known code shows a hint and the reason line", () => {
  const container = mount({ canRetry: false, failure: { code: "429", message: "Too many requests; retry after 60s." } });
  const reason = container.querySelector("[data-testid='turn-failure-reason']");
  assert.ok(reason);
  assert.match(reason.textContent ?? "", /usage or rate limit/u);
  assert.match(reason.textContent ?? "", /Too many requests/u);
});

test("an unknown code shows the recorded message alone", () => {
  const container = mount({ canRetry: false, failure: { code: "weird.new.code", message: "Something odd happened." } });
  assert.equal(container.querySelector("[data-testid='turn-failure-reason']")?.textContent, "Something odd happened.");
});

test("without a recorded failure the notice keeps the generic sentence only", () => {
  const container = mount({ canRetry: false });
  assert.match(container.textContent ?? "", /This turn failed/u);
  assert.equal(container.querySelector("[data-testid='turn-failure-reason']"), null);
});

test("failure codes map to their hint families", async () => {
  const { classifyTurnFailureCode } = await import("../src/v4/TurnFailureNotice.js");
  assert.equal(classifyTurnFailureCode("401"), "authentication");
  assert.equal(classifyTurnFailureCode("insufficient_quota"), "usageLimit");
  assert.equal(classifyTurnFailureCode("context_length_exceeded"), "contextTooLong");
  assert.equal(classifyTurnFailureCode("ORVLET_RUNTIME_MODEL_UNAVAILABLE"), "modelUnavailable");
  assert.equal(classifyTurnFailureCode("fault.network.timeout"), "network");
  assert.equal(classifyTurnFailureCode("fault.runtime.unknown"), undefined);
});
