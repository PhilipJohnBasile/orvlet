// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpAppFullscreenTopLayer.test.tsx
// specs/mcp-apps.md (row 1538): full screen puts the pane's existing root element into the top layer (a manual popover),
// which ignores the containment of an @container side pane, and never moves the element, so the webview does not reload.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { useMcpAppFullscreenLayer } from "../src/artifacts/useMcpAppFullscreenLayer.js";

function Pane({ mode, onExit }: { mode: "inline" | "fullscreen"; onExit: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useMcpAppFullscreenLayer(ref, mode, onExit);
  return (
    <div data-testid="side-pane" style={{ containerType: "inline-size" }}>
      <div ref={ref} data-testid="mcp-app-view">
        <div data-testid="webview" />
      </div>
    </div>
  );
}

test("fullscreen shows the same root element as a manual popover and hides it again without moving it", async () => {
  const proto = testDom.window.HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void };
  const open = new Set<Element>();
  proto.showPopover = function (this: Element) { open.add(this); };
  proto.hidePopover = function (this: Element) { open.delete(this); };
  const originalMatches = testDom.window.Element.prototype.matches;
  testDom.window.Element.prototype.matches = function (this: Element, selector: string) {
    return selector === ":popover-open" ? open.has(this) : originalMatches.call(this, selector);
  };
  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Pane mode="inline" onExit={() => undefined} />));
    const view = host.querySelector<HTMLElement>('[data-testid="mcp-app-view"]')!;
    const webview = host.querySelector<HTMLElement>('[data-testid="webview"]')!;
    const pane = host.querySelector<HTMLElement>('[data-testid="side-pane"]')!;
    assert.equal(view.hasAttribute("popover"), false, "inline: an ordinary, visible element");

    await act(async () => root.render(<Pane mode="fullscreen" onExit={() => undefined} />));
    assert.equal(view.getAttribute("popover"), "manual");
    assert.equal(open.has(view), true, "shown in the top layer, which ignores the pane's container containment");
    assert.equal(view.parentElement, pane, "the element stays where it was in the DOM");
    assert.equal(host.querySelector('[data-testid="webview"]'), webview, "the webview node is the same one, so it does not reload");

    await act(async () => root.render(<Pane mode="inline" onExit={() => undefined} />));
    assert.equal(open.has(view), false, "closed again");
    assert.equal(view.hasAttribute("popover"), false, "a hidden popover would be display:none, so the attribute is removed");
    assert.equal(host.querySelector('[data-testid="webview"]'), webview);
  } finally {
    await act(async () => root.unmount());
    delete proto.showPopover;
    delete proto.hidePopover;
    testDom.window.Element.prototype.matches = originalMatches;
  }
});

test("Escape exits full screen", async () => {
  const proto = testDom.window.HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void };
  proto.showPopover = () => undefined;
  proto.hidePopover = () => undefined;
  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  let exits = 0;
  try {
    await act(async () => root.render(<Pane mode="fullscreen" onExit={() => { exits += 1; }} />));
    await act(async () => void testDom.window.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape" })));
    assert.equal(exits >= 1, true);
  } finally {
    await act(async () => root.unmount());
    delete proto.showPopover;
    delete proto.hidePopover;
  }
});
