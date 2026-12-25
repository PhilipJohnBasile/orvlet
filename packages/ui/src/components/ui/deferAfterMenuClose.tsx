// Opening a dialog from a dropdown menu item (found by tests/fixtures/task-menu-dialogs-pointer-events.mjs).
// A modal Radix dropdown sets `pointer-events: none` on the body until it unmounts. A
// dialog opened before then can record that value and restore it when it closes, leaving the whole
// window unclickable. These helpers run the item's action once the menu has let go of the body.
import * as React from "react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu.js";

/** Runs `run` once the body accepts pointer events again, or after `maxWaitMs` at the latest. */
export function deferAfterMenuClose(run: () => void, maxWaitMs = 1_000): void {
  const started = Date.now();
  const wait = () => {
    if (document.body.style.pointerEvents !== "none" || Date.now() - started > maxWaitMs) run();
    // A timer, not requestAnimationFrame: a hidden window may never paint again, and the
    // maxWaitMs bound above must still be honored there.
    else window.setTimeout(wait, 20);
  };
  window.setTimeout(wait, 0);
}

/**
 * A dropdown menu item whose `onSelect` runs after the menu closed. For menus whose items open
 * dialogs; an item that must keep the menu open (`event.preventDefault()`) cannot use it.
 */
export function DeferredDropdownMenuItem({ onSelect, ...props }: React.ComponentProps<typeof DropdownMenuItem>) {
  return <DropdownMenuItem {...props} onSelect={onSelect ? (event) => deferAfterMenuClose(() => onSelect(event)) : undefined} />;
}
