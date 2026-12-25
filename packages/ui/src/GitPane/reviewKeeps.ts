// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Per-hunk "Keep" triage for the Review pane (specs/review-and-diff.md, "Keep triage"). A kept mark is keyed
// by a SHA-256 of the file path plus the hunk's removed and added text, so it survives line shifts and is
// cleared when the hunk's content changes. Pure except for the async digest.
import type { GitDiffHunk } from "@orvlet/shared";
import { sha256Hex } from "@/artifacts/artifactBytes.js";
import { getReviewViewedKey, type StorageLike } from "@/GitPane/reviewState.js";

export const REVIEW_KEPT_STORAGE_PREFIX = "orvlet-review-kept:";
export const REVIEW_KEPT_MAX_FILES = 500;

export interface ReviewKeptEntry {
  keys: string[];
  markedAt: number;
}

/** `sourceId\u0000path` → kept hunk keys of that file. */
export type ReviewKeptMap = Record<string, ReviewKeptEntry>;

/** Content key of one hunk: no line numbers and no context lines, so shifting the hunk keeps the key. */
export async function computeHunkKeepKey(path: string, hunk: Pick<GitDiffHunk, "lines">): Promise<string> {
  const removed = hunk.lines.filter((line) => line.kind === "remove").map((line) => line.text);
  const added = hunk.lines.filter((line) => line.kind === "add").map((line) => line.text);
  return sha256Hex(JSON.stringify([path, removed, added]));
}

export async function computeHunkKeepKeys(path: string, hunks: readonly Pick<GitDiffHunk, "lines">[]): Promise<string[]> {
  return Promise.all(hunks.map((hunk) => computeHunkKeepKey(path, hunk)));
}

export function getReviewKeptKey(sourceId: string, path: string): string {
  return getReviewViewedKey(sourceId, path);
}

export function readReviewKeptMap(storage: StorageLike | null, taskKey: string): ReviewKeptMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(`${REVIEW_KEPT_STORAGE_PREFIX}${taskKey}`);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: ReviewKeptMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = value as Partial<ReviewKeptEntry> | null;
      if (
        entry &&
        typeof entry.markedAt === "number" &&
        Array.isArray(entry.keys) &&
        entry.keys.every((item) => typeof item === "string")
      ) {
        result[key] = { keys: entry.keys, markedAt: entry.markedAt };
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function writeReviewKeptMap(storage: StorageLike | null, taskKey: string, map: ReviewKeptMap): ReviewKeptMap {
  const entries = Object.entries(map)
    .filter(([, entry]) => entry.keys.length > 0)
    .sort((left, right) => right[1].markedAt - left[1].markedAt);
  const trimmed = Object.fromEntries(entries.slice(0, REVIEW_KEPT_MAX_FILES));
  if (storage) {
    try {
      storage.setItem(`${REVIEW_KEPT_STORAGE_PREFIX}${taskKey}`, JSON.stringify(trimmed));
    } catch {
      // Storage unavailable: the marks still apply for this session.
    }
  }
  return trimmed;
}

/** Drops kept keys of a file that are no longer among its current hunk keys. Returns the same map when nothing changed. */
export function pruneKeptKeys(map: ReviewKeptMap, fileKey: string, currentKeys: readonly string[]): ReviewKeptMap {
  const entry = map[fileKey];
  if (!entry) return map;
  const live = new Set(currentKeys);
  const keys = entry.keys.filter((key) => live.has(key));
  if (keys.length === entry.keys.length) return map;
  const next = { ...map };
  if (keys.length === 0) delete next[fileKey];
  else next[fileKey] = { ...entry, keys };
  return next;
}

export interface KeepToggleDecision {
  kept: ReviewKeptMap;
  /** `true` marks the file viewed, `false` clears a viewed mark, `null` leaves it alone. */
  viewed: boolean | null;
}

/**
 * Toggles one hunk. Keeping the last un-kept hunk of the file marks the file viewed; un-keeping a hunk of a
 * viewed file un-views it. `fileHunkKeys` are the file's current hunk keys.
 */
export function decideKeepToggle(params: {
  map: ReviewKeptMap;
  fileKey: string;
  hunkKey: string;
  fileHunkKeys: readonly string[];
  fileViewed: boolean;
  now: number;
}): KeepToggleDecision {
  const live = new Set(params.fileHunkKeys);
  const current = (params.map[params.fileKey]?.keys ?? []).filter((key) => live.has(key));
  const wasKept = current.includes(params.hunkKey);
  const keys = wasKept ? current.filter((key) => key !== params.hunkKey) : [...current, params.hunkKey];
  const kept = { ...params.map };
  if (keys.length === 0) delete kept[params.fileKey];
  else kept[params.fileKey] = { keys, markedAt: params.now };
  const allKept = params.fileHunkKeys.length > 0 && params.fileHunkKeys.every((key) => keys.includes(key));
  let viewed: boolean | null = null;
  if (!wasKept && allKept) viewed = true;
  else if (wasKept && params.fileViewed) viewed = false;
  return { kept, viewed };
}

export interface ReviewProgressFile {
  fileKey: string;
  /** Current hunk keys, or null while the file's hunks are not loaded (counted as one hunk). */
  hunkKeys: readonly string[] | null;
  viewed: boolean;
}

/** "n of N reviewed": N = hunks in scope, n = kept hunks plus every hunk of files marked viewed. */
export function computeReviewProgress(
  files: readonly ReviewProgressFile[],
  map: ReviewKeptMap,
): { reviewed: number; total: number } {
  let reviewed = 0;
  let total = 0;
  for (const file of files) {
    if (file.hunkKeys === null) {
      total += 1;
      if (file.viewed) reviewed += 1;
      continue;
    }
    total += file.hunkKeys.length;
    if (file.viewed) {
      reviewed += file.hunkKeys.length;
      continue;
    }
    const kept = new Set(map[file.fileKey]?.keys ?? []);
    reviewed += file.hunkKeys.filter((key) => kept.has(key)).length;
  }
  return { reviewed, total };
}

export interface UnreviewedHunkRef {
  fileKey: string;
  path: string;
  /** Null for a file whose hunks are not loaded yet. */
  hunkKey: string | null;
}

/** Next unreviewed hunk after `after` in scope order, wrapping around; null when everything is reviewed. */
export function findNextUnreviewed(
  files: readonly (ReviewProgressFile & { path: string })[],
  map: ReviewKeptMap,
  after: { fileKey: string; hunkKey: string | null } | null,
): UnreviewedHunkRef | null {
  const refs: UnreviewedHunkRef[] = [];
  for (const file of files) {
    if (file.viewed) continue;
    if (file.hunkKeys === null) {
      refs.push({ fileKey: file.fileKey, path: file.path, hunkKey: null });
      continue;
    }
    const kept = new Set(map[file.fileKey]?.keys ?? []);
    for (const key of file.hunkKeys) {
      if (!kept.has(key)) refs.push({ fileKey: file.fileKey, path: file.path, hunkKey: key });
    }
  }
  if (refs.length === 0) return null;
  if (!after) return refs[0] ?? null;
  // Position of `after` in the full ordered list of hunks, then the first unreviewed ref past it.
  const order = files.flatMap((file): { fileKey: string; hunkKey: string | null }[] =>
    file.hunkKeys === null
      ? [{ fileKey: file.fileKey, hunkKey: null }]
      : file.hunkKeys.map((hunkKey) => ({ fileKey: file.fileKey, hunkKey })),
  );
  const position = order.findIndex((item) => item.fileKey === after.fileKey && item.hunkKey === after.hunkKey);
  if (position < 0) return refs[0] ?? null;
  const rank = new Map(order.map((item, index) => [`${item.fileKey}\u0001${item.hunkKey ?? ""}`, index]));
  const next = refs.find((ref) => (rank.get(`${ref.fileKey}\u0001${ref.hunkKey ?? ""}`) ?? -1) > position);
  return next ?? refs[0] ?? null;
}

export type ReviewPaneShortcut = "nextUnreviewed" | "toggleViewed";

export interface ReviewShortcutEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented?: boolean;
  target: unknown;
}

function isTypingTarget(target: unknown): boolean {
  const element = target as { tagName?: unknown; isContentEditable?: unknown; closest?: unknown } | null;
  if (!element || typeof element.tagName !== "string") return false;
  const tag = element.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (element.isContentEditable === true) return true;
  if (typeof element.closest === "function") {
    return Boolean((element as unknown as Element).closest('[contenteditable=""],[contenteditable="true"],[role="textbox"]'));
  }
  return false;
}

/** J / V inside the Review pane; ignored with modifiers or while typing. */
export function getReviewPaneShortcut(event: ReviewShortcutEvent): ReviewPaneShortcut | null {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  if (isTypingTarget(event.target)) return null;
  const key = event.key.toLowerCase();
  if (key === "j") return "nextUnreviewed";
  if (key === "v") return "toggleViewed";
  return null;
}

/** Entries for the Keyboard Shortcuts sheet (pane-scoped, so not part of the global registry). */
export const REVIEW_PANE_SHORTCUTS: readonly { id: ReviewPaneShortcut | "guideNext" | "guideBack"; binding: string; labelId: string }[] = [
  { id: "nextUnreviewed", binding: "J", labelId: "git.review.shortcut.nextUnreviewed" },
  { id: "toggleViewed", binding: "V", labelId: "git.review.shortcut.toggleViewed" },
  { id: "guideNext", binding: "N", labelId: "git.review.shortcut.guideNext" },
  { id: "guideBack", binding: "P", labelId: "git.review.shortcut.guideBack" },
];
