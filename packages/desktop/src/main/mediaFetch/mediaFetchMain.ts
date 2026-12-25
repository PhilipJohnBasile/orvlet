// Electron glue for approved remote media (specs/media-url-fetch-guard.md): one IPC channel, behind the restricted profile check.
import { ipcMain } from "electron";
import { PlatformChannels, type MediaFetchResult } from "@orvlet/shared";
import { isRestrictedEmbedAllowedFresh } from "../restrictedProfileMain.js";
import { fetchMediaDataUrl } from "./mediaFetch.js";

export function installMediaFetch(): void {
  ipcMain.handle(PlatformChannels.FetchMediaUrl, async (_event, url: unknown): Promise<MediaFetchResult> => {
    if (typeof url !== "string" || url.length > 2_000) return { ok: false, reason: "invalid" };
    return fetchMediaDataUrl(url, { isAllowedUrl: isRestrictedEmbedAllowedFresh });
  });
}
