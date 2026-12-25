// The dismissible "Update available" notice of the automatic check (specs/manual-in-app-updates.md,
// "Automatic check"). Main only announces a verified newer release; Download (verified) is the manual
// download of that release, and installing stays the user's step.
import { useEffect, useState } from "react";
import type { IPlatformService } from "@orvlet/shared";
import type { AvailableUpdateNotice, UpdateFileActionResult } from "@orvlet/shared/release-feed";
import { Button } from "@/components/ui/button.js";
import { logger } from "@/logger.js";

export const TID_UPDATE_NOTICE = "update-available-notice";
export const TID_UPDATE_NOTICE_DOWNLOAD = "update-available-download";
export const TID_UPDATE_NOTICE_DISMISS = "update-available-dismiss";

type NoticePlatform = Pick<
  IPlatformService,
  "onUpdateAvailable" | "dismissUpdateNotice" | "downloadUpdate" | "revealDownloadedUpdate" | "openDownloadedUpdate"
>;

type NoticeState =
  | { phase: "available" }
  | { phase: "downloading" }
  | { phase: "downloaded"; path: string }
  | { phase: "failed"; problem: string };

export function describeUpdateNotice(update: AvailableUpdateNotice, state: NoticeState): string {
  switch (state.phase) {
    case "available":
      return `Orvlet ${update.version} is available (published ${update.publishedAt}).`;
    case "downloading":
      return `Downloading Orvlet ${update.version} and checking it against the signed feed…`;
    case "downloaded":
      return `Orvlet ${update.version} was downloaded and verified: ${state.path}. Open the disk image to install it yourself.`;
    case "failed":
      return state.problem;
  }
}

export function UpdateAvailableNotice({ platform }: { platform: NoticePlatform }) {
  const [update, setUpdate] = useState<AvailableUpdateNotice | null>(null);
  const [state, setState] = useState<NoticeState>({ phase: "available" });

  useEffect(
    () =>
      platform.onUpdateAvailable?.((next) => {
        setUpdate(next);
        setState({ phase: "available" });
      }),
    [platform],
  );

  if (!update) return null;

  const dismiss = () => {
    void platform.dismissUpdateNotice?.(update.version).catch((error: unknown) => logger.warn("[updates] dismiss failed", error));
    setUpdate(null);
  };
  const download = () => {
    if (!platform.downloadUpdate) return;
    setState({ phase: "downloading" });
    platform
      .downloadUpdate()
      .then((result) => setState(result.ok ? { phase: "downloaded", path: result.path } : { phase: "failed", problem: result.problem }))
      .catch((error: unknown) => {
        logger.warn("[updates] download failed", error);
        setState({ phase: "failed", problem: "The download could not run." });
      });
  };
  const fileAction = (action: (() => Promise<UpdateFileActionResult>) | undefined) => {
    action?.()
      .then((outcome) => {
        if (!outcome.ok) setState({ phase: "failed", problem: outcome.problem });
      })
      .catch((error: unknown) => {
        logger.warn("[updates] file action failed", error);
        setState({ phase: "failed", problem: "The downloaded update could not be checked." });
      });
  };

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={TID_UPDATE_NOTICE}
      className="fixed right-4 bottom-4 z-50 w-96 max-w-[calc(100vw-2rem)] space-y-2 rounded-xl border border-border bg-card p-4 text-ui-base shadow-lg"
    >
      <p className="font-semibold text-foreground">Update available</p>
      <p className="text-foreground-subtle">{describeUpdateNotice(update, state)}</p>
      {update.notes && state.phase === "available" ? (
        <p className="max-h-32 overflow-auto whitespace-pre-wrap text-foreground-subtle">{update.notes}</p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        {state.phase === "downloaded" ? (
          <>
            <Button type="button" variant="outline" size="sm" onClick={() => fileAction(platform.revealDownloadedUpdate?.bind(platform))}>
              Show in Finder
            </Button>
            <Button type="button" size="sm" onClick={() => fileAction(platform.openDownloadedUpdate?.bind(platform))}>
              Open disk image
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={state.phase === "downloading"}
            data-testid={TID_UPDATE_NOTICE_DOWNLOAD}
            onClick={download}
          >
            {state.phase === "downloading" ? "Downloading…" : "Download (verified)"}
          </Button>
        )}
        <Button type="button" variant="ghost" size="sm" data-testid={TID_UPDATE_NOTICE_DISMISS} onClick={dismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}
