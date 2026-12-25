// Installs one JSDOM window as the global DOM for a whole test file. Import it before React DOM and
// Radix: they decide at module load whether a DOM exists (layout effects, portals).
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
import { after } from "node:test";

const dom = new JSDOM("<!doctype html><html><body><div id=root></div></body></html>", {
  url: "http://localhost",
  pretendToBeVisual: true,
});
const view = dom.window as unknown as Record<string, unknown>;
const globals = globalThis as unknown as Record<string, unknown>;
for (const name of [
  "window",
  "document",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLButtonElement",
  "Element",
  "Node",
  "NodeFilter",
  "DocumentFragment",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "PointerEvent",
  "KeyboardEvent",
  "FocusEvent",
  "MutationObserver",
  "customElements",
  "CSSStyleSheet",
  "HTMLTextAreaElement",
  "HTMLAnchorElement",
  "HTMLImageElement",
  "SVGElement",
  "Text",
  "Range",
  "Selection",
  "DOMParser",
]) {
  globals[name] = view[name];
}
// JSDOM has no layout: a media query never matches and observers never fire.
class InertObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
const matchMedia = (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
});
for (const [name, value] of [
  ["matchMedia", matchMedia],
  ["ResizeObserver", InertObserver],
  ["IntersectionObserver", InertObserver],
] as const) {
  if (!view[name]) view[name] = value;
  globals[name] = view[name];
}
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globals.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
if (!dom.window.Element.prototype.hasPointerCapture) {
  dom.window.Element.prototype.hasPointerCapture = () => false;
}
if (!dom.window.Element.prototype.setPointerCapture) {
  dom.window.Element.prototype.setPointerCapture = () => {};
}
if (!dom.window.Element.prototype.releasePointerCapture) {
  dom.window.Element.prototype.releasePointerCapture = () => {};
}
if (!dom.window.Element.prototype.scrollIntoView) {
  dom.window.Element.prototype.scrollIntoView = () => {};
}
globals.requestAnimationFrame = (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
globals.IS_REACT_ACT_ENVIRONMENT = true;

// Like Testing Library's automatic cleanup: every React root a test created and left mounted is
// unmounted after the file's last test, so effect cleanups run and their timers (toast auto-dismiss,
// polling) do not keep the test process alive (specs/code-quality-gates.md, "open handles").
// Patched on the CommonJS exports before any test file imports react-dom/client.
const require = createRequire(import.meta.url);
const reactDomClient = require("react-dom/client") as {
  createRoot: (...args: unknown[]) => { unmount(): void };
};
const { act } = require("react") as { act: (callback: () => void) => void };
const mountedRoots = new Set<{ unmount(): void }>();
const createRoot = reactDomClient.createRoot;
reactDomClient.createRoot = (...args: unknown[]) => {
  const root = createRoot(...args);
  const unmount = root.unmount.bind(root);
  mountedRoots.add(root);
  root.unmount = () => {
    mountedRoots.delete(root);
    unmount();
  };
  return root;
};
after(() => {
  for (const root of [...mountedRoots]) {
    try {
      act(() => root.unmount());
    } catch {
      /* a root whose tree already failed still releases the rest */
    }
  }
});

export const testDom = dom;
