import type { WorktreeParkingUseAdmission } from "@orvlet/shared";
import { withWorktreeOperationAdmission, worktreeFileOperationTargets } from "../git/worktreeParkingAdmission.js";
/* eslint-disable max-lines */
import type { Dirent } from "node:fs";
import { mkdir, open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  FileBinaryPreview,
  FileEntry,
  FileMediaPreview,
  FileTextSlice,
  WorkspaceFileEntry,
} from "@orvlet/shared";
import { getMediaPreviewFormat } from "@orvlet/shared";
import { packWorkspaceFileEntries, unpackWorkspaceFileEntries } from "@orvlet/shared/workspaceFileEntriesCodec";
import type { IFileService, WorkspaceFileSearchParams } from "./file.js";
import { WORKSPACE_FILE_SEARCH_DISPLAY_CAP } from "@orvlet/shared/workspaceFileSearch";
import { buildHostFileSearchCandidates, searchHostFileCandidates } from "./workspaceFileSearch.js";
import {
  defaultWorkspaceFileSearchFilter,
  type WorkspaceFileSearchFilter,
} from "./workspaceFileMentionFilter.js";
import {
  WORKSPACE_FILE_SEARCH_IGNORE_FILE_NAME,
  isWorkspaceFileSearchPathIgnored,
  loadWorkspaceFileSearchIgnoreRules,
  readWorkspaceFileSearchIgnore,
  transformWorkspaceFileSearchIgnore,
  writeWorkspaceFileSearchIgnore,
} from "./workspaceFileIgnore.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { createWorkspaceTextFileEditor } from "./workspaceTextFileEdit.js";
import { createWorkspaceFindReplace } from "./workspaceFindReplace.js";
import { createSelectionFilterRunner } from "./selectionFilter.js";
import { createTexCompiler } from "./texCompile.js";
import { getConversationWorkspaceDir } from "../paths.js";
import { chooseConversationWorkspacePath, promoteConversationWorkspace } from "./conversationWorkspace.js";
const DEFAULT_TEXT_READ_BYTES = 128 * 1024;
const MAX_TEXT_READ_BYTES = 256 * 1024;
const DEFAULT_MEDIA_PREVIEW_BYTES = 4 * 1024 * 1024;
const MAX_MEDIA_PREVIEW_BYTES = 8 * 1024 * 1024;
const DEFAULT_BINARY_READ_BYTES = 256 * 1024;
const MAX_BINARY_READ_BYTES = 1024 * 1024;
const DEFAULT_BINARY_PREVIEW_BYTES = 25 * 1024 * 1024;
const MAX_BINARY_PREVIEW_BYTES = 25 * 1024 * 1024;
const FILE_EXISTENCE_CACHE_TTL_MS = 60_000;
const FILE_EXISTENCE_CACHE_MAX_ENTRIES = 100;
const FILE_EXISTENCE_BATCH_LIMIT = 15;
const IMAGE_EXTENSION_TO_MEDIA_TYPE: Record<string, string> = {
  ".apng": "image/apng",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};
function clampReadLength(length?: number) {
  const safeLength = Number.isFinite(length)
    ? Math.trunc(length ?? DEFAULT_TEXT_READ_BYTES)
    : DEFAULT_TEXT_READ_BYTES;
  return Math.min(Math.max(safeLength, 1), MAX_TEXT_READ_BYTES);
}
function clampMediaPreviewBytes(length?: number) {
  const safeLength = Number.isFinite(length)
    ? Math.trunc(length ?? DEFAULT_MEDIA_PREVIEW_BYTES)
    : DEFAULT_MEDIA_PREVIEW_BYTES;
  return Math.min(Math.max(safeLength, 1), MAX_MEDIA_PREVIEW_BYTES);
}
function clampBinaryReadLength(length?: number) {
  const safeLength = Number.isFinite(length)
    ? Math.trunc(length ?? DEFAULT_BINARY_READ_BYTES)
    : DEFAULT_BINARY_READ_BYTES;
  return Math.min(Math.max(safeLength, 1), MAX_BINARY_READ_BYTES);
}
function clampBinaryPreviewBytes(length?: number) {
  const safeLength = Number.isFinite(length)
    ? Math.trunc(length ?? DEFAULT_BINARY_PREVIEW_BYTES)
    : DEFAULT_BINARY_PREVIEW_BYTES;
  return Math.min(Math.max(safeLength, 1), MAX_BINARY_PREVIEW_BYTES);
}
function inferMediaTypeFromPath(path: string): string {
  return (
    IMAGE_EXTENSION_TO_MEDIA_TYPE[extname(path).toLowerCase()] ??
    getMediaPreviewFormat(path)?.mediaType ??
    "application/octet-stream"
  );
}
function isProbablyBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) {
    return false;
  }
  let suspiciousBytes = 0;
  for (const value of buffer) {
    if (value === 0) {
      return true;
    }
    const isCommonWhitespace = value === 9 || value === 10 || value === 12 || value === 13;
    const isControlChar =
      (value >= 1 && value <= 8) || (value >= 14 && value <= 31) || value === 127;
    if (!isCommonWhitespace && isControlChar) {
      suspiciousBytes += 1;
    }
  }
  return suspiciousBytes / buffer.length > 0.3;
}
const SCRATCH_WORKSPACE_ROOT_NAME = "OrvletProject";
function validateScratchWorkspaceName(name: string): string {
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new Error("Workspace name is required.");
  }
  if (/[\\/]/.test(trimmedName)) {
    throw new Error("Workspace name cannot contain path separators.");
  }
  return trimmedName;
}
function normalizeRelativePath(rootPath: string, targetPath: string): string {
  return relative(rootPath, targetPath).split(sep).join("/");
}
function isSkippableWorkspaceFileListError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "EACCES" || code === "EPERM" || code === "ENOENT";
}

interface FileExistenceCacheEntry {
  exists: boolean;
  expiresAt: number;
}

class FileExistenceCache {
  private readonly entries = new Map<string, FileExistenceCacheEntry>();

  get size(): number {
    return this.entries.size;
  }

  get(path: string): boolean | undefined {
    const cached = this.entries.get(path);
    if (!cached) {
      return undefined;
    }
    if (cached.expiresAt <= Date.now()) {
      this.entries.delete(path);
      return undefined;
    }

    // Map preserves insertion order; reinsert after a hit, allowing the truly active paths to be located in the LRU queue.
    this.entries.delete(path);
    this.entries.set(path, cached);
    return cached.exists;
  }

  set(path: string, exists: boolean): void {
    const now = Date.now();
    // The old cache's TTL is only checked when the same route is read again; entries for different routes will remain permanently resident in memory.
    // On every write, first purge all expired entries, then use a fixed capacity to cover long-lifecycle scenarios that keep generating different candidate routes.
    for (const [cachedPath, cached] of this.entries) {
      if (cached.expiresAt <= now) {
        this.entries.delete(cachedPath);
      }
    }

    this.entries.delete(path);
    this.entries.set(path, {
      exists,
      expiresAt: now + FILE_EXISTENCE_CACHE_TTL_MS,
    });
    while (this.entries.size > FILE_EXISTENCE_CACHE_MAX_ENTRIES) {
      const oldest = this.entries.keys().next();
      if (oldest.done) {
        break;
      }
      this.entries.delete(oldest.value);
    }
  }
}

async function resolveReaddirEntryType(
  entryPath: string,
  isDirectory: boolean,
  isSymbolicLink: boolean,
): Promise<FileEntry["type"]> {
  if (isDirectory) {
    return "directory";
  }
  if (!isSymbolicLink) {
    return "file";
  }
  try {
    const targetStat = await stat(entryPath);
    // For a Dirent, a symlink to a directory only reports isSymbolicLink, not isDirectory.
    // The directory selector only shows directory types and remote SSH paths, so a symlink to a directory is not visible when picking a directory; re-classify it here by following the target.
    return targetStat.isDirectory() ? "directory" : "file";
  } catch {
    return "file";
  }
}

export interface CreateFileServiceOptions {
  parkingAdmission?: WorktreeParkingUseAdmission;
  workspaceFileSearchFilter?: WorkspaceFileSearchFilter;
  /** Overrides directory reads; tests use it to simulate stalled TCC or network directories. */
  readdirEntries?: (path: string) => Promise<Dirent[]>;
  /** Maximum concurrent active `readdir` slots (default 2, strictly below Node's 4 libuv threads). */
  maxConcurrentDirectoryReads?: number;
  /** Duration (ms) after which an active stalled `readdir` is evicted so callers and slots are not wedged forever. */
  stalledDirectoryReadThresholdMs?: number;
  /** Overrides wall clock for stale-flight deadline eviction; tests use it with `readdirEntries`. */
  now?: () => number;
}

/**
 * Short TTL cache for listWorkspaceFiles on the Host side:
 * scanning an entire 37k-file workspace takes a few seconds even when combined, and the same workspace
 * is opened repeatedly (@panel closed and renderer cleaned, Command Center, file tree)
 * and should not be cleaned every time. The service is keyed by workspaceIdentity (rootPath missing),
 * validates the mtime/size fingerprint of rootPath + .orvletignore; the cache is dropped once the rules are edited,
 * preserving the contract that "edits take effect from the next use".
 */
const WORKSPACE_FILE_LIST_CACHE_TTL_MS = 60_000;
const WORKSPACE_FILE_LIST_SCAN_CONCURRENCY = 8;
const WORKSPACE_FILE_LIST_CACHE_MAX_ENTRIES = 4;
interface WorkspaceFileIndex {
  at: number;
  signature: string;
  packed: string;
  candidates?: ReturnType<typeof buildHostFileSearchCandidates>;
}

async function statWorkspaceFileSearchIgnoreFingerprint(rootPath: string): Promise<string> {
  try {
    const fileStat = await stat(join(rootPath, WORKSPACE_FILE_SEARCH_IGNORE_FILE_NAME));
    return `${fileStat.mtimeMs}:${fileStat.size}`;
  } catch {
    return "none";
  }
}


// Stalled directory reads (such as macOS TCC folder permission prompts or unresponsive network
// mounts) cannot be cancelled and each call occupies a thread in Node's default 4-thread libuv
// pool. Coalesce in-flight reads per normalized path, bound concurrent active reads below 4 so
// other Host file ops never starve, and evict reads that exceed the stale-flight deadline so one
// hung mount cannot wedge future callers or slots forever. Settled entries are never cached.
const STALLED_DIRECTORY_READ_THRESHOLD_MS = 30_000;
const MAX_CONCURRENT_DIRECTORY_READS = 2;

interface DirectoryReadFlight {
  key: string;
  read: () => Promise<Dirent[]>;
  startedAt: number | null;
  settled: boolean;
  entries: Promise<Dirent[]>;
  resolveEntries: (entries: Dirent[]) => void;
  rejectEntries: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface DirectoryReadSchedulerState {
  inFlight: Map<string, DirectoryReadFlight>;
  waitQueue: DirectoryReadFlight[];
  activeCount: number;
}

function createDirectoryReadSchedulerState(): DirectoryReadSchedulerState {
  return {
    inFlight: new Map(),
    waitQueue: [],
    activeCount: 0,
  };
}

// Production shares one process-wide scheduler state (matching Node's process-wide libuv pool).
const defaultDirectoryReadState = createDirectoryReadSchedulerState();
let nextDirectoryReaderId = 0;

function hasParentSegment(path: string): boolean {
  return path.split(/[\\/]/u).includes("..");
}

function createDirectoryEntryReader(
  options: CreateFileServiceOptions,
): (path: string) => Promise<Dirent[]> {
  const readDir = options.readdirEntries ?? ((path: string) => readdir(path, { withFileTypes: true }));
  const readerId = nextDirectoryReaderId++;
  // The kernel follows a symlink before walking "..". Resolve inside the bounded slot,
  // then hold admission for the physical target as well as the original request.
  const readParentPath = async (path: string, flight: DirectoryReadFlight): Promise<Dirent[]> => {
    const target = await realpath(path);
    // A timed-out flight has already rejected every caller. Never start another operation for it.
    if (flight.settled) return [];
    const permit = await options.parkingAdmission?.acquireUse({ workspacePath: target });
    try {
      if (flight.settled) return [];
      return await readDir(target);
    } finally {
      permit?.release();
    }
  };
  const thresholdMs = Math.max(
    1,
    Math.trunc(options.stalledDirectoryReadThresholdMs ?? STALLED_DIRECTORY_READ_THRESHOLD_MS),
  );
  const maxConcurrent = Math.max(
    1,
    Math.trunc(options.maxConcurrentDirectoryReads ?? MAX_CONCURRENT_DIRECTORY_READS),
  );
  const now = options.now ?? Date.now;
  const state =
    options.readdirEntries ||
    options.maxConcurrentDirectoryReads !== undefined ||
    options.stalledDirectoryReadThresholdMs !== undefined ||
    options.now !== undefined
      ? createDirectoryReadSchedulerState()
      : defaultDirectoryReadState;

  const finishFlight = (
    flight: DirectoryReadFlight,
    outcome: { ok: true; value: Dirent[] } | { ok: false; error: unknown },
  ): void => {
    if (flight.settled) return;
    flight.settled = true;
    if (flight.timer) {
      clearTimeout(flight.timer);
      flight.timer = null;
    }
    if (state.inFlight.get(flight.key) === flight) {
      state.inFlight.delete(flight.key);
    }
    if (flight.startedAt !== null) {
      state.activeCount = Math.max(0, state.activeCount - 1);
    }
    if (outcome.ok) {
      flight.resolveEntries(outcome.value);
    } else {
      flight.rejectEntries(outcome.error);
    }
    pumpQueue();
  };

  const evictStaleFlights = (): void => {
    const current = now();
    for (const flight of [...state.inFlight.values()]) {
      if (!flight.settled && flight.startedAt !== null && current - flight.startedAt >= thresholdMs) {
        finishFlight(flight, {
          ok: false,
          error: new Error(`Directory read timed out after ${thresholdMs}ms: ${flight.key}`),
        });
      }
    }
  };

  const startFlight = (flight: DirectoryReadFlight): void => {
    if (flight.settled) return;
    flight.startedAt = now();
    state.activeCount += 1;
    flight.timer = setTimeout(() => {
      finishFlight(flight, {
        ok: false,
        error: new Error(`Directory read timed out after ${thresholdMs}ms: ${flight.key}`),
      });
    }, thresholdMs);
    flight.timer.unref?.();

    let underlying: Promise<Dirent[]>;
    try {
      underlying = flight.read();
    } catch (error) {
      finishFlight(flight, { ok: false, error });
      return;
    }
    underlying.then(
      (entries) => finishFlight(flight, { ok: true, value: entries }),
      (error: unknown) => finishFlight(flight, { ok: false, error }),
    );
  };

  const pumpQueue = (): void => {
    while (state.activeCount < maxConcurrent && state.waitQueue.length > 0) {
      const next = state.waitQueue.shift();
      if (!next || next.settled) continue;
      startFlight(next);
    }
  };

  return (path: string): Promise<Dirent[]> => {
    evictStaleFlights();
    const parent = hasParentSegment(path);
    // Parent paths require their own service's worktree permit. Empty input must not alias cwd.
    const key = parent || !path ? `${readerId}:${path}` : resolve(path);
    const existing = state.inFlight.get(key);
    if (existing && !existing.settled) {
      return existing.entries;
    }

    let resolveEntries!: (entries: Dirent[]) => void;
    let rejectEntries!: (error: unknown) => void;
    const entries = new Promise<Dirent[]>((resolvePromise, rejectPromise) => {
      resolveEntries = resolvePromise;
      rejectEntries = rejectPromise;
    });
    const flight: DirectoryReadFlight = {
      key,
      read: () => parent ? readParentPath(path, flight) : readDir(path),
      startedAt: null,
      settled: false,
      entries,
      resolveEntries,
      rejectEntries,
      timer: null,
    };
    state.inFlight.set(key, flight);
    if (state.activeCount < maxConcurrent) {
      startFlight(flight);
    } else {
      state.waitQueue.push(flight);
    }
    return entries;
  };
}

/**
 * Refuses a path whose real location (symlinks followed) is not inside the real root. A missing
 * file or root is refused too, so nothing is read and the caller shows its placeholder.
 */
async function assertRealPathWithin(path: string, root: string): Promise<void> {
  if (!root.trim()) throw new Error("No workspace root to confine the read to.");
  const [realRoot, realFile] = await Promise.all([realpath(root), realpath(path)]);
  const inside = relative(realRoot, realFile);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error("The file is outside the workspace.");
  }
}

export function createFileService(options: CreateFileServiceOptions = {}): IFileService & { disposeAll(): void; disposeAllAndWait(): Promise<void> } {
  const workspaceFileSearchFilter =
    options.workspaceFileSearchFilter ?? defaultWorkspaceFileSearchFilter;
  const readDirectoryEntries = createDirectoryEntryReader(options);
  const workspaceIgnoreLogger = createServiceLogger("workspace-file-ignore");
  const textFileEditor = createWorkspaceTextFileEditor();
  const selectionFilter = createSelectionFilterRunner(textFileEditor);
  const texCompiler = createTexCompiler(textFileEditor);
  const fileExistenceCache = new FileExistenceCache();
  // Indicate to the service instances; different Host/The injected filter cannot cache the result of re-use with the route through the module.
  const workspaceFileListCache = new Map<string, WorkspaceFileIndex>();
  const pendingFileExistenceChecks = new Map<string, Promise<boolean>>();

  const checkFileExists = async (path: string): Promise<boolean> => {
    const cached = fileExistenceCache.get(path);
    if (cached !== undefined) {
      return cached;
    }

    const pending = pendingFileExistenceChecks.get(path);
    if (pending) {
      return pending;
    }

    const check = stat(path)
      .then((fileStat) => fileStat.isFile())
      .catch(() => false)
      .then((exists) => {
        // The positive results are stored: assistant Natural language often repeats the same missing path, avoiding distances Host
        // Repeat the same candidate within a minute SSH stat.
        fileExistenceCache.set(path, exists);
        return exists;
      })
      .finally(() => {
        pendingFileExistenceChecks.delete(path);
      });
    pendingFileExistenceChecks.set(path, check);
    return check;
  };

  // The full scan + Packing with (Backing with) 60s TTL / .orvletignore Fingerprint cache) RPC Sharing the same part packed.
  // A scan is shared by everyone waiting for it; it stops only when every waiter that can give up
  // (Find in files at its deadline or on Stop, specs/find-in-files.md) has, and no other waits.
  type FileIndexScan = {
    signature: string;
    promise: Promise<WorkspaceFileIndex>;
    controller: AbortController;
    waiters: number;
  };
  const workspaceFileListScanning = new Map<string, FileIndexScan>();
  const waitForScan = (scan: FileIndexScan, signal?: AbortSignal): Promise<WorkspaceFileIndex> => {
    scan.waiters += 1;
    return new Promise<WorkspaceFileIndex>((resolve, reject) => {
      let settled = false;
      const leave = (): boolean => {
        if (settled) return false;
        settled = true;
        scan.waiters -= 1;
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const onAbort = (): void => {
        if (!leave()) return;
        if (scan.waiters === 0) scan.controller.abort();
        reject(new DOMException("The file listing was cancelled.", "AbortError"));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      scan.promise.then(
        (index) => {
          if (leave()) resolve(index);
        },
        (error: unknown) => {
          if (leave()) reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  };
  const ensureWorkspaceFileIndex = async (
    rootPath: string,
    workspaceIdentity?: string,
    refresh = false,
    signal?: AbortSignal,
    includeIgnored = false,
  ): Promise<WorkspaceFileIndex> => {
    // A separate key and signature: the reveal toggle never swaps an ignored-excluding index into
    // an ignored-including one (or back) while it is cached or scanning.
    const workspaceKey = `${workspaceIdentity?.trim() || rootPath}\n${includeIgnored ? "with-ignored" : "default"}`;
    const ignoreRules = await loadWorkspaceFileSearchIgnoreRules(rootPath, workspaceIgnoreLogger);
    const cacheSignature = `${rootPath}\n${includeIgnored ? "with-ignored" : "default"}\n${await statWorkspaceFileSearchIgnoreFingerprint(rootPath)}`;
    for (const [key, value] of workspaceFileListCache) {
      if (Date.now() - value.at >= WORKSPACE_FILE_LIST_CACHE_TTL_MS)
        workspaceFileListCache.delete(key);
    }
    const inFlight = workspaceFileListScanning.get(workspaceKey);
    // Updated co-function domain queries are waiting for new index, and can’t first be the old cache and miss the newly created files.
    if (!refresh && inFlight?.signature === cacheSignature) return waitForScan(inFlight, signal);
    const cached = workspaceFileListCache.get(workspaceKey);
    if (!refresh && cached?.signature === cacheSignature) {
      workspaceFileListCache.delete(workspaceKey);
      workspaceFileListCache.set(workspaceKey, cached);
      return cached;
    }
    const controller = new AbortController();
    const scanning = (async () => {
      const entries: WorkspaceFileEntry[] = [];
      const pendingDirectories: string[] = [rootPath];
      // Single line line DFS Only once await a readdir,
      // 37 Thousands of documents Windows workspace Testing 21.8s; Changes to share the list listing boundaries and spreads throughout,
      // The results are still ordered according to the existing rules, and the course of the order does not affect the meaning of the word.
      const traverseWorker = async (): Promise<void> => {
        for (;;) {
          if (controller.signal.aborted) return;
          const currentPath = pendingDirectories.pop();
          if (!currentPath) {
            return;
          }
          let children: Dirent[];
          try {
            children = await readdir(currentPath, { withFileTypes: true });
          } catch (error) {
            if (isSkippableWorkspaceFileListError(error)) {
              continue;
            }
            throw error;
          }
          for (const entry of children) {
            const entryPath = join(currentPath, entry.name);
            const relativePath = normalizeRelativePath(rootPath, entryPath);
            if (relativePath === WORKSPACE_FILE_SEARCH_IGNORE_FILE_NAME) {
              continue;
            }
            const type = await resolveReaddirEntryType(
              entryPath,
              entry.isDirectory(),
              entry.isSymbolicLink(),
            );
            if (!includeIgnored && isWorkspaceFileSearchPathIgnored(ignoreRules, relativePath, type)) {
              continue;
            }
            const decision = workspaceFileSearchFilter.evaluate(
              { name: entry.name, path: entryPath, relativePath, type },
              { ignoreRulesActive: true, includeIgnored },
            );
            if (decision.include) {
              entries.push({ name: entry.name, path: entryPath, relativePath, type });
            }
            if (type === "directory" && !entry.isSymbolicLink() && decision.traverse) {
              pendingDirectories.push(entryPath);
            }
          }
        }
      };
      await Promise.all(
        Array.from({ length: WORKSPACE_FILE_LIST_SCAN_CONCURRENCY }, () => traverseWorker()),
      );
      if (controller.signal.aborted) throw new DOMException("The file listing was cancelled.", "AbortError");
      const sorted = entries.sort((left, right) => {
        if (left.type !== right.type) {
          return left.type === "directory" ? -1 : 1;
        }
        return left.relativePath.localeCompare(right.relativePath);
      });
      const packed = packWorkspaceFileEntries(sorted);
      return { at: Date.now(), signature: cacheSignature, packed };
    })();
    const scan: FileIndexScan = { signature: cacheSignature, promise: scanning, controller, waiters: 0 };
    workspaceFileListScanning.set(workspaceKey, scan);
    // Registered before any waiter, so the cache is set before a waiter resumes.
    void scanning
      .then(
        (index) => {
          // Clearly updated/Rules change can be replaced by road scanning, and the old scanning will only serve the old requests when completed and will not cover the new index.
          if (workspaceFileListScanning.get(workspaceKey)?.promise !== scanning) return;
          workspaceFileListCache.delete(workspaceKey);
          workspaceFileListCache.set(workspaceKey, index);
          while (workspaceFileListCache.size > WORKSPACE_FILE_LIST_CACHE_MAX_ENTRIES) {
            const oldest = workspaceFileListCache.keys().next().value;
            if (oldest === undefined) break;
            workspaceFileListCache.delete(oldest);
          }
        },
        () => undefined,
      )
      .finally(() => {
        if (workspaceFileListScanning.get(workspaceKey)?.promise === scanning) workspaceFileListScanning.delete(workspaceKey);
      });
    return waitForScan(scan, signal);
  };

  const findReplace = createWorkspaceFindReplace({
    editor: textFileEditor,
    listFiles: async (rootPath, workspaceIdentity, signal) =>
      unpackWorkspaceFileEntries((await ensureWorkspaceFileIndex(rootPath, workspaceIdentity, false, signal)).packed, rootPath),
  });

  const service: IFileService & { disposeAll(): void; disposeAllAndWait(): Promise<void> } = {
    async readdir(params: { path: string; includeHidden?: boolean }): Promise<FileEntry[]> {
      const entries = await readDirectoryEntries(params.path);
      const parent = hasParentSegment(params.path);
      const visibleEntries = await Promise.all(
        entries
          .filter((e) => {
            // The repair: workspace The document tree needs to be displayed .gitignore/.env/.github The project documentation,
            // But old calls such as directory selectors should still be hidden by default dotfiles, Avoid sudden increased noise.
            return params.includeHidden === true || !e.name.startsWith(".");
          })
          .map(async (e) => {
            const entryPath = join(parent ? e.parentPath : params.path, e.name);
            return {
              name: e.name,
              path: entryPath,
              type: await resolveReaddirEntryType(entryPath, e.isDirectory(), e.isSymbolicLink()),
              isSymbolicLink: e.isSymbolicLink(),
            };
          }),
      );
      return visibleEntries.sort((a, b) => {
        if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    },
    async stat(params: { path: string }) {
      const fileStat = await stat(params.path);
      // markdown When clicking on the link, it is necessary to distinguish the file and the directory.
      // Before the unification when the file is open, the directory will fall CodeViewer Read the document failed; here the judgment is taken to the service level,
      // UI It is only distributed to preview or temporary document trees based on structured results.
      const isDirectory = fileStat.isDirectory();
      return {
        path: params.path,
        type: isDirectory ? ("directory" as const) : ("file" as const),
        // The catalogue size No meaning, only returns to the file, for the preview layer to decide the binary file load strategy
        ...(isDirectory ? {} : { size: fileStat.size, mtimeMs: fileStat.mtimeMs }),
      };
    },
    async checkFilesExist(params: {
      paths: string[];
    }): Promise<Array<{ path: string; exists: boolean }>> {
      if (params.paths.length > FILE_EXISTENCE_BATCH_LIMIT) {
        throw new Error(
          `File existence check supports at most ${FILE_EXISTENCE_BATCH_LIMIT} paths.`,
        );
      }

      // The calling party has selected the candidate according to the original text; Promise.all Keep in the input order and put the single set of hardness limits on 15.
      return Promise.all(
        params.paths.map(async (path) => ({
          path,
          exists: await checkFileExists(path),
        })),
      );
    },
    async resolvePath(params: { path: string }): Promise<string> {
      // remote workspace You can use the link to the other name (/dev vs /home/dev).
      // Go together here realpath, For the upper layer to make stable identity calculations, to avoid the same directory being identified into two workspace.
      return realpath(params.path);
    },
    async createDefaultWorkspace(): Promise<{ path: string }> {
      const workspacePath = join(homedir(), SCRATCH_WORKSPACE_ROOT_NAME);
      await mkdir(workspacePath, { recursive: true });
      const workspaceStat = await stat(workspacePath);
      if (!workspaceStat.isDirectory()) {
        throw new Error(`Workspace path is not a directory: ${workspacePath}`);
      }
      return { path: workspacePath };
    },
    async promoteConversationWorkspace(params: { path: string }) {
      return promoteConversationWorkspace(getConversationWorkspaceDir(), params.path);
    },
    async ensureConversationWorkspace() {
      const workspacePath = await chooseConversationWorkspacePath(getConversationWorkspaceDir());
      let created = false;
      try {
        created = (await mkdir(workspacePath, { recursive: true })) !== undefined;
      } catch (error) {
        const workspaceStat = await stat(workspacePath).catch(() => null);
        if (!workspaceStat) {
          throw error;
        }
        if (!workspaceStat.isDirectory()) {
          throw new Error(`Workspace path is not a directory: ${workspacePath}`, {
            cause: error,
          });
        }
      }
      const workspaceStat = await stat(workspacePath);
      if (!workspaceStat.isDirectory()) {
        throw new Error(`Workspace path is not a directory: ${workspacePath}`);
      }
      return {
        path: workspacePath,
        created,
        workspacePurpose: "conversation" as const,
      };
    },
    async createScratchWorkspace(params: { name: string }): Promise<{ path: string }> {
      const workspaceName = validateScratchWorkspaceName(params.name);
      const workspacePath = join(homedir(), SCRATCH_WORKSPACE_ROOT_NAME, workspaceName);
      await mkdir(workspacePath, { recursive: true });
      const workspaceStat = await stat(workspacePath);
      if (!workspaceStat.isDirectory()) {
        throw new Error(`Workspace path is not a directory: ${workspacePath}`);
      }
      // Start from scratch must pass service Create an empty directory, UI Only submit the name.
      // Here only ensure that the directory is present, not initialized git, Not writing template documents; mkdir recursive Let there have been directory and success.
      return { path: workspacePath };
    },
    async readTextFile(params: {
      path: string;
      offset?: number;
      length?: number;
    }): Promise<FileTextSlice> {
      const fileStat = await stat(params.path);
      if (!fileStat.isFile()) {
        throw new Error(`Path is not a file: ${params.path}`);
      }
      const offset = Math.max(0, Math.trunc(params.offset ?? 0));
      if (offset >= fileStat.size) {
        return {
          path: params.path,
          content: "",
          offset,
          bytesRead: 0,
          totalBytes: fileStat.size,
          truncated: false,
          isBinary: false,
        };
      }
      const targetLength = clampReadLength(params.length);
      const remainingBytes = fileStat.size - offset;
      const readLength = Math.min(targetLength, remainingBytes);
      const handle = await open(params.path, "r");
      try {
        const buffer = Buffer.allocUnsafe(readLength);
        const { bytesRead } = await handle.read(buffer, 0, readLength, offset);
        const chunk = buffer.subarray(0, bytesRead);
        const isBinary = isProbablyBinary(chunk);
        // Performance Description: The text is always read 256KB Hard upper limit, calling can be done truncated to decide whether to show,
        // Avoid large or remote files once readFile the utility process and renderer Slow together.
        return {
          path: params.path,
          content: isBinary ? "" : chunk.toString("utf-8"),
          offset,
          bytesRead,
          totalBytes: fileStat.size,
          truncated: offset + bytesRead < fileStat.size,
          isBinary,
        };
      } finally {
        await handle.close();
      }
    },
    async readFileRange(params: {
      path: string;
      offset: number;
      length: number;
    }): Promise<Uint8Array> {
      const fileStat = await stat(params.path);
      if (!fileStat.isFile()) {
        throw new Error(`Path is not a file: ${params.path}`);
      }
      const offset = Math.max(0, Math.trunc(params.offset));
      if (offset >= fileStat.size) {
        return new Uint8Array(0);
      }
      const targetLength = clampBinaryReadLength(params.length);
      const readLength = Math.min(targetLength, fileStat.size - offset);
      const handle = await open(params.path, "r");
      try {
        const buffer = Buffer.allocUnsafe(readLength);
        const { bytesRead } = await handle.read(buffer, 0, readLength, offset);
        // Back to Top Uint8Array: RPC The sequencing is only the top layer of the binary system to go the original byte channel,
        // Object fields are degraded JSON+base64, The amount of revenue charged by the big file is missing.
        // Copy to Independence buffer, avoid allocUnsafe The unrelated bytes of the shared pool are cloned out together.
        return new Uint8Array(buffer.subarray(0, bytesRead));
      } finally {
        await handle.close();
      }
    },
    async readMediaPreview(params: { path: string; maxBytes?: number; withinRoot?: string }): Promise<FileMediaPreview> {
      if (params.withinRoot !== undefined) await assertRealPathWithin(params.path, params.withinRoot);
      const fileStat = await stat(params.path);
      if (!fileStat.isFile()) {
        throw new Error(`Path is not a file: ${params.path}`);
      }
      const maxBytes = clampMediaPreviewBytes(params.maxBytes);
      if (fileStat.size > maxBytes) {
        throw new Error(`File is too large to preview: ${params.path}`);
      }
      // Media Preview Continues to Pass service Abstract compatibility desktop / web / remote, Not in UI Layer directly touch the file system.
      const content = await readFile(params.path);
      return {
        path: params.path,
        mediaType: inferMediaTypeFromPath(params.path),
        dataBase64: content.toString("base64"),
        totalBytes: fileStat.size,
      };
    },
    async readBinaryPreview(params: {
      path: string;
      maxBytes?: number;
    }): Promise<FileBinaryPreview> {
      const fileStat = await stat(params.path);
      if (!fileStat.isFile()) {
        throw new Error(`Path is not a file: ${params.path}`);
      }
      const maxBytes = clampBinaryPreviewBytes(params.maxBytes);
      if (fileStat.size > maxBytes) {
        throw new Error(`File is too large to preview: ${params.path}`);
      }
      // Office The analyzer needs to be complete ZIP / OLE It is not possible to re-read the text.
      // here is service First to do 25 MB Hard up, and again base64 by trans RPC to return,
      // preserve desktop, Web and distance workspace Use the same document to read the boundaries.
      const content = await readFile(params.path);
      return {
        path: params.path,
        dataBase64: content.toString("base64"),
        totalBytes: fileStat.size,
      };
    },
    async searchWorkspaceFiles(params: WorkspaceFileSearchParams): Promise<WorkspaceFileEntry[]> {
      const requestedLimit = params.limit ?? WORKSPACE_FILE_SEARCH_DISPLAY_CAP;
      if (!Number.isFinite(requestedLimit) || typeof params.query !== "string") {
        throw new Error("Invalid workspace file search query or limit");
      }
      const limit = Math.min(
        WORKSPACE_FILE_SEARCH_DISPLAY_CAP,
        Math.max(0, Math.trunc(requestedLimit)),
      );
      if (limit === 0) return [];
      const index = await ensureWorkspaceFileIndex(
        params.rootPath,
        params.workspaceIdentity,
        params.refresh,
        undefined,
        params.includeIgnored === true,
      );
      index.candidates ??= buildHostFileSearchCandidates(index.packed, params.rootPath);
      return searchHostFileCandidates(await index.candidates, params.query, limit);
    },
    async listWorkspaceFilesLength(params: {
      rootPath: string;
      includeIgnored?: boolean;
    }): Promise<number> {
      const { packed } = await ensureWorkspaceFileIndex(
        params.rootPath,
        undefined,
        false,
        undefined,
        params.includeIgnored === true,
      );
      return packed.length;
    },
    async listWorkspaceFilesRange(params: {
      rootPath: string;
      offset: number;
      length: number;
      includeIgnored?: boolean;
    }): Promise<string> {
      const { packed } = await ensureWorkspaceFileIndex(
        params.rootPath,
        undefined,
        false,
        undefined,
        params.includeIgnored === true,
      );
      const offset = Math.max(0, Math.trunc(params.offset));
      if (offset >= packed.length) {
        return "";
      }
      const length = Math.max(0, Math.trunc(params.length));
      return packed.slice(offset, Math.min(packed.length, offset + length));
    },
    async readWorkspaceFileSearchIgnore(params: {
      rootPath: string;
    }): Promise<{ content: string; source: "file" | "template" }> {
      return readWorkspaceFileSearchIgnore(params.rootPath);
    },
    async applyWorkspaceFileSearchIgnoreTransform(params: {
      rootPath: string;
      transform: "sync-gitignore" | "reset-defaults";
    }): Promise<{ content: string }> {
      return transformWorkspaceFileSearchIgnore(params.rootPath, params.transform);
    },
    async writeWorkspaceFileSearchIgnore(params: {
      rootPath: string;
      content: string;
    }): Promise<void> {
      await writeWorkspaceFileSearchIgnore(params.rootPath, params.content);
    },
    runWorkspaceTextFilter: selectionFilter.run,
    cancelWorkspaceTextFilter: selectionFilter.cancel,
    compileWorkspaceTex: texCompiler.compile,
    cancelWorkspaceTexCompile: texCompiler.cancel,
    disposeAll: () => {
      texCompiler.disposeAll();
      selectionFilter.disposeAll();
    },
    disposeAllAndWait: async () => {
      texCompiler.disposeAll();
      await selectionFilter.disposeAllAndWait();
    },
    readWorkspaceTextFile: (params) => textFileEditor.read(params),
    writeWorkspaceTextFile: (params) => textFileEditor.write(params),
    undoWorkspaceTextFile: (params) => textFileEditor.undo(params),
    redoWorkspaceTextFile: (params) => textFileEditor.redo(params),
    exportWorkspaceTextFile: (params) => textFileEditor.exportCopy(params),
    deleteWorkspaceFile: (params) => textFileEditor.remove(params),
    // Find in files and replace (specs/find-in-files.md), over the same file index as file search.
    findInWorkspaceFiles: (params) => findReplace.find(params),
    cancelWorkspaceFind: async (params) => findReplace.cancelFind(params.searchId),
    replaceInWorkspaceFiles: (params) => findReplace.replace(params),
    undoWorkspaceReplace: (params) => findReplace.undo(params),
  };
  return withWorktreeOperationAdmission(service, options.parkingAdmission, (_method, args) => worktreeFileOperationTargets(args));
}
