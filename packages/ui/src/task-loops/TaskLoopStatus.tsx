// Task header chip and details panel of a task loop (specs/task-loops.md "Interface"). A projection
// of the Local Host's snapshots; Stop and Run check are commands to the Host.
import { useState } from "react";
import { CheckCircle2, CircleAlert, Loader2, Repeat, X } from "lucide-react";
import { formatTaskLoopDuration, type RalphStageResult, type TaskLoopSnapshot } from "@orvlet/shared";
import type { ITaskLoopService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { describeTaskLoopChip, describeTaskLoopFinal, isGoodTaskLoopEnd, isTaskLoopActive, useTaskLoopPanelStore } from "./taskLoopModel.js";

function reportFailure(action: string) {
  return (error: unknown) =>
    toast(`Could not ${action}: ${error instanceof Error ? error.message.replace(/^Error:\s*/u, "") : String(error)}`, { variant: "warning" });
}

export function stopTaskLoop(service: ITaskLoopService, loopId: string): void {
  void service.stopLoop({ loopId }).catch(reportFailure("stop the loop"));
}

/** Whether the header shows a chip for this loop (active, or finished and not closed). */
export function useTaskLoopChipVisible(loop: TaskLoopSnapshot | null): boolean {
  const hidden = useTaskLoopPanelStore((state) => (loop ? state.hiddenLoopIds.has(loop.loopId) : true));
  return Boolean(loop) && !hidden;
}

export function TaskLoopChip({ service, loop }: { service: ITaskLoopService; loop: TaskLoopSnapshot }) {
  const toggle = useTaskLoopPanelStore((state) => state.toggle);
  const hide = useTaskLoopPanelStore((state) => state.hide);
  const open = useTaskLoopPanelStore((state) => state.openLoopId === loop.loopId);
  const active = isTaskLoopActive(loop.status);
  const Icon = active ? (loop.status === "running" || loop.status === "checking" ? Loader2 : Repeat) : isGoodTaskLoopEnd(loop) ? CheckCircle2 : CircleAlert;
  return (
    <span
      data-testid="task-loop-chip"
      data-status={loop.status}
      className="pointer-events-auto flex h-7 max-w-[26rem] shrink items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-popover)] pl-2 pr-1 text-ui-base text-[var(--color-foreground-subtle)] shadow-md"
    >
      <button
        type="button"
        className="flex min-w-0 items-center gap-1 text-left"
        aria-expanded={open}
        title="Show loop details"
        onClick={() => toggle(loop.loopId)}
      >
        <Icon
          className={`size-4 shrink-0 ${loop.status === "running" || loop.status === "checking" ? "animate-spin" : ""} ${!active && isGoodTaskLoopEnd(loop) ? "text-success" : ""}`}
          aria-hidden
        />
        <span className="truncate">{describeTaskLoopChip(loop)}</span>
      </button>
      {active ? (
        <Button type="button" variant="outline" size="xs" data-testid="task-loop-stop" title={loop.repair ? "Stop new repair work. A request already sent to the task may finish." : undefined} onClick={() => stopTaskLoop(service, loop.loopId)}>
          Stop
        </Button>
      ) : (
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Close" title="Close" onClick={() => hide(loop.loopId)}>
          <X />
        </Button>
      )}
    </span>
  );
}

/** "test failed (exit 1)", "lint passed", "smoke not run" (specs/task-loops.md, "Named verification stages"). */
export function describeRalphStage(stage: RalphStageResult): string {
  if (stage.status === "not-run") return `${stage.name} not run`;
  if (stage.status === "timed-out") return `${stage.name} timed out`;
  if (stage.status === "passed") return `${stage.name} passed`;
  return `${stage.name} failed (exit ${stage.exitCode ?? "none"})`;
}

function IterationRow({ entry }: { entry: TaskLoopSnapshot["history"][number] }) {
  const [showOutput, setShowOutput] = useState(false);
  const duration = entry.endedAt ? formatTaskLoopDuration(entry.endedAt - entry.startedAt) : "running";
  const check = entry.check;
  return (
    <li className="py-1" data-testid="task-loop-iteration">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-foreground">#{entry.n}</span>
        <span>{new Date(entry.startedAt).toLocaleTimeString()}</span>
        <span>{duration}</span>
        <span>{entry.outcome ?? "running"}</span>
        {entry.nextDelayMs !== undefined ? <span>next in {formatTaskLoopDuration(entry.nextDelayMs)}</span> : null}
        {check ? (
          <span className={check.exitCode === 0 && !check.timedOut ? "text-success" : "text-warning"}>
            check {check.timedOut ? "timed out" : `exit ${check.exitCode ?? "none"}`}
          </span>
        ) : null}
        {check ? (
          <Button type="button" variant="ghost" size="xs" onClick={() => setShowOutput(!showOutput)}>
            {showOutput ? "Hide output" : "Show output"}
          </Button>
        ) : null}
      </div>
      {check?.stages ? (
        <div className="flex flex-wrap gap-2" data-testid="task-loop-stages">
          {check.stages.map((stage) => (
            <span key={stage.name} className={stage.status === "passed" ? "text-success" : stage.status === "not-run" ? "" : "text-warning"}>
              {describeRalphStage(stage)}
            </span>
          ))}
        </div>
      ) : null}
      {entry.error ? <div className="text-warning">{entry.error}</div> : null}
      {showOutput && check ? (
        <pre className="mt-1 max-h-48 overflow-auto rounded-md border border-border bg-card px-2 py-1.5 font-mono text-ui-xs whitespace-pre-wrap text-foreground">
          {check.outputTail || "(no output)"}
        </pre>
      ) : null}
    </li>
  );
}

/** Details above the composer: prompt, check, budget and the iteration history. */
export function TaskLoopPanel({ service, loop }: { service: ITaskLoopService; loop: TaskLoopSnapshot }) {
  const open = useTaskLoopPanelStore((state) => state.openLoopId === loop.loopId);
  const hidden = useTaskLoopPanelStore((state) => state.hiddenLoopIds.has(loop.loopId));
  const needsApproval = loop.status === "check-approval";
  if (hidden || (!open && !needsApproval)) return null;
  const spent = loop.spent;
  return (
    <div className="mx-auto mb-2 w-full max-w-3xl rounded-lg border border-border bg-card px-3 py-2 text-ui-sm text-foreground-subtle" data-testid="task-loop-panel">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 text-foreground">{isTaskLoopActive(loop.status) ? describeTaskLoopChip(loop) : describeTaskLoopFinal(loop)}</span>
        {needsApproval ? (
          <Button
            type="button"
            size="sm"
            data-testid="task-loop-run-check"
            onClick={() => void service.approveCheck({ loopId: loop.loopId }).catch(reportFailure("run the check"))}
          >
            Run check
          </Button>
        ) : null}
        {isTaskLoopActive(loop.status) ? (
          <Button type="button" variant="outline" size="sm" title={loop.repair ? "Stop new repair work. A request already sent to the task may finish." : undefined} onClick={() => stopTaskLoop(service, loop.loopId)}>
            Stop
          </Button>
        ) : null}
      </div>
      {loop.repair ? <div className="mt-1" data-testid="repair-stop-help">Stop new repair work. A request already sent to the task may finish.</div> : null}
      <div className="mt-1 line-clamp-2 whitespace-pre-wrap">Prompt: {loop.prompt}</div>
      {loop.check ? (
        <div className="mt-1">
          Check: <span className="font-mono text-foreground">{loop.check.command}</span>
          {loop.check.sandbox ? ` · ${loop.check.sandbox}` : ""}
          {needsApproval ? " · a project rule asks before this command runs" : ""}
        </div>
      ) : null}
      {loop.initialCheck ? (
        <details className="mt-1" data-testid="repair-initial-check">
          <summary>Initial check · {loop.initialCheck.timedOut ? "timed out" : `exit ${loop.initialCheck.exitCode ?? "none"}`} · before any agent turn</summary>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-ui-xs">{loop.initialCheck.outputTail || "(no output)"}</pre>
        </details>
      ) : null}
      {loop.receiptError ? <div role="alert" className="mt-1 text-warning">{loop.receiptError}</div> : null}
      {loop.budget ? (
        <div className="mt-1">
          Budget: {loop.budget.tokens !== undefined ? `${loop.budget.tokens} tokens` : ""}
          {loop.budget.tokens !== undefined && loop.budget.costUsd !== undefined ? ", " : ""}
          {loop.budget.costUsd !== undefined ? `$${loop.budget.costUsd}` : ""}
          {spent ? ` · spent ${spent.tokens} tokens${spent.costUsd === null ? " (cost not priced)" : `, $${spent.costUsd.toFixed(4)}`}` : ""}
        </div>
      ) : null}
      {loop.history.length ? (
        <ol className="mt-1 divide-y divide-border" aria-label="Iterations">
          {loop.history.map((entry) => (
            <IterationRow key={entry.n} entry={entry} />
          ))}
        </ol>
      ) : null}
    </div>
  );
}
