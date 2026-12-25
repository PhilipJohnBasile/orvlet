// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pdfLinks.row3304.test.tsx
// Native PDF viewer tests: iframe fragment navigation, external link safety, and ResizeObserver viewport anchoring.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { PdfViewer, pdfExternalHref } from "../src/components/ui/pdf-viewer.js";

test("renders native PDF iframe, preserves viewport anchor on resize, navigates pages, and guards external links", async (t) => {
  let resize = () => {};
  t.mock.method(
    globalThis,
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );

  assert.equal(pdfExternalHref("https://example.org/pdf"), "https://example.org/pdf");
  assert.equal(pdfExternalHref("http://example.org/pdf"), "http://example.org/pdf");
  assert.equal(pdfExternalHref("javascript:alert(1)"), null);
  assert.equal(pdfExternalHref("file:///etc/passwd"), null);
  assert.equal(pdfExternalHref("https://user:secret@example.org/pdf"), null);

  const host = document.createElement("div");
  document.body.append(host);
  const calls: string[] = [];
  const root = createRoot(host);
  const platform = { openExternal: async (url: string) => ({ opened: Boolean(calls.push(url)) }) } as never;
  const render = (width: number, requestedPage?: number) => (
    <PlatformProvider platform={platform}>
      <PdfViewer source="example.pdf" requestedPage={requestedPage} style={{ width }} />
    </PlatformProvider>
  );

  await act(async () => root.render(render(500)));

  const iframe = host.querySelector<HTMLIFrameElement>('[data-testid="native-pdf-iframe"]')!;
  assert.ok(iframe, "mounts native PDF iframe");
  assert.equal(iframe.getAttribute("src"), "example.pdf#page=1&zoom=100&toolbar=0&navpanes=0");

  const scroller = host.querySelector<HTMLElement>(".overflow-auto")!;
  const page = host.querySelector<HTMLElement>(".relative")!;

  // No dead outer onClickCapture link interceptor remains on the scroll container (real PDF links
  // live inside the iframe and are intercepted by the Electron / OrvletMac navigation policy).
  const inertAnchor = document.createElement("a");
  inertAnchor.setAttribute("href", "https://example.org/pdf");
  inertAnchor.addEventListener("click", (event) => event.preventDefault());
  scroller.append(inertAnchor);
  await act(async () => inertAnchor.click());
  assert.deepEqual(calls, []);
  inertAnchor.remove();

  let width = 500;
  Object.defineProperty(scroller, "clientWidth", { get: () => width });
  scroller.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: width, bottom: 300, width, height: 300 }) as DOMRect;
  page.getBoundingClientRect = () =>
    ({ left: -scroller.scrollLeft, top: -scroller.scrollTop, width: 800, height: 1000 }) as DOMRect;
  scroller.scrollTop = 125;
  resize();
  width = 350;
  resize();
  assert.equal(scroller.scrollTop, 125);
  assert.equal(scroller.scrollLeft, 75);

  await act(async () => root.render(render(350, 3)));
  assert.equal(iframe.getAttribute("data-page"), "3");
  assert.equal(iframe.getAttribute("src"), "example.pdf#page=3&zoom=100&toolbar=0&navpanes=0");

  await act(async () => root.unmount());
  host.remove();
});
