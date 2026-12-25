// "Summarize up to here" in the user message action bar, and the saved-context text on the
// compaction divider (specs/partial-compaction.md).
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/summarizeUpToAction.row1741.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { UserInputRow } from "@orvlet/shared/orvlet-protocol-v4";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "MouseEvent", "Event", "customElements", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { createRoot } = await import("react-dom/client");
const { SummarizeUpToAction, SummarizeUpToContext, compactionSavedText } = await import("../src/v4/SummarizeUpToAction.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");

const row = (extra: Partial<UserInputRow> = {}) =>
  ({ rowId: 7, turnId: "t2", createdAt: 1, createdAtSeq: 1, kind: "userInput", text: "Second", origin: "realUser", entityId: "e7", ...extra }) as UserInputRow;

function render(value: unknown, userRow: UserInputRow) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      createElement(TooltipProvider, null, createElement(SummarizeUpToContext.Provider, { value: value as never }, createElement(SummarizeUpToAction, { row: userRow }))),
    ),
  );
  return {
    button: () => container.querySelector("button"),
    cleanup: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

test("the action sends the row target and is hidden where it cannot apply", async () => {
  const sent: unknown[] = [];
  const value = { canSummarizeUpTo: (candidate: UserInputRow) => candidate.rowId !== 1, summarizeUpTo: async (target: unknown) => void sent.push(target) };
  const shown = render(value, row());
  try {
    const button = shown.button();
    assert.ok(button, "shown for a real prompt");
    assert.match(button.textContent ?? "", /Summarize up to here/u, "the accessible name");
    await act(async () => {
      button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    assert.deepEqual(sent, [{ rowId: 7, entityId: "e7" }]);
  } finally {
    shown.cleanup();
  }
  for (const [label, context, userRow] of [
    ["the first prompt", value, row({ rowId: 1 })],
    ["a background result row", value, row({ origin: "backgroundResult" })],
    ["a row without identity", value, row({ entityId: undefined })],
    ["no provider (read-only view or draft)", null, row()],
    ["a running task", { ...value, canSummarizeUpTo: () => false }, row()],
  ] as const) {
    const view = render(context, userRow);
    try {
      assert.equal(view.button(), null, `hidden for ${label}`);
    } finally {
      view.cleanup();
    }
  }
});

test("the divider shows the context saved for a finished compaction", () => {
  assert.equal(compactionSavedText({ status: "success", tokensBefore: 42_000, tokensAfter: 6_000 }), "42,000 → 6,000 tokens (36,000 saved)");
  assert.equal(compactionSavedText({ status: "success", tokensBefore: 5_000, tokensAfter: 5_000 }), "5,000 → 5,000 tokens");
  assert.equal(compactionSavedText({ status: "running", tokensBefore: 42_000 }), null);
  assert.equal(compactionSavedText({ status: "success", tokensBefore: 42_000 }), null);
  assert.equal(compactionSavedText({ status: "failed", tokensBefore: 1, tokensAfter: 1 }), null);
});
