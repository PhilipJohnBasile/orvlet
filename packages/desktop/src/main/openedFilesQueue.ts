import { lstat, readFile, realpath, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import { isMcpBundleFilePath } from "./mcpBundleOpenFileQueue.js";

/**
 * Electron-free part of opening files with Orvlet (specs/dock-file-drop.md): which paths are queued for a
 * new task and the bounded queue Main keeps until a main window takes them. MCP bundles keep their
 * own install flow (specs/mcp-bundles.md) and are never queued here.
 */

export const MAX_PENDING_OPENED_FILES = 20;

export function isOpenedFileCandidate(value: string): boolean {
  return isAbsolute(value) && !value.includes("\0") && !isMcpBundleFilePath(value);
}

export interface OpenedFilesQueue {
  enqueue(paths: readonly string[]): void;
  /** Every queued path in arrival order; they leave the queue. */
  take(): string[];
  readonly size: number;
}

export function createOpenedFilesQueue(notify: () => void): OpenedFilesQueue {
  let pending: string[] = [];
  return {
    enqueue(paths) {
      const accepted = paths.filter(isOpenedFileCandidate);
      if (accepted.length === 0) return;
      pending = [...new Set([...pending, ...accepted])].slice(-MAX_PENDING_OPENED_FILES);
      notify();
    },
    take() {
      const taken = pending;
      pending = [];
      return taken;
    },
    get size() {
      return pending.length;
    },
  };
}

export type OpenedPathKind = "file" | "folder" | "missing";

/** What an opened path is; `statKind` is injected so the routing is testable. */
export async function classifyOpenedPath(
  path: string,
  statKind: (path: string) => Promise<OpenedPathKind>,
): Promise<OpenedPathKind> {
  if (!isOpenedFileCandidate(path)) return "missing";
  return statKind(path);
}

export async function statOpenedPathKind(path: string): Promise<OpenedPathKind> {
  const info = await stat(path).catch(() => undefined);
  if (!info) return "missing";
  if (info.isDirectory()) return "folder";
  return info.isFile() ? "file" : "missing";
}

/** The take filter: queued paths that are still existing regular files, in order. */
export async function filterExistingFiles(paths: readonly string[]): Promise<string[]> {
  const kinds = await Promise.all(paths.map((path) => statOpenedPathKind(path)));
  return paths.filter((_path, index) => kinds[index] === "file");
}

/** The file Services ▸ Send Text to Orvlet writes (desktopSendToOrvletServices.ts). */
export const SELECTION_FILE_NAME = "Selected text.txt";
const SELECTION_FOLDER = /^orvlet-selection\.[A-Za-z0-9]{6,}$/u;
/** The largest selection adopted; a larger file is attached as it is (nothing is deleted). */
export const SELECTION_MAX_BYTES = 1024 * 1024;

/** The names only; `adoptSelectionFile` checks much more before touching anything. Pure. */
export function isSelectionFile(path: string): boolean {
  return basename(path) === SELECTION_FILE_NAME && SELECTION_FOLDER.test(basename(dirname(path)));
}

export interface SelectionAdoptionOptions {
  /** Settings → Send to Orvlet in the Services menu is on. */
  servicesEnabled: boolean;
  /** `os.tmpdir()` of this process (the service's $TMPDIR). */
  tmpDir: string;
  /** This user's id (`process.getuid()`). */
  uid: number;
}

/**
 * Send Text hands Orvlet a temporary file with the selection. Only when the Services setting is on,
 * the file is exactly `<realpath(tmpDir)>/orvlet-selection.XXXXXX/Selected text.txt`, the folder is a
 * real directory owned by this user with mode 0700 (as `mktemp -d` makes it) and the file is a
 * regular file of at most 1 MiB, Orvlet copies the text into its own pasted-text attachments, then
 * deletes that one file and the folder if it is empty (never recursively). In every other case the
 * path is returned unchanged and nothing is deleted. A selection that cannot be copied is dropped
 * (null) without deleting anything.
 */
export async function adoptSelectionFile(
  path: string,
  createTextAttachment: (text: string) => Promise<string>,
  options: SelectionAdoptionOptions,
): Promise<string | null> {
  if (!options.servicesEnabled || !isSelectionFile(path)) return path;
  const folder = dirname(path);
  try {
    const [realTmp, realFolder] = await Promise.all([realpath(options.tmpDir), realpath(folder)]);
    if (dirname(realFolder) !== realTmp || basename(realFolder) !== basename(folder)) return path;
    const folderInfo = await lstat(folder);
    if (!folderInfo.isDirectory() || folderInfo.uid !== options.uid || (folderInfo.mode & 0o777) !== 0o700) return path;
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== options.uid || info.size > SELECTION_MAX_BYTES) return path;
  } catch {
    return path;
  }
  let adopted: string;
  try {
    const text = await readFile(path, "utf8");
    if (!text) return null;
    adopted = await createTextAttachment(text);
  } catch {
    return null;
  }
  await unlink(path).catch(() => undefined);
  await rmdir(folder).catch(() => undefined);
  return adopted;
}

/**
 * A setting that is read once during startup. `open-file` can arrive before the app is ready (a cold
 * start from the Services menu), so callers wait for the value instead of using a default.
 */
export interface SettingLatch<T> {
  set(value: T): void;
  get(): Promise<T>;
}

export function createSettingLatch<T>(): SettingLatch<T> {
  let known = false;
  let value: T;
  let resolve!: (value: T) => void;
  const ready = new Promise<T>((done) => {
    resolve = done;
  });
  return {
    set(next) {
      value = next;
      if (!known) {
        known = true;
        resolve(next);
      }
    },
    get: () => (known ? Promise.resolve(value) : ready),
  };
}
