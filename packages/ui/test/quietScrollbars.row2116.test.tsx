// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/quietScrollbars.row2116.test.tsx
// Quiet scrollbars with intent reveal (specs/quiet-scrollbars.md, ledger row 2116).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { QuietScrollArea } from "../src/components/ui/quiet-scroll-area.js";

const stylesPath = new URL("../src/styles.css", import.meta.url);

test("markup: one native viewport, four curtains, surface token", () => {
  const markup = renderToStaticMarkup(
    createElement(QuietScrollArea, { surface: "sidebar", axis: "both" }, createElement("p", null, "content")),
  );
  assert.equal(markup.match(/quiet-scroll-viewport/g)?.length, 1);
  assert.equal(markup.match(/quiet-scroll-curtain/g)?.length, 4);
  assert.match(markup, /--color-sidebar/);
  assert.doesNotMatch(markup, /--color-terminal-bg/);
  assert.match(renderToStaticMarkup(createElement(QuietScrollArea, { surface: "terminal" }, "x")), /--color-terminal-bg/);
});

test("stylesheet: transparent at rest, revealed by intent, forced colors and reduced motion honoured", () => {
  const css = readFileSync(stylesPath, "utf8");
  assert.match(css, /\.quiet-scroll-viewport \{\s*scrollbar-color: transparent transparent;/);
  assert.match(css, /\.quiet-scroll-viewport\[data-quiet-scroll-intent\] \{\s*scrollbar-color: var\(--color-input-border\) transparent;/);
  const forced = css.slice(css.indexOf("@media (forced-colors: active) {\n  .quiet-scroll-viewport"));
  assert.match(forced.slice(0, 600), /scrollbar-color: auto/);
  assert.match(forced.slice(0, 600), /\.quiet-scroll-curtain \{\s*display: none;/);
  const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce) {\n  .quiet-scroll-viewport"));
  assert.match(reduced.slice(0, 300), /transition: none/);
});

test("intent attribute follows hover, focus and a short scroll grace; curtains follow clipped edges", async () => {
  const dom = new JSDOM("<!doctype html><div id=root></div>", { pretendToBeVisual: true });
  const { window } = dom;
  const globals = globalThis as Record<string, unknown>;
  const saved: Record<string, unknown> = {};
  const install: Record<string, unknown> = {
    window,
    document: window.document,
    Node: window.Node,
    HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(install)) {
    saved[key] = globals[key];
    globals[key] = value;
  }
  try {
    const host = window.document.getElementById("root")!;
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(QuietScrollArea, { axis: "vertical", viewportTestId: "vp" }, createElement("p", null, "x")));
    });
    const viewport = host.querySelector<HTMLElement>("[data-testid=vp]")!;
    const area = host.querySelector<HTMLElement>("[data-quiet-scroll-surface]")!;
    assert.equal(viewport.hasAttribute("data-quiet-scroll-intent"), false, "quiet at rest");

    await act(async () => {
      area.dispatchEvent(new window.MouseEvent("pointerenter"));
    });
    assert.equal(viewport.hasAttribute("data-quiet-scroll-intent"), true, "hover reveals");
    await act(async () => {
      area.dispatchEvent(new window.MouseEvent("pointerleave"));
    });
    assert.equal(viewport.hasAttribute("data-quiet-scroll-intent"), false, "leaving hides");

    await act(async () => {
      area.dispatchEvent(new window.FocusEvent("focusin"));
    });
    assert.equal(viewport.hasAttribute("data-quiet-scroll-intent"), true, "focus-within reveals");
    await act(async () => {
      area.dispatchEvent(new window.FocusEvent("focusout"));
    });
    assert.equal(viewport.hasAttribute("data-quiet-scroll-intent"), false);

    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 });
    viewport.scrollTop = 300;
    await act(async () => {
      viewport.dispatchEvent(new window.Event("scroll"));
    });
    assert.equal(viewport.hasAttribute("data-quiet-scroll-intent"), true, "scrolling reveals");
    const cues = host.querySelector("[data-testid=quiet-scroll-cues]")!;
    assert.equal(cues.getAttribute("data-scroll-top"), "true");
    assert.equal(cues.getAttribute("data-scroll-bottom"), "true");
    assert.equal(cues.hasAttribute("data-scroll-left"), false, "vertical axis never shows side curtains");
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(viewport.hasAttribute("data-quiet-scroll-intent"), false, "hidden after the grace period");

    viewport.scrollTop = 800;
    await act(async () => {
      viewport.dispatchEvent(new window.Event("scroll"));
    });
    assert.equal(cues.hasAttribute("data-scroll-bottom"), false, "curtain only on clipped directions");
    assert.equal(cues.getAttribute("data-scroll-top"), "true");
    await act(async () => root.unmount());
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
    window.close();
  }
});
