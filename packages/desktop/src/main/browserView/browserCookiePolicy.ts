/**
 * "Keep cookies" for the built-in browser (specs/browser-pane-refresh-2026-10.md, row 1897).
 * When off, the cookies of the shared built-in browser profile are removed when the app quits (and
 * at the next start, in case the app did not quit cleanly), so dev sign-ins persist only when
 * wanted. The default is on: the earlier behavior. No Electron import: the session is passed in.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface CookieSessionLike {
  clearStorageData(options: { storages: "cookies"[] }): Promise<void>;
  cookies: { flushStore(): Promise<void> };
}

export interface BrowserCookiePolicy {
  get(): boolean;
  set(keepCookies: boolean): Promise<void>;
  /** Removes the cookies when keep is off (start: after a crash; quit: normal exit). */
  enforce(): Promise<boolean>;
}

export async function createBrowserCookiePolicy(options: {
  filePath: string;
  session: CookieSessionLike;
  onChanged?: (keepCookies: boolean) => void;
  logger?: { warn(message: string): void };
}): Promise<BrowserCookiePolicy> {
  let keep = true;
  try {
    const parsed = JSON.parse(await readFile(options.filePath, "utf8")) as { keepCookies?: unknown };
    if (typeof parsed.keepCookies === "boolean") keep = parsed.keepCookies;
  } catch {
    keep = true; // no file yet, or unreadable: the earlier behavior
  }
  return {
    get: () => keep,
    async set(next) {
      keep = next;
      await mkdir(dirname(options.filePath), { recursive: true });
      const temporary = `${options.filePath}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: 1, keepCookies: keep }), "utf8");
      await rename(temporary, options.filePath);
      options.onChanged?.(keep);
    },
    async enforce() {
      if (keep) return false;
      try {
        await options.session.clearStorageData({ storages: ["cookies"] });
        await options.session.cookies.flushStore();
        return true;
      } catch {
        options.logger?.warn("[browser-cookies] removing the cookies failed");
        return false;
      }
    },
  };
}
