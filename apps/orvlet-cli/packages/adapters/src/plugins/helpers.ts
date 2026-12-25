import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep, win32 } from "node:path";

const PLUGIN_SOURCE_CLEANUP_RETRY_DELAYS_MS = [0, 25, 100] as const;

/** Raised when a plugin source path would leave the marketplace it came from. */
export class PluginPathEscapeError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`Plugin path escapes its marketplace: ${path}`);
    this.name = "PluginPathEscapeError";
    this.path = path;
  }
}

export type ContainedPathResult =
  | { ok: true; path: string }
  | { ok: false; reason: "absolute" | "traversal" | "symlink" };

/**
 * Resolves `rawPath` against `basePath` (default `rootPath`) and requires the result to stay inside
 * `rootPath`, both lexically and after `realpath` (so a symbolic link inside the root cannot point
 * outside it). Absolute, home-relative and Windows drive/UNC paths are rejected. Missing paths are
 * allowed when their nearest existing ancestor is inside the root; callers report them as missing.
 * The returned path is the lexical path, not the realpath.
 */
export function resolveContainedPath(
  rootPath: string,
  rawPath: string,
  basePath: string = rootPath,
): ContainedPathResult {
  if (isAbsolutePluginPath(rawPath)) return { ok: false, reason: "absolute" };
  const root = resolve(rootPath);
  const resolved = resolve(basePath, rawPath);
  if (!isPathWithin(root, resolved)) return { ok: false, reason: "traversal" };
  if (!realPathStaysWithin(root, resolved)) return { ok: false, reason: "symlink" };
  return { ok: true, path: resolved };
}

export function resolveInside(rootPath: string, rawPath: string): string | null {
  const result = resolveContainedPath(rootPath, rawPath);
  return result.ok ? result.path : null;
}

/** Whether an existing `path` resolves (after `realpath`) to a location inside `rootPath`. */
export function realPathStaysWithin(rootPath: string, path: string): boolean {
  let realRoot: string;
  try {
    realRoot = realpathSync(rootPath);
  } catch {
    // No root on disk means nothing can be read through it; lexical containment already holds.
    return true;
  }
  // Walk up to the nearest existing entry; a dangling symbolic link counts as existing and escaping.
  let current = resolve(path);
  for (;;) {
    let exists = false;
    try {
      lstatSync(current);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      try {
        return isPathWithin(realRoot, realpathSync(current));
      } catch {
        // Dangling or unreadable link: refuse rather than guess where it points.
        return false;
      }
    }
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

function isAbsolutePluginPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  return (
    isAbsolute(trimmed) ||
    win32.isAbsolute(trimmed) ||
    /^[a-zA-Z]:/u.test(trimmed) ||
    trimmed.startsWith("~")
  );
}

function isPathWithin(rootPath: string, target: string): boolean {
  const rel = relative(rootPath, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function sanitizePluginId(pluginId: string): string {
  return pluginId.replace(/[^a-zA-Z0-9_.@-]/g, "-");
}

export function parsePathList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return [];
}

export function isPluginOptionValue(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function directoryExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * "“The road is missing” ENOENT/ENOTDIR (stat The exact error code). EACCES Authority errors
 * Not a lack — the calling party shall not make a “no” diagnosis according to this, and avoid misreporting the authority issue manifest the mistake.
 */
export function isMissingPath(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

export function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export async function cleanupPluginSourceBestEffort(
  cleanup: (() => Promise<void>) | undefined,
  retryDelaysMs: readonly number[] = PLUGIN_SOURCE_CLEANUP_RETRY_DELAYS_MS,
): Promise<unknown> {
  if (!cleanup) return undefined;
  let cleanupError: unknown;
  for (const delayMs of retryDelaysMs) {
    if (delayMs > 0) {
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, delayMs));
    }
    try {
      await cleanup();
      return undefined;
    } catch (error) {
      cleanupError = error;
    }
  }
  return cleanupError;
}

export function appendPluginSourceCleanupError(
  primaryError: unknown,
  cleanupError: unknown,
): unknown {
  if (cleanupError === undefined || !(primaryError instanceof Error)) return primaryError;
  const cleanupMessage =
    cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
  // The temporary directory deletion failure can only be used as an additional diagnosis and cannot cover the original errors of downloading, scanning or depressing.
  primaryError.message = `${primaryError.message}; plugin source cleanup also failed: ${cleanupMessage}`;
  return primaryError;
}

export function throwIfAborted(options: { signal?: AbortSignal } | undefined): void {
  if (options?.signal?.aborted) throw new Error("Plugin operation cancelled");
}
