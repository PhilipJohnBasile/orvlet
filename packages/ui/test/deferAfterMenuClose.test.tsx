// Dialogs opened from dropdown menu items run after the menu released the body (the real-app audit is
// tests/fixtures/task-menu-dialogs-pointer-events.mjs).
// Run with: cd packages/ui && pnpm exec tsx --test test/deferAfterMenuClose.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { DeferredDropdownMenuItem, deferAfterMenuClose } from "../src/components/ui/deferAfterMenuClose.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../src/components/ui/dropdown-menu.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll for a condition instead of sleeping a fixed time: under parallel test load timers run late. */
async function waitFor(predicate: () => boolean, label: string) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await wait(10);
  }
  assert.fail(label);
}

test("the action waits while a menu holds pointer events, then runs once they are released", async () => {
  const body = testDom.window.document.body;
  body.style.pointerEvents = "none";
  let ran = 0;
  deferAfterMenuClose(() => ran++);
  await wait(80);
  assert.equal(ran, 0, "still held by the menu");
  body.style.pointerEvents = "";
  await waitFor(() => ran === 1, "runs once the body is released");
  assert.equal(ran, 1);
});

test("a menu that never releases the body does not block the action forever", async () => {
  const body = testDom.window.document.body;
  body.style.pointerEvents = "none";
  let ran = 0;
  deferAfterMenuClose(() => ran++, 100);
  await waitFor(() => ran === 1, "the max wait releases the action");
  assert.equal(ran, 1);
  body.style.pointerEvents = "";
});

test("a deferred menu item runs its action after selection, not during it", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: string[] = [];
  try {
    await act(async () =>
      root.render(
        <DropdownMenu open modal={false}>
          <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DeferredDropdownMenuItem onSelect={() => calls.push("selected")}>Open dialog</DeferredDropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>,
      ),
    );
    const item = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) => entry.textContent === "Open dialog")!;
    // Snapshot synchronously, in the same block as the click: awaiting act() first would yield
    // to the timer queue, where the deferred action legitimately runs before the assertion.
    let callsDuringSelection: string[] = ["selection never happened"];
    await act(async () => {
      item.click();
      callsDuringSelection = [...calls];
    });
    assert.deepEqual(callsDuringSelection, [], "nothing runs inside the menu's select handler");
    await act(async () => waitFor(() => calls.length === 1, "the deferred action runs after selection"));
    assert.deepEqual(calls, ["selected"]);
  } finally {
    await act(async () => root.unmount());
  }
});
