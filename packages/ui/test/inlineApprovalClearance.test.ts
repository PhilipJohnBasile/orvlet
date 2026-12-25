// Exercise browser focus/resize ordering without granting or executing a tool.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { installInlineApprovalClearance } from "../src/v4/inlineApprovalClearance.js";

test("a growing composer protects keyboard access to both approval controls and releases the viewport", () => {
  const viewport = document.createElement("div");
  viewport.innerHTML = `<section data-testid="permission-panel">
    <button data-permission-option-kind="allowOnce">Allow once</button>
    <button data-permission-confirm>Confirm</button>
  </section><footer><input></footer>`;
  const dock = viewport.querySelector("footer")!;
  const [option, confirm] = viewport.querySelectorAll("button");
  const composer = dock.querySelector("input")!;
  document.body.append(viewport);
  let height = 140;
  let focusedTop = 320;
  let measure!: () => void;
  let pending: FrameRequestCallback | undefined;
  let disconnected = false;
  const seen: string[] = [];
  const view = document.defaultView!;
  const old = { requestAnimationFrame: view.requestAnimationFrame, cancelAnimationFrame: view.cancelAnimationFrame, ResizeObserver: view.ResizeObserver };
  Object.assign(view, {
    requestAnimationFrame: (fn: FrameRequestCallback) => { pending = fn; return 1; },
    cancelAnimationFrame: () => { pending = undefined; },
    ResizeObserver: class {
      constructor(fn: () => void) { measure = fn; }
      observe() {}
      unobserve() {}
      disconnect() { disconnected = true; }
    },
  });
  const rect = (top: number, bottom: number) => ({ top, bottom } as DOMRect);
  viewport.style.scrollPaddingBottom = "2px";
  Object.defineProperty(viewport, "clientHeight", { value: 660 });
  Object.defineProperty(dock, "offsetHeight", { get: () => height });
  viewport.getBoundingClientRect = () => rect(10, 670);
  dock.getBoundingClientRect = () => rect(670 - height, 670);
  option!.getBoundingClientRect = () => rect(focusedTop, focusedTop + 32);
  confirm!.getBoundingClientRect = () => rect(540, 580);
  option!.scrollIntoView = () => seen.push("option");
  confirm!.scrollIntoView = () => seen.push("confirm");
  const flush = () => {
    const fn = pending;
    pending = undefined;
    fn?.(0);
  };
  const dispose = installInlineApprovalClearance(viewport, dock);
  try {
    composer.focus();
    flush();
    assert.deepEqual(seen, []);
    assert.equal(viewport.style.scrollPaddingBottom, "140px");
    option!.focus();
    flush();
    assert.deepEqual(seen, ["confirm"]);
    assert.equal(document.activeElement === option, true);
    const matches = option!.matches.bind(option);
    option!.matches = (query) => query === ":focus-visible" ? false : matches(query);
    height = 300;
    focusedTop = 400;
    option!.click();
    flush();
    assert.equal(seen.pop(), "confirm", "a pointer click with two covered controls reveals both");
    assert.equal(document.activeElement === option, true);
    focusedTop = 320;
    // Only 250px remain for a 260px group, so prioritize the focused option.
    height = 410;
    measure();
    flush();
    assert.equal(viewport.style.scrollPaddingBottom, "410px");
    assert.deepEqual(seen, ["confirm", "option"]);
    focusedTop = 22;
    measure();
    flush();
    assert.equal(seen.length, 2, "leave focus alone when the whole group cannot fit");
    height = 650;
    measure();
    assert.equal(viewport.style.scrollPaddingBottom, "612px");
  } finally {
    dispose();
    viewport.remove();
    Object.assign(view, old);
  }
  assert.equal(viewport.style.scrollPaddingBottom, "2px");
  assert.equal(disconnected, true);
  assert.equal(Boolean(pending), false);
});
