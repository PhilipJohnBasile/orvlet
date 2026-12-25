// specs/browser-use.md, "Attention supervision (row 1531)": a webview mounted for a residency
// restore keeps its bootstrap source when the restore finishes. Flipping the source back to
// about:blank would navigate the restored guest (a supervised tab recovered after a restart) blank.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { BROWSER_VIEW_RESTORE_BOOTSTRAP_URL } from "@orvlet/shared";

test("the restored webview's source does not flip to about:blank after the restore", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = new Map(["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT", "ResizeObserver"].map((name) => [name, globals[name]]));
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  for (const [name, value] of [
    ["window", dom.window],
    ["document", dom.window.document],
    ["navigator", dom.window.navigator],
    ["IS_REACT_ACT_ENVIRONMENT", true],
    ["ResizeObserver", ResizeObserverStub],
  ] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { BrowserViewportSurface } = await import("../src/browser-use/BrowserViewportSurface.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const surface = (value: ReturnType<typeof props>) =>
    createElement(OrvletIntlProvider, null, createElement(BrowserViewportSurface, value));
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const props = (isResidencyRestore: boolean) => ({
    browserRegionRef: { current: null },
    browserState: { isReady: false, isLoading: false, currentUrl: "", errorMessage: null, guestFailure: null } as never,
    desktopZoomFactor: 1,
    isResidencyRestore,
    formatMessage: () => "",
    isEmptyBrowserState: false,
    isComposed: false,
    isResponsiveMode: false,
    onRetryGuest: () => {},
    onRetryLoad: () => {},
    onViewportResize: () => {},
    onViewportSizeChange: () => {},
    onWebviewRef: () => {},
    shouldMountWebview: true,
    showResizeWarning: false,
    webviewGeneration: 1,
    viewportSize: { width: 800, height: 600 },
    viewportZoom: { mode: "fit" } as never,
  });
  try {
    await act(async () => root.render(surface(props(true))));
    const webview = () => container.querySelector("webview");
    assert.equal(webview()?.getAttribute("src"), BROWSER_VIEW_RESTORE_BOOTSTRAP_URL);
    await act(async () => root.render(surface(props(false))));
    assert.equal(webview()?.getAttribute("src"), BROWSER_VIEW_RESTORE_BOOTSTRAP_URL, "the source is not reset to about:blank");
    await act(async () => root.render(surface({ ...props(false), webviewGeneration: 2 })));
    assert.equal(webview()?.getAttribute("src"), "about:blank", "a new guest generation starts from the ordinary source");
  } finally {
    await act(async () => root.unmount());
    for (const [name, value] of previous) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
});
