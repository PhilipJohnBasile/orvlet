// File access for Find in files (specs/find-in-files.md): the contained Git listing, the checks that
// keep a scan and a replace off symbolic links, secrets and paths outside the project, the no-follow
// read, a deadline helper and a bounded parallel map.

import { constants as fsConstants } from "node:fs";
import { access, lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES, isSecretFilePath } from "@orvlet/shared";
import { runGuardedGit } from "#src/git/providers/gitCommandProvider.js";

/**
 * Git reads a repository's own config, which can name programs (`core.fsmonitor`, filters, hooks). The
 * scan only lists paths, so it runs hardened at `read` (specs/git-hardening.md) under the
 * private-state guard; the untracked cache stays off so the listing never writes the index.
 */
const CONTAINED_GIT_CONFIG = [["core.untrackedCache", "false"]] as const;

export function isText(bytes: Buffer): boolean {
  if (bytes.subarray(0, 8192).includes(0)) return false;
  return Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes);
}

export function slash(path: string): string {
  return path.split(sep).join("/");
}

/** Relative paths Git does not ignore, or null outside a repository (or without git). */
export type GitVisiblePaths = { kind: "ok"; paths: Set<string> } | { kind: "failed" } | { kind: "timedOut" };

export async function gitVisiblePaths(root: string, timeoutMs: number): Promise<GitVisiblePaths> {
  if (timeoutMs <= 0) return { kind: "timedOut" };
  const timeout = Math.max(1, Math.min(30_000, timeoutMs));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The deadline covers the whole listing, the configuration scan included.
  const deadline = new Promise<"timedOut">((done) => {
    timer = setTimeout(() => {
      controller.abort();
      done("timedOut");
    }, timeout);
  });
  try {
    const listing = runGuardedGit(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      trust: "read",
      extraConfig: CONTAINED_GIT_CONFIG,
      timeoutMs: timeout,
      maxOutputBytes: 64 * 1024 * 1024,
      signal: controller.signal,
    });
    listing.catch(() => undefined);
    const result = await Promise.race([listing, deadline]);
    if (result === "timedOut" || result.timedOut || controller.signal.aborted) return { kind: "timedOut" };
    if (result.exitCode !== 0 || result.abnormal) return { kind: "failed" };
    return { kind: "ok", paths: new Set(result.stdout.split("\0").filter(Boolean)) };
  } catch {
    // The configuration could not be read, or Git is missing: fail closed to no Git listing.
    return controller.signal.aborted ? { kind: "timedOut" } : { kind: "failed" };
  } finally {
    clearTimeout(timer);
  }
}

/** Whether the folder is inside a Git work tree: a `.git` in it or in any folder above it. */
export async function insideGitRepository(root: string): Promise<boolean> {
  let folder = resolve(root);
  for (;;) {
    if (await access(join(folder, ".git")).then(() => true, () => false)) return true;
    const parent = dirname(folder);
    if (parent === folder) return false;
    folder = parent;
  }
}

export type PlainFile =
  | { ok: true; relativePath: string }
  | { ok: false; reason: "link" | "outside" | "secret" | "missing" | "notFile" };

/**
 * A file the scan and replace may touch: not a symbolic link, reached without a link anywhere in its
 * path (its real path is its path), inside the real project root, and not a possible secret by its
 * real path.
 */
export async function checkPlainFile(root: string, realRoot: string, path: string): Promise<PlainFile> {
  let real: string;
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return { ok: false, reason: "link" };
    // Only regular files: a FIFO, socket or device would block or never end a read.
    if (!info.isFile()) return { ok: false, reason: "notFile" };
    real = await realpath(path);
  } catch {
    return { ok: false, reason: "missing" };
  }
  const realRelative = relative(realRoot, real);
  if (!realRelative || realRelative === ".." || realRelative.startsWith(`..${sep}`) || isAbsolute(realRelative)) {
    return { ok: false, reason: "outside" };
  }
  if (slash(relative(root, path)) !== slash(realRelative)) return { ok: false, reason: "link" };
  if (isSecretFilePath(slash(realRelative))) return { ok: false, reason: "secret" };
  return { ok: true, relativePath: slash(realRelative) };
}

export const DEADLINE = Symbol("deadline");

/** The promise's value, or DEADLINE when it takes longer than `timeoutMs`. */
export async function withinDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T | typeof DEADLINE> {
  if (timeoutMs <= 0) return DEADLINE;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<typeof DEADLINE>((resolve) => (timer = setTimeout(() => resolve(DEADLINE), timeoutMs)))]);
  } finally {
    clearTimeout(timer);
  }
}

export type PlainRead =
  | { kind: "ok"; bytes: Buffer; mtimeMs: number }
  | { kind: "link" | "notFile" | "tooLarge" | "unreadable" };

/**
 * Reads a file without following a link: the file is opened with O_NOFOLLOW and O_NONBLOCK and checked on the open
 * descriptor, so a link swapped in after checkPlainFile is refused instead of read.
 */
export async function readPlainFile(path: string): Promise<PlainRead> {
  let handle;
  try {
    // O_NONBLOCK: a FIFO swapped in after the check does not block the open (it is then refused).
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    return { kind: (error as { code?: string }).code === "ELOOP" ? "link" : "unreadable" };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { kind: "notFile" };
    if (info.size > WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES) return { kind: "tooLarge" };
    return { kind: "ok", bytes: await handle.readFile(), mtimeMs: info.mtimeMs };
  } catch {
    return { kind: "unreadable" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function mapLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<boolean>): Promise<void> {
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && next < items.length) {
      const item = items[next++]!;
      if (!(await run(item))) stopped = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}
