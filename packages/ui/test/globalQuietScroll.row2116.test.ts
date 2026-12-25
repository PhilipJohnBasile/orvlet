// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/globalQuietScroll.row2116.test.ts
// Document-wide quiet scrollbars (specs/quiet-scrollbars.md, row 2116).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import { GLOBAL_QUIET_SCROLL_GRACE_MS, installGlobalQuietScroll } from "../src/lib/globalQuietScroll.js";

function setup() {
  const dom = new JSDOM(
    `<!doctype html><body>
      <div id="outer" style="overflow-x:auto;overflow-y:auto"><div id="inner" style="overflow-y:scroll"><button id="b">x</button></div><p id="plain">p</p></div>
      <div id="managed" class="quiet-scroll-viewport" style="overflow-x:auto;overflow-y:auto"><span id="m">m</span></div>
      <div id="static">s</div>
    </body>`,
    { pretendToBeVisual: true },
  );
  const { document, HTMLElement } = dom.window;
  // jsdom has no layout: make the two real containers report overflow.
  for (const id of ["outer", "inner", "managed"]) {
    const element = document.getElementById(id)!;
    Object.defineProperty(element, "scrollHeight", { value: 500 });
    Object.defineProperty(element, "clientHeight", { value: 100 });
  }
  const uninstall = installGlobalQuietScroll(document);
  const has = (id: string) => document.getElementById(id)!.hasAttribute("data-quiet-scroll-intent");
  const fire = (target: Element, type: string, init: Record<string, unknown> = {}) => {
    const EventCtor = type.startsWith("pointer") || type === "scroll" ? dom.window.Event : dom.window.FocusEvent;
    const event = new EventCtor(type, { bubbles: type !== "scroll", ...init });
    Object.assign(event, { pointerType: "mouse", pointerId: 1 }, init);
    target.dispatchEvent(event);
  };
  return { dom, document, HTMLElement, uninstall, has, fire };
}

test("the pointer over a scroll container reveals it and every scrolling ancestor, not static content", () => {
  const { document, uninstall, has, fire } = setup();
  fire(document.getElementById("b")!, "pointerover");
  assert.ok(has("inner") && has("outer"), "both nested scrollers are revealed");
  assert.ok(!has("static") && !has("managed"));
  fire(document.getElementById("static")!, "pointerover");
  assert.ok(!has("inner") && !has("outer"), "leaving hides them");
  uninstall();
});

test("focus inside reveals; a held pointer keeps it after the pointer leaves", () => {
  const { document, uninstall, has, fire } = setup();
  fire(document.getElementById("b")!, "focusin");
  assert.ok(has("inner"));
  fire(document.getElementById("static")!, "focusin");
  assert.ok(!has("inner"), "focus moved out");
  fire(document.getElementById("plain")!, "pointerdown", { pointerId: 7 });
  fire(document.getElementById("static")!, "pointerover");
  assert.ok(has("outer"), "a held pointer keeps the container revealed");
  const up = new document.defaultView!.Event("pointerup", { bubbles: true });
  Object.assign(up, { pointerId: 7, pointerType: "mouse" });
  document.defaultView!.dispatchEvent(up);
  assert.ok(!has("outer"));
  uninstall();
});

test("scrolling reveals for the grace period, then hides; managed viewports are left alone", async () => {
  const { document, uninstall, has, fire } = setup();
  fire(document.getElementById("inner")!, "scroll");
  assert.ok(has("inner"));
  fire(document.getElementById("managed")!, "scroll");
  fire(document.getElementById("m")!, "pointerover");
  assert.ok(!has("managed"), "a .quiet-scroll-viewport keeps its own owner");
  await new Promise((resolve) => setTimeout(resolve, GLOBAL_QUIET_SCROLL_GRACE_MS + 150));
  assert.ok(!has("inner"), "hidden after the grace");
  uninstall();
});

test("uninstall removes the attribute and the listeners", () => {
  const { document, uninstall, has, fire } = setup();
  fire(document.getElementById("b")!, "pointerover");
  assert.ok(has("inner"));
  uninstall();
  assert.ok(!has("inner"));
  fire(document.getElementById("b")!, "pointerover");
  assert.ok(!has("inner"), "no listener remains");
});

test("stylesheet: every native scrollbar is transparent at rest and forced colors keep the system one", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\* \{\s*scrollbar-width: auto;\s*scrollbar-color: transparent transparent;/);
  assert.match(css, /\*\[data-quiet-scroll-intent\] \{\s*scrollbar-color: var\(--color-input-border\) transparent;/);
  assert.match(css, /\*::-webkit-scrollbar-thumb \{[^}]*background: transparent;/);
  assert.match(css, /\*\[data-quiet-scroll-intent\]::-webkit-scrollbar-thumb \{\s*background: var\(--color-input-border\);/);
  assert.match(css, /@media \(forced-colors: active\) \{\s*\* \{\s*scrollbar-color: auto;/);
});
