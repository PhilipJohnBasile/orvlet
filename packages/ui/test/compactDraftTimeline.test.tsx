import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

// Keep the actual timeline/scroll owner; empty drafts do not have these task surfaces.
for (const [path, exported] of [
  ["../src/v4/ChapterRail.tsx", "ChapterRail"],
  ["../src/v4/ConversationTurnNavigator.tsx", "ConversationTurnNavigator"],
  ["../src/v4/ConversationTurnGroup.tsx", "ConversationTurnGroup"],
  ["../src/v4/ConversationPendingGuideList.tsx", "ConversationPendingGuideList"],
  ["../src/v4/ConversationSelectionTooltip.tsx", "ConversationSelectionTooltip"],
  ["../src/v4/ConversationToolOutputRecording.tsx", "ConversationToolOutputRecording"],
] as const) {
  mock.module(new URL(path, import.meta.url), { namedExports: { [exported]: () => null } });
}
const { ConversationTimeline } = await import("../src/v4/ConversationTimeline.js");

let viewportHeight = 320;
let contentHeight = 240;
const scrollValues = new WeakMap<HTMLElement, number>();
const originalDescriptors = new Map(["clientHeight", "scrollHeight", "scrollTop"].map((name) =>
  [name, Object.getOwnPropertyDescriptor(testDom.window.HTMLElement.prototype, name)]));
for (const [name, value] of [
  ["clientHeight", () => viewportHeight], ["scrollHeight", () => contentHeight],
] as const) {
  Object.defineProperty(testDom.window.HTMLElement.prototype, name, {
    configurable: true, get() { return this.dataset.v4TimelineScroll ? value() : 0; },
  });
}
Object.defineProperty(testDom.window.HTMLElement.prototype, "scrollTop", {
  configurable: true,
  get() { return scrollValues.get(this) ?? 0; },
  set(value: number) {
    scrollValues.set(this, Math.max(0, Math.min(value, contentHeight - viewportHeight)));
  },
});
const originalObserver = globalThis.ResizeObserver;
const observers = new Set<ControlledResizeObserver>();
class ControlledResizeObserver implements ResizeObserver {
  targets = new Set<Element>();
  constructor(readonly callback: ResizeObserverCallback) { observers.add(this); }
  observe(target: Element) { this.targets.add(target); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() { observers.delete(this); this.targets.clear(); }
  trigger() {
    this.callback([...this.targets].map((target) => ({
      target, contentRect: target.getBoundingClientRect(), borderBoxSize: [], contentBoxSize: [],
      devicePixelContentBoxSize: [],
    })), this);
  }
}
globalThis.ResizeObserver = ControlledResizeObserver;
testDom.window.ResizeObserver = ControlledResizeObserver;

async function mount(compact: boolean) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<OrvletIntlProvider><ConversationTimeline
      rows={[]} totalCount={0} sessionKey="draft" hideTurnNavigator
      rowContext={{ workspacePath: "/compact-test", sessionId: null } as never}
      centerEmptyStateWithDock compactEmptyStateWithDock={compact}
      emptyState={<h1>Decorative welcome</h1>}
      bottomDock={<section><textarea aria-label="Request" /><button>Send request</button></section>}
    /></OrvletIntlProvider>);
  });
  const viewport = container.querySelector<HTMLElement>('[data-v4-timeline-scroll="true"]')!;
  const dock = container.querySelector<HTMLElement>('[data-v4-composer-dock="true"]')!;
  assert.ok(viewport);
  assert.ok(dock);
  return {
    container, viewport, dock,
    resize: async () => { await act(async () => {
      for (const observer of observers) {
        if (observer.targets.has(dock)) observer.trigger();
      }
    }); },
    close: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

test("split empty timeline reserves its height for the complete composer and follows late wrapping", async () => {
  viewportHeight = 320;
  contentHeight = 240;
  const mounted = await mount(true);
  try {
    assert.equal(mounted.container.querySelector("h1"), null);
    assert.equal(mounted.container.querySelector("textarea")?.getAttribute("aria-label"), "Request");
    assert.equal(mounted.container.querySelector("button")?.textContent, "Send request");
    assert.equal(mounted.viewport.scrollTop, 0, "fitting split composer requires no initial scroll");
    assert.ok([...observers].some((observer) => observer.targets.has(mounted.viewport) && observer.targets.has(mounted.dock)));
    contentHeight = 420; // A model notice and wrapped toolbar increase the complete dock height.
    await mounted.resize();
    assert.equal(mounted.viewport.scrollTop, 100, "the footer stays exposed after late content growth");
    viewportHeight = 280;
    await mounted.resize();
    assert.equal(mounted.viewport.scrollTop, 140, "resizing the pane exposes the same complete footer");
    await act(async () => mounted.viewport.dispatchEvent(new testDom.window.WheelEvent("wheel", {
      deltaY: -80, bubbles: true,
    })));
    mounted.viewport.scrollTop = 25;
    contentHeight = 500;
    await mounted.resize();
    assert.equal(mounted.viewport.scrollTop, 25, "resizing cannot take back an explicit upward scroll");
  } finally {
    await mounted.close();
  }
});

test("unsplit welcome stays at the top when it fits and exposes the composer only on overflow", async () => {
  viewportHeight = 800;
  contentHeight = 600;
  const mounted = await mount(false);
  try {
    assert.equal(mounted.container.querySelector("h1")?.textContent, "Decorative welcome");
    assert.equal(mounted.viewport.scrollTop, 0);
    contentHeight = 980;
    await mounted.resize();
    assert.equal(mounted.viewport.scrollTop, 180);
  } finally {
    await mounted.close();
  }
});

test.after(() => {
  globalThis.ResizeObserver = originalObserver;
  testDom.window.ResizeObserver = originalObserver;
  for (const [name, descriptor] of originalDescriptors) {
    if (descriptor) Object.defineProperty(testDom.window.HTMLElement.prototype, name, descriptor);
    else Reflect.deleteProperty(testDom.window.HTMLElement.prototype, name);
  }
});
