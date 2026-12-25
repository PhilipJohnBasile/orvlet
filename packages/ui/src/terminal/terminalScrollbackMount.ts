// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { Terminal } from "@xterm/xterm";
import type { ScrollbackBudget } from "./scrollbackBudget.js";

/** Mount lifetime only: the registry continues to own the persistent terminal and budget. */
export function bindTerminalScrollbackMount(
  term: Terminal,
  budget: ScrollbackBudget,
  container: HTMLElement,
  setScrolledUp: (value: boolean) => void,
): { dispose(): void } {
  const projection = budget.bindProjection((lines, state) => {
    container.setAttribute("data-scrollback-limit", String(lines));
    if (state.fits) container.removeAttribute("data-scrollback-unresolved");
    else container.setAttribute("data-scrollback-unresolved", "true");
  });
  const updateScroll = () => setScrolledUp(term.buffer.active.type === "normal" &&
    term.buffer.active.viewportY < term.buffer.active.baseY);
  updateScroll();
  // The grid xterm really has, so a refit after a reconnect is observable without reading pixels.
  const publishGrid = () => container.setAttribute("data-terminal-grid", `${term.cols}x${term.rows}`);
  publishGrid();
  const resize = term.onResize(publishGrid);
  const scroll = term.onScroll(updateScroll);
  const buffer = term.buffer.onBufferChange(updateScroll);
  return { dispose: () => { projection.dispose(); resize.dispose(); scroll.dispose(); buffer.dispose(); container.removeAttribute("data-terminal-grid"); } };
}
