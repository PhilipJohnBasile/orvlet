/**
 * Download history of the built-in browser (specs/browser-use.md, "Download history"). Records
 * every download of the shared and per-task profiles; never changes where files are saved.
 * No Electron import: sessions and download items are passed in, so tests use recording fakes.
 */
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  MAX_BROWSER_DOWNLOAD_ENTRIES,
  redactDownloadUrl,
  type BrowserDownloadEntry,
  type BrowserDownloadState,
} from "@orvlet/shared";

export interface DownloadItemLike {
  getURL(): string;
  getFilename(): string;
  getSavePath(): string;
  getMimeType(): string;
  getTotalBytes(): number;
  getReceivedBytes(): number;
  on(event: "updated", listener: (event: unknown, state: "progressing" | "interrupted") => void): unknown;
  once(event: "done", listener: (event: unknown, state: "completed" | "cancelled" | "interrupted") => void): unknown;
}

export interface DownloadSessionLike {
  on(event: "will-download", listener: (event: unknown, item: DownloadItemLike, webContents?: { id: number }) => void): unknown;
}

export interface BrowserDownloadHistory {
  /** Records the downloads of one session; idempotent per session. */
  attach(session: DownloadSessionLike, options: { agentProfile: boolean }): void;
  list(): BrowserDownloadEntry[];
  remove(id: string): Promise<void>;
  clear(): Promise<void>;
  /** The save path of a completed download whose file still exists, else null. */
  revealablePath(id: string): Promise<string | null>;
  /** Resolves when pending writes are on disk (tests). */
  flush(): Promise<void>;
}

export async function createBrowserDownloadHistory(options: {
  filePath: string;
  now?: () => number;
  onChanged?: () => void;
  logger?: { warn(message: string): void };
  /** Progress writes and broadcasts at most this often (default 1 s). */
  progressDebounceMs?: number;
  /** Whether a web contents is a tab the user controls; decides "from an agent tab" by owner. */
  isUserControlledWebContents?: (webContentsId: number) => boolean;
}): Promise<BrowserDownloadHistory> {
  const now = options.now ?? Date.now;
  let entries: BrowserDownloadEntry[] = [];
  // An unreadable file that could not be moved aside is never overwritten: nothing is written.
  let memoryOnly = false;
  // Set when the loaded history differs from the file (redacted again, invalid entries dropped).
  let cleaned = false;
  let text: string | null = null;
  try {
    text = await readFile(options.filePath, "utf8");
  } catch {
    text = null; // no history yet
  }
  if (text !== null) {
    let loaded: unknown[] | null = null;
    try {
      const parsed = JSON.parse(text) as { entries?: unknown } | null;
      loaded = parsed && Array.isArray(parsed.entries) ? parsed.entries : null;
    } catch {
      loaded = null;
    }
    if (loaded === null) {
      // Keep the unreadable file aside, under a name no earlier one uses, rather than overwrite it.
      const aside = `${options.filePath}.unreadable-${now()}-${randomUUID().slice(0, 8)}`;
      const moved = await rename(options.filePath, aside).then(
        () => true,
        () => false,
      );
      if (moved) options.logger?.warn(`[browser-downloads] the history file could not be read; it was moved to ${aside}`);
      else {
        memoryOnly = true;
        options.logger?.warn("[browser-downloads] the history file could not be read or moved; the history is kept in memory only");
      }
    } else {
      const valid = loaded.filter(
        (entry): entry is BrowserDownloadEntry =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as BrowserDownloadEntry).id === "string" &&
          typeof (entry as BrowserDownloadEntry).url === "string",
      );
      cleaned = valid.length !== loaded.length;
      entries = valid
        // A download still running when Orvlet quit did not finish.
        .map((entry) => (entry.state === "progressing" ? { ...entry, state: "interrupted" as const, endedAt: entry.endedAt ?? entry.startedAt } : entry))
        // Entries written by an older build are redacted again under the current rules.
        .map((entry) => {
          const url = redactDownloadUrl(entry.url);
          if (url === entry.url) return entry;
          cleaned = true;
          return { ...entry, url };
        })
        .slice(0, MAX_BROWSER_DOWNLOAD_ENTRIES);
    }
  }

  let writing: Promise<void> = Promise.resolve();
  let debounce: ReturnType<typeof setTimeout> | undefined;
  // Progress is debounced; starts, ends, removals and clears are written at once.
  const persistSoon = () => {
    if (debounce) return;
    debounce = setTimeout(() => {
      debounce = undefined;
      persist();
    }, options.progressDebounceMs ?? 1_000);
    debounce.unref?.();
  };
  const persist = () => {
    if (debounce) {
      clearTimeout(debounce);
      debounce = undefined;
    }
    if (memoryOnly) {
      options.onChanged?.();
      return;
    }
    const snapshot = JSON.stringify({ version: 1, entries });
    writing = writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(options.filePath), { recursive: true });
        const temporary = `${options.filePath}.${process.pid}.tmp`;
        await writeFile(temporary, snapshot, "utf8");
        await rename(temporary, options.filePath);
      })
      .catch((error: unknown) => options.logger?.warn(`[browser-downloads] saving the history failed: ${String(error)}`));
    options.onChanged?.();
  };

  if (cleaned) persist();

  const attached = new WeakSet<object>();
  const update = (id: string, change: (entry: BrowserDownloadEntry) => BrowserDownloadEntry, immediate: boolean) => {
    const index = entries.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    entries[index] = change(entries[index]!);
    if (immediate) persist();
    else persistSoon();
  };

  function attach(session: DownloadSessionLike, attachOptions: { agentProfile: boolean }): void {
    if (attached.has(session)) return;
    attached.add(session);
    session.on("will-download", (_event, item, webContents) => {
      // By the owner of the tab that started it, like site settings; the profile when there is no tab.
      const fromAgentTab =
        webContents && options.isUserControlledWebContents
          ? !options.isUserControlledWebContents(webContents.id)
          : attachOptions.agentProfile;
      const id = randomUUID();
      const savePath = () => item.getSavePath() || null;
      entries.unshift({
        id,
        url: redactDownloadUrl(item.getURL()),
        fileName: item.getFilename() || "download",
        savePath: savePath(),
        mimeType: item.getMimeType() || "",
        totalBytes: Math.max(0, item.getTotalBytes()),
        receivedBytes: Math.max(0, item.getReceivedBytes()),
        state: "progressing",
        startedAt: now(),
        endedAt: null,
        fromAgentTab,
      });
      entries = entries.slice(0, MAX_BROWSER_DOWNLOAD_ENTRIES);
      persist();
      item.on("updated", (_updateEvent, state) => {
        update(id, (entry) => ({
          ...entry,
          savePath: savePath() ?? entry.savePath,
          receivedBytes: Math.max(0, item.getReceivedBytes()),
          totalBytes: Math.max(0, item.getTotalBytes()),
          state: state === "interrupted" ? "interrupted" : "progressing",
        }), false);
      });
      item.once("done", (_doneEvent, state) => {
        const finalState: BrowserDownloadState = state;
        update(id, (entry) => ({
          ...entry,
          savePath: savePath() ?? entry.savePath,
          fileName: entry.savePath || savePath() ? basename(savePath() ?? entry.savePath ?? entry.fileName) : entry.fileName,
          receivedBytes: Math.max(0, item.getReceivedBytes()),
          totalBytes: Math.max(0, item.getTotalBytes()),
          state: finalState,
          endedAt: now(),
        }), true);
      });
    });
  }

  return {
    attach,
    list: () => entries.map((entry) => ({ ...entry })),
    async remove(id) {
      const before = entries.length;
      entries = entries.filter((entry) => entry.id !== id);
      if (entries.length !== before) persist();
      await writing;
    },
    async clear() {
      entries = [];
      persist();
      await writing;
    },
    async revealablePath(id) {
      const entry = entries.find((candidate) => candidate.id === id);
      if (!entry || entry.state !== "completed" || !entry.savePath) return null;
      const path = entry.savePath;
      return access(path).then(
        () => path,
        () => null,
      );
    },
    flush: () => {
      if (debounce) persist();
      return writing;
    },
  };
}
