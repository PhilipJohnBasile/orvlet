// specs/sidebar-organization.md: a disabled history button keeps its own explanatory hint. 2026-12-13 Electron pass:
// hovering the parent of Back showed no "No earlier task in this window." hint within 3 s, because that parent was
// the shared control cluster and its centre fell on Forward. Each top control now has its own hint wrapper.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { DesktopTopOverlayActionButton } from "../src/DesktopTopOverlayActionButton.js";

after(() => testDom.window.close());
const document = testDom.window.document;

test("each top control has its own hint wrapper, and a disabled Back shows its reason on focus", async () => {
  const root = createRoot(document.getElementById("root")!);
  const clicks: string[] = [];
  try {
    await act(async () =>
      root.render(
        <TooltipProvider delayDuration={0}>
          <div data-testid="cluster" className="flex [app-region:no-drag]">
            <DesktopTopOverlayActionButton
              title="Go back"
              ariaLabel="Go back"
              testId="desktop-top-nav-back"
              disabled
              disabledReason="No earlier task in this window."
              onClick={() => clicks.push("back")}
            >
              <span>back</span>
            </DesktopTopOverlayActionButton>
            <DesktopTopOverlayActionButton
              title="Go forward"
              ariaLabel="Go forward"
              testId="desktop-top-nav-forward"
              onClick={() => clicks.push("forward")}
            >
              <span>forward</span>
            </DesktopTopOverlayActionButton>
          </div>
        </TooltipProvider>,
      ),
    );
    const cluster = document.querySelector<HTMLElement>('[data-testid="cluster"]')!;
    const back = document.querySelector<HTMLButtonElement>('[data-testid="desktop-top-nav-back"]')!;
    const forward = document.querySelector<HTMLButtonElement>('[data-testid="desktop-top-nav-forward"]')!;
    for (const button of [back, forward]) {
      const wrapper = button.parentElement!;
      assert.notEqual(wrapper, cluster, "the button's parent is its own wrapper, not the shared cluster");
      assert.equal(wrapper.parentElement, cluster);
      assert.ok(wrapper.hasAttribute("data-top-control-hint"));
      assert.ok(wrapper.className.includes("[app-region:no-drag]"), "the hint target is outside drag regions");
      // The wrapper is the tooltip trigger (Radix marks its trigger with data-state).
      assert.equal(wrapper.getAttribute("data-state"), "closed");
    }
    // Disabled with a reason: focusable and aria-disabled (not natively disabled), its reason in its name.
    assert.equal(back.disabled, false);
    assert.equal(back.getAttribute("aria-disabled"), "true");
    assert.equal(back.getAttribute("aria-label"), "Go back. No earlier task in this window.");

    await act(async () => back.focus());
    const tooltip = [...document.querySelectorAll('[role="tooltip"]')].map((node) => node.textContent ?? "");
    assert.ok(
      tooltip.some((text) => text.includes("No earlier task in this window.")),
      `focus shows Back's reason, got ${JSON.stringify(tooltip)}`,
    );
    assert.equal(back.parentElement!.getAttribute("data-state")?.endsWith("open"), true);

    await act(async () => back.click());
    await act(async () => forward.click());
    assert.deepEqual(clicks, ["forward"], "the disabled Back does nothing; Forward still clicks through its wrapper");
  } finally {
    await act(async () => root.unmount());
  }
});
