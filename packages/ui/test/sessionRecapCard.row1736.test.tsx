// The session recap card (specs/session-recap.md) in jsdom: text, Dismiss and Turn off.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sessionRecapCard.row1736.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "MouseEvent", "Event", "IS_REACT_ACT_ENVIRONMENT"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { createRoot } = await import("react-dom/client");
const { SessionRecapCard } = await import("../src/session-recap/SessionRecapCard.js");

function render(element: ReturnType<typeof createElement>) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(element));
  return {
    container,
    click(label: string) {
      const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label || item.getAttribute("aria-label") === label)!;
      assert.ok(button, `button ${label}`);
      act(() => button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
    },
    cleanup() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

test("the card shows the recap and its actions", () => {
  const calls: string[] = [];
  const view = render(
    createElement(SessionRecapCard, {
      view: {
        kind: "recap",
        recap: { since: 1, turnCount: 2, toolCallCount: 3, topTools: [{ name: "Bash", count: 3 }], filesChanged: 1, failedToolCalls: 0, subagentsStarted: 0, latest: "Tests pass now.", waiting: "approval" },
      },
      automaticEnabled: true,
      formatTime: () => "3:42 PM",
      onDismiss: () => calls.push("dismiss"),
      onTurnOffAutomatic: () => calls.push("off"),
    }),
  );
  try {
    const text = view.container.textContent ?? "";
    assert.match(text, /While you were away \(since 3:42 PM\)/u);
    assert.match(text, /2 turns · 3 tool calls: Bash 3 · 1 file changed/u);
    assert.match(text, /Latest: Tests pass now\./u);
    assert.match(text, /Waiting for your approval/u);
    view.click("Turn off automatic recaps");
    view.click("Dismiss recap");
    assert.deepEqual(calls, ["off", "dismiss"]);
  } finally {
    view.cleanup();
  }
});

test("nothing new, and no Turn off button when automatic recaps are already off", () => {
  const view = render(
    createElement(SessionRecapCard, {
      view: { kind: "nothing", since: 5 },
      automaticEnabled: false,
      formatTime: () => "9:00 AM",
      onDismiss: () => {},
      onTurnOffAutomatic: () => assert.fail("not offered"),
    }),
  );
  try {
    assert.match(view.container.textContent ?? "", /Nothing new since you last looked at 9:00 AM\./u);
    assert.equal([...view.container.querySelectorAll("button")].some((button) => button.textContent === "Turn off automatic recaps"), false);
  } finally {
    view.cleanup();
  }
  const never = render(createElement(SessionRecapCard, { view: { kind: "nothing", since: null }, automaticEnabled: true, onDismiss: () => {}, onTurnOffAutomatic: () => {} }));
  try {
    assert.match(never.container.textContent ?? "", /No earlier visit to this task is recorded on this Mac\./u);
  } finally {
    never.cleanup();
  }
});
