// Runner tasks of a local project (specs/cloud-runner-sessions.md, "Desktop: Runner tasks"): the
// standalone counterpart of cloud tasks. Submit a task to a runner environment the user owns, list it
// with its status, fetch it, show the runner's changes and apply them to this project's files. The
// window's Local Host does every step; this dialog only shows what it returns.
import { useState } from "react";
import { FileDiff, GitBranch, Info, LoaderIcon, Plus, RefreshCw, Wand2 } from "lucide-react";
import { RUNNER_TASKS_NOT_A_REPOSITORY_MESSAGE, type RunnerTaskSummary } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { RunnerTaskChanges } from "@/runner-tasks/RunnerTaskChanges.js";
import { RunnerTaskNewForm } from "@/runner-tasks/RunnerTaskNewForm.js";
import {
  RUNNER_TASK_MODE_LABELS,
  canFetchRunnerTask,
  formatRunnerTaskTime,
  hasFetchedRunnerTask,
  runnerTaskStatusLabel,
  runnerTaskStatusTone,
  type RunnerTaskTone,
} from "@/runner-tasks/runnerTaskLabels.js";
import { useRunnerTasks, type RunnerTasksService, type RunnerTasksState } from "@/runner-tasks/useRunnerTasks.js";

const TONE_VARIANT: Record<RunnerTaskTone, "default" | "secondary" | "destructive" | "outline"> = {
  running: "default",
  success: "secondary",
  error: "destructive",
  muted: "outline",
};

function projectName(workspacePath: string): string {
  return workspacePath.split("/").filter(Boolean).at(-1) ?? workspacePath;
}

function TaskRow({ task, selected, onSelect }: { task: RunnerTaskSummary; selected: boolean; onSelect: () => void }) {
  return (
    <li>
      <button
        type="button"
        className={cn(
          "flex w-full flex-col gap-0.5 rounded px-2 py-1.5 text-left hover:bg-surface-hover",
          selected && "bg-surface-hover",
        )}
        data-testid={`runner-task-row-${task.id}`}
        onClick={onSelect}
      >
        <span className="flex items-center gap-2">
          <span className="font-mono text-ui-sm">{task.id}</span>
          <Badge variant={TONE_VARIANT[runnerTaskStatusTone(task)]} data-testid={`runner-task-status-${task.id}`}>
            {runnerTaskStatusLabel(task)}
          </Badge>
        </span>
        <span className="text-ui-xs text-foreground-subtle">
          {task.environment} · {RUNNER_TASK_MODE_LABELS[task.mode]} · {formatRunnerTaskTime(task.startedAt)}
          {task.fetchedBranch ? ` · Fetched into ${task.fetchedBranch}` : ""}
          {task.appliedAt ? ` · Applied ${formatRunnerTaskTime(task.appliedAt)}` : ""}
        </span>
      </button>
    </li>
  );
}

function TaskPanel({ task, state, root }: { task: RunnerTaskSummary; state: RunnerTasksState; root: string }) {
  const [confirmApply, setConfirmApply] = useState(false);
  const busy = state.busy !== null;
  const panel = state.panel?.id === task.id ? state.panel : null;
  const diff = panel?.kind === "changes" ? panel.diff : panel?.kind === "fetched" ? panel.diff : null;
  const fileCount = diff?.files.length;
  const apply = async () => {
    setConfirmApply(false);
    const result = await state.apply(task.id);
    if (result) {
      toast(
        result.changed
          ? `Applied ${task.id}: ${result.files.length} ${result.files.length === 1 ? "file" : "files"} changed. Nothing was committed.`
          : "The runner made no changes.",
      );
    }
  };
  return (
    <div className="flex min-h-0 flex-col gap-3" data-testid="runner-task-panel">
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void state.details(task.id)} data-testid="runner-task-details">
          <Info className="size-4" /> Details
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy || !canFetchRunnerTask(task)}
          onClick={() => void state.fetchResult(task.id)}
          data-testid="runner-task-fetch"
        >
          {state.busy === `fetch:${task.id}` ? <LoaderIcon className="size-4 animate-spin" /> : <GitBranch className="size-4" />} Fetch result
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy || !hasFetchedRunnerTask(task)}
          onClick={() => void state.showChanges(task.id)}
          data-testid="runner-task-show-changes"
        >
          <FileDiff className="size-4" /> Show changes
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy || !hasFetchedRunnerTask(task)}
          onClick={() => {
            // The changes are shown with the question, so the count is the one being applied.
            void state.showChanges(task.id).then((changes) => setConfirmApply(changes !== null));
          }}
          data-testid="runner-task-apply"
        >
          <Wand2 className="size-4" /> Apply to my files…
        </Button>
      </div>
      {confirmApply ? (
        <div className="flex flex-col gap-2 rounded border border-border p-3" data-testid="runner-task-apply-confirm">
          <p className="text-ui-sm">
            Apply the runner's changes to {root}? {fileCount ?? 0} {fileCount === 1 ? "file changes" : "files change"} in your
            working tree. Nothing is committed and new files stay untracked.
          </p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmApply(false)}>
              Cancel
            </Button>
            <Button type="button" size="sm" onClick={() => void apply()} data-testid="runner-task-apply-confirmed">
              Apply
            </Button>
          </div>
        </div>
      ) : null}
      {panel?.kind === "details" ? (
        <div className="flex flex-col gap-2 text-ui-sm" data-testid="runner-task-detail">
          <p>
            {task.id} on {task.environment} ({task.runnerIdentity}): {runnerTaskStatusLabel(panel.view.task)}
          </p>
          {panel.view.remoteSessionId ? <p className="font-mono text-ui-xs">Runner session: {panel.view.remoteSessionId}</p> : null}
          {panel.view.lastMessage ? (
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded bg-surface-hover p-2 text-ui-sm">{panel.view.lastMessage}</pre>
          ) : null}
          {panel.view.stderrTail && panel.view.task.live?.state !== "running" ? (
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded bg-surface-hover p-2 font-mono text-ui-xs">{panel.view.stderrTail}</pre>
          ) : null}
        </div>
      ) : null}
      {panel?.kind === "fetched" ? (
        <p className="text-ui-sm" data-testid="runner-task-fetched">
          Fetched into the branch {panel.result.branch}. Your current branch and files are unchanged.
          {panel.result.leftOut.length > 0 ? ` Left out (may contain secrets): ${panel.result.leftOut.join(", ")}` : ""}
        </p>
      ) : null}
      {panel?.kind === "applied" ? (
        <p className="text-ui-sm" data-testid="runner-task-applied">
          {panel.result.changed
            ? `Applied to ${root}: ${panel.result.files.length} ${panel.result.files.length === 1 ? "file" : "files"} changed. Nothing was committed.`
            : "The runner made no changes."}
        </p>
      ) : null}
      {diff ? <RunnerTaskChanges diff={diff} /> : null}
    </div>
  );
}

export function RunnerTasksDialog({
  target,
  onClose,
  service: injected,
}: {
  target: ProjectAuthoringTarget;
  onClose: () => void;
  /** Tests pass the Host methods; the app uses the window's Local Host. */
  service?: RunnerTasksService | null;
}) {
  const base = useOptionalBaseWorkspaceServices();
  const service = injected !== undefined ? injected : (base?.environmentService ?? null);
  const state = useRunnerTasks(service, target.workspacePath);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [lastLeftOut, setLastLeftOut] = useState<string[]>([]);
  const tasks = state.list?.tasks ?? [];
  const selected = tasks.find((task) => task.id === selectedId) ?? null;
  const startForm = () => {
    setCreating(true);
    void state.loadEnvironments();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && state.busy === null && onClose()}>
      <DialogContent className="max-h-[85vh] max-w-3xl gap-4 overflow-hidden" data-testid="runner-tasks-dialog">
        <DialogHeader>
          <DialogTitle>Runner tasks · {projectName(target.workspacePath)}</DialogTitle>
          <DialogDescription>
            Run a task on a machine you own over your own SSH, follow it, then review and apply its changes here. Your files
            change only when you apply.
          </DialogDescription>
        </DialogHeader>
        {!service ? (
          <p className="text-ui-sm text-foreground-subtle">Runner tasks are managed by the Local Host of a desktop window.</p>
        ) : (
          <div className="flex min-h-0 flex-col gap-3 overflow-auto">
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" disabled={creating || state.busy !== null || state.list?.repositoryRoot === null} onClick={startForm} data-testid="runner-task-new">
                <Plus className="size-4" /> New runner task
              </Button>
              <Button type="button" size="sm" variant="ghost" disabled={state.loading} onClick={() => void state.refresh()} data-testid="runner-task-refresh">
                <RefreshCw className={cn("size-4", state.loading && "animate-spin")} /> Refresh
              </Button>
            </div>
            {state.error ? (
              <p className="whitespace-pre-wrap text-ui-sm text-destructive" data-testid="runner-task-error" role="alert">
                {state.error}
              </p>
            ) : null}
            {creating ? (
              <RunnerTaskNewForm
                environments={state.environments}
                busy={state.busy === "start"}
                onCancel={() => setCreating(false)}
                onStart={(request) => {
                  void state.start(request).then((started) => {
                    if (!started) return;
                    setCreating(false);
                    setSelectedId(started.task.id);
                    setLastLeftOut(started.leftOut);
                  });
                }}
              />
            ) : null}
            {lastLeftOut.length > 0 ? (
              <p className="text-ui-sm text-foreground-subtle" data-testid="runner-task-left-out">
                Left out (may contain secrets): {lastLeftOut.join(", ")}
              </p>
            ) : null}
            {state.list === null ? (
              state.loading ? (
                <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
                  <LoaderIcon className="size-4 animate-spin" /> Asking the runners…
                </p>
              ) : null
            ) : state.list.repositoryRoot === null ? (
              <p className="text-ui-sm text-foreground-subtle" data-testid="runner-task-not-repository">
                {RUNNER_TASKS_NOT_A_REPOSITORY_MESSAGE}
              </p>
            ) : tasks.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle" data-testid="runner-task-empty">
                No runner tasks for this project yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-0.5" aria-label="Runner tasks">
                {tasks.map((task) => (
                  <TaskRow key={task.id} task={task} selected={task.id === selectedId} onSelect={() => setSelectedId(task.id)} />
                ))}
              </ul>
            )}
            {selected && state.list?.repositoryRoot ? <TaskPanel key={selected.id} task={selected} state={state} root={state.list.repositoryRoot} /> : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
