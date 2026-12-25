// ============================================================
// The `run-started` branch of the workflowRuns contract
// ============================================================
// Split out of workflow-runs-reducer.ts to resolve max-lines; the main file keeps only the switch branch.
// Same precedent as `concurrency-changed` / `phase-entered`: the most that can be said about this event concerns resuming.
// The heavy arm, lineage instructions, and BON run their own boundaries — the three are related: the same runId, the second point.
// `run-started` both clears the previous life's outcome and avoids sharing what was learned during the process; cap removes the ceiling.

import { reduceRunStartedConcurrency } from "./workflow-runs-concurrency.js";
import { readRunIdField } from "./workflow-runs-lineage.js";
import { WORKFLOW_RUNS_LIMITS, type WorkflowRunState } from "./workflow-runs.js";

/**
 * Sub-agent model on load (canonical string `providerId/modelId[$reasoningLevel]`).
 * The whole overlong string is dropped, not truncated: a truncated model id is a lie, so it is better to show nothing.
 */
function readSubagentModel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length > 0 && text.length <= WORKFLOW_RUNS_LIMITS.maxSubagentModelLength
    ? text
    : undefined;
}

/**
 * `run-started` → the run returns to running, usage is reset to zero, and the previous life's settlement shadow is cleared.
 *
 * resume fix:
 * The same runId may emit run-started again (in-process cancel → resume). It then carries the previous life's
 * shadow (error / resultPreview) attached to a running run — while the journal side is empty.
 * (updateRunStatus clears unfinished settlements); on the project side this corresponds to excluding those lines.
 * The upgrade stops "the shadow of the past life", and it has no more reason to survive than the balance sheet: those issues
 * held from the previous life are deferred to the up; at cancel time cancelAsk was rejected, so in the new life
 * ask will run again, the actor asks a question, and gets a **new qid** — keeping the old one would only leave the sidebar showing forever
 * a question no one is waiting to answer, and even less waiting to ask.
 * `resumable` is a fact related to the previous life: once resume runs, it can no longer be recovered.
 *
 * `concurrency` is **not** the shadow of the previous life, but a fact of what this run runs and sends
 * (the two boundaries), and the sidebar shares even the current process-level state in workflow-runs-concurrency.ts.
 * `subagentModel` is similar, and harder: it is the condition set by the user for this run, and resume has the same value.
 */
export function reduceRunStarted(
  run: WorkflowRunState,
  payload: Record<string, unknown>,
): WorkflowRunState {
  const {
    error: staleError,
    resultPreview: staleResultPreview,
    pendingQuestions: staleQuestions,
    resumable: staleResumable,
    stopReason: staleStopReason,
    ...rebased
  } = run;
  void [staleError, staleResultPreview, staleQuestions, staleResumable, staleStopReason];
  // lineage indications follow the arrival of `run-started` (from the CLI launch entry or journal replay; the same value can be transferred).
  const resumedFrom = readRunIdField(payload.resumedFrom) ?? rebased.resumedFrom;
  // Sub-agent model: like `limit`, it is only this run's own condition.
  // This event arrives. Not reading it returns the known value — old CLI does not provide this key, but removing the already-shown model is a degradation.
  // The worst case: the run appears to change models, but actually only a single field is missing; its absence means the entire key is absent, not undefined.
  const subagentModel = readSubagentModel(payload.subagentModel) ?? rebased.subagentModel;
  return reduceRunStartedConcurrency(
    {
      ...rebased,
      ...(resumedFrom === undefined ? {} : { resumedFrom }),
      ...(subagentModel === undefined ? {} : { subagentModel }),
      status: "running",
      usage: { spentTokens: 0, nodesUsed: 0 },
    },
    payload,
  );
}
