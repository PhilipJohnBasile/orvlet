// The Tasks section of the Run and Debug pane (specs/workspace-tasks.md): discovered tasks run in
// terminal tabs below the pane, and pipelines that chain tasks with per-stage progress. The Local
// Host owns tasks, pipelines and runs; this view renders its snapshots and sends commands.
import { useEffect, useState } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  CircleSlashIcon,
  LoaderIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareIcon,
  SquareTerminalIcon,
  Trash2Icon,
  XCircleIcon,
  XIcon,
} from "lucide-react";
import type { IWorkspaceTaskService } from "@orvlet/services";
import type { DebugWorkspace, PipelineStageState, WorkspaceTasksSnapshot } from "@orvlet/shared/debug-workbench";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { formatDuration } from "./runDebugFormat.js";
import { ShadowChecks } from "./ShadowChecks.js";

interface TasksSectionProps {
  service: IWorkspaceTaskService;
  workspace: DebugWorkspace;
  snapshot: WorkspaceTasksSnapshot | null;
  canRun: boolean;
  onOpenTerminal?(launch: { launchId: string; title: string }): void;
  onSendToAgent?: (text: string) => Promise<boolean>;
}

const STAGE_LABEL: Record<PipelineStageState, string> = {
  pending: "Waiting",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  skipped: "Skipped",
  cancelled: "Cancelled",
};

function StageIcon({ state }: { state: PipelineStageState }) {
  const common = "size-3.5 shrink-0";
  const icon =
    state === "passed" ? (
      <CheckCircle2Icon className={cn(common, "text-success")} />
    ) : state === "failed" ? (
      <XCircleIcon className={cn(common, "text-destructive")} />
    ) : state === "running" ? (
      <LoaderIcon className={cn(common, "animate-spin text-foreground-subtle")} />
    ) : state === "pending" ? (
      <CircleDashedIcon className={cn(common, "text-foreground-subtle")} />
    ) : (
      <CircleSlashIcon className={cn(common, "text-foreground-subtlest")} />
    );
  return (
    <span role="img" aria-label={STAGE_LABEL[state]} title={STAGE_LABEL[state]} className="inline-flex" data-state={state}>
      {icon}
    </span>
  );
}

export function TasksSection({ service, workspace, snapshot, canRun, onOpenTerminal, onSendToAgent }: TasksSectionProps) {
  const [message, setMessage] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftStages, setDraftStages] = useState<string[]>([]);
  const [openStage, setOpenStage] = useState<number | null>(null);
  const discovery = snapshot?.discovery;
  const run = snapshot?.run ?? null;
  const running = run?.state === "running";
  const tasks = snapshot?.tasks ?? [];
  const labelOf = (taskId: string) => tasks.find((task) => task.id === taskId)?.command ?? taskId;

  useEffect(() => {
    if (discovery !== "idle") return;
    service.discover({ workspace }).catch((error: unknown) => setMessage(getErrorMessage(error)));
  }, [discovery, service, workspace]);

  const act = (action: () => Promise<unknown>) => {
    setMessage(null);
    action().catch((error: unknown) => setMessage(getErrorMessage(error)));
  };

  const moveStage = (index: number, delta: number) =>
    setDraftStages((current) => {
      const next = [...current];
      const target = index + delta;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto" data-testid="run-debug-tasks">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <p className="min-w-0 flex-1 text-ui-sm text-foreground-subtle">
          {discovery === "scanning" ? "Looking for tasks…" : `${tasks.length} task${tasks.length === 1 ? "" : "s"} from package.json, Makefile and Cargo.toml`}
        </p>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Find tasks again" title="Find tasks again" onClick={() => act(() => service.discover({ workspace }))}>
          <RefreshCwIcon className={cn(discovery === "scanning" && "animate-spin")} />
        </Button>
      </div>
      {snapshot?.message ? <p className="px-3 py-2 text-ui-sm text-foreground-subtle">{snapshot.message}</p> : null}
      {message ? (
        <p className="px-3 py-2 text-ui-sm text-destructive" role="alert" data-testid="tasks-message">
          {message}
        </p>
      ) : null}

      <ul aria-label="Tasks" className="py-1" data-testid="tasks-list">
        {tasks.map((task) => (
          <li key={task.id} className="group flex min-w-0 items-center gap-2 px-3 py-0.5 text-ui-sm hover:bg-surface" data-testid="tasks-item">
            <span className="w-10 shrink-0 text-ui-sm capitalize text-foreground-subtlest">{task.source}</span>
            <span className="min-w-0 truncate font-mono text-foreground" title={task.detail ?? task.command}>
              {task.name}
            </span>
            <span className="ml-auto flex shrink-0 items-center opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={`Run ${task.command} in a terminal`}
                title="Run in a terminal"
                disabled={!canRun || !onOpenTerminal}
                onClick={() =>
                  act(async () => {
                    const launch = await service.prepareTerminal({ workspace, taskId: task.id });
                    onOpenTerminal?.(launch);
                  })
                }
              >
                <SquareTerminalIcon />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={`Add ${task.command} to the pipeline`}
                title="Add to the new pipeline"
                disabled={draftStages.length >= 20}
                onClick={() => setDraftStages((current) => [...current, task.id])}
              >
                <PlusIcon />
              </Button>
            </span>
          </li>
        ))}
      </ul>

      <div className="border-t border-border px-3 py-2">
        <h3 className="text-ui-sm font-medium text-foreground-subtle">Pipelines</h3>
        <ul className="mt-1 space-y-0.5" aria-label="Pipelines" data-testid="pipelines-list">
          {(snapshot?.pipelines ?? []).map((pipeline) => (
            <li key={pipeline.id} className="group flex min-w-0 items-center gap-2 text-ui-sm" data-testid="pipelines-item">
              <span className="min-w-0 truncate text-foreground" title={pipeline.stages.map(labelOf).join(" → ")}>
                {pipeline.name}
              </span>
              <span className="min-w-0 truncate text-foreground-subtlest">{pipeline.stages.length} stages</span>
              <span className="ml-auto flex shrink-0 items-center">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Run pipeline ${pipeline.name}`}
                  title="Run"
                  disabled={!canRun || running}
                  onClick={() => act(() => service.runPipeline({ workspace, id: pipeline.id }))}
                >
                  <PlayIcon />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Delete pipeline ${pipeline.name}`}
                  title="Delete"
                  className="opacity-0 group-hover:opacity-100"
                  onClick={() => act(() => service.deletePipeline({ workspace, id: pipeline.id }))}
                >
                  <Trash2Icon />
                </Button>
              </span>
            </li>
          ))}
        </ul>

        <form
          className="mt-2 space-y-1 rounded-md border border-border p-2"
          aria-label="New pipeline"
          onSubmit={(event) => {
            event.preventDefault();
            const name = draftName.trim();
            if (!name || draftStages.length === 0) {
              setMessage("Name the pipeline and add at least one task with +.");
              return;
            }
            act(async () => {
              await service.savePipeline({ workspace, name, stages: draftStages });
              setDraftName("");
              setDraftStages([]);
            });
          }}
        >
          <Input size="xs" placeholder="New pipeline name" aria-label="New pipeline name" value={draftName} onChange={(event) => setDraftName(event.target.value)} data-testid="pipeline-name" />
          {draftStages.length === 0 ? (
            <p className="text-ui-xs text-foreground-subtle">Add tasks with + in the list above; they run in this order.</p>
          ) : (
            <ol className="space-y-0.5" data-testid="pipeline-draft">
              {draftStages.map((taskId, index) => (
                <li key={`${taskId}:${index}`} className="flex min-w-0 items-center gap-1 text-ui-sm">
                  <span className="w-4 shrink-0 text-foreground-subtlest">{index + 1}.</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground">{labelOf(taskId)}</span>
                  <Button type="button" size="icon-xs" variant="ghost" aria-label="Move up" disabled={index === 0} onClick={() => moveStage(index, -1)}>
                    <ArrowUpIcon />
                  </Button>
                  <Button type="button" size="icon-xs" variant="ghost" aria-label="Move down" disabled={index === draftStages.length - 1} onClick={() => moveStage(index, 1)}>
                    <ArrowDownIcon />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Remove stage"
                    onClick={() => setDraftStages((current) => current.filter((_entry, position) => position !== index))}
                  >
                    <XIcon />
                  </Button>
                </li>
              ))}
            </ol>
          )}
          <Button type="submit" size="xs" variant="outline" data-testid="pipeline-save">
            Save pipeline
          </Button>
        </form>
      </div>

      {snapshot && snapshot.tasks.length > 0 ? (
        <ShadowChecks service={service} workspace={workspace} snapshot={snapshot} canRun={canRun} {...(onSendToAgent ? { onSendToAgent } : {})} />
      ) : null}

      {run ? (
        <div className="border-t border-border px-3 py-2" data-testid="pipeline-run">
          <div className="flex items-center gap-2">
            <p className={cn("min-w-0 flex-1 truncate text-ui-sm", run.state === "failed" ? "text-destructive" : "text-foreground")}>
              {run.name}:{" "}
              {run.state === "running"
                ? `stage ${run.stages.findIndex((stage) => stage.state === "running") + 1} of ${run.stages.length}`
                : run.state === "passed"
                  ? "all stages passed"
                  : run.state === "cancelled"
                    ? "cancelled"
                    : (run.message ?? "failed")}
              {run.endedAt ? ` · ${formatDuration(run.endedAt - run.startedAt)}` : ""}
            </p>
            {running ? (
              <Button type="button" size="xs" variant="outline" onClick={() => act(() => service.cancelPipeline({ workspace, runId: run.id }))} data-testid="pipeline-cancel">
                <SquareIcon />
                Cancel
              </Button>
            ) : null}
          </div>
          <ol className="mt-1 space-y-0.5">
            {run.stages.map((stage, index) => (
              <li key={`${stage.taskId}:${index}`}>
                <button
                  type="button"
                  className="flex w-full min-w-0 items-center gap-2 text-left text-ui-sm hover:bg-surface"
                  onClick={() => setOpenStage((current) => (current === index ? null : index))}
                  data-testid="pipeline-stage"
                  data-state={stage.state}
                >
                  <StageIcon state={stage.state} />
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground">{stage.label}</span>
                  {stage.exitCode !== undefined && stage.exitCode !== 0 ? <span className="shrink-0 text-destructive">exit {stage.exitCode}</span> : null}
                  {stage.durationMs !== undefined ? <span className="shrink-0 font-mono text-foreground-subtlest">{formatDuration(stage.durationMs)}</span> : null}
                </button>
                {openStage === index || (stage.state === "failed" && openStage === null) ? (
                  <pre className="mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-2 font-mono text-ui-sm text-foreground">
                    {stage.output || "(no output)"}
                  </pre>
                ) : null}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  );
}
