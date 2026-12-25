// Shadow checks in the Tasks section (specs/workspace-tasks.md, "Shadow checks"): the chosen tasks
// run against the uncommitted changes in a hidden worktree, by hand or after changes; failures can
// be sent to the task the side pane belongs to. The Local Host owns the runs.
import { useState } from "react";
import { CheckCircle2Icon, CircleDashedIcon, CircleSlashIcon, LoaderIcon, PlayIcon, SendIcon, SquareIcon, XCircleIcon } from "lucide-react";
import type { IWorkspaceTaskService } from "@orvlet/services";
import type { DebugWorkspace, ShadowRunSnapshot, WorkspaceTasksSnapshot } from "@orvlet/shared/debug-workbench";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { formatDuration } from "./runDebugFormat.js";

type CheckState = ShadowRunSnapshot["checks"][number]["state"];

function CheckIcon({ state }: { state: CheckState }) {
  const common = "size-3.5 shrink-0";
  if (state === "passed") return <CheckCircle2Icon className={cn(common, "text-success")} aria-label="Passed" />;
  if (state === "failed" || state === "timedOut") return <XCircleIcon className={cn(common, "text-destructive")} aria-label={state === "failed" ? "Failed" : "Timed out"} />;
  if (state === "running") return <LoaderIcon className={cn(common, "animate-spin text-foreground-subtle")} aria-label="Running" />;
  if (state === "pending") return <CircleDashedIcon className={cn(common, "text-foreground-subtle")} aria-label="Waiting" />;
  return <CircleSlashIcon className={cn(common, "text-foreground-subtlest")} aria-label="Cancelled" />;
}

/** The steer message for the agent: failed checks with the end of their output. */
export function formatShadowFailures(run: ShadowRunSnapshot): string {
  const failed = run.checks.filter((check) => check.state === "failed" || check.state === "timedOut");
  const parts = failed.map((check) => {
    const tail = check.output.trimEnd().split("\n").slice(-40).join("\n");
    const status = check.state === "timedOut" ? "timed out" : `exit code ${check.exitCode ?? "unknown"}`;
    return `\`${check.label}\` failed (${status}):\n\`\`\`\n${tail}\n\`\`\``;
  });
  return [
    `Shadow check of the uncommitted changes${run.head ? ` on ${run.head.slice(0, 8)}` : ""} found problems. Please fix them.`,
    ...(run.notCopied ? [run.notCopied] : []),
    ...parts,
  ].join("\n\n");
}

export function ShadowChecks({
  service,
  workspace,
  snapshot,
  canRun,
  onSendToAgent,
}: {
  service: IWorkspaceTaskService;
  workspace: DebugWorkspace;
  snapshot: WorkspaceTasksSnapshot;
  canRun: boolean;
  /** Sends text to the side pane's task; absent without a task. */
  onSendToAgent?: (text: string) => Promise<boolean>;
}) {
  const [message, setMessage] = useState<string | null>(null);
  const [openCheck, setOpenCheck] = useState<number | null>(null);
  const { checks, auto, run } = snapshot.shadow;
  const running = run?.state === "running" || run?.state === "preparing";
  const labelOf = (taskId: string) => snapshot.tasks.find((task) => task.id === taskId)?.command ?? taskId;

  const act = (action: () => Promise<unknown>) => {
    setMessage(null);
    action().catch((error: unknown) => setMessage(getErrorMessage(error)));
  };
  const save = (next: string[], nextAuto: boolean) => act(() => service.setShadowChecks({ workspace, checks: next, auto: nextAuto }));

  return (
    <div className="border-t border-border px-3 py-2" data-testid="shadow-checks">
      <h3 className="text-ui-sm font-medium text-foreground-subtle">Shadow checks</h3>
      <p className="mt-0.5 text-ui-xs text-foreground-subtle">
        Run checks on the uncommitted changes in a hidden copy of the project; your folder, dev servers and build outputs are not touched.
      </p>
      <ul className="mt-1 space-y-0.5" aria-label="Checks to run">
        {snapshot.tasks.map((task) => (
          <li key={task.id} className="flex min-w-0 items-center gap-2 text-ui-sm">
            <Checkbox
              checked={checks.includes(task.id)}
              aria-label={`Use ${task.command} as a shadow check`}
              disabled={!checks.includes(task.id) && checks.length >= 6}
              onCheckedChange={(value) => save(value === true ? [...checks, task.id] : checks.filter((entry) => entry !== task.id), auto)}
            />
            <span className="min-w-0 truncate font-mono text-foreground">{task.command}</span>
          </li>
        ))}
      </ul>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-ui-sm text-foreground">
          <Checkbox checked={auto} disabled={!canRun || checks.length === 0} onCheckedChange={(value) => save(checks, value === true)} aria-label="Check after changes" />
          Check after changes
        </label>
        <Button type="button" size="xs" disabled={!canRun || running || checks.length === 0} onClick={() => act(() => service.runShadowCheck({ workspace }))} data-testid="shadow-check-now">
          <PlayIcon />
          Check now
        </Button>
        {running && run ? (
          <Button type="button" size="xs" variant="outline" onClick={() => act(() => service.cancelShadowCheck({ workspace, runId: run.id }))}>
            <SquareIcon />
            Cancel
          </Button>
        ) : null}
      </div>
      {message ? (
        <p className="mt-1 text-ui-sm text-destructive" role="alert">
          {message}
        </p>
      ) : null}
      {run ? (
        <div className="mt-2" data-testid="shadow-run" data-state={run.state}>
          <p className={cn("text-ui-sm", run.state === "failed" || run.state === "error" ? "text-destructive" : "text-foreground")}>
            {run.state === "preparing"
              ? "Preparing the shadow copy…"
              : run.state === "running"
                ? "Checking…"
                : run.state === "passed"
                  ? "All checks passed"
                  : run.state === "cancelled"
                    ? "Cancelled"
                    : (run.message ?? "The check could not run")}
            {run.changedFiles !== undefined ? ` · ${run.changedFiles} changed file${run.changedFiles === 1 ? "" : "s"}` : ""}
            {run.trigger === "changes" ? " · after changes" : ""}
            {run.endedAt ? ` · ${formatDuration(run.endedAt - run.startedAt)}` : ""}
          </p>
          {run.notCopied ? (
            <p className="mt-0.5 text-ui-xs text-foreground-subtle" data-testid="shadow-not-copied">
              {run.notCopied}
            </p>
          ) : null}
          <ol className="mt-1 space-y-0.5">
            {run.checks.map((check, index) => (
              <li key={`${check.taskId}:${index}`}>
                <button
                  type="button"
                  className="flex w-full min-w-0 items-center gap-2 text-left text-ui-sm hover:bg-surface"
                  onClick={() => setOpenCheck((current) => (current === index ? null : index))}
                >
                  <CheckIcon state={check.state} />
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground">{labelOf(check.taskId)}</span>
                  {check.durationMs !== undefined ? <span className="shrink-0 font-mono text-foreground-subtlest">{formatDuration(check.durationMs)}</span> : null}
                </button>
                {openCheck === index ? (
                  <pre className="mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-2 font-mono text-ui-sm text-foreground">
                    {check.output || "(no output)"}
                  </pre>
                ) : null}
              </li>
            ))}
          </ol>
          {run.state === "failed" ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="mt-1"
              disabled={!onSendToAgent}
              title={onSendToAgent ? "Send the failed checks to the agent" : "Open a task in this workspace to ask the agent."}
              onClick={() =>
                act(async () => {
                  const sent = await onSendToAgent!(formatShadowFailures(run));
                  setMessage(sent ? null : "The task did not accept the message.");
                })
              }
              data-testid="shadow-send"
            >
              <SendIcon />
              Send to the agent
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
