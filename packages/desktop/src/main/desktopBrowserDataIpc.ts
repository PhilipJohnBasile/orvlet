import { ipcMain } from "electron";
import {
  BROWSER_COOKIE_IMPORT_SOURCES,
  PlatformChannels,
  type BrowserCookieImportSource,
} from "@orvlet/shared";
import { clearEmbeddedBrowserData, importChromeBrowserData } from "./browserDataManager.js";
import { getBrowserTaskProfiles } from "./browserTaskProfiles.js";
import { getBrowserTemporarySessions } from "./browserTemporarySessions.js";
import { getBrowserHistoryStore } from "./browserView/browserHistoryIpc.js";
import { getBrowserDownloadHistory } from "./browserView/browserDownloadsIpc.js";
import { getBrowserMemoryService } from "./browserMemory/browserMemoryMain.js";
import { getSupervisedTabRecovery } from "./browserView/supervisedTabRecovery.js";

function parseImportSource(payload: unknown): BrowserCookieImportSource {
  if (payload && typeof payload === "object" && "source" in payload) {
    const candidate = (payload as { source?: unknown }).source;
    if (
      typeof candidate === "string" &&
      (BROWSER_COOKIE_IMPORT_SOURCES as readonly string[]).includes(candidate)
    ) {
      return candidate as BrowserCookieImportSource;
    }
  }
  return "chromium";
}

export function registerBrowserDataIpcHandlers(logger: {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}) {
  ipcMain.handle(PlatformChannels.ImportChromeBrowserData, (_event, payload: unknown) =>
    importChromeBrowserData({ logger, source: parseImportSource(payload) }),
  );
  ipcMain.handle(PlatformChannels.ClearEmbeddedBrowserData, async (_event, mode: unknown) => {
    if (mode !== "cache" && mode !== "all") {
      return { success: false, error: "invalid_clear_mode" };
    }
    const result = await clearEmbeddedBrowserData({ logger, mode });
    // "Clear all" also clears every per-task browser profile and every live temporary session
    // (specs/browser-use.md).
    if (mode === "all") {
      await getBrowserTaskProfiles()?.clearAllTaskProfiles();
      await getBrowserTemporarySessions()?.clearLiveStorage();
      // The download history too; downloaded files stay (specs/browser-use.md, "Download history").
      await getBrowserDownloadHistory()?.clear();
      // And the address-bar browsing history (specs/browser-pane-refresh-2026-10.md, row 1800).
      getBrowserHistoryStore()?.clear();
      // And everything browser memory remembered (specs/browser-memory.md).
      await getBrowserMemoryService()?.deleteAll();
      // And the restart recovery records of supervised agent tabs, which hold their URLs
      // (specs/browser-use.md, "Attention supervision (row 1531)").
      try {
        await getSupervisedTabRecovery()?.clearAll();
      } catch {
        logger.warn("[browser-data] clearing supervised tab recovery records failed");
        return { success: false, error: "embedded_browser_clear_failed" };
      }
    }
    return result;
  });
}
