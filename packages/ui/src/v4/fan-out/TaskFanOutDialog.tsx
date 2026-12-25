// Row 3141 (specs/task-fan-out-row3141.md): confirm one ordinary task per selected model.
// Nothing starts before the user presses the start button; a retry sends the same batch id.
import { useEffect, useMemo, useRef, useState } from "react";
import { resolveWorktreePreferences, type TaskFanOutRequest, type TaskFanOutResult } from "@orvlet/shared";
import { LoaderIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import type { FanOutDraftSnapshot } from "@/v4/fan-out/multiModelSelection.js";

function snapshotToRequest(snapshot: FanOutDraftSnapshot, baseRef: string): TaskFanOutRequest {
  return {
    batchId: snapshot.batchId,
    workspacePath: snapshot.workspacePath,
    ...(snapshot.workspaceIdentity ? { workspaceIdentity: snapshot.workspaceIdentity } : {}),
    ...(snapshot.remoteSessionId ? { remoteSessionId: snapshot.remoteSessionId } : {}),
    prompt: snapshot.prompt,
    ...(snapshot.title ? { title: snapshot.title } : {}),
    ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
    mode: snapshot.mode,
    ...(snapshot.agentProfile ? { agentProfile: snapshot.agentProfile } : {}),
    ...(snapshot.permissionProfile ? { permissionProfile: snapshot.permissionProfile } : {}),
    ...(snapshot.toolDenylist?.length ? { toolDenylist: snapshot.toolDenylist } : {}),
    ...(snapshot.attachments.length > 0 ? { attachments: snapshot.attachments } : {}),
    entries: snapshot.entries,
  };
}

function entryStateLabel(entry: TaskFanOutResult["entries"][number]): string {
  if (entry.status === "created") return "Started";
  if (entry.status === "failed") return entry.error ?? "Could not start";
  return "Waiting";
}

export function TaskFanOutDialog({
  open,
  snapshot,
  onOpenChange,
  onStarted,
  onRetainAttachments,
}: {
  open: boolean;
  snapshot: FanOutDraftSnapshot | null;
  onOpenChange: (open: boolean, retainBatch?: boolean) => void;
  /** Every entry was created; the composer may clear the frozen draft. */
  onStarted: (result: TaskFanOutResult) => void;
  onRetainAttachments?: () => Promise<void>;
}) {
  const route = useWorkspaceServicesResolution(snapshot?.workspacePath, snapshot?.remoteSessionId, snapshot?.workspaceIdentity);
  const { gitService, taskFanOutService: service } = route.services;
  const { settings } = useSettings();
  // The Host that owns the project, including a remote Host (never the window's base Host).

  const frozenRequestRef = useRef<TaskFanOutRequest | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [baseRef, setBaseRef] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [isGit, setIsGit] = useState(false);
  const [projectReady, setProjectReady] = useState(false);
  const [pending, setPending] = useState(false);
  const startPendingRef = useRef(false);
  const [result, setResult] = useState<TaskFanOutResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    frozenRequestRef.current = null;
    setAttempted(false);
    setResult(null);
    setError(null);
    setPending(false);
    startPendingRef.current = false;
    setBaseRef("");
    setBranches([]);
    setIsGit(false);
    setProjectReady(false);
  }, [snapshot]);

  useEffect(() => {
    setProjectReady(false);
    if (!snapshot || !route.rpcReady) return;
    let cancelled = false;
    const preferences = resolveWorktreePreferences(settings?.gitWorkflow);
    void Promise.allSettled([
      gitService.getLocalBranches({
        workspacePath: snapshot.workspacePath,
        ...(snapshot.workspaceIdentity ? { workspaceIdentity: snapshot.workspaceIdentity } : {}),
      }),
      gitService.refresh({
        workspacePath: snapshot.workspacePath,
        ...(snapshot.workspaceIdentity ? { workspaceIdentity: snapshot.workspaceIdentity } : {}),
      }),
    ])
      .then(([localResult, refreshResult]) => {
        if (refreshResult.status === "rejected") throw refreshResult.reason;
        const refreshed = refreshResult.value;
        if (refreshed.summary.isRepository && localResult.status === "rejected") throw localResult.reason;
        const local = localResult.status === "fulfilled" ? localResult.value : { branches: [] };
        if (cancelled) return;
        const repository = refreshed.summary.isRepository;
        setIsGit(repository);
        setProjectReady(true);
        setBranches(local.branches.map((branch) => branch.name));
        if (!frozenRequestRef.current && repository && preferences.baseRef === "head" && refreshed.summary.branchName) {
          setBaseRef(refreshed.summary.branchName);
        }
      })
      .catch((nextError) => {
        if (!cancelled) setError(getErrorMessage(nextError));
      });
    return () => {
      cancelled = true;
    };
  }, [gitService, route.rpcReady, snapshot]);

  const failures = result?.entries.filter((entry) => entry.status === "failed").length ?? 0;
  const canStart = Boolean(service && snapshot && snapshot.entries.length >= 2 && !pending && route.rpcReady && projectReady);
  const startLabel = useMemo(() => {
    const count = snapshot?.entries.length ?? 0;
    return failures > 0 ? `Retry ${failures} failed` : `Start ${count} tasks`;
  }, [failures, snapshot?.entries.length]);

  const start = async () => {
    if (!service || !snapshot || !canStart || startPendingRef.current) return;
    startPendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      frozenRequestRef.current ??= snapshotToRequest(snapshot, baseRef);
      setAttempted(true);
      await onRetainAttachments?.();
      const next = await service.startFanOut(frozenRequestRef.current);
      setResult(next);
      if (next.status === "started") {
        onStarted(next);
        onOpenChange(false);
      }
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      startPendingRef.current = false;
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next, attempted)}>
      <DialogContent className="max-w-lg gap-4" data-testid="task-fan-out-dialog">
        <DialogHeader>
          <DialogTitle>Start one task per model</DialogTitle>
          <DialogDescription>
            Each model gets its own task with the same prompt and attachments. In a Git project each
            task also gets its own managed worktree; this composer stays open.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-2" data-testid="task-fan-out-models">
          {(snapshot?.entries ?? []).map((entry) => {
            const state = result?.entries.find((candidate) => candidate.entryId === entry.entryId);
            return (
              <div key={entry.entryId} className="flex min-w-0 items-start justify-between gap-3 text-ui-sm">
                <span className="min-w-0 truncate font-mono">
                  {entry.modelSelection.providerId}/{entry.modelSelection.modelId}
                </span>
                <span
                  className={state?.status === "failed" ? "shrink-0 text-destructive" : "shrink-0 text-foreground-subtle"}
                  data-fan-out-entry-status={state?.status ?? "pending"}
                >
                  {state ? entryStateLabel(state) : "Waiting"}
                </span>
              </div>
            );
          })}
          {snapshot?.unavailable.map((model) => (
            <div key={model.value} className="text-ui-sm text-warning" data-fan-out-unavailable="true">
              {model.value}: {model.reason}
            </div>
          ))}
        </div>

        {isGit ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="task-fan-out-base">Starting branch</Label>
            <Input
              id="task-fan-out-base"
              disabled={attempted || pending}
              value={baseRef}
              list="task-fan-out-base-branches"
              placeholder="The configured default branch"
              onChange={(event) => setBaseRef(event.target.value)}
              data-testid="task-fan-out-base-branch"
            />
            <datalist id="task-fan-out-base-branches">
              {branches.map((branch) => (
                <option key={branch} value={branch} />
              ))}
            </datalist>
            <p className="text-ui-sm text-foreground-subtle">
              Each worktree starts from this branch. Leave it empty to use the Host's configured default.
            </p>
          </div>
        ) : null}

        {snapshot && snapshot.attachments.length > 0 ? (
          <p className="text-ui-sm text-foreground-subtle">
            {snapshot.attachments.length} attachment
            {snapshot.attachments.length === 1 ? "" : "s"} will be sent to every task.
          </p>
        ) : null}
        {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
        {result && result.status !== "started" ? (
          <p className="text-ui-sm text-warning" data-testid="task-fan-out-partial">
            {failures} task{failures === 1 ? "" : "s"} could not start. Retry only starts the failed
            ones again; the tasks already created are kept.
          </p>
        ) : null}

        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={() => onOpenChange(false, attempted)}>
            Cancel
          </Button>
          <Button type="button" disabled={!canStart} onClick={() => void start()} data-testid="task-fan-out-start">
            {pending ? <LoaderIcon className="mr-1 size-4 animate-spin" /> : null}
            {pending ? "Starting…" : startLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
