// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Document-wide scroll-intent reveal for native scrollbars (specs/quiet-scrollbars.md, row 2116).
// The stylesheet makes every native scrollbar thumb transparent at rest and visible on an element
// carrying `data-quiet-scroll-intent`. This module sets that attribute on every scroll container
// that holds the pointer, holds keyboard focus inside it, has a pointer held on it, or was scrolled
// within the grace period. Containers that own their reveal (`.quiet-scroll-viewport`, set by
// `useScrollIntent`) are left alone. No network, storage or timers beyond the grace timeout.

export const GLOBAL_QUIET_SCROLL_GRACE_MS = 700;
const ATTRIBUTE = "data-quiet-scroll-intent";

function scrollsInAxis(overflow: string): boolean {
  return overflow === "auto" || overflow === "scroll" || overflow === "overlay";
}

/** Scroll containers from `start` up to the root, nearest first. */
export function scrollContainersFrom(start: Element | null, view: Window & typeof globalThis): HTMLElement[] {
  const result: HTMLElement[] = [];
  for (let node = start; node; node = node.parentElement) {
    if (!(node instanceof view.HTMLElement)) continue;
    if (node.classList.contains("quiet-scroll-viewport")) continue;
    const style = view.getComputedStyle(node);
    const canX = scrollsInAxis(style.overflowX) && node.scrollWidth > node.clientWidth + 1;
    const canY = scrollsInAxis(style.overflowY) && node.scrollHeight > node.clientHeight + 1;
    if (canX || canY) result.push(node);
  }
  return result;
}

export function installGlobalQuietScroll(doc: Document = document): () => void {
  const view = doc.defaultView as (Window & typeof globalThis) | null;
  if (!view) return () => {};
  const hovered = new Set<HTMLElement>();
  const focused = new Set<HTMLElement>();
  const held = new Set<HTMLElement>();
  const scrolling = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  const touched = new Set<HTMLElement>();
  const activePointers = new Map<number, HTMLElement[]>();

  const refresh = (element: HTMLElement) => {
    const wanted =
      hovered.has(element) || focused.has(element) || held.has(element) || scrolling.has(element);
    element.toggleAttribute(ATTRIBUTE, wanted);
    if (wanted) touched.add(element);
    else touched.delete(element);
  };
  const replace = (set: Set<HTMLElement>, next: HTMLElement[]) => {
    const previous = [...set];
    set.clear();
    for (const element of next) set.add(element);
    for (const element of previous) refresh(element);
    for (const element of next) refresh(element);
  };

  const onPointerOver = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    replace(hovered, scrollContainersFrom(event.target as Element | null, view));
  };
  const onPointerLeaveWindow = (event: PointerEvent) => {
    if (event.relatedTarget === null) replace(hovered, []);
  };
  const onFocusIn = (event: FocusEvent) => {
    replace(focused, scrollContainersFrom(event.target as Element | null, view));
  };
  const onFocusOut = (event: FocusEvent) => {
    replace(
      focused,
      event.relatedTarget instanceof Element ? scrollContainersFrom(event.relatedTarget, view) : [],
    );
  };
  const markScrolling = (element: HTMLElement) => {
    if (element.classList.contains("quiet-scroll-viewport")) return;
    clearTimeout(scrolling.get(element));
    scrolling.set(
      element,
      setTimeout(() => {
        scrolling.delete(element);
        refresh(element);
      }, GLOBAL_QUIET_SCROLL_GRACE_MS),
    );
    refresh(element);
  };
  const onScroll = (event: Event) => {
    if (event.target instanceof view.HTMLElement) markScrolling(event.target);
  };
  const onPointerDown = (event: PointerEvent) => {
    const containers = scrollContainersFrom(event.target as Element | null, view);
    activePointers.set(event.pointerId, containers);
    for (const element of containers) {
      held.add(element);
      refresh(element);
    }
    if (event.pointerType === "touch") for (const element of containers) markScrolling(element);
  };
  const onPointerEnd = (event: PointerEvent) => {
    const containers = activePointers.get(event.pointerId);
    if (!containers) return;
    activePointers.delete(event.pointerId);
    const stillHeld = new Set([...activePointers.values()].flat());
    for (const element of containers) {
      if (!stillHeld.has(element)) held.delete(element);
      if (event.pointerType === "touch") markScrolling(element);
      refresh(element);
    }
  };

  doc.addEventListener("pointerover", onPointerOver, true);
  doc.addEventListener("pointerout", onPointerLeaveWindow, true);
  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("focusout", onFocusOut, true);
  doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
  doc.addEventListener("pointerdown", onPointerDown, true);
  view.addEventListener("pointerup", onPointerEnd, true);
  view.addEventListener("pointercancel", onPointerEnd, true);
  return () => {
    doc.removeEventListener("pointerover", onPointerOver, true);
    doc.removeEventListener("pointerout", onPointerLeaveWindow, true);
    doc.removeEventListener("focusin", onFocusIn, true);
    doc.removeEventListener("focusout", onFocusOut, true);
    doc.removeEventListener("scroll", onScroll, true);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    view.removeEventListener("pointerup", onPointerEnd, true);
    view.removeEventListener("pointercancel", onPointerEnd, true);
    for (const timer of scrolling.values()) clearTimeout(timer);
    scrolling.clear();
    for (const element of touched) element.removeAttribute(ATTRIBUTE);
    touched.clear();
  };
}
