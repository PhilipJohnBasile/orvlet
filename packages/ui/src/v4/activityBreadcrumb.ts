// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export interface ActivityFold {
  id: string;
  label: string;
  kind: "activity" | "thinking" | "tool";
  expanded: boolean;
  /** Offset of the fold header from the top of the transcript content. */
  headerTop: number;
  /** Offset of the fold's end (header plus expanded body). */
  bottom: number;
}

export interface Breadcrumb {
  path: string[];
  /** Fold ids from outermost to innermost, for click-to-fold or jump. */
  foldIds: string[];
}

/**
 * While the top of the viewport is inside an expanded fold whose header has scrolled off, return the path of
 * enclosing folds (outermost first). Returns null when no such fold exists.
 */
export function resolveBreadcrumb(
  folds: readonly ActivityFold[],
  scrollTop: number,
): Breadcrumb | null {
  const enclosing = folds
    .filter((f) => f.expanded && f.headerTop < scrollTop && scrollTop < f.bottom)
    .sort((a, b) => a.headerTop - b.headerTop || b.bottom - a.bottom);
  if (enclosing.length === 0) return null;
  return { path: enclosing.map((f) => f.label), foldIds: enclosing.map((f) => f.id) };
}

export function breadcrumbLabel(breadcrumb: Breadcrumb): string {
  return breadcrumb.path.join(" › ");
}

/** Click folds the innermost enclosing fold; the caller scrolls to its header afterwards. */
export function foldTargetForClick(breadcrumb: Breadcrumb): string {
  return breadcrumb.foldIds[breadcrumb.foldIds.length - 1]!;
}
