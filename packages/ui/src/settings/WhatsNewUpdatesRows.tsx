// The Updates rows of Settings → What's new (specs/manual-in-app-updates.md): Check for updates asks
// the signed release feed once per click; Download saves and verifies the release the check found;
// the user installs from the disk image. Nothing runs on its own.
import { useEffect, useMemo, useRef, useState } from "react";
import type { IPlatformService } from "@orvlet/shared";
import { updateFeedChannelSchema, type UpdateCheckResult, type UpdateDownloadResult, type UpdateFeedChannel, type UpdateFileActionResult } from "@orvlet/shared/release-feed";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { TID_UPDATE_INSTALL } from "@/settings/UpdateInstallDialog.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { buildUpdateInstallImpact, type UpdateInstallImpact } from "@/settings/updateInstallImpact.js";

export const TID_UPDATES_CHECK = "settings-updates-check";
export const TID_UPDATES_DOWNLOAD = "settings-updates-download";
export const TID_UPDATES_CHANNEL = "settings-updates-channel";

export type UpdatesViewState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "checked"; result: UpdateCheckResult }
  | { phase: "downloading"; result: Extract<UpdateCheckResult, { status: "available" }> }
  | { phase: "downloaded"; result: Extract<UpdateCheckResult, { status: "available" }>; path: string }
  | { phase: "download-failed"; result: Extract<UpdateCheckResult, { status: "available" }>; problem: string };

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function InstallImpactSummary({ impact }: { impact: UpdateInstallImpact }) {
  return (
    <div className="space-y-3 text-ui-base">
      <section>
        <h3 className="font-medium text-foreground">Connected SSH hosts that will redeploy in this window</h3>
        {impact.hosts.length > 0 ? (
          <ul className="mt-1 list-disc space-y-1 pl-5 text-foreground-subtle">
            {impact.hosts.map((host) => <li key={host}>{host}</li>)}
          </ul>
        ) : <p className="mt-1 text-foreground-subtle">No connected SSH hosts.</p>}
      </section>
      <section>
        <h3 className="font-medium text-foreground">Live tasks the install will interrupt in this window</h3>
        {impact.tasks.length > 0 ? (
          <ul className="mt-1 list-disc space-y-1 pl-5 text-foreground-subtle">
            {impact.tasks.map((task) => (
              <li key={task.id}>{task.title}{task.host ? ` — ${task.host}` : ""}</li>
            ))}
          </ul>
        ) : <p className="mt-1 text-foreground-subtle">No live tasks.</p>}
      </section>
    </div>
  );
}

/** The sentence under the Updates row for a state. Pure. */
export function describeUpdatesState(state: UpdatesViewState): string {
  switch (state.phase) {
    case "idle":
      return "Click to check now. Every release is also listed online.";
    case "checking":
      return "Checking the signed release feed…";
    case "checked": {
      const { result } = state;
      if (result.status === "up-to-date") return `Orvlet ${result.currentVersion} is the newest release.`;
      if (result.status === "available") {
        return `Orvlet ${result.version} is available (${formatSize(result.size)}, published ${result.publishedAt}). You have ${result.currentVersion}.`;
      }
      return result.problem;
    }
    case "downloading":
      return `Downloading Orvlet ${state.result.version} and checking it against the signed feed…`;
    case "downloaded":
      return `Orvlet ${state.result.version} was downloaded and verified: ${state.path}. Open the disk image and drag Orvlet to Applications to install it. To keep this version, rename Orvlet in Applications first; your data stays either way.`;
    case "download-failed":
      return state.problem;
  }
}

export function applyDownloadResult(
  result: Extract<UpdateCheckResult, { status: "available" }>,
  download: UpdateDownloadResult,
): UpdatesViewState {
  return download.ok
    ? { phase: "downloaded", result, path: download.path }
    : { phase: "download-failed", result, problem: download.problem };
}

export function WhatsNewUpdatesRows({
  platform,
  onOpenReleases,
  channel,
  onChannelChange,
}: {
  platform: Pick<IPlatformService, "checkForUpdates" | "downloadUpdate" | "revealDownloadedUpdate" | "openDownloadedUpdate" | "installDownloadedUpdate">;
  onOpenReleases: () => void;
  channel: UpdateFeedChannel;
  onChannelChange: (channel: UpdateFeedChannel) => void;
}) {
  const [state, setState] = useState<UpdatesViewState>({ phase: "idle" });
  const [installConfirmationOpen, setInstallConfirmationOpen] = useState(false);
  const selectedChannelRef = useRef(channel);
  const channelGenerationRef = useRef(0);
  if (selectedChannelRef.current !== channel) {
    selectedChannelRef.current = channel;
    channelGenerationRef.current += 1;
  }
  useEffect(() => {
    setState({ phase: "idle" });
    setInstallConfirmationOpen(false);
  }, [channel]);
  const allTabs = useOptionalTabStore((store) => store.tabs);
  const tabs = useMemo(() => allTabs.filter(isWorkspaceTab), [allTabs]);
  const remoteSessions = useRemoteWorkspaceSessionStore((store) => store.sessionsById);
  const [indexes, setIndexes] = useState(listLiveSessionsIndexes);
  useEffect(() => {
    const refresh = () => setIndexes(listLiveSessionsIndexes());
    const dispose = observeAllSessionsIndexes(refresh);
    refresh();
    return dispose;
  }, []);
  const connectedRemoteSessionIds = useMemo(() => new Set(Object.keys(remoteSessions)), [remoteSessions]);
  const impact = buildUpdateInstallImpact(tabs, indexes, connectedRemoteSessionIds);
  // The installer window and the result notice belong to UpdateInstallHost (mounted once in Root); this row only starts the install.
  const startInstall = () => {
    if (
      channel !== "stable" ||
      selectedChannelRef.current !== "stable" ||
      state.phase !== "downloaded" ||
      !platform.installDownloadedUpdate
    ) return;
    const { result } = state;
    platform
      .installDownloadedUpdate()
      .then((started) => {
        if (!started.ok) setState({ phase: "download-failed", result, problem: started.problem });
      })
      .catch((error: unknown) => {
        logger.warn("[updates] install could not start", error);
        setState({ phase: "download-failed", result, problem: "The install could not start." });
      });
  };
  const busy = state.phase === "checking" || state.phase === "downloading";
  const available =
    state.phase === "checked" && state.result.status === "available"
      ? state.result
      : state.phase === "download-failed"
        ? state.result
        : null;

  const check = () => {
    if (!platform.checkForUpdates) return;
    const requestedChannel = channel;
    if (requestedChannel !== "stable") {
      setState({
        phase: "checked",
        result: {
          status: "unavailable",
          currentVersion: "",
          problem: "Preview is not configured; update checks are unavailable.",
        },
      });
      return;
    }
    const requestGeneration = channelGenerationRef.current;
    setState({ phase: "checking" });
    platform
      .checkForUpdates(requestedChannel)
      .then((result) => {
        if (
          selectedChannelRef.current === requestedChannel &&
          channelGenerationRef.current === requestGeneration
        ) {
          setState({ phase: "checked", result });
        }
      })
      .catch((error: unknown) => {
        logger.warn("[updates] check failed", error);
        if (
          selectedChannelRef.current === requestedChannel &&
          channelGenerationRef.current === requestGeneration
        ) {
          setState({
            phase: "checked",
            result: { status: "failed", currentVersion: "", problem: "The update check could not run." },
          });
        }
      });
  };

  const download = () => {
    if (channel !== "stable" || !available || !platform.downloadUpdate) return;
    const requestedChannel = channel;
    const requestGeneration = channelGenerationRef.current;
    setState({ phase: "downloading", result: available });
    platform
      .downloadUpdate(requestedChannel)
      .then((result) => {
        if (
          selectedChannelRef.current === requestedChannel &&
          channelGenerationRef.current === requestGeneration
        ) {
          setState(applyDownloadResult(available, result));
        }
      })
      .catch((error: unknown) => {
        logger.warn("[updates] download failed", error);
        if (
          selectedChannelRef.current === requestedChannel &&
          channelGenerationRef.current === requestGeneration
        ) {
          setState({ phase: "download-failed", result: available, problem: "The download could not run." });
        }
      });
  };

  // Main hashes the saved file again before showing or opening it; a changed file brings back
  // Download with the reason.
  const fileAction = (action: (() => Promise<UpdateFileActionResult>) | undefined) => {
    if (state.phase !== "downloaded" || !action) return;
    const { result } = state;
    const requestedChannel = channel;
    const requestGeneration = channelGenerationRef.current;
    action()
      .then((outcome) => {
        if (
          !outcome.ok &&
          selectedChannelRef.current === requestedChannel &&
          channelGenerationRef.current === requestGeneration
        ) {
          setState({ phase: "download-failed", result, problem: outcome.problem });
        }
      })
      .catch((error: unknown) => {
        logger.warn("[updates] file action failed", error);
        if (
          selectedChannelRef.current === requestedChannel &&
          channelGenerationRef.current === requestGeneration
        ) {
          setState({ phase: "download-failed", result, problem: "The downloaded update could not be checked." });
        }
      });
  };

  const notes =
    state.phase === "checked" && state.result.status === "available" ? state.result.notes : undefined;

  return (
    <>
      <SettingsRow
        label="Update channel"
        description={
          channel === "preview"
            ? "Preview updates are not available because this build has no signed Preview release feed."
            : "Use the Stable signed release feed."
        }
        control={
          <Select
            value={channel}
            onValueChange={(value) => {
              const next = updateFeedChannelSchema.parse(value);
              if (selectedChannelRef.current !== next) {
                selectedChannelRef.current = next;
                channelGenerationRef.current += 1;
              }
              setState({ phase: "idle" });
              setInstallConfirmationOpen(false);
              onChannelChange(next);
            }}
          >
            <SelectTrigger aria-label="Update channel" data-testid={TID_UPDATES_CHANNEL} className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="stable">Stable</SelectItem>
              <SelectItem value="preview" disabled>Preview — not configured</SelectItem>
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Updates"
        description={
          <span role="status" aria-live="polite">
            {channel === "preview"
              ? "Preview is not configured. Update checks and installs are unavailable."
              : describeUpdatesState(state)}
          </span>
        }
        control={
          <div className="flex flex-wrap justify-end gap-2">
            {platform.checkForUpdates ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || channel !== "stable"}
                data-testid={TID_UPDATES_CHECK}
                onClick={check}
              >
                {state.phase === "checking" ? "Checking…" : "Check for updates"}
              </Button>
            ) : null}
            <Button type="button" variant="ghost" size="sm" onClick={onOpenReleases}>
              All releases…
            </Button>
          </div>
        }
      />
      {state.phase === "downloaded" && platform.installDownloadedUpdate ? (
        <SettingsRow
          label="Install impact"
          controlLayout="wide"
          description="Installing restarts Orvlet. Review the connected hosts and live tasks before continuing."
          control={<InstallImpactSummary impact={impact} />}
        />
      ) : null}
      {available || state.phase === "downloading" || state.phase === "downloaded" ? (
        <SettingsRow
          label="Downloaded update"
          description={
            notes ? <span className="whitespace-pre-wrap">{notes.slice(0, 2000)}</span> : "Installing is always your step."
          }
          control={
            <div className="flex flex-wrap justify-end gap-2">
              {state.phase === "downloaded" ? (
                <>
                  <Button type="button" variant="outline" size="sm" onClick={() => fileAction(platform.revealDownloadedUpdate?.bind(platform))}>
                    Show in Finder
                  </Button>
                  <Button type="button" variant={platform.installDownloadedUpdate ? "outline" : "default"} size="sm" onClick={() => fileAction(platform.openDownloadedUpdate?.bind(platform))}>
                    Open disk image
                  </Button>
                  {platform.installDownloadedUpdate && channel === "stable" ? (
                    <Button type="button" size="sm" onClick={() => setInstallConfirmationOpen(true)} data-testid={TID_UPDATE_INSTALL}>
                      Install &amp; Restart
                    </Button>
                  ) : null}
                </>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  disabled={state.phase === "downloading" || channel !== "stable"}
                  data-testid={TID_UPDATES_DOWNLOAD}
                  onClick={download}
                >
                  {state.phase === "downloading" ? "Downloading…" : "Download"}
                </Button>
              )}
            </div>
          }
        />
      ) : null}
      <AlertDialog open={installConfirmationOpen} onOpenChange={setInstallConfirmationOpen}>
        <AlertDialogContent data-testid="settings-update-install-confirmation">
          <AlertDialogHeader>
            <AlertDialogTitle>Install this update and restart Orvlet?</AlertDialogTitle>
            <AlertDialogDescription>
              The connected hosts and live tasks below will be interrupted. Confirm only after reviewing this impact.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <InstallImpactSummary impact={impact} />
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={startInstall}>Install &amp; Restart</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
