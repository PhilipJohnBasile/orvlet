/**
 * Browsing history of the built-in browser (specs/browser-pane-refresh-2026-10.md, row 1800).
 * Persists `browser-history.json` (atomic write). No Electron import: tests use a scratch file.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  historyUrlFor,
  parseBrowserHistoryEntries,
  recordBrowserVisit,
  removeBrowserHistoryRange,
  removeBrowserHistoryUrl,
  setBrowserHistoryTitle,
  type BrowserHistoryEntry,
  type BrowserHistoryRange,
} from "@orvlet/shared";

export interface BrowserHistoryStore {
  list(): BrowserHistoryEntry[];
  record(visit: { url: string; title?: string }): void;
  setTitle(input: { url: string; title: string }): void;
  remove(url: string): void;
  clearRange(range: BrowserHistoryRange): void;
  clear(): void;
  flush(): Promise<void>;
}

export async function createBrowserHistoryStore(options: {
  filePath: string;
  now?: () => number;
  onChanged?: () => void;
  logger?: { warn(message: string): void };
}): Promise<BrowserHistoryStore> {
  const now = options.now ?? Date.now;
  let entries: BrowserHistoryEntry[] = [];
  let memoryOnly = false;
  let text: string | null = null;
  try {
    text = await readFile(options.filePath, "utf8");
  } catch {
    text = null;
  }
  if (text !== null) {
    let parsed: unknown = null;
    try {
      parsed = (JSON.parse(text) as { entries?: unknown } | null)?.entries ?? null;
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed)) {
      const aside = `${options.filePath}.unreadable-${now()}-${randomUUID().slice(0, 8)}`;
      const moved = await rename(options.filePath, aside).then(
        () => true,
        () => false,
      );
      if (!moved) memoryOnly = true;
      options.logger?.warn("[browser-history] the history file could not be read; starting an empty history");
    } else {
      entries = parseBrowserHistoryEntries(parsed);
    }
  }

  let writing: Promise<void> = Promise.resolve();
  const persist = () => {
    options.onChanged?.();
    if (memoryOnly) return;
    const snapshot = JSON.stringify({ version: 1, entries });
    writing = writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(options.filePath), { recursive: true });
        const temporary = `${options.filePath}.${process.pid}.tmp`;
        await writeFile(temporary, snapshot, "utf8");
        await rename(temporary, options.filePath);
      })
      .catch((error: unknown) => options.logger?.warn(`[browser-history] saving the history failed: ${String(error)}`));
  };

  return {
    list: () => entries.map((entry) => ({ ...entry, visits: [...entry.visits] })),
    record(visit) {
      if (!historyUrlFor(visit.url)) return;
      entries = recordBrowserVisit(entries, { ...visit, at: now() });
      persist();
    },
    setTitle(input) {
      entries = setBrowserHistoryTitle(entries, input);
      persist();
    },
    remove(url) {
      entries = removeBrowserHistoryUrl(entries, url);
      persist();
    },
    clearRange(range) {
      entries = removeBrowserHistoryRange(entries, range, now());
      persist();
    },
    clear() {
      entries = [];
      persist();
    },
    flush: () => writing.catch(() => undefined),
  };
}

/**
 * Applies a visit reported by a user-controlled tab: validated, recorded, then passed on to
 * `onVisit` (the opt-in activity timeline, row 1829). Anything else is ignored.
 */
export function acceptReportedVisit(
  store: Pick<BrowserHistoryStore, "record">,
  payload: unknown,
  onVisit?: (visit: { url: string; title?: string }) => void,
): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const { url, title } = payload as { url?: unknown; title?: unknown };
  if (typeof url !== "string" || !historyUrlFor(url)) return false;
  const visit = { url, ...(typeof title === "string" ? { title } : {}) };
  store.record(visit);
  onVisit?.(visit);
  return true;
}
