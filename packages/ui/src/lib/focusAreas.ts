// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3146: F6 and Shift+F6 move keyboard focus between the workspace's areas (sidebar, conversation, approval, composer,
// side panels), wrapping, and return to the control that last had focus in each area. Settings has two areas,
// the list and the section. Areas are marked with `data-focus-area`; hidden ones are skipped.
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

const lastFocused = new WeakMap<HTMLElement, WeakRef<HTMLElement>>();
const trackedDocuments = new WeakSet<Document>();

function isVisible(element: HTMLElement): boolean {
  if (element.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

export function listFocusAreas(root: ParentNode = document): HTMLElement[] {
  const all = Array.from(root.querySelectorAll<HTMLElement>("[data-focus-area]")).filter((area) =>
    isVisible(area) && (area.dataset.focusArea !== "approval" || area.closest('[data-focus-area="conversation"]')),
  );
  // Settings replaces the workspace, so only its two areas take part while it is open.
  const settings = all.filter((area) => (area.dataset.focusArea ?? "").startsWith("settings-"));
  return settings.length > 0 ? settings : all.filter((area) => !(area.dataset.focusArea ?? "").startsWith("settings-"));
}

export function currentFocusArea(areas: readonly HTMLElement[], active: Element | null): HTMLElement | null {
  if (!active) return null;
  // The composer and inline approvals are descendants of the conversation.
  return areas.findLast((area) => area.contains(active)) ?? null;
}

export function nextFocusAreaIndex(count: number, currentIndex: number, direction: 1 | -1): number {
  if (count === 0) return -1;
  if (currentIndex < 0) return direction === 1 ? 0 : count - 1;
  return (currentIndex + direction + count) % count;
}

/** Remembers the last focused control of every area; installed once. */
export function trackFocusAreas(doc: Document = document): void {
  const ElementType = doc.defaultView?.HTMLElement;
  if (trackedDocuments.has(doc) || !ElementType) return;
  trackedDocuments.add(doc);
  const remember = (target: EventTarget | null) => {
    if (!(target instanceof ElementType)) return;
    const area = target.closest<HTMLElement>("[data-focus-area]");
    if (area) lastFocused.set(area, new WeakRef(target));
  };
  remember(doc.activeElement);
  doc.addEventListener("focusin", (event) => remember(event.target), true);
}

function focusInside(area: HTMLElement): boolean {
  const doc = area.ownerDocument;
  const belongs = (element: HTMLElement) => element.closest("[data-focus-area]") === area && isVisible(element);
  const remembered = lastFocused.get(area)?.deref();
  const choice = area.dataset.focusArea === "approval"
    ? area.querySelector<HTMLElement>('[role="option"][tabindex="0"]:not(:disabled)')
    : null;
  for (const target of [remembered, choice]) {
    if (!target || !belongs(target)) continue;
    target.focus();
    if (doc.activeElement === target) return true;
  }
  for (const target of area.querySelectorAll<HTMLElement>(FOCUSABLE)) {
    if (!belongs(target)) continue;
    target.focus();
    if (doc.activeElement === target) return true;
  }
  area.tabIndex = -1;
  area.focus();
  return doc.activeElement === area;
}

/** Moves focus to the next (or previous) area; returns the name of the area focused, or null. */
export function cycleFocusArea(direction: 1 | -1, doc: Document = document): string | null {
  trackFocusAreas(doc);
  const areas = listFocusAreas(doc);
  if (areas.length === 0) return null;
  const current = currentFocusArea(areas, doc.activeElement);
  const currentIndex = current ? areas.indexOf(current) : -1;
  // With no area focused yet, F6 starts at the first and Shift+F6 at the last.
  const base = currentIndex >= 0 ? currentIndex : direction === 1 ? -1 : areas.length;
  for (let step = 1; step <= areas.length; step += 1) {
    const candidate = areas[(((base + direction * step) % areas.length) + areas.length) % areas.length];
    if (candidate && candidate !== current && focusInside(candidate)) return candidate.dataset.focusArea ?? null;
  }
  return null;
}

/** Sidebar row browsing: the row above or below, without opening it. */
export function moveSidebarRowFocus(row: HTMLElement, direction: 1 | -1): boolean {
  const scope = row.closest<HTMLElement>("[data-workspace-sidebar-panel], [data-focus-area='sidebar']") ?? document.body;
  const rows = Array.from(scope.querySelectorAll<HTMLElement>("li[data-task-item-key]")).filter(isVisible);
  const index = rows.indexOf(row);
  const next = rows[index + direction];
  if (index < 0 || !next) return false;
  next.focus();
  return true;
}

export type SidebarRowKeyAction = "previous" | "next" | "expand" | "collapse" | "rename" | "menu" | null;

export function resolveSidebarRowKey(event: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): SidebarRowKeyAction {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (event.key === "ArrowUp" && !event.shiftKey) return "previous";
  if (event.key === "ArrowDown" && !event.shiftKey) return "next";
  if (event.key === "ArrowRight" && !event.shiftKey) return "expand";
  if (event.key === "ArrowLeft" && !event.shiftKey) return "collapse";
  if (event.key === "F2" && !event.shiftKey) return "rename";
  if (event.key === "F10" && event.shiftKey) return "menu";
  return null;
}
