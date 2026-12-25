import { PlatformChannels } from "@orvlet/shared/channels";
import {
  updateCheckResultSchema,
  updateDownloadResultSchema,
  updateFileActionResultSchema,
  updateFeedChannelSchema,
  type UpdateFeedChannel,
  type UpdateCheckResult,
  type UpdateDownloadResult,
  type UpdateFileActionResult,
} from "@orvlet/shared/release-feed";
import {
  installJourneySchema,
  installResultSchema,
  installStartResultSchema,
  type InstallJourney,
  type InstallResult,
  type InstallStartResult,
} from "@orvlet/shared/update-install";

export type UpdateIpcInvoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

/** Validate Main's update-check reply before the preload bridge exposes it to the renderer. */
export function parseUpdateCheckResponse(value: unknown): UpdateCheckResult {
  const result = updateCheckResultSchema.safeParse(value);
  if (!result.success) throw new Error("Main returned an invalid update check response.");
  return result.data;
}

/** Validate Main's update-download reply before the preload bridge exposes it to the renderer. */
export function parseUpdateDownloadResponse(value: unknown): UpdateDownloadResult {
  const result = updateDownloadResultSchema.safeParse(value);
  if (!result.success) throw new Error("Main returned an invalid update download response.");
  return result.data;
}

/** Validate Main's Show in Finder / Open disk image reply. */
export function parseUpdateFileActionResponse(value: unknown): UpdateFileActionResult {
  const result = updateFileActionResultSchema.safeParse(value);
  if (!result.success) throw new Error("Main returned an invalid update file response.");
  return result.data;
}

/**
 * The preload update IPC bridge (the production bridge in `index.ts` exposes exactly these). Keeping invocation and validation together makes it testable without
 * importing Electron's process-wide preload side effects.
 */
export function createUpdateIpcBridge(invoke: UpdateIpcInvoke) {
  return {
    checkForUpdates: async (channel: UpdateFeedChannel = "stable"): Promise<UpdateCheckResult> =>
      parseUpdateCheckResponse(
        await invoke(PlatformChannels.UpdatesCheck, updateFeedChannelSchema.parse(channel)),
      ),
    downloadUpdate: async (channel: UpdateFeedChannel = "stable"): Promise<UpdateDownloadResult> =>
      parseUpdateDownloadResponse(
        await invoke(PlatformChannels.UpdatesDownload, updateFeedChannelSchema.parse(channel)),
      ),
    revealDownloadedUpdate: async (): Promise<UpdateFileActionResult> =>
      parseUpdateFileActionResponse(await invoke(PlatformChannels.UpdatesReveal)),
    openDownloadedUpdate: async (): Promise<UpdateFileActionResult> =>
      parseUpdateFileActionResponse(await invoke(PlatformChannels.UpdatesOpen)),
    installDownloadedUpdate: async (): Promise<InstallStartResult> => {
      const result = installStartResultSchema.safeParse(await invoke(PlatformChannels.UpdatesInstall));
      if (!result.success) throw new Error("Main returned an invalid update install response.");
      return result.data;
    },
    consumeUpdateInstallResult: async (): Promise<InstallResult | null> => {
      const value = await invoke(PlatformChannels.UpdatesInstallResult);
      if (value === null) return null;
      const result = installResultSchema.safeParse(value);
      if (!result.success) throw new Error("Main returned an invalid update install result.");
      return result.data;
    },
  };
}

/** Validate one install progress event; a malformed one is dropped. */
export function parseInstallProgress(value: unknown): InstallJourney | null {
  const result = installJourneySchema.safeParse(value);
  return result.success ? result.data : null;
}
