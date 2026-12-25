// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/windowOverlay.test.tsx
// A side pane is a CSS container, and an element with container-type is the containing block for position:fixed
// descendants: a `fixed inset-0` layer inside it covers only the pane. WindowOverlay portals the layer out of the pane.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { WindowOverlay } from "../src/components/ui/window-overlay.js";
import { OverlayPortalContainerProvider } from "../src/components/ui/overlay-portal-container.js";

const hasContainer = (element: Element | null) => {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node instanceof testDom.window.HTMLElement && /container-type/u.test(node.getAttribute("style") ?? "")) return true;
  }
  return false;
};

test("an overlay opened inside a container-query side pane is rendered outside it, in the document body", async () => {
  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  let clicks = 0;
  try {
    await act(async () =>
      root.render(
        <div data-testid="side-pane" className="@container/side-pane relative h-full overflow-hidden" style={{ containerType: "inline-size" }}>
          <WindowOverlay className="fixed inset-0 z-50" data-testid="layer">
            <button data-testid="inside" onClick={() => { clicks += 1; }}>Brick</button>
          </WindowOverlay>
        </div>,
      ),
    );
    const layer = testDom.window.document.querySelector<HTMLElement>('[data-testid="layer"]')!;
    assert.ok(layer, "the layer renders");
    assert.equal(layer.parentElement, testDom.window.document.body, "its parent is the document body, not the pane");
    assert.equal(hasContainer(layer), false, "no container-type ancestor can become its containing block");
    assert.equal(host.querySelector('[data-testid="layer"]'), null, "nothing of it stays inside the pane");
    await act(async () => layer.querySelector<HTMLElement>('[data-testid="inside"]')!.click());
    assert.equal(clicks, 1, "React events still reach the component that opened it");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a pop-out window's overlay container receives the layer", async () => {
  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  const popout = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(popout);
  try {
    await act(async () => root.render(<OverlayPortalContainerProvider container={popout}><WindowOverlay data-testid="layer">x</WindowOverlay></OverlayPortalContainerProvider>));
    assert.equal(popout.querySelector('[data-testid="layer"]')?.parentElement, popout);
  } finally {
    await act(async () => root.unmount());
    popout.remove();
  }
});

test("the game editor and player layers use WindowOverlay, never a bare fixed layer inside the pane", () => {
  const source = readFileSync(new URL("../src/design-canvas/GameEngineBar.tsx", import.meta.url), "utf8");
  assert.equal(/<div className="fixed inset-0/u.test(source), false);
  assert.match(source, /<WindowOverlay className="fixed inset-0 z-50[^"]*" data-testid="game-engine-editor-overlay">/u);
  assert.match(source, /<WindowOverlay className="fixed inset-0 z-50[^"]*" data-testid="game-engine-play-overlay">/u);
});
