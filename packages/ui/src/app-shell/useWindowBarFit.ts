import { visibleCouncilMenu } from "../WorkspaceHeaderSections/visibleCouncilMenu.js";
import { useLayoutEffect, useRef } from "react";

/**
 * Window bar fit (DESIGN.md "Shell and pages", "Window bar"): status pills give way before any control.
 * Elements marked `data-window-bar-collapse="<order>"` are hidden whole, lowest order first, until the
 * bar's content fits its width without clipping and a non-empty title keeps `MIN_TITLE_WIDTH` of room.
 * Orders: 1 the terminal-fidelity badge, 2 the power/fleet pill, 3 the Council drawer toggle (the drawer stays
 * in More). The title itself is never hidden; it is the last thing to shrink.
 * Layout only: the hidden pills keep their state owners, and their status stays in the drawer they summarize.
 */
export const WINDOW_BAR_COLLAPSE_ATTRIBUTE = "data-window-bar-collapse";
const MIN_TITLE_WIDTH = 160;

function collapseOrder(element: HTMLElement): number {
  const parsed = Number(element.getAttribute(WINDOW_BAR_COLLAPSE_ATTRIBUTE));
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/** Hides collapsible window bar items, lowest order first, until the bar fits. Returns how many were hidden. */
export function fitWindowBar(bar: HTMLElement): number {
  const items = Array.from(
    bar.querySelectorAll<HTMLElement>(`[${WINDOW_BAR_COLLAPSE_ATTRIBUTE}]`),
  ).sort((a, b) => collapseOrder(a) - collapseOrder(b));
  for (const item of items) item.hidden = false;
  const title = bar.querySelector<HTMLElement>("[data-window-bar-title]");
  const titleNeedsRoom = Boolean(title?.textContent?.trim());
  const fits = () =>
    bar.scrollWidth <= bar.clientWidth + 1 &&
    (!titleNeedsRoom || !title || title.getBoundingClientRect().width >= MIN_TITLE_WIDTH);
  let hidden = 0;
  for (const item of items) {
    if (fits()) break;
    if (collapseOrder(item) === 3 && !visibleCouncilMenu(bar)) continue;
    item.hidden = true;
    hidden += 1;
  }
  return hidden;
}

export function useWindowBarFit<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    const update = () => {
      if (bar.getBoundingClientRect().width <= 0) return;
      fitWindowBar(bar);
      // A bar that was scrolled while it overflowed (focus moved into a clipped control) starts at its left edge again.
      if (bar.scrollLeft !== 0) bar.scrollLeft = 0;
    };
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    const observe = () => {
      resize?.disconnect();
      resize?.observe(bar);
      // The bar's items sit in its content row (`WindowBar`), so the row's children are observed too.
      const row = bar.querySelector<HTMLElement>(":scope > [data-window-bar-content]");
      for (const child of [...Array.from(bar.children), ...Array.from(row?.children ?? [])]) {
        resize?.observe(child);
      }
      update();
    };
    // Children and text changes (a pill's status, a label leaving for More) re-measure; toggling `hidden`
    // is an attribute change and is not observed, so fitting never feeds back into itself.
    const mutations =
      typeof MutationObserver === "undefined" ? null : new MutationObserver(observe);
    mutations?.observe(bar, {
      childList: true, subtree: true, characterData: true, attributeFilter: ["data-window-bar-council-access"],
    });
    observe();
    return () => {
      resize?.disconnect();
      mutations?.disconnect();
    };
  }, []);
  return ref;
}
