/**
 * Browser memory service (specs/browser-memory.md). Main is the only writer of the store. A page is
 * remembered only while browser memory is on, on a selected site, in a tab the user controls and
 * outside a temporary chat. Every write (a visit, retention, a deletion, the policy file) runs on
 * one serial chain; a visit observed before a deletion, a settings change or dispose is never
 * written afterwards (stale-write rejection).
 */
import { randomUUID } from "node:crypto";
import {
  BROWSER_MEMORY_MAX_EXCERPT_CHARS,
  BROWSER_MEMORY_MAX_TITLE_CHARS,
  browserMemorySkipReason,
  browserMemoryUrl,
  prepareBrowserMemoryText,
  type BrowserMemoryEntry,
  type BrowserMemorySettings,
  type BrowserMemorySkipReason,
  type BrowserMemoryStatus,
} from "@orvlet/shared/browser-memory";
import {
  appendBrowserMemoryEntry,
  deleteBrowserMemoryStore,
  pruneBrowserMemoryStore,
  readBrowserMemoryEntries,
  rewriteBrowserMemoryEntries,
  writeBrowserMemoryPolicy,
} from "@orvlet/shared/browser-memory-node";
import { browserSiteOrigin } from "@orvlet/shared";

export const BROWSER_MEMORY_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** What Main observed of a page (read after its load). */
export interface BrowserMemoryPage {
  url: string;
  userControlled: boolean;
  privateSession: boolean;
  /** Reads the title and text once the page is known to be eligible. */
  read(): Promise<{ title: string; text: string }>;
}

export type BrowserMemoryVisitResult = "stored" | "duplicate" | "stale" | BrowserMemorySkipReason | "failed";

export interface BrowserMemoryServiceOptions {
  storeDir: string | (() => string);
  now?: () => number;
  onStatus?: (status: BrowserMemoryStatus) => void;
  logger?: { warn(message: string): void };
  schedule?: (callback: () => void, delayMs: number) => { cancel(): void };
}

export interface BrowserMemoryService {
  applySettings(settings: BrowserMemorySettings): Promise<void>;
  recordVisit(page: BrowserMemoryPage): Promise<BrowserMemoryVisitResult>;
  list(): Promise<BrowserMemoryEntry[]>;
  deleteEntry(id: string): Promise<number>;
  deleteSite(origin: string): Promise<number>;
  deleteAll(): Promise<void>;
  status(): BrowserMemoryStatus;
  dispose(): void;
}

export function createBrowserMemoryService(options: BrowserMemoryServiceOptions): BrowserMemoryService {
  const now = options.now ?? Date.now;
  const storeDir = () => (typeof options.storeDir === "function" ? options.storeDir() : options.storeDir);
  const schedule =
    options.schedule ??
    ((callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return { cancel: () => clearTimeout(timer) };
    });
  let settings: BrowserMemorySettings = { enabled: false, sites: [], retentionDays: 30 };
  // Bumped by every change that makes an observed visit stale: settings, a deletion, dispose.
  let generation = 0;
  let disposed = false;
  let status: BrowserMemoryStatus = { state: "off" };
  let lastVisitAt: number | undefined;
  let lastUrl: string | undefined;
  let pruneTimer: { cancel(): void } | null = null;

  let writes: Promise<void> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const run = writes.then(task);
    writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  const warn = (what: string) => (error: unknown) =>
    options.logger?.warn(`[browser-memory] ${what} failed: ${error instanceof Error ? error.message : String(error)}`);

  async function publish(): Promise<void> {
    if (disposed) return;
    if (!settings.enabled) {
      status = { state: "off" };
    } else {
      const entries = await readBrowserMemoryEntries(storeDir()).catch(() => []);
      status = { state: "on", sites: settings.sites.length, entries: entries.length, ...(lastVisitAt ? { lastVisitAt } : {}) };
    }
    options.onStatus?.(status);
  }

  function prune(): Promise<void> {
    return serial(async () => {
      await writeBrowserMemoryPolicy(storeDir(), settings).catch(warn("policy"));
      await pruneBrowserMemoryStore(storeDir(), settings.retentionDays, now()).catch(warn("retention"));
    });
  }
  const schedulePrune = () => {
    pruneTimer?.cancel();
    pruneTimer = null;
    if (disposed) return;
    pruneTimer = schedule(() => {
      void prune().finally(schedulePrune);
    }, BROWSER_MEMORY_PRUNE_INTERVAL_MS);
  };

  return {
    async applySettings(next) {
      if (disposed) return;
      settings = { enabled: next.enabled, sites: [...next.sites], retentionDays: next.retentionDays };
      generation += 1;
      lastUrl = undefined;
      // The policy file (the agent's view) follows at once: a site switched off is hidden from the
      // next search, and nothing is recorded while off. Retention applies whatever the switch says.
      await prune();
      schedulePrune();
      await publish();
    },

    async recordVisit(page) {
      if (disposed) return "off";
      const skip = browserMemorySkipReason(page, settings);
      if (skip) return skip;
      const url = browserMemoryUrl(page.url);
      const origin = browserSiteOrigin(page.url);
      if (!url || !origin) return "not-web";
      if (url === lastUrl) return "duplicate";
      const current = generation;
      let read: { title: string; text: string };
      try {
        read = await page.read();
      } catch (error) {
        warn("page read")(error);
        return "failed";
      }
      // The page may have been observed before the user turned memory off, hid the site or deleted.
      const stale = () => disposed || current !== generation || browserMemorySkipReason(page, settings) !== null;
      if (stale()) return "stale";
      const entry: BrowserMemoryEntry = {
        id: randomUUID(),
        visitedAt: now(),
        origin,
        url,
        title: prepareBrowserMemoryText(read.title, BROWSER_MEMORY_MAX_TITLE_CHARS),
        excerpt: prepareBrowserMemoryText(read.text, BROWSER_MEMORY_MAX_EXCERPT_CHARS),
      };
      const stored = await serial(async () => {
        // Checked again inside the chain: a deletion or change queued before this write wins.
        if (stale()) return false;
        await appendBrowserMemoryEntry(storeDir(), entry);
        return true;
      });
      if (!stored) return "stale";
      lastUrl = url;
      lastVisitAt = entry.visitedAt;
      await publish();
      return "stored";
    },

    list: () => readBrowserMemoryEntries(storeDir()),

    async deleteEntry(id) {
      generation += 1;
      lastUrl = undefined;
      const removed = await serial(() => rewriteBrowserMemoryEntries(storeDir(), (entry) => entry.id !== id));
      await publish();
      return removed;
    },

    async deleteSite(origin) {
      generation += 1;
      lastUrl = undefined;
      const site = browserSiteOrigin(origin);
      const removed = site ? await serial(() => rewriteBrowserMemoryEntries(storeDir(), (entry) => entry.origin !== site)) : 0;
      await publish();
      return removed;
    },

    async deleteAll() {
      generation += 1;
      lastUrl = undefined;
      lastVisitAt = undefined;
      await serial(() => deleteBrowserMemoryStore(storeDir()));
      await publish();
    },

    status: () => status,

    dispose() {
      disposed = true;
      generation += 1;
      pruneTimer?.cancel();
      pruneTimer = null;
    },
  };
}
