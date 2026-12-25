import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

test("composer processing tier is accessible, endpoint-scoped, and controlled", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const names = [
    "window",
    "document",
    "getComputedStyle",
    "navigator",
    "HTMLElement",
    "Element",
    "Node",
    "DocumentFragment",
    "Event",
    "CustomEvent",
    "FocusEvent",
    "MutationObserver",
    "MouseEvent",
    "PointerEvent",
    "KeyboardEvent",
    "ResizeObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  class InertObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: InertObserver });
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    hasPointerCapture: { configurable: true, value: () => false },
    setPointerCapture: { configurable: true, value: () => undefined },
    releasePointerCapture: { configurable: true, value: () => undefined },
    scrollIntoView: { configurable: true, value: () => undefined },
  });
  const { createRoot } = await import("react-dom/client");
  const { V4ComposerFastModeToggle } =
    await import("../src/v4/composer/V4ComposerFastModeToggle.js");
  const choices: string[] = [];
  const allChoices = [
    { value: "inherit", label: "Provider setting" },
    { value: "priority", label: "Priority" },
    { value: "default", label: "Standard" },
    { value: "flex", label: "Economy" },
  ] as const;
  const root = createRoot(dom.window.document.getElementById("root")!);
  const render = (selection: "inherit" | "priority" | "default" | "flex", available = allChoices) =>
    root.render(
      createElement(V4ComposerFastModeToggle, {
        selection,
        choices: available,
        disabled: false,
        onSelectionChange: (value) => choices.push(value),
      }),
    );
  try {
    await act(async () => render("inherit"));
    const trigger = dom.window.document.querySelector<HTMLButtonElement>(
      '[data-testid="v4-composer-fast-mode"]',
    );
    assert.ok(trigger);
    assert.equal(trigger.getAttribute("aria-label"), "Processing tier");
    assert.equal(trigger.textContent?.includes("Provider setting"), true);
    // The default tier is icon-only: its value stays in the DOM, hidden, and in the tooltip.
    assert.equal(trigger.querySelector(".sr-only")?.textContent?.includes("Provider setting"), true);
    assert.match(trigger.getAttribute("title") ?? "", /^Processing tier: Provider setting\./u);
    assert.equal(trigger.hasAttribute("data-composer-collapse-priority"), false);

    await act(async () => {
      trigger.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }),
      );
    });
    const economy = Array.from(
      dom.window.document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.includes("Economy"));
    assert.ok(economy, "supported Economy choice is shown in the menu");
    await act(async () => {
      economy.dispatchEvent(
        new dom.window.MouseEvent("pointerup", { bubbles: true, button: 0, ctrlKey: false }),
      );
      economy.click();
    });
    assert.deepEqual(choices, ["flex"]);

    const anthropicChoices = allChoices.filter((choice) => choice.value !== "flex");
    await act(async () => render("flex", anthropicChoices));
    assert.equal(trigger.textContent?.includes("Saved choice unavailable"), true);
    // A non-default value shows its label and collapses with the other toolbar labels.
    assert.equal(trigger.querySelector(".sr-only"), null);
    assert.equal(trigger.getAttribute("data-composer-collapse-priority"), "-6");
    await act(async () => {
      trigger.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }),
      );
    });
    const options = Array.from(
      dom.window.document.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    const unavailable = options.find((item) =>
      item.textContent?.includes("Saved choice unavailable"),
    );
    assert.ok(unavailable);
    assert.equal(unavailable.getAttribute("data-disabled"), "");
    assert.equal(
      options.some((item) => item.textContent?.includes("Standard")),
      true,
    );
  } finally {
    await act(async () => root.unmount());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
