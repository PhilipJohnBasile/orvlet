/**
 * Storage cleanup plan (specs/storage-cleanup.md): pure rules that decide which files under a data root a
 * cleanup preview may offer. Nothing here performs IO. User data (task index, sessions, settings,
 * credentials, memories, projects, subagents, skills) is never eligible, whatever a scope lists.
 */
import type { StorageCleanupGroupId } from "@orvlet/shared";
import type { StorageCleanCandidate } from "./cleanPlan.js";
import {
  classifyStoragePath,
  isProtectedStoragePath,
  normalizeStorageRelativePath,
  type StorageCatalogContext,
  type StorageCleanScope,
} from "./storageCatalog.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Caches and temporary files untouched for a day are no longer in use. */
export const CACHE_MIN_AGE_MS = DAY_MS;
/** Logs are kept for a week so recent problems can still be diagnosed. */
export const LOG_MIN_AGE_MS = 7 * DAY_MS;
/** Export staging copies older than a day are leftovers; the exported bundle was saved elsewhere. */
export const EXPORT_MIN_AGE_MS = DAY_MS;

/** Directory holding local copies of the bundled built-in catalog: `<platform>/<appVersion>/<copy>/`. */
const RUNTIME_COPY_PREFIX = "v2/runtime/provider";
const ACTIVE_RUNTIME_COPY_SEGMENT = "endpoint-local";

type FileGroupId = Exclude<StorageCleanupGroupId, "orphanedWorktrees" | "releasedBrowserProfiles">;

export const STORAGE_CLEANUP_FILE_SCOPES: Record<FileGroupId, StorageCleanScope[]> = {
  caches: [
    { prefix: "cli/image-cache", recursive: true },
    { prefix: "cli/pdf-cache", recursive: true },
    { prefix: "cli/video-cache", recursive: true },
    { prefix: "cache", recursive: true },
    { prefix: "tmp", recursive: true },
    { prefix: "editor-icon", recursive: true },
    { prefix: "v2/cache", recursive: true },
  ],
  oldLogs: [
    { prefix: "v2/logs", recursive: true },
    { prefix: "cli/log", recursive: true },
    { prefix: "logs", recursive: true },
    { prefix: "v2/crash", recursive: true },
    { prefix: "v2/perf", recursive: true },
    { prefix: "feedback/logs", recursive: true },
  ],
  tempExports: [
    { prefix: "export-log", recursive: true },
    { prefix: "export-log-stage", recursive: true },
  ],
  staleRuntimeCopies: [{ prefix: RUNTIME_COPY_PREFIX, recursive: true }],
};

/**
 * Prefixes that hold user data. A candidate under any of them is rejected even if a scope above
 * were changed by mistake; this list is the invariant, the scopes are the policy.
 */
const USER_DATA_PREFIXES = [
  "v2/sessions",
  "v2/session-bindings",
  "v2/checkpoints",
  "v2/provider",
  "v2/agent-config",
  "cli/db",
  "cli/memories",
  "cli/models",
  "cli/workflows",
  "cli/plugins",
  "agents",
  "commands",
  "skills",
  "workflows",
  "workspace",
  "projects",
  "plugin-workspace",
  "security",
  "worktrees",
];
const USER_DATA_FILE_PATTERN = /(?:^|\/)(?:[^/]+\.sqlite(?:-wal|-shm)?|credentials\.json|\.credentials\.json|setting\.json[^/]*)$/;

function isUnderPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** True when the path may hold user data and must never be offered for cleanup. */
export function isUserDataStoragePath(rawPath: string, context: StorageCatalogContext): boolean {
  const path = normalizeStorageRelativePath(rawPath);
  if (!path || path.split("/").includes("..")) return true;
  if (isProtectedStoragePath(path)) return true;
  if (USER_DATA_PREFIXES.some((prefix) => isUnderPrefix(path, prefix))) return true;
  if (USER_DATA_FILE_PATTERN.test(path)) return true;
  const { categoryId } = classifyStoragePath(path, context);
  return categoryId === "sessionStore" || categoryId === "config" || categoryId === "backups";
}

function isInsideScopes(path: string, scopes: StorageCleanScope[]): boolean {
  return scopes.some((scope) =>
    scope.recursive
      ? path.startsWith(`${scope.prefix}/`)
      : path.startsWith(`${scope.prefix}/`) && !path.slice(scope.prefix.length + 1).includes("/"),
  );
}

/** `v2/runtime/provider/<platform>/<version>/<copy>/…` is stale unless it is this build's active copy. */
export function isStaleRuntimeCopy(
  path: string,
  current: { appVersion: string | null; platform: string | null },
): boolean {
  if (!current.appVersion || !current.platform) return false;
  if (!path.startsWith(`${RUNTIME_COPY_PREFIX}/`)) return false;
  const [platform, version, copy, ...rest] = path.slice(RUNTIME_COPY_PREFIX.length + 1).split("/");
  // A loose file directly below a platform or version folder is not a copy; leave it alone.
  if (!platform || !version || !copy || rest.length === 0) return false;
  if (platform !== current.platform) return false;
  return version !== current.appVersion || copy !== ACTIVE_RUNTIME_COPY_SEGMENT;
}

export interface StorageCleanupFilePlanParams {
  groupId: FileGroupId;
  candidates: StorageCleanCandidate[];
  context: StorageCatalogContext;
  now: number;
  appVersion: string | null;
  platform: string | null;
}

/** Filters listed candidates down to the files the preview may offer for one group. */
export function planStorageCleanupFiles(params: StorageCleanupFilePlanParams): StorageCleanCandidate[] {
  const { groupId, context, now } = params;
  const scopes = STORAGE_CLEANUP_FILE_SCOPES[groupId];
  return params.candidates.filter((candidate) => {
    const path = normalizeStorageRelativePath(candidate.relativePath);
    if (!isInsideScopes(path, scopes)) return false;
    if (isUserDataStoragePath(path, context)) return false;
    const age = now - candidate.mtimeMs;
    switch (groupId) {
      case "caches":
        return age >= CACHE_MIN_AGE_MS;
      case "oldLogs":
        return age >= LOG_MIN_AGE_MS;
      case "tempExports":
        return age >= EXPORT_MIN_AGE_MS;
      case "staleRuntimeCopies":
        return isStaleRuntimeCopy(path, params);
    }
    return false;
  });
}

export interface StorageCleanupEntrySummary {
  key: string;
  bytes: number;
  fileCount: number;
}

/**
 * Summarizes files for display: files directly under a scope are shown individually, deeper files are
 * summarized by the first directory below the scope (for runtime copies, by the copy directory).
 */
export function summarizeStorageCleanupFiles(
  groupId: FileGroupId,
  files: StorageCleanCandidate[],
): StorageCleanupEntrySummary[] {
  const scopes = STORAGE_CLEANUP_FILE_SCOPES[groupId];
  const byKey = new Map<string, StorageCleanupEntrySummary>();
  for (const file of files) {
    const path = normalizeStorageRelativePath(file.relativePath);
    const scope = scopes.find((item) => path.startsWith(`${item.prefix}/`));
    let key = path;
    if (scope) {
      const rest = path.slice(scope.prefix.length + 1).split("/");
      const depth = groupId === "staleRuntimeCopies" ? 3 : 1;
      if (rest.length > depth) key = `${scope.prefix}/${rest.slice(0, depth).join("/")}`;
    }
    const entry = byKey.get(key) ?? { key, bytes: 0, fileCount: 0 };
    entry.bytes += file.bytes;
    entry.fileCount += 1;
    byKey.set(key, entry);
  }
  return [...byKey.values()].sort((a, b) => b.bytes - a.bytes || a.key.localeCompare(b.key));
}

/**
 * A file may be deleted during a run only if it still is what the preview showed: same size and not
 * modified since. Anything newer is in use again and is skipped.
 */
export function isUnchangedSincePreview(
  previewed: StorageCleanCandidate,
  current: { bytes: number; mtimeMs: number } | null,
): boolean {
  return current !== null && current.bytes === previewed.bytes && current.mtimeMs <= previewed.mtimeMs;
}
