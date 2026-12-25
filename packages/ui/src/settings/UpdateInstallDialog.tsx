// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Install & Restart (specs/manual-in-app-updates.md, "Install and restart journey"): the installer window
// that cannot be dismissed while the install runs, its steps and log, the failure with its cause and
// Try again, and the notice the relaunched app shows once with the stored result.
import { useEffect, useState } from "react";
import { CheckCircle2Icon, CircleDashedIcon, LoaderIcon, XCircleIcon } from "lucide-react";
import type { IPlatformService } from "@orvlet/shared";
import { INSTALL_STEPS, INSTALL_STEP_LABELS, type InstallJourney, type InstallResult, type InstallStepState } from "@orvlet/shared/update-install";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";

export const TID_UPDATE_INSTALL = "settings-updates-install";
export const TID_UPDATE_INSTALL_DIALOG = "update-install-dialog";
export const TID_UPDATE_INSTALL_TRY_AGAIN = "update-install-try-again";
export const TID_UPDATE_INSTALL_CLOSE = "update-install-close";
export const TID_UPDATE_INSTALL_LOG = "update-install-log";
export const TID_UPDATE_INSTALL_RESULT = "update-install-result";

const STEP_ICON: Record<InstallStepState, typeof LoaderIcon> = {
  pending: CircleDashedIcon,
  running: LoaderIcon,
  done: CheckCircle2Icon,
  failed: XCircleIcon,
};

export function failedStepCause(journey: InstallJourney): string | null {
  const failed = INSTALL_STEPS.find((step) => journey.steps[step] === "failed");
  if (!failed) return null;
  const line = [...journey.log].reverse().find((entry) => entry.startsWith(`Failed: ${failed}: `));
  return line ? line.slice(`Failed: ${failed}: `.length) : "The install failed.";
}

/** The installer window. While `journey.dismissable` is false it ignores every attempt to close it. */
export function UpdateInstallDialog({
  journey,
  onTryAgain,
  onClose,
}: {
  journey: InstallJourney | null;
  onTryAgain: () => void;
  onClose: () => void;
}) {
  const cause = journey ? failedStepCause(journey) : null;
  return (
    <Dialog open={journey !== null} onOpenChange={(next) => !next && journey?.dismissable && onClose()}>
      <DialogContent
        className="max-w-md gap-4"
        data-testid={TID_UPDATE_INSTALL_DIALOG}
        data-dismissable={journey?.dismissable ? "true" : "false"}
        onEscapeKeyDown={(event) => !journey?.dismissable && event.preventDefault()}
        onInteractOutside={(event) => !journey?.dismissable && event.preventDefault()}
        showCloseButton={journey?.dismissable === true}
      >
        <DialogHeader>
          <DialogTitle>{cause ? "The update was not installed" : `Installing Orvlet ${journey?.toVersion ?? ""}`}</DialogTitle>
          <DialogDescription>
            {cause ? cause : "Orvlet restarts when this finishes. Keep this window open."}
          </DialogDescription>
        </DialogHeader>
        <ol className="flex flex-col gap-1.5" aria-label="Install steps">
          {INSTALL_STEPS.map((step) => {
            const state = journey?.steps[step] ?? "pending";
            const Icon = STEP_ICON[state];
            return (
              <li key={step} className="flex items-center gap-2 text-ui-base" data-step={step} data-state={state}>
                <Icon className={state === "running" ? "size-4 animate-spin" : "size-4"} />
                {INSTALL_STEP_LABELS[step]}
              </li>
            );
          })}
        </ol>
        <pre className="max-h-32 overflow-auto rounded-md bg-muted p-2 text-ui-sm" data-testid={TID_UPDATE_INSTALL_LOG}>
          {(journey?.log ?? []).join("\n")}
        </pre>
        {journey?.dismissable ? (
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose} data-testid={TID_UPDATE_INSTALL_CLOSE}>
              Close
            </Button>
            {cause ? (
              <Button type="button" onClick={onTryAgain} data-testid={TID_UPDATE_INSTALL_TRY_AGAIN}>
                Try again
              </Button>
            ) : null}
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

type InstallPlatform = Pick<IPlatformService, "installDownloadedUpdate" | "onUpdateInstallProgress">;

/** Runs the install and keeps the installer window in step with Main's progress. */
export function useUpdateInstall(platform: InstallPlatform) {
  const [journey, setJourney] = useState<InstallJourney | null>(null);
  useEffect(() => platform.onUpdateInstallProgress?.(setJourney), [platform]);
  const start = async (): Promise<string | null> => {
    if (!platform.installDownloadedUpdate) return "Install & Restart is not available here.";
    try {
      const started = await platform.installDownloadedUpdate();
      return started.ok ? null : started.problem;
    } catch (error) {
      logger.warn("[updates] install could not start", error);
      return "The install could not start.";
    }
  };
  return { journey, start, close: () => setJourney(null) };
}

/** Shown once after a relaunch: success as a toast, a failure as the installer with its cause. */
export function UpdateInstallResultNotice({ platform, onTryAgain }: { platform: Pick<IPlatformService, "consumeUpdateInstallResult">; onTryAgain: () => void }) {
  const [failed, setFailed] = useState<Extract<InstallResult, { status: "failed" }> | null>(null);
  useEffect(() => {
    let live = true;
    void platform
      .consumeUpdateInstallResult?.()
      .then((result) => {
        if (!live || !result) return;
        if (result.status === "success") toast(`Orvlet was updated from ${result.fromVersion} to ${result.toVersion}.`);
        else setFailed(result);
      })
      .catch((error: unknown) => logger.warn("[updates] could not read the install result", error));
    return () => {
      live = false;
    };
  }, [platform]);
  if (!failed) return null;
  const journey: InstallJourney = {
    fromVersion: failed.fromVersion,
    toVersion: failed.toVersion,
    steps: {
      verify: "done",
      prepare: "done",
      replace: "done",
      relaunch: "done",
      [failed.step]: "failed",
    } as InstallJourney["steps"],
    log: [`Failed: ${failed.step}: ${failed.cause}`],
    dismissable: true,
  };
  return <UpdateInstallDialog journey={journey} onClose={() => setFailed(null)} onTryAgain={() => { setFailed(null); onTryAgain(); }} />;
}

/** Mounted once in Root: the installer window for a running install and the notice for the stored result. */
export function UpdateInstallHost({ platform }: { platform: Pick<IPlatformService, "installDownloadedUpdate" | "onUpdateInstallProgress" | "consumeUpdateInstallResult" | "onQuitChordHint"> }) {
  // Command+Q needs a hold or a double press (specs/desktop-quit-chord.md); say so after a tap.
  useEffect(() => platform.onQuitChordHint?.(() => toast("Hold ⌘Q to quit, or press it twice.")), [platform]);
  const install = useUpdateInstall(platform);
  const tryAgain = () => {
    install.close();
    void install.start().then((problem) => {
      if (problem) toast(problem, { variant: "warning" });
    });
  };
  return (
    <>
      <UpdateInstallDialog journey={install.journey} onClose={install.close} onTryAgain={tryAgain} />
      <UpdateInstallResultNotice platform={platform} onTryAgain={tryAgain} />
    </>
  );
}
