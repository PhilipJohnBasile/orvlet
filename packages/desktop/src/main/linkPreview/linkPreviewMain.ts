// Electron glue for link preview cards (specs/link-previews.md): the IPC channel (behind the IPC
// sender gate) and the policy Main enforces, taken from the settings at startup and from every
// settings patch. The fetcher itself is Electron-free.
import { ipcMain } from "electron";
import {
  DEFAULT_LINK_PREVIEW_POLICY,
  PlatformChannels,
  type LinkPreviewResult,
} from "@orvlet/shared";
import { createLinkPreviewFetcher } from "./linkPreviewFetcher.js";
import { policyFrom, type LinkPreviewSettings } from "./linkPreviewPolicy.js";
import { isRestrictedEmbedAllowedFresh } from "../restrictedProfileMain.js";

export function installLinkPreviews(options: {
  initialSettings: LinkPreviewSettings | null | undefined;
  notifySettingsChanged(): void;
}): {
  applySettingsPatch(patch: LinkPreviewSettings): void;
} {
  let policy = policyFrom(options.initialSettings, DEFAULT_LINK_PREVIEW_POLICY);
  // The restricted profile (specs/restricted-profile.md) is checked before every request.
  const fetcher = createLinkPreviewFetcher({
    getPolicy: () => policy,
    isEmbedAllowed: (url) => isRestrictedEmbedAllowedFresh(url.toString()),
  });
  ipcMain.handle(
    PlatformChannels.FetchLinkPreview,
    async (_event, url: unknown): Promise<LinkPreviewResult> => {
      if (typeof url !== "string") return { ok: false, reason: "invalid" };
      return fetcher.fetch(url);
    },
  );
  return {
    applySettingsPatch(patch) {
      if (patch.linkPreviewMode === undefined && patch.linkPreviewAllowedDomains === undefined)
        return;
      const next = policyFrom(patch, policy);
      if (next === policy) return;
      policy = next;
      // Turning previews off, or narrowing the domains, forgets what was loaded.
      fetcher.clearCache();
      options.notifySettingsChanged();
    },
  };
}
