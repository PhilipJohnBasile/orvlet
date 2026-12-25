// Unified "Update Everything" dialog aggregating app, engine, plugins, and CLI (Wave 11E #23).
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2Icon, CpuIcon, DownloadIcon, PackageIcon, RefreshCwIcon, SparklesIcon, TerminalIcon } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { InstallImpactSummary } from "@/settings/WhatsNewUpdatesRows.js";
import { buildUpdateInstallImpact } from "@/settings/updateInstallImpact.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import {
  buildUpdateEverythingItems, summarizeUpdateEverything,
  type UpdateEverythingCategory, type UpdateEverythingItem, type UpdateEverythingItemStatus,
} from "@/updates/updateEverythingModel.js";

const CATEGORY_ICONS: Record<UpdateEverythingCategory, typeof SparklesIcon> = {
  app: SparklesIcon, engine: CpuIcon, plugins: PackageIcon, cli: TerminalIcon,
};

const STATUS_BADGE: Record<UpdateEverythingItemStatus, { label: string; className: string }> = {
  checking: { label: "Checking…", className: "bg-surface text-foreground-subtle" },
  "up-to-date": { label: "Up to date", className: "bg-surface text-foreground-subtle" },
  available: { label: "Update available", className: "bg-brand/12 text-brand" },
  updating: { label: "Downloading…", className: "bg-warning/15 text-warning" },
  downloaded: { label: "Downloaded", className: "bg-brand/12 text-brand" },
  updated: { label: "Updated", className: "bg-success/15 text-success" },
  unavailable: { label: "Unavailable", className: "bg-surface text-foreground-subtlest" },
  error: { label: "Failed", className: "bg-destructive/15 text-destructive" },
};

export interface UpdateEverythingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function UpdateEverythingDialogImpl({ open, onOpenChange }: UpdateEverythingDialogProps) {
  const platform = usePlatform();
  const services = useOptionalServices();
  const { settings } = useSettings();
  const channel = settings?.updateChannel ?? "stable";
  const [checking, setChecking] = useState(false);
  const [updatingAll, setUpdatingAll] = useState(false);
  const [appVersion, setAppVersion] = useState("current");
  const [appAvailableVersion, setAppAvailableVersion] = useState<string | null>(null);
  const [appStatus, setAppStatus] = useState<"checking" | "up-to-date" | "available" | "unavailable" | "error">("checking");
  const [appDetail, setAppDetail] = useState<string | null>(null);
  const [downloadedPath, setDownloadedPath] = useState<string | null>(null);
  const [installConfirmOpen, setInstallConfirmOpen] = useState(false);
  const [engineRunning, setEngineRunning] = useState(false);
  const [cliInstalled, setCliInstalled] = useState(false);
  const [statusOverrides, setStatusOverrides] = useState<Record<string, UpdateEverythingItemStatus>>({});
  const [detailOverrides, setDetailOverrides] = useState<Record<string, string>>({});
  const generationRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const isAnyItemUpdating = useMemo(() => Object.values(statusOverrides).includes("updating"), [statusOverrides]);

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

  const checkAll = useCallback(async () => {
    const generation = ++generationRef.current;
    setChecking(true);
    setAppStatus("checking");
    setAppDetail(null);
    setStatusOverrides({});
    setDetailOverrides({});
    setDownloadedPath(null);
    setInstallConfirmOpen(false);
    try {
      const [updateResult, engineResult, cliResult] = await Promise.allSettled([
        platform.checkForUpdates?.(channel),
        services?.providerSettingsService?.getOrvletEngineState(),
        platform.getCliLinkState?.(),
      ]);
      if (generation !== generationRef.current || !openRef.current) return;
      if (!platform.checkForUpdates) {
        setAppAvailableVersion(null);
        setAppStatus("unavailable");
        setAppDetail("Update checks are available only in the desktop app.");
      } else if (updateResult.status === "fulfilled" && updateResult.value) {
        const result = updateResult.value;
        if (result.currentVersion) setAppVersion(result.currentVersion);
        if (result.status === "available") {
          setAppAvailableVersion(result.version);
          setAppStatus("available");
          setAppDetail(`Version ${result.version} ready to download and verify`);
        } else if (result.status === "up-to-date") {
          setAppAvailableVersion(null);
          setAppStatus("up-to-date");
          setAppDetail("Signed release matches current channel");
        } else if (result.status === "unavailable") {
          setAppAvailableVersion(null);
          setAppStatus("unavailable");
          setAppDetail(result.problem);
        } else {
          setAppAvailableVersion(null);
          setAppStatus("error");
          setAppDetail(result.problem);
        }
      } else {
        setAppAvailableVersion(null);
        setAppStatus("error");
        setAppDetail(
          updateResult.status === "rejected" && updateResult.reason instanceof Error
            ? updateResult.reason.message
            : "Could not check the signed release feed.",
        );
      }
      if (engineResult.status === "fulfilled" && engineResult.value) {
        setEngineRunning(engineResult.value.process === "running");
      }
      setCliInstalled(
        cliResult.status === "fulfilled" && Boolean(cliResult.value?.folders.some((folder) => folder.state === "ours")),
      );
    } finally {
      if (generation === generationRef.current) setChecking(false);
    }
  }, [channel, platform, services?.providerSettingsService]);

  useEffect(() => {
    if (open) {
      void checkAll();
      return;
    }
    generationRef.current += 1;
    setChecking(false);
    setInstallConfirmOpen(false);
  }, [open, checkAll]);

  const items = useMemo<UpdateEverythingItem[]>(() => {
    const base = buildUpdateEverythingItems({
      appVersion,
      appAvailableVersion,
      appStatus,
      appDetail,
      engineRunning,
      plugins: [],
      pluginsChecked: false,
      cliInstalled,
      cliVersion: appVersion,
      cliNeedsUpdate: false,
    });
    return base.map((item) => ({
      ...item,
      ...(statusOverrides[item.id] ? { status: statusOverrides[item.id]! } : {}),
      ...(detailOverrides[item.id] ? { detail: detailOverrides[item.id]! } : {}),
    }));
  }, [appAvailableVersion, appDetail, appStatus, appVersion, cliInstalled, detailOverrides, engineRunning, statusOverrides]);

  const summary = useMemo(() => summarizeUpdateEverything(items), [items]);

  const handleDownloadActionFailure = useCallback(
    (problem: string) => {
      setInstallConfirmOpen(false);
      setDownloadedPath(null);
      setStatusOverrides((prev) => ({
        ...prev,
        "orvlet-app": appAvailableVersion ? "available" : "error",
      }));
      setDetailOverrides((prev) => ({ ...prev, "orvlet-app": problem }));
      toast(problem, { variant: "warning" });
    },
    [appAvailableVersion],
  );

  const runItemUpdate = useCallback(
    async (item: UpdateEverythingItem) => {
      if (item.category === "app" && channel !== "stable") return;
      const generation = generationRef.current;
      setStatusOverrides((prev) => ({ ...prev, [item.id]: "updating" }));
      try {
        if (item.category === "app" && platform.downloadUpdate) {
          const result = await platform.downloadUpdate(channel);
          if (generation !== generationRef.current || !openRef.current) return;
          if (result.ok) {
            setDownloadedPath(result.path);
            setStatusOverrides((prev) => ({ ...prev, [item.id]: "downloaded" }));
            setDetailOverrides((prev) => ({ ...prev, [item.id]: `Verified and saved to ${result.path}` }));
          } else {
            setStatusOverrides((prev) => ({ ...prev, [item.id]: appAvailableVersion ? "available" : "error" }));
            setDetailOverrides((prev) => ({ ...prev, [item.id]: result.problem }));
            toast(result.problem, { variant: "warning" });
          }
          return;
        }
        if (generation !== generationRef.current || !openRef.current) return;
        setStatusOverrides((prev) => ({ ...prev, [item.id]: "updated" }));
      } catch (error) {
        if (generation !== generationRef.current || !openRef.current) return;
        const message = error instanceof Error ? error.message : "Update failed.";
        setStatusOverrides((prev) => ({ ...prev, [item.id]: appAvailableVersion ? "available" : "error" }));
        setDetailOverrides((prev) => ({ ...prev, [item.id]: message }));
      }
    },
    [appAvailableVersion, channel, platform],
  );

  const runDownloadedFileAction = useCallback(
    async (action: (() => Promise<{ ok: true } | { ok: false; problem: string }>) | undefined, fallbackError: string): Promise<boolean> => {
      if (!action) return false;
      const generation = generationRef.current;
      try {
        const result = await action();
        if (generation !== generationRef.current || !openRef.current) return false;
        if (!result.ok) {
          handleDownloadActionFailure(result.problem);
          return false;
        }
        return true;
      } catch (error) {
        if (generation !== generationRef.current || !openRef.current) return false;
        handleDownloadActionFailure(error instanceof Error ? error.message : fallbackError);
        return false;
      }
    },
    [handleDownloadActionFailure],
  );

  const confirmInstallDownloaded = useCallback(async () => {
    if (channel !== "stable" || !downloadedPath || !platform.installDownloadedUpdate) return;
    setInstallConfirmOpen(false);
    const started = await runDownloadedFileAction(
      () => platform.installDownloadedUpdate!(),
      "The install could not start.",
    );
    // Close Updates before UpdateInstallHost opens the modal install-progress dialog so two Radix dialogs never stack.
    if (started) onOpenChange(false);
  }, [channel, downloadedPath, onOpenChange, platform, runDownloadedFileAction]);

  const handleUpdateAll = useCallback(async () => {
    const pending = items.filter((item) => item.status === "available");
    if (pending.length === 0) return;
    setUpdatingAll(true);
    try {
      for (const item of pending) await runItemUpdate(item);
    } finally {
      setUpdatingAll(false);
    }
  }, [items, runItemUpdate]);

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent data-testid="update-everything-dialog" className="max-w-lg gap-4 p-5">
          <DialogHeader className="gap-1">
            <DialogTitle className="text-ui-lg font-semibold">Updates</DialogTitle>
            <DialogDescription className="text-ui-sm text-foreground-subtle">
              {checking ? "Checking Orvlet, local engines, plugins, and CLI…" : summary.summaryLabel}
            </DialogDescription>
          </DialogHeader>

          <div className="divide-y divide-border rounded-xl border border-border bg-card">
            {items.map((item) => {
              const Icon = CATEGORY_ICONS[item.category];
              const badge = STATUS_BADGE[item.status];
              const showDownloadedActions = item.category === "app" && item.status === "downloaded" && Boolean(downloadedPath);
              return (
                <div
                  key={item.id}
                  data-testid={`update-everything-item-${item.id}`}
                  className="flex flex-col gap-2 px-3.5 py-2.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-foreground-subtle">
                        <Icon className="size-3.5" aria-hidden="true" />
                      </span>
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-ui-sm font-medium text-foreground">{item.name}</span>
                          <span className="font-mono text-ui-xs text-foreground-subtlest">
                            {item.currentVersion}
                            {item.availableVersion ? ` → ${item.availableVersion}` : ""}
                          </span>
                        </div>
                        {item.detail ? (
                          <p className="break-words text-ui-xs leading-5 text-foreground-subtle">{item.detail}</p>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {item.status === "available" ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={checking || updatingAll || isAnyItemUpdating || (item.category === "app" && channel !== "stable")}
                          onClick={() => void runItemUpdate(item)}
                        >
                          <DownloadIcon className="size-3.5" aria-hidden="true" />
                          Download
                        </Button>
                      ) : (
                        <span className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-ui-xs font-medium ${badge.className}`}>
                          {item.status === "up-to-date" || item.status === "updated" ? (
                            <CheckCircle2Icon className="size-3" aria-hidden="true" />
                          ) : null}
                          {badge.label}
                        </span>
                      )}
                    </div>
                  </div>
                  {showDownloadedActions ? (
                    <div className="flex flex-wrap items-center justify-end gap-1.5 pl-9">
                      {platform.revealDownloadedUpdate ? (
                        <Button type="button" size="sm" variant="ghost" onClick={() => void runDownloadedFileAction(() => platform.revealDownloadedUpdate!(), "Could not show the download in Finder.")}>
                          Show in Finder
                        </Button>
                      ) : null}
                      {platform.openDownloadedUpdate ? (
                        <Button type="button" size="sm" variant="outline" onClick={() => void runDownloadedFileAction(() => platform.openDownloadedUpdate!(), "Could not open the disk image.")}>
                          Open disk image
                        </Button>
                      ) : null}
                      {platform.installDownloadedUpdate && channel === "stable" ? (
                        <Button type="button" size="sm" data-testid="update-everything-install-restart" onClick={() => setInstallConfirmOpen(true)}>
                          Install &amp; Restart
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          <DialogFooter className="flex items-center justify-between gap-2 sm:justify-between">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={checking || updatingAll || isAnyItemUpdating}
              onClick={() => void checkAll()}
              data-testid="update-everything-check"
            >
              <RefreshCwIcon className={`size-3.5 ${checking ? "animate-spin" : ""}`} aria-hidden="true" />
              Check again
            </Button>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              {summary.hasUpdates ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={updatingAll || isAnyItemUpdating || checking}
                  onClick={() => void handleUpdateAll()}
                  data-testid="update-everything-run-all"
                >
                  <DownloadIcon className="size-3.5" aria-hidden="true" />
                  {updatingAll ? "Updating…" : `Update all (${summary.pendingCount})`}
                </Button>
              ) : null}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog open={installConfirmOpen} onOpenChange={setInstallConfirmOpen}>
        <AlertDialogContent data-testid="update-everything-install-confirmation">
          <AlertDialogHeader>
            <AlertDialogTitle>Install this update and restart Orvlet?</AlertDialogTitle>
            <AlertDialogDescription>
              The connected hosts and live tasks below will be interrupted. Confirm only after reviewing this impact.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <InstallImpactSummary impact={impact} />
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmInstallDownloaded()}>Install &amp; Restart</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export const UpdateEverythingDialog = memo(UpdateEverythingDialogImpl);
