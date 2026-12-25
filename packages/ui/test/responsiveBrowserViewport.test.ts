// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/responsiveBrowserViewport.test.ts
// Responsive viewport of the built-in browser: the rendered ResponsiveBrowserViewport sizes its frame
// to the chosen CSS viewport, the resize handles change width and height from the keyboard (1 px,
// 10 px with Shift, clamped to 320–3840 × 320–2160) and report the new size, and the zoom math
// (fixed percentages, Fit inside the canvas, desktop zoom compensation) gives the frame's scale.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, useState } from "react";
import { JSDOM } from "jsdom";
import {
  resolveBrowserViewportRendererScale,
  resolveBrowserViewportScale,
  resolveResponsiveBrowserGuestLayout,
} from "../src/browser-use/browserViewportZoom.ts";

test("zoom: fixed percentages, Fit inside the canvas, never above 100%, desktop zoom compensated", () => {
  const viewport = { width: 393, height: 852 };
  assert.equal(resolveBrowserViewportScale({ canvasSize: null, viewportSize: viewport, zoom: "50" }), 0.5);
  assert.equal(resolveBrowserViewportScale({ canvasSize: null, viewportSize: viewport, zoom: "fit" }), 1);
  // 16 px padding on each side: (500 - 32) / 852 limits by height.
  assert.equal(resolveBrowserViewportScale({ canvasSize: { width: 1200, height: 500 }, viewportSize: viewport, zoom: "fit" }), 468 / 852);
  assert.equal(resolveBrowserViewportScale({ canvasSize: { width: 4000, height: 4000 }, viewportSize: viewport, zoom: "fit" }), 1);
  assert.equal(resolveBrowserViewportScale({ canvasSize: { width: 1200, height: 500 }, desktopZoomFactor: 2, viewportSize: viewport, zoom: "fit" }), 1, "a 2× desktop zoom doubles the room: fits at 100%");
  assert.equal(resolveBrowserViewportRendererScale({ desktopZoomFactor: 2, visualScale: 1 }), 0.5);
  assert.equal(resolveBrowserViewportRendererScale({ desktopZoomFactor: Number.NaN, visualScale: 0.75 }), 0.75);
  assert.deepEqual(resolveResponsiveBrowserGuestLayout(1.25), { layoutScale: 1, transformScale: 1 });
  assert.deepEqual(resolveResponsiveBrowserGuestLayout(0.5), { layoutScale: 2, transformScale: 0.5 });
});

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "KeyboardEvent", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"] as const;

test("the rendered viewport sizes its frame and resizes from the keyboard within the limits", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const prior = new Map(GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const values: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  };
  for (const name of GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name in values ? values[name] : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  try {
    const { createRoot } = await import("react-dom/client");
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
    const { ResponsiveBrowserViewport, DEFAULT_RESPONSIVE_BROWSER_VIEWPORT_SIZE } = await import("../src/browser-use/ResponsiveBrowserViewport.tsx");
    const reported: Array<{ width: number; height: number }> = [];
    function Harness() {
      const [size, setSize] = useState<{ width: number; height: number }>({ ...DEFAULT_RESPONSIVE_BROWSER_VIEWPORT_SIZE });
      return createElement(
        ResponsiveBrowserViewport,
        {
          active: true,
          desktopZoomFactor: 1,
          isComposed: false,
          viewportSize: size,
          zoom: "100",
          onViewportSizeChange: (next: { width: number; height: number }) => {
            reported.push(next);
            setSize(next);
          },
        },
        createElement("div", { id: "page" }, "page"),
      );
    }
    const root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(createElement(OrvletIntlProvider, null, createElement(Harness))));
    const viewport = document.querySelector("[data-testid='browser-responsive-viewport']") as HTMLElement | null
      ?? (document.querySelector("[aria-label]") as HTMLElement);
    assert.ok(viewport, "the viewport rendered");
    const frameStyle = () => {
      const frame = [...document.querySelectorAll<HTMLElement>("[style]")].find((element) => element.style.width.endsWith("px") && element.style.height.endsWith("px"));
      return frame ? `${frame.style.width}x${frame.style.height}` : "";
    };
    assert.equal(frameStyle(), "393pxx852px");

    const handle = (testId: string) => document.querySelector<HTMLElement>(`[role='separator'][data-testid='${testId}']`)!;
    const widthHandle = handle("browser-responsive-resize-width");
    const heightHandle = handle("browser-responsive-resize-height");
    const leftHandle = handle("browser-responsive-resize-left");
    assert.ok(widthHandle && heightHandle && leftHandle, "the right, bottom and left handles are focusable separators");
    assert.equal(widthHandle.getAttribute("aria-valuenow"), "393");
    assert.equal(widthHandle.getAttribute("aria-valuemin"), "320");
    assert.equal(widthHandle.getAttribute("aria-valuemax"), "3840");
    const press = async (element: HTMLElement, key: string, shiftKey = false) => {
      await act(async () => {
        element.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
      });
    };
    await press(widthHandle, "ArrowRight");
    await press(widthHandle, "ArrowRight", true);
    assert.deepEqual(reported.at(-1), { width: 404, height: 852 });
    await press(heightHandle, "ArrowDown", true);
    assert.deepEqual(reported.at(-1), { width: 404, height: 862 });
    // The left handle grows the width when moved left.
    await press(leftHandle, "ArrowLeft");
    assert.deepEqual(reported.at(-1), { width: 405, height: 862 });
    assert.equal(frameStyle(), `${reported.at(-1)!.width}pxx${reported.at(-1)!.height}px`);
    // Clamped at the minimum width.
    for (let index = 0; index < 12; index += 1) await press(widthHandle, "ArrowLeft", true);
    // 405 - 10 × 8 = 325, then clamped at 320.
    assert.equal(reported.at(-1)!.width, 320);
    const count = reported.length;
    await press(widthHandle, "ArrowLeft", true);
    assert.equal(reported.length, count, "no report when the size does not change");
    await act(async () => root.unmount());
  } finally {
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
