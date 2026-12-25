// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// One recovery block: the latest failed turn's notice offers Try again and Continue, each with its meaning,
// and the stopped-run banner is suppressed while that notice shows (specs/failed-turn-notice.md). Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/turnFailureRecovery.conversationLoop.test.tsx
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
const { TurnFailureNotice, TurnFailureContinueContext } = await import("../src/v4/TurnFailureNotice.js");
const { latestTurnShowsFailureNotice } = await import("../src/v4/StoppedRunContinueBanner.js");

function mount(props: Record<string, unknown>, action: unknown) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  act(() => {
    createRoot(container).render(
      createElement(
        OrvletIntlProvider as never,
        { initialLocale: "en-US" },
        createElement(TurnFailureContinueContext.Provider, { value: action as never }, createElement(TurnFailureNotice as never, props)),
      ),
    );
  });
  return container;
}

const retryProps = {
  canRetry: true,
  promptTarget: { rowId: 3, entityId: "e3" },
  promptText: "do the thing",
  onRetry: async () => undefined,
};

test("the latest failed turn offers Try again and Continue, with one line saying what each does", async () => {
  let continued = 0;
  const container = mount(retryProps, { available: true, busy: false, onContinue: () => void (continued += 1) });
  assert.ok(container.querySelector("[data-testid='turn-failure-retry']"));
  const cont = container.querySelector<HTMLButtonElement>("[data-testid='turn-failure-continue']");
  assert.ok(cont);
  assert.equal(cont.textContent, "Continue");
  assert.match(container.querySelector("[data-testid='turn-failure-choices']")?.textContent ?? "", /Try again reruns the prompt.*Continue keeps the work/u);
  await act(async () => {
    cont.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
  assert.equal(continued, 1);
});

test("an older failed turn, or an unavailable Continue, keeps the single Try again notice", () => {
  const older = mount({ ...retryProps, canRetry: false }, { available: true, busy: false, onContinue: () => undefined });
  assert.equal(older.querySelector("[data-testid='turn-failure-continue']"), null);
  assert.equal(older.querySelector("[data-testid='turn-failure-choices']"), null);
  const unavailable = mount(retryProps, { available: false, busy: false, onContinue: () => undefined });
  assert.equal(unavailable.querySelector("[data-testid='turn-failure-continue']"), null);
  assert.equal(unavailable.querySelector("[data-testid='turn-failure-choices']"), null);
  const noProvider = mount(retryProps, null);
  assert.equal(noProvider.querySelector("[data-testid='turn-failure-continue']"), null);
});

test("Continue is disabled while its follow-up is being sent", () => {
  const container = mount(retryProps, { available: true, busy: true, onContinue: () => undefined });
  assert.equal(container.querySelector<HTMLButtonElement>("[data-testid='turn-failure-continue']")?.disabled, true);
});

const base = { createdAt: "2026-12-12T00:00:00.000Z", createdAtSeq: 0 };
const header = (turnId: string, state: string, extra: Record<string, unknown> = {}) => ({
  ...base,
  rowId: 0,
  turnId,
  kind: "turnHeader",
  origin: "userInput",
  state,
  startedAt: base.createdAt,
  ...extra,
});
const prompt = (turnId: string, rowId: number) => ({ ...base, rowId, turnId, kind: "userInput", origin: "realUser", text: "hi" });

test("the stopped-run banner is suppressed exactly when the latest turn shows its failure notice", () => {
  const show = (rows: unknown[]) => latestTurnShowsFailureNotice(rows as never);
  assert.equal(show([header("t1", "failed"), prompt("t1", 1)]), true, "failed latest turn: notice shows, banner hidden");
  assert.equal(show([header("t1", "failed"), prompt("t1", 1), header("t2", "completedInterrupted"), prompt("t2", 3)]), false, "a stopped latest turn keeps the banner");
  assert.equal(show([header("t1", "failed"), prompt("t1", 1), header("t2", "completedSuccess"), prompt("t2", 3)]), false, "an older failure does not hide it");
  assert.equal(show([header("t1", "failed", { executionKind: "controlOnly" })]), false, "a control-only turn shows no notice");
  assert.equal(show([header("t1", "failed")]), true, "a failed turn without a prompt still shows the notice");
  assert.equal(
    show([header("t1", "failed"), { ...base, rowId: 1, turnId: "t1", kind: "timelineMarker", marker: { kind: "compact" } }]),
    false,
    "a marker-only turn renders as a timeline entry without the notice",
  );
  assert.equal(show([]), false);
  assert.equal(show(undefined as never), false);
});
