// Manual updates (specs/manual-in-app-updates.md): Main owns the check, the last verified release and
// the download. Runs only when the user clicks Check for updates or Download in Settings → What's
// new; nothing is scheduled, retried or installed. Electron-free so it is testable in Node.
import {
  applyManagedReleaseFeedMirror,
  releaseAssetFileName,
  resolveReleaseFeedConfig,
  type AvailableUpdate,
  type ReleaseFeedConfigResult,
  type ReleaseAsset,
  type UpdateFeedChannel,
  type UpdateCheckResult,
  type UpdateDownloadResult,
} from "@orvlet/shared/release-feed";
import {
  copyVerifiedReleaseAsset,
  downloadVerifiedReleaseAsset,
  lookUpVerifiedUpdate,
  verifySavedReleaseAsset,
  type FetchLike,
} from "@orvlet/shared/release-feed-node";

export const UPDATE_CHECK_TIMEOUT_MS = 30_000;

export interface DesktopUpdatesDeps {
  currentVersion: () => string;
  /** Default: the official feed; the ORVLET_UPDATE_* overrides only when `allowOverrides`. */
  resolveConfig?: () => ReleaseFeedConfigResult;
  /** False in a packaged app: the environment can never replace the trust root there. */
  allowOverrides?: boolean;
  fetch: FetchLike;
  downloadsDirectory: () => string;
  /** App-private folder for the verified copy that Open disk image opens (emptied on each open). */
  openCopyDirectory?: () => string;
  /**
   * The administrator's update controls, read from the managed-settings file on every check
   * (specs/managed-policy.md, row 3126): `checkOff` is a locked-off update check, `mirrorUrl` an
   * https mirror of the signed feed. Absent means no administrator.
   */
  managed?: () => Promise<{ checkOff: boolean; mirrorUrl?: string }>;
  now?: () => Date;
  logger?: { info: (message: string) => void; warn: (message: string) => void };
}

export interface DesktopUpdates {
  check(channel?: UpdateFeedChannel): Promise<UpdateCheckResult>;
  download(channel?: UpdateFeedChannel): Promise<UpdateDownloadResult>;
  /** The file of the last verified download in this process, if any (not checked again). */
  downloadedPath(): string | null;
  /** The version of the last verified download in this process, if any. */
  downloadedVersion(): string | null;
  /**
   * The last download, verified again against the signed feed (regular file, size, SHA-256) right
   * now. A file that is missing or changed is forgotten and reported, never shown or opened.
   */
  verifiedDownload(): Promise<{ ok: true; path: string } | { ok: false; problem: string }>;
  /**
   * For Open disk image: a private copy of the last download, hashed from the same bytes that were
   * copied, so the file opened is the file verified (no check-then-open window on the user's file).
   */
  openableDownload(): Promise<{ ok: true; path: string } | { ok: false; problem: string }>;
}

export const CHANGED_DOWNLOAD_PROBLEM =
  "The downloaded update is missing or was changed after it was verified. Download it again.";

export function createDesktopUpdates(deps: DesktopUpdatesDeps): DesktopUpdates {
  const lastUpdates = new Map<UpdateFeedChannel, AvailableUpdate | null>();
  let downloaded: { path: string; version: string; asset: ReleaseAsset } | null = null;
  const checking = new Map<UpdateFeedChannel, Promise<UpdateCheckResult>>();
  const downloading = new Map<UpdateFeedChannel, Promise<UpdateDownloadResult>>();
  const now = deps.now ?? (() => new Date());
  const resolveConfig =
    deps.resolveConfig ?? (() => resolveReleaseFeedConfig(process.env, undefined, deps.allowOverrides === true));

  async function runCheck(channel: UpdateFeedChannel): Promise<UpdateCheckResult> {
    const currentVersion = deps.currentVersion();
    const managed = (await deps.managed?.().catch(() => undefined)) ?? { checkOff: false };
    if (managed.checkOff) {
      lastUpdates.set(channel, null);
      return { status: "unavailable", currentVersion, problem: "Update checks are turned off by your administrator." };
    }
    if (channel === "preview") {
      lastUpdates.set(channel, null);
      return {
        status: "unavailable",
        currentVersion,
        problem: "Preview updates are not available because this build has no signed Preview release feed.",
      };
    }
    const config = applyManagedReleaseFeedMirror(resolveConfig(), managed.mirrorUrl);
    if (!config.ok) {
      lastUpdates.set(channel, null);
      return { status: "unavailable", currentVersion, problem: config.problem };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS);
    try {
      const result = await lookUpVerifiedUpdate({
        config: config.config,
        fetch: deps.fetch,
        currentVersion,
        kind: "desktop-dmg",
        platform: "darwin-arm64",
        signal: controller.signal,
      });
      if (!result.ok) {
        lastUpdates.set(channel, null);
        deps.logger?.warn(`[updates] check failed: ${result.problem}`);
        return { status: "failed", currentVersion, problem: result.problem };
      }
      lastUpdates.set(channel, result.update);
      const checkedAt = now().toISOString();
      if (!result.update) {
        deps.logger?.info("[updates] up to date");
        return { status: "up-to-date", currentVersion, checkedAt };
      }
      const { release, asset } = result.update;
      deps.logger?.info(`[updates] ${release.version} is available`);
      return {
        status: "available",
        currentVersion,
        checkedAt,
        version: release.version,
        publishedAt: release.publishedAt,
        ...(release.notes ? { notes: release.notes } : {}),
        size: asset.size,
        fileName: releaseAssetFileName(asset, release.version),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function runDownload(channel: UpdateFeedChannel): Promise<UpdateDownloadResult> {
    const update = lastUpdates.get(channel) ?? null;
    if (!update) return { ok: false, problem: "Check for updates first." };
    if (downloaded?.version === update.release.version) {
      // Reused only when the saved file still matches the signed feed; otherwise this click
      // downloads it again.
      if (await verifySavedReleaseAsset(downloaded.path, update.asset)) {
        return { ok: true, path: downloaded.path, version: downloaded.version };
      }
      deps.logger?.warn("[updates] the saved download changed after verification; downloading again");
      downloaded = null;
    }
    const result = await downloadVerifiedReleaseAsset({
      asset: update.asset,
      directory: deps.downloadsDirectory(),
      fileName: releaseAssetFileName(update.asset, update.release.version),
      fetch: deps.fetch,
    });
    if (!result.ok) {
      deps.logger?.warn(`[updates] download failed: ${result.problem}`);
      return result;
    }
    downloaded = { path: result.path, version: update.release.version, asset: update.asset };
    deps.logger?.info(`[updates] downloaded and verified ${update.release.version}`);
    return { ok: true, path: result.path, version: update.release.version };
  }

  return {
    check(channel = "stable") {
      let request = checking.get(channel);
      if (!request) {
        request = runCheck(channel).finally(() => {
          checking.delete(channel);
        });
        checking.set(channel, request);
      }
      return request;
    },
    download(channel = "stable") {
      let request = downloading.get(channel);
      if (!request) {
        request = runDownload(channel).finally(() => {
          downloading.delete(channel);
        });
        downloading.set(channel, request);
      }
      return request;
    },
    downloadedPath: () => downloaded?.path ?? null,
    downloadedVersion: () => downloaded?.version ?? null,
    async verifiedDownload() {
      const current = downloaded;
      if (!current) return { ok: false, problem: "Download the update first." };
      if (await verifySavedReleaseAsset(current.path, current.asset)) return { ok: true, path: current.path };
      if (downloaded === current) downloaded = null;
      deps.logger?.warn("[updates] the saved download changed after verification; not opened");
      return { ok: false, problem: CHANGED_DOWNLOAD_PROBLEM };
    },
    async openableDownload() {
      const current = downloaded;
      if (!current) return { ok: false, problem: "Download the update first." };
      if (!deps.openCopyDirectory) return { ok: false, problem: "The disk image cannot be opened here." };
      const copy = await copyVerifiedReleaseAsset({
        source: current.path,
        asset: current.asset,
        directory: deps.openCopyDirectory(),
        fileName: releaseAssetFileName(current.asset, current.version),
      });
      if (copy.ok) return copy;
      if (downloaded === current) downloaded = null;
      deps.logger?.warn(`[updates] the saved download was not opened: ${copy.problem}`);
      return { ok: false, problem: CHANGED_DOWNLOAD_PROBLEM };
    },
  };
}
