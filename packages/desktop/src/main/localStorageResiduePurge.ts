// Deleted text must not stay in the app window's Local Storage files (specs/task-history-deletion.md,
// "App window storage"). Chromium keeps removed localStorage values in its LevelDB log and table
// files until a compaction, which may never come; clearing the session's whole localStorage makes it
// delete and recreate that database. So after a task deletion has removed its entries (composer
// recall, drafts), Main copies the app origin's current localStorage, clears the session's
// localStorage and writes the copy back. Nothing else is cleared.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { WebContents } from "electron";

export interface LocalStorageResiduePurgeResult {
  purged: boolean;
  reason?: "not-app-window" | "other-origins" | "failed";
  keys?: number;
}

/** The localStorage origin of a page ("file://" for every file: page). */
export function localStorageOriginOf(url: string): string | null {
  if (url.startsWith("file:")) return "file://";
  try {
    const origin = new URL(url).origin;
    return origin && origin !== "null" ? origin : null;
  } catch {
    return null;
  }
}

// oxlint-disable-next-line eslint(no-control-regex) -- LevelDB records end an origin with a length byte.
const META_ORIGIN = /META(?:ACCESS)?:([a-z][a-z0-9+.-]*:\/\/[\x21-\x7e]*?)(?=[\x00-\x20\x7f-\xff]|$)/gu;

/**
 * Origins named by the database's META records (Chromium writes "META:<origin>" for each origin
 * with data). Best effort: a table file may store a key prefix-compressed, so the caller also only
 * purges a session that serves Orvlet's own pages.
 */
export async function localStorageOriginsIn(directory: string): Promise<Set<string>> {
  const origins = new Set<string>();
  const names = await readdir(directory).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith(".log") && !name.endsWith(".ldb")) continue;
    const text = (await readFile(join(directory, name)).catch(() => Buffer.alloc(0))).toString("latin1");
    for (const match of text.matchAll(META_ORIGIN)) origins.add(match[1]!);
  }
  return origins;
}

const READ_ALL =
  "JSON.stringify(Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).filter((key) => key !== null).map((key) => [key, localStorage.getItem(key)]))";
const writeAll = (entries: Array<[string, string | null]>) =>
  `(() => { for (const [key, value] of ${JSON.stringify(entries)}) if (value !== null) localStorage.setItem(key, value); return true; })()`;

export function createLocalStorageResiduePurge(options: {
  /** Other open Orvlet windows, to write the copy back if the requesting window closed meanwhile. */
  otherAppPages: () => WebContents[];
  logger: { info(message: string, data?: unknown): void; warn(message: string, data?: unknown): void };
}): (sender: WebContents) => Promise<LocalStorageResiduePurgeResult> {
  let chain: Promise<unknown> = Promise.resolve();
  const purge = async (sender: WebContents): Promise<LocalStorageResiduePurgeResult> => {
    const url = sender.getURL();
    const origin = localStorageOriginOf(url);
    // The IPC gate admits only the main frame of an Orvlet window (desktopIpcSenderGate.ts).
    if (sender.isDestroyed() || !origin) return { purged: false, reason: "not-app-window" };
    const directory = join(sender.session.storagePath ?? "", "Local Storage", "leveldb");
    const others = [...(await localStorageOriginsIn(directory))].filter((found) => found !== origin);
    if (others.length > 0) {
      // Never lose another origin's data: leave the files as they are.
      options.logger.warn("[local-storage] Residue purge skipped: the session holds other origins", { count: others.length });
      return { purged: false, reason: "other-origins" };
    }
    let entries: Array<[string, string | null]>;
    try {
      entries = JSON.parse((await sender.executeJavaScript(READ_ALL)) as string) as Array<[string, string | null]>;
    } catch (error) {
      options.logger.warn("[local-storage] Residue purge skipped: could not copy localStorage", { error: error instanceof Error ? error.name : "unknown" });
      return { purged: false, reason: "failed" };
    }
    const session = sender.session;
    try {
      await session.clearStorageData({ storages: ["localstorage"] });
      // Written back through the requesting window, or another Orvlet window of the same origin.
      const targets = [sender, ...options.otherAppPages().filter((page) => page !== sender && page.session === session)];
      let restored = false;
      for (const target of targets) {
        if (target.isDestroyed() || localStorageOriginOf(target.getURL()) !== origin) continue;
        try {
          await target.executeJavaScript(writeAll(entries));
          restored = true;
          break;
        } catch {
          // Try the next window.
        }
      }
      if (!restored) throw new Error("no window could write localStorage back");
      session.flushStorageData();
      options.logger.info("[local-storage] Residue purged after a deletion", { keys: entries.length });
      return { purged: true, keys: entries.length };
    } catch (error) {
      options.logger.warn("[local-storage] Residue purge failed", { error: error instanceof Error ? error.name : "unknown" });
      return { purged: false, reason: "failed" };
    }
  };
  // One purge at a time: a second deletion waits for the first copy to be written back.
  return (sender) => {
    const run = chain.then(() => purge(sender));
    chain = run.catch(() => undefined);
    return run;
  };
}
