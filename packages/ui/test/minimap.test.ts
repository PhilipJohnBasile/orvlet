// Run from packages/ui with: pnpm exec tsx --test test/minimap.test.ts
// The editor minimap (specs/file-editor.md, "Minimap"): geometry, sampling, run extraction, and a
// real CodeMirror view drawing into a recording 2D context (jsdom has no canvas rendering).
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const globals = [
  "window", "Window", "document", "navigator", "Node", "Text", "HTMLElement", "HTMLCanvasElement", "Element", "MutationObserver", "getSelection",
  "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "KeyboardEvent", "MouseEvent", "Event", "Range", "DOMRect",
];
for (const name of globals) {
  const value = (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: typeof value === "function" && /^[a-z]/u.test(name) ? (value as (...args: unknown[]) => unknown).bind(dom.window) : value,
  });
}
const rangePrototype = dom.window.Range.prototype as unknown as Record<string, unknown>;
rangePrototype.getClientRects = () => [];
rangePrototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  fill: string;
  alpha: number;
}
const drawn: Rect[] = [];
const recording = {
  fillStyle: "",
  globalAlpha: 1,
  setTransform() {},
  clearRect() {
    drawn.length = 0;
  },
  fillRect(x: number, y: number, width: number, height: number) {
    drawn.push({ x, y, width, height, fill: String(this.fillStyle), alpha: this.globalAlpha });
  },
};
(dom.window.HTMLCanvasElement.prototype as unknown as { getContext: () => unknown }).getContext = () => recording;

const { EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { setDiagnostics } = await import("@codemirror/lint");
const { lineAtMinimapY, minimap, minimapGeometry, nonBlankRuns, MINIMAP_WIDTH } = await import("../src/file-editor/codemirror/minimap.js");

const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 40));

test("geometry: 2 px rows, scaled down to fit, the visible box, and the line under a point", () => {
  assert.deepEqual(minimapGeometry(100, 400, 11, 30), { rowHeight: 2, boxTop: 20, boxHeight: 40 });
  const tall = minimapGeometry(1_000, 400, 1, 50);
  assert.equal(tall.rowHeight, 0.4, "a long file is scaled to fit the column");
  assert.equal(tall.boxHeight, 20);
  assert.equal(minimapGeometry(10, 400, 5, 5).boxHeight, 4, "the box is never thinner than 4 px");
  assert.equal(lineAtMinimapY(0, 100, 2), 1);
  assert.equal(lineAtMinimapY(21, 100, 2), 11);
  assert.equal(lineAtMinimapY(10_000, 100, 2), 100);
  assert.equal(lineAtMinimapY(200, 1_000, 0.4), 501);
});

test("runs of non-blank characters, with tabs as four columns", () => {
  assert.deepEqual(nonBlankRuns("  const x = 1;"), [
    [2, 7, 2, 7],
    [8, 9, 8, 9],
    [10, 11, 10, 11],
    [12, 14, 12, 14],
  ]);
  assert.deepEqual(nonBlankRuns("\tif"), [[4, 6, 1, 3]]);
  assert.deepEqual(nonBlankRuns("x".repeat(200)), [[0, 120, 0, 200]], "at most 120 columns");
  assert.deepEqual(nonBlankRuns("   "), []);
});

test("a real editor draws one row of blocks per non-blank line, marks, and the visible box; a click scrolls", async () => {
  const lines = ["function a() {", "", "  return 1;", "}"];
  const view = new EditorView({
    parent: document.getElementById("root")!,
    state: EditorState.create({ doc: lines.join("\n"), extensions: [minimap()] }),
  });
  try {
    const canvas = view.dom.querySelector<HTMLCanvasElement>("canvas.cm-orvlet-minimap");
    assert.ok(canvas, "the minimap canvas is mounted");
    assert.equal(canvas.getAttribute("aria-hidden"), "true");
    assert.ok(view.dom.classList.contains("cm-has-minimap"));
    Object.defineProperty(canvas, "clientHeight", { configurable: true, value: 300 });
    view.dispatch(setDiagnostics(view.state, [{ from: 17, to: 23, severity: "error", message: "boom" }]));
    await nextFrame();
    const blocks = drawn.filter((rect) => rect.x > 3 && rect.width < MINIMAP_WIDTH);
    const rows = [...new Set(blocks.map((rect) => rect.y))];
    assert.deepEqual(rows, [0, 4, 6], "lines 1, 3 and 4 have text; the empty line 2 has none");
    assert.equal(blocks.filter((rect) => rect.y === 0).length, 3, "three words on line 1");
    const errorMark = drawn.find((rect) => rect.x === 0 && rect.fill.includes("229"));
    assert.equal(errorMark?.y, 4, "the diagnostic on line 3 is marked on the left edge");
    const box = drawn.find((rect) => rect.width === MINIMAP_WIDTH);
    assert.ok(box && box.alpha < 0.5, "the visible part is a translucent box");
    assert.equal(canvas.dataset.rowHeight, "2");

    const dispatched: unknown[] = [];
    const original = view.dispatch.bind(view);
    (view as unknown as { dispatch: (...args: unknown[]) => void }).dispatch = (...args: unknown[]) => {
      dispatched.push(args[0]);
      original(...(args as Parameters<typeof original>));
    };
    canvas.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true, clientY: 5 }) as unknown as Event);
    assert.equal(dispatched.length, 1, "a click scrolls the editor");
    assert.ok(Array.isArray((dispatched[0] as { effects?: unknown }).effects) || (dispatched[0] as { effects?: unknown }).effects);
  } finally {
    view.destroy();
  }
  assert.equal(document.querySelector("canvas.cm-orvlet-minimap"), null, "closing the editor removes it");
});
