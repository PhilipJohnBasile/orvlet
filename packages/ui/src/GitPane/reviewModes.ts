// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Review pane modes and large-diff guards (specs/review-and-diff.md, "Stacked and One-file review",
// "Large-diff guards"). Pure: the pane owns the state; these are the rules.

export type ReviewMode = "stacked" | "one";

/** A file with more changed lines than this opens collapsed. */
export const REVIEW_COLLAPSE_LINES = 400;
/** A diff with more changed lines than this is not shown until the user asks. */
export const REVIEW_TOO_EXPENSIVE_LINES = 2_000;
/** A review of more files than this offers the One file view. */
export const REVIEW_MANY_FILES = 50;
export const REVIEW_MODE_STORAGE_KEY = "orvlet-review-mode";

const LOCK_OR_GENERATED = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum|Package\.resolved|Podfile\.lock|flake\.lock|uv\.lock)$|\.min\.(js|css)$|\.map$|\.generated\.|\.g\.dart$|\.pb\.go$|_pb2\.py$/u;

export type ReviewFileGuard = "none" | "collapsed" | "tooExpensive";

/** How much of a file's diff the review pane opens automatically. */
export function classifyReviewFile(file: { path: string; added: number; removed: number }): ReviewFileGuard {
  const lines = file.added + file.removed;
  if (lines > REVIEW_TOO_EXPENSIVE_LINES) return "tooExpensive";
  if (lines > REVIEW_COLLAPSE_LINES || LOCK_OR_GENERATED.test(file.path)) return "collapsed";
  return "none";
}

/** Whether the dismissable "use One file view" hint shows: many files, still stacked, not dismissed. */
export function shouldOfferOneFileHint(fileCount: number, mode: ReviewMode, dismissed: boolean): boolean {
  return mode === "stacked" && !dismissed && fileCount > REVIEW_MANY_FILES;
}

/** The path `delta` files away from `current` (clamped); the first path when `current` is unknown. */
export function stepReviewFile(paths: readonly string[], current: string | null, delta: 1 | -1): string | null {
  if (paths.length === 0) return null;
  const index = current === null ? -1 : paths.indexOf(current);
  if (index < 0) return paths[0] ?? null;
  return paths[Math.min(paths.length - 1, Math.max(0, index + delta))] ?? null;
}

/** n / N and Alt+Down / Alt+Up step between files; typing in a field never does. */
export function reviewModeShortcut(event: {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  target: { tagName?: string; isContentEditable?: boolean } | null;
}): "next" | "previous" | null {
  const tag = event.target?.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target?.isContentEditable) return null;
  if (event.ctrlKey || event.metaKey) return null;
  if (event.altKey) {
    if (event.key === "ArrowDown") return "next";
    if (event.key === "ArrowUp") return "previous";
    return null;
  }
  if (event.key === "n") return "next";
  if (event.key === "N") return "previous";
  return null;
}

export function readReviewMode(storage: { getItem(key: string): string | null } | null): ReviewMode {
  try {
    return storage?.getItem(REVIEW_MODE_STORAGE_KEY) === "one" ? "one" : "stacked";
  } catch {
    return "stacked";
  }
}

export function writeReviewMode(storage: { setItem(key: string, value: string): void } | null, mode: ReviewMode): void {
  try {
    storage?.setItem(REVIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // A convenience only; the mode simply is not remembered.
  }
}
