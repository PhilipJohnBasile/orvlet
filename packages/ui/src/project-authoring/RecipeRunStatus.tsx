// Status line of a task's recipe run (specs/recipes.md, "Success check"): a projection of the
// local Host's run snapshots, with Stop watching while the loop is active.
import { useEffect, useRef, useState } from "react";
import { CheckCircle2, CircleAlert, Loader2, X } from "lucide-react";
import { RECIPE_RUN_ACTIVE_STATUSES, type RecipeRunSnapshot } from "@orvlet/shared";
import type { IRecipeService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";

export function describeRecipeRun(run: RecipeRunSnapshot): string {
  const command = run.check?.command ?? "";
  switch (run.status) {
    case "running":
      return run.check ? `Recipe "${run.recipeTitle}": the agent is working; the check runs when it finishes.` : `Recipe "${run.recipeTitle}" is running.`;
    case "checking":
      return `Recipe check: running ${command}…`;
    case "retrying":
      return `Recipe check failed (exit code ${run.check?.lastExitCode ?? "none"}); the agent is fixing it (retry ${run.retriesUsed} of ${run.maxRetries}).`;
    case "passed":
      return run.retriesUsed > 0 ? `Recipe check passed after ${run.retriesUsed} ${run.retriesUsed === 1 ? "retry" : "retries"}.` : "Recipe check passed.";
    case "check-failed":
      return run.check?.timedOut
        ? `Recipe check timed out${run.retriesUsed ? ` after ${run.retriesUsed} retries` : ""}.`
        : `Recipe check failed with exit code ${run.check?.lastExitCode ?? "none"}${run.retriesUsed ? ` after ${run.retriesUsed} retries` : ""}.`;
    case "check-unavailable":
      return `Recipe check could not run: ${run.error ?? "unknown reason"}`;
    case "agent-failed":
      return `Recipe stopped: ${run.error ?? "the agent's turn failed"}.`;
    case "stopped":
      return `Recipe check is no longer watched${run.error ? `: ${run.error}` : "."}`;
    case "completed":
      return `Recipe "${run.recipeTitle}" finished.`;
  }
}

/** The latest run for a task, kept in sync with the Host's snapshots. */
export function useTaskRecipeRun(service: IRecipeService | null, taskId: string): RecipeRunSnapshot | null {
  const [run, setRun] = useState<RecipeRunSnapshot | null>(null);
  const announced = useRef(new Set<string>());
  useEffect(() => {
    if (!service) return;
    let disposed = false;
    const accept = (next: RecipeRunSnapshot, announce: boolean) => {
      if (disposed || next.taskId !== taskId) return;
      setRun((current) => (!current || current.runId === next.runId || next.startedAt >= current.startedAt ? next : current));
      const key = `${next.runId}:${next.status}`;
      if (announce && !RECIPE_RUN_ACTIVE_STATUSES.includes(next.status) && !announced.current.has(key)) {
        announced.current.add(key);
        toast(describeRecipeRun(next), { variant: next.status === "passed" || next.status === "completed" ? "info" : "warning", dedupeKey: `recipe-run:${key}` });
      }
    };
    const subscription = service.onDidChangeRun((next) => accept(next, true));
    void service
      .listRuns()
      .then((runs) => runs.filter((entry) => entry.taskId === taskId).forEach((entry) => accept(entry, false)))
      .catch((error: unknown) => logger.warn("[recipes] could not list runs", error));
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [service, taskId]);
  return run;
}

export function RecipeRunStatus({ service, run }: { service: IRecipeService; run: RecipeRunSnapshot }) {
  const [showOutput, setShowOutput] = useState(false);
  const [hiddenRunId, setHiddenRunId] = useState<string | null>(null);
  const active = RECIPE_RUN_ACTIVE_STATUSES.includes(run.status);
  if (hiddenRunId === run.runId) return null;
  const good = run.status === "passed" || run.status === "completed";
  return (
    <div className="mx-auto mb-2 w-full max-w-3xl rounded-lg border border-border bg-card px-3 py-2" data-testid="recipe-run-status" data-status={run.status}>
      <div className="flex items-center gap-2">
        {active ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-foreground-subtle" />
        ) : good ? (
          <CheckCircle2 className="size-3.5 shrink-0 text-success" />
        ) : (
          <CircleAlert className="size-3.5 shrink-0 text-warning" />
        )}
        <span className="min-w-0 flex-1 text-ui-sm text-foreground">{describeRecipeRun(run)}</span>
        {run.check?.lastOutputTail !== undefined ? (
          <Button variant="ghost" size="sm" onClick={() => setShowOutput(!showOutput)}>
            {showOutput ? "Hide output" : "Show output"}
          </Button>
        ) : null}
        {active ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void service.stopWatching({ runId: run.runId }).catch((error: unknown) => {
                toast(`Could not stop watching: ${error instanceof Error ? error.message : String(error)}`, { variant: "warning" });
              })
            }
          >
            Stop watching
          </Button>
        ) : (
          <Button variant="ghost" size="icon-sm" aria-label="Hide" title="Hide" onClick={() => setHiddenRunId(run.runId)}>
            <X />
          </Button>
        )}
      </div>
      {showOutput && run.check?.lastOutputTail !== undefined ? (
        <pre className="mt-2 max-h-48 overflow-auto rounded-md border border-border bg-card px-2 py-1.5 font-mono text-ui-xs whitespace-pre-wrap text-foreground">
          {run.check.lastOutputTail || "(no output)"}
        </pre>
      ) : null}
      {run.check?.sandbox ? <div className="mt-1 text-ui-xs text-foreground-subtle">Check sandbox: {run.check.sandbox}</div> : null}
    </div>
  );
}
