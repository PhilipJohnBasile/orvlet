// The /ralph start dialog (specs/task-loops.md "Ralph check"): shows the exact check command, how
// it is approved and where it runs; Start loop approves this command for this loop only.
import { useEffect, useState } from "react";
import { formatTaskLoopDuration, type RalphCheckPreflight, type TaskLoopCommand, type RepairHistoryResult } from "@orvlet/shared";
import type { ITaskLoopService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";

export interface RalphStartRequest {
  service: ITaskLoopService;
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  command: Extract<TaskLoopCommand, { kind: "ralph" }>;
}

const APPROVAL_TEXT: Record<Extract<RalphCheckPreflight, { ok: true }>["approval"], string> = {
  "rule-allow": "A project rule allows this command.",
  "full-access": "The task is in Full access.",
  "this-dialog": "The task's mode asks before shell commands. Starting the loop approves this exact command for this loop only; it is not saved as a rule.",
  "every-run": "A project rule asks before this command. The loop pauses before every check until you press Run check.",
};

export function RalphStartDialog({
  request,
  onClose,
  onStarted,
}: {
  request: RalphStartRequest;
  onClose: () => void;
  onStarted: (message: string) => void;
}) {
  const [preflight, setPreflight] = useState<RalphCheckPreflight | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const { service, command } = request;
  const repair = command.repair === true;
  const [history, setHistory] = useState<RepairHistoryResult | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  useEffect(() => {
    setHistory(null);
    setHistoryError(null);
    if (!repair) return;
    let cancelled = false;
    if (!service.readRepairHistory) { setHistoryError("Repair history is unavailable in this Host."); return; }
    void service.readRepairHistory({ taskId: request.taskId, workspacePath: request.workspacePath,
      ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}) })
      .then((value) => { if (!cancelled) setHistory(value); })
      .catch((value: unknown) => { if (!cancelled) setHistoryError(errorText(value)); });
    return () => { cancelled = true; };
  }, [repair, request.taskId, request.workspaceIdentity, request.workspacePath, service]);

  useEffect(() => {
    let cancelled = false;
    void service
      .describeCheck({
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        command: command.check.command,
        ...(command.check.stages ? { commands: command.check.stages.map((stage) => stage.command) } : {}),
      })
      .then((result) => {
        if (!cancelled) setPreflight(result);
      })
      .catch((nextError: unknown) => {
        if (!cancelled) setPreflight({ ok: false, reason: errorText(nextError) });
      });
    return () => {
      cancelled = true;
    };
  }, [command.check.command, command.check.stages, request.taskId, request.workspaceIdentity, request.workspacePath, service]);

  const start = async () => {
    setPending(true);
    setError(null);
    try {
      const started = await service.startLoop({
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        command,
        approvedCheckCommand: command.check.command,
      });
      onStarted(repair
        ? started.status === "passed" ? "The initial repair check passed without an agent turn."
          : `Repair started: checks ${command.check.command} before its first agent turn, up to ${command.maxIterations} agent turns.`
        : `Ralph loop started: runs ${command.check.command} after each iteration, up to ${command.maxIterations} iterations.`);
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (!open && !pending ? onClose() : undefined)}>
      <DialogContent className="gap-4 sm:max-w-lg" data-testid="ralph-start-dialog">
        <DialogHeader>
          <DialogTitle>{repair ? "Start a repair?" : "Start a Ralph loop?"}</DialogTitle>
          <DialogDescription>
            {repair
              ? `Orvlet runs this exact check first, sends its observed failure and your prompt to this task, and checks again after successful turns, up to ${command.maxIterations} agent turns. An initial pass needs no agent turn.`
              : `Orvlet sends your prompt to this task, runs the check command when the turn ends, and sends the failure back until the check passes, up to ${command.maxIterations} iterations.`}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-ui-base">
          <div>
            <div className="text-foreground-subtle">
              {command.check.stages ? "Verification stages (in order; all must pass)" : "Check command"}
            </div>
            <pre className="mt-1 overflow-x-auto rounded-md border border-border bg-card px-2 py-1.5 font-mono text-ui-sm text-foreground" data-testid="ralph-start-command">
              {command.check.stages
                ? command.check.stages.map((stage, index) => `${index + 1}. ${stage.name}: ${stage.command}`).join("\n")
                : command.check.command}
            </pre>
          </div>
          <div className="text-foreground-subtle">Runs in the project folder with a {formatTaskLoopDuration(command.check.timeoutMs)} timeout.</div>
          {preflight === null ? <div className="text-foreground-subtle">Checking permissions…</div> : null}
          {preflight?.ok ? (
            <>
              <div className="text-foreground-subtle">Sandbox: {preflight.sandbox}</div>
              <div className="text-foreground">
                {APPROVAL_TEXT[preflight.approval]}
                {preflight.rule ? ` (${preflight.rule})` : ""}
              </div>
            </>
          ) : null}
          {preflight && !preflight.ok ? <div className="text-destructive">{preflight.reason}</div> : null}
          {repair ? (
            <details className="text-foreground-subtle" data-testid="repair-history">
              <summary>Saved repair history</summary>
              <div>History is read only. An unfinished run stays interrupted after restart.</div>
              {historyError ? <div role="status">History unavailable: {historyError}</div> : null}
              {!history && !historyError ? <div>Reading local history…</div> : null}
              {history?.hasMore ? <div>Showing the most recent saved facts.</div> : null}
              {history && !history.receipts.length ? <div>No saved repair history for this task.</div> : null}
              {history?.receipts.map((receipt) => (
                <div key={receipt.id} className="mt-1 border-t border-border pt-1 text-ui-sm">
                  {new Date(receipt.observedAt).toLocaleString()} · {receipt.kind === "started" ? "run started" : receipt.kind === "finished" ? receipt.status : `${receipt.phase} check after ${receipt.iteration} agent turns`}
                  {receipt.kind === "finished" ? <div>{receipt.reason}</div> : null}
                  {receipt.kind === "checked" ? receipt.stages.map((stage) => (
                    <details key={stage.name}>
                      <summary>{stage.name}: {stage.status} · exit {stage.exitCode ?? "none"}</summary>
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-ui-xs">{`Command: ${stage.command}\nstdout: ${stage.stdoutTail ?? "unavailable"}\nstderr: ${stage.stderrTail ?? "unavailable"}`}</pre>
                      <div>Source revision before: {receipt.sourceBefore.revision ?? "unavailable"}; after: {receipt.sourceAfter.revision ?? "unavailable"}. Full source and tool byte fingerprints are unavailable.</div>
                    </details>
                  )) : null}
                </div>
              ))}
            </details>
          ) : null}
          {error ? <div className="text-destructive" role="alert">{error}</div> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button type="button" data-testid="ralph-start-confirm" onClick={() => void start()} disabled={pending || !preflight?.ok}>
            Start loop
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
