/**
 * Storage cleanup with preview (specs/storage-cleanup.md): dry run → review and select groups → confirm →
 * run with progress and Cancel → freed space. Only the preview's own items can be deleted.
 */
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type StorageCleanupGroupId,
  type StorageCleanupPreview,
  type StorageCleanupProgress,
  type StorageManagementBridge,
  TID_RESOURCE_MANAGER_STORAGE_CLEANUP_CANCEL,
  TID_RESOURCE_MANAGER_STORAGE_CLEANUP_CONFIRM,
  TID_RESOURCE_MANAGER_STORAGE_CLEANUP_DIALOG,
  TID_RESOURCE_MANAGER_STORAGE_CLEANUP_GROUP,
  testId,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Progress } from "@/components/ui/progress.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { formatBytes } from "@/resource-manager/resourceUsageView.js";
import {
  defaultStorageCleanupSelection,
  selectedStorageCleanupBytes,
  storageCleanupGroupDescriptionId,
  storageCleanupGroupTitleId,
  storageCleanupOutcome,
  storageCleanupPercent,
  storageCleanupRunGroups,
} from "./storageCleanupPresentation.js";

type Step = "loading" | "review" | "confirm" | "running" | "done" | "error";

export function StorageCleanupDialog({
  bridge,
  open,
  onOpenChange,
  onFinished,
}: {
  bridge: StorageManagementBridge;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called once a run ends, so the caller can rescan. */
  onFinished: () => void;
}) {
  const { intl } = useOrvletIntl();
  const [step, setStep] = useState<Step>("loading");
  const [preview, setPreview] = useState<StorageCleanupPreview | null>(null);
  const [selection, setSelection] = useState<Set<StorageCleanupGroupId>>(new Set());
  const [expanded, setExpanded] = useState<StorageCleanupGroupId | null>(null);
  const [progress, setProgress] = useState<StorageCleanupProgress | null>(null);
  const runIdRef = useRef<string | null>(null);
  // Progress is matched by preview: a preview runs at most once, and the first push can beat the invoke reply.
  const runningPreviewIdRef = useRef<string | null>(null);

  const loadPreview = useCallback(async () => {
    if (!bridge.previewCleanup) return;
    setStep("loading");
    setProgress(null);
    try {
      const next = await bridge.previewCleanup();
      setPreview(next);
      setSelection(defaultStorageCleanupSelection(next));
      setStep("review");
    } catch (error) {
      logger.warn("[storage] cleanup preview failed", { error });
      setStep("error");
    }
  }, [bridge]);

  useEffect(() => {
    if (open) void loadPreview();
  }, [open, loadPreview]);

  useEffect(() => {
    if (!open || !bridge.subscribeCleanupProgress) return;
    return bridge.subscribeCleanupProgress((next) => {
      if (next.previewId !== runningPreviewIdRef.current) return;
      runIdRef.current = next.status === "running" ? next.runId : null;
      setProgress(next);
      if (next.status !== "running") {
        runningPreviewIdRef.current = null;
        setStep("done");
        onFinished();
      }
    });
  }, [open, bridge, onFinished]);

  const runGroups = preview ? storageCleanupRunGroups(preview, selection) : [];
  const selectedBytes = preview ? selectedStorageCleanupBytes(preview, selection) : 0;

  const start = async () => {
    if (!preview || !bridge.runCleanup || runGroups.length === 0) return;
    setStep("running");
    runningPreviewIdRef.current = preview.previewId;
    try {
      const { runId } = await bridge.runCleanup({ previewId: preview.previewId, groupIds: runGroups });
      if (runningPreviewIdRef.current === preview.previewId) runIdRef.current = runId;
    } catch (error) {
      runningPreviewIdRef.current = null;
      logger.warn("[storage] cleanup run failed to start", { error });
      setStep("error");
    }
  };

  const cancel = () => {
    const runId = runIdRef.current;
    if (runId && bridge.cancelCleanup) void bridge.cancelCleanup(runId);
  };

  const running = step === "running";
  const outcome = progress ? storageCleanupOutcome(progress) : null;

  return (
    <Dialog open={open} onOpenChange={(next) => (!next && running ? undefined : onOpenChange(next))}>
      <DialogContent
        data-testid={TID_RESOURCE_MANAGER_STORAGE_CLEANUP_DIALOG}
        className="sm:max-w-xl"
        showCloseButton={!running}
      >
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "resourceManager.storage.cleanup.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "resourceManager.storage.cleanup.description" })}
          </DialogDescription>
        </DialogHeader>

        {step === "loading" ? (
          <div className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            {intl.formatMessage({ id: "resourceManager.storage.cleanup.previewing" })}
          </div>
        ) : null}

        {step === "error" ? (
          <div className="text-ui-sm text-destructive">
            {intl.formatMessage({ id: "resourceManager.storage.cleanup.failed" })}
          </div>
        ) : null}

        {preview && (step === "review" || step === "confirm") ? (
          <div className="max-h-96 space-y-1 overflow-y-auto">
            {preview.groups.map((group) => {
              const empty = group.bytes === 0 && group.fileCount === 0;
              const isExpanded = expanded === group.id;
              return (
                <div
                  key={group.id}
                  data-testid={testId(TID_RESOURCE_MANAGER_STORAGE_CLEANUP_GROUP, group.id)}
                  className="rounded-xl border border-card-border bg-card px-3 py-2"
                >
                  <div className="flex items-start gap-3">
                    <Checkbox
                      className="mt-0.5"
                      checked={selection.has(group.id)}
                      disabled={empty || step === "confirm"}
                      aria-label={intl.formatMessage({ id: storageCleanupGroupTitleId(group.id) })}
                      onCheckedChange={(checked) =>
                        setSelection((current) => {
                          const next = new Set(current);
                          if (checked === true) next.add(group.id);
                          else next.delete(group.id);
                          return next;
                        })
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground">
                          {intl.formatMessage({ id: storageCleanupGroupTitleId(group.id) })}
                        </span>
                        <span className="text-ui-sm tabular-nums text-foreground-subtle">
                          {empty
                            ? intl.formatMessage({ id: "resourceManager.storage.cleanup.nothingInGroup" })
                            : formatBytes(group.bytes)}
                        </span>
                      </div>
                      <div className="text-ui-sm text-foreground-subtle">
                        {intl.formatMessage({ id: storageCleanupGroupDescriptionId(group.id) })}
                      </div>
                      {!empty ? (
                        <button
                          type="button"
                          className="mt-1 flex items-center gap-1 text-ui-sm text-foreground-subtle hover:text-foreground"
                          aria-expanded={isExpanded}
                          onClick={() => setExpanded(isExpanded ? null : group.id)}
                        >
                          {isExpanded ? (
                            <ChevronDown className="size-3.5" aria-hidden="true" />
                          ) : (
                            <ChevronRight className="size-3.5" aria-hidden="true" />
                          )}
                          {intl.formatMessage(
                            { id: "resourceManager.storage.cleanup.showItems" },
                            { count: group.entries.length + group.moreEntryCount },
                          )}
                        </button>
                      ) : null}
                      {isExpanded ? (
                        <ul className="mt-1 space-y-0.5">
                          {group.entries.map((entry) => (
                            <li key={entry.absolutePath} className="flex items-center gap-2 text-ui-sm">
                              <span className="min-w-0 flex-1 truncate font-mono text-foreground-subtle" title={entry.absolutePath}>
                                {entry.absolutePath}
                              </span>
                              <span className="tabular-nums text-foreground-subtlest">
                                {formatBytes(entry.bytes)}
                              </span>
                            </li>
                          ))}
                          {group.moreEntryCount > 0 ? (
                            <li className="text-ui-sm text-foreground-subtlest">
                              {intl.formatMessage(
                                { id: "resourceManager.storage.moreEntries" },
                                { count: group.moreEntryCount },
                              )}
                            </li>
                          ) : null}
                        </ul>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
            <div className="px-1 pt-1 text-ui-sm text-foreground-subtlest">
              {intl.formatMessage({ id: "resourceManager.storage.cleanup.neverDeleted" })}
            </div>
          </div>
        ) : null}

        {step === "confirm" ? (
          <div className="text-ui-base text-foreground">
            {intl.formatMessage(
              { id: "resourceManager.storage.cleanup.confirmText" },
              { size: formatBytes(selectedBytes), count: runGroups.length },
            )}
          </div>
        ) : null}

        {(step === "running" || step === "done") && progress ? (
          <div className="space-y-2">
            <Progress value={storageCleanupPercent(progress)} />
            <div className="text-ui-sm text-foreground-subtle" role="status">
              {step === "running"
                ? intl.formatMessage(
                    { id: "resourceManager.storage.cleanup.progress" },
                    {
                      done: progress.processedCount,
                      total: progress.totalCount,
                      size: formatBytes(progress.freedBytes),
                    },
                  )
                : intl.formatMessage(
                    { id: `resourceManager.storage.cleanup.outcome.${outcome ?? "nothing"}` },
                    {
                      size: formatBytes(progress.freedBytes),
                      count: progress.failures.length,
                      skipped: progress.skippedCount,
                    },
                  )}
            </div>
          </div>
        ) : null}
        {step === "running" && !progress ? (
          <Loader2 className="size-4 animate-spin text-foreground-subtle" aria-hidden="true" />
        ) : null}

        <DialogFooter>
          {step === "review" ? (
            <>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {intl.formatMessage({ id: "common.cancel" })}
              </Button>
              <Button
                type="button"
                data-testid={TID_RESOURCE_MANAGER_STORAGE_CLEANUP_CONFIRM}
                disabled={runGroups.length === 0}
                onClick={() => setStep("confirm")}
              >
                {intl.formatMessage(
                  { id: "resourceManager.storage.cleanup.review" },
                  { size: formatBytes(selectedBytes) },
                )}
              </Button>
            </>
          ) : null}
          {step === "confirm" ? (
            <>
              <Button type="button" variant="outline" onClick={() => setStep("review")}>
                {intl.formatMessage({ id: "resourceManager.storage.detailBack" })}
              </Button>
              <Button
                type="button"
                variant="destructive"
                data-testid={TID_RESOURCE_MANAGER_STORAGE_CLEANUP_CONFIRM}
                onClick={() => void start()}
              >
                {intl.formatMessage({ id: "resourceManager.storage.cleanup.delete" })}
              </Button>
            </>
          ) : null}
          {step === "running" ? (
            <Button
              type="button"
              variant="outline"
              data-testid={TID_RESOURCE_MANAGER_STORAGE_CLEANUP_CANCEL}
              disabled={!progress}
              onClick={cancel}
            >
              {intl.formatMessage({ id: "common.cancel" })}
            </Button>
          ) : null}
          {step === "done" || step === "error" ? (
            <Button type="button" onClick={() => onOpenChange(false)}>
              {intl.formatMessage({ id: "resourceManager.storage.cleanup.close" })}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
