// Review pane state that belongs to the viewer (specs/review-and-diff.md): viewed marks keyed by a
// diff fingerprint, the generated-file filter and path variants. Pure except for the guarded storage wrapper.
import { fnv1aHex, type GitDiffResult } from "@orvlet/shared";

export const REVIEW_VIEWED_STORAGE_PREFIX = "orvlet-review-viewed:";
export const REVIEW_HIDE_GENERATED_STORAGE_KEY = "orvlet-review-hide-generated";
export const REVIEW_VIEWED_MAX_ENTRIES = 500;
export const REVIEW_EXPAND_ALL_LIMIT = 30;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ReviewViewedEntry {
  fingerprint: string;
  markedAt: number;
}

/** `sourceId\u0000path` → entry. */
export type ReviewViewedMap = Record<string, ReviewViewedEntry>;

export function getReviewTaskKey(params: {
  taskId?: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  const taskId = params.taskId?.trim();
  if (taskId) {
    return `task:${taskId}`;
  }
  return `workspace:${params.workspaceIdentity?.trim() || params.workspacePath}`;
}

export function getReviewViewedKey(sourceId: string, path: string): string {
  return `${sourceId}\u0000${path}`;
}

/**
 * Fingerprint of one file's change. It uses the patch when the diff is loaded and always includes the
 * +/- counts, so a mark stops matching as soon as the file changes again.
 */
export function getReviewDiffFingerprint(params: {
  added: number;
  removed: number;
  diff: Pick<GitDiffResult, "patch" | "afterContent" | "availability"> | null;
}): string {
  const body = params.diff?.patch ?? (params.diff?.afterContent != null ? params.diff.afterContent : "");
  return `${params.added}:${params.removed}:${fnv1aHex(`${params.diff?.availability ?? "none"}\n${body}`)}`;
}

/** Counts-only prefix of a fingerprint, used before the diff is loaded. */
export function getReviewCountsPrefix(added: number, removed: number): string {
  return `${added}:${removed}:`;
}

export type ReviewViewedState = "viewed" | "changed" | "unviewed" | "pending";

/**
 * `pending` means the counts still match but the diff is not loaded yet, so the mark cannot be verified;
 * the pane treats it as viewed until the diff loads and loads marked diffs eagerly.
 */
export function resolveReviewViewedState(params: {
  entry: ReviewViewedEntry | undefined;
  added: number;
  removed: number;
  currentFingerprint: string | null;
}): ReviewViewedState {
  const { entry } = params;
  if (!entry) {
    return "unviewed";
  }
  if (params.currentFingerprint !== null) {
    return entry.fingerprint === params.currentFingerprint ? "viewed" : "changed";
  }
  return entry.fingerprint.startsWith(getReviewCountsPrefix(params.added, params.removed))
    ? "pending"
    : "changed";
}

export function getBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readReviewViewedMap(storage: StorageLike | null, taskKey: string): ReviewViewedMap {
  if (!storage) {
    return {};
  }
  try {
    const raw = storage.getItem(`${REVIEW_VIEWED_STORAGE_PREFIX}${taskKey}`);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: ReviewViewedMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        value &&
        typeof value === "object" &&
        typeof (value as ReviewViewedEntry).fingerprint === "string" &&
        typeof (value as ReviewViewedEntry).markedAt === "number"
      ) {
        result[key] = value as ReviewViewedEntry;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function writeReviewViewedMap(
  storage: StorageLike | null,
  taskKey: string,
  map: ReviewViewedMap,
): ReviewViewedMap {
  const entries = Object.entries(map).sort((left, right) => right[1].markedAt - left[1].markedAt);
  const trimmed = Object.fromEntries(entries.slice(0, REVIEW_VIEWED_MAX_ENTRIES));
  if (storage) {
    try {
      storage.setItem(`${REVIEW_VIEWED_STORAGE_PREFIX}${taskKey}`, JSON.stringify(trimmed));
    } catch {
      // Storage full or unavailable: the mark still applies for this session.
    }
  }
  return trimmed;
}

export function readHideGeneratedPreference(storage: StorageLike | null): boolean {
  try {
    return storage?.getItem(REVIEW_HIDE_GENERATED_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function writeHideGeneratedPreference(storage: StorageLike | null, hide: boolean): void {
  try {
    storage?.setItem(REVIEW_HIDE_GENERATED_STORAGE_KEY, hide ? "true" : "false");
  } catch {
    // Ignore: the toggle still applies for this session.
  }
}

// ---------------------------------------------------------------------------
// Generated files
// ---------------------------------------------------------------------------

const LOCK_FILE_NAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "cargo.lock",
  "gemfile.lock",
  "poetry.lock",
  "composer.lock",
  "go.sum",
  "package.resolved",
  "podfile.lock",
  "flake.lock",
  "uv.lock",
]);

const GENERATED_DIRECTORY_SEGMENTS = new Set([
  "dist",
  "build",
  "out",
  ".next",
  "coverage",
  "node_modules",
  "vendor",
]);

const GENERATED_FILE_PATTERNS = [
  /\.min\.(?:js|css)$/i,
  /\.map$/i,
  /\.generated\.[^/]+$/i,
  /\.g\.dart$/i,
  /\.pb\.go$/i,
  /_pb2\.py$/i,
];

export function isGeneratedFilePath(path: string): boolean {
  const segments = path.replace(/\\/g, "/").split("/").filter(Boolean);
  const fileName = segments.at(-1) ?? "";
  if (LOCK_FILE_NAMES.has(fileName.toLowerCase())) {
    return true;
  }
  if (segments.slice(0, -1).some((segment) => GENERATED_DIRECTORY_SEGMENTS.has(segment))) {
    return true;
  }
  return GENERATED_FILE_PATTERNS.some((pattern) => pattern.test(fileName));
}

const GENERATED_MARKER = /@generated\b|\bDO NOT EDIT\b/;

/** Looks for a generated marker in the first 20 changed lines of a loaded diff. */
export function hasGeneratedMarker(diff: Pick<GitDiffResult, "patch"> | null): boolean {
  if (!diff?.patch) {
    return false;
  }
  let checked = 0;
  for (const line of diff.patch.split("\n")) {
    if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
      if (GENERATED_MARKER.test(line)) {
        return true;
      }
      checked += 1;
      if (checked >= 20) {
        return false;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Path variants
// ---------------------------------------------------------------------------

function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * Path of `absolutePath` relative to `root`, or null when it is not inside it. Works for POSIX and
 * Windows paths (case-insensitive drive letters) without Node's path module.
 */
export function relativePathInside(root: string | null | undefined, absolutePath: string): string | null {
  if (!root) {
    return null;
  }
  const normalizedRoot = toPosix(root).replace(/\/+$/, "");
  const normalizedPath = toPosix(absolutePath);
  const isWindows = /^[a-z]:\//i.test(normalizedRoot);
  const compareRoot = isWindows ? normalizedRoot.toLowerCase() : normalizedRoot;
  const comparePath = isWindows ? normalizedPath.toLowerCase() : normalizedPath;
  if (comparePath === compareRoot) {
    return "";
  }
  if (!comparePath.startsWith(`${compareRoot}/`)) {
    return null;
  }
  return normalizedPath.slice(normalizedRoot.length + 1);
}
