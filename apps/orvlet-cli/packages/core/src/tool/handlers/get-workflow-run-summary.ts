// ============================================================
// GetWorkflowRun's `<summary>`: a one-line summary of the situation
// ============================================================
//
// This text is **entirely** derived from the structured fields; no model is involved: the same snapshot always produces the same text,
// So it can be cached and will not change between two readings. It answers three things the reader really asks—
// Where is this run, is it moving, is anything waiting for me to do?—The following opens these three answers.
//
// Full-text discipline: **if I don't know it, I don't say it**. Without the time point it gives no age; without the stage it names no stage position,
// If the stop table isn't found, say "unknown"; never report 0 or "unknown" as a fact.

import type { GetWorkflowRunOutput } from "@orvlet/contracts";
import { GET_WORKFLOW_RUN_SUMMARY_MAX_CHARS } from "@orvlet/contracts";
import {
  formatRelativeAge,
  formatWorkflowRunCount,
  formatWorkflowRunDuration,
} from "./workflow-run-introspection.js";

/** The facts to read = the whole output is reduced to the summary itself (the handler prints it out first and then hands it off). */
type WorkflowRunSummaryFacts = Omit<GetWorkflowRunOutput, "summary">;

/** Three words to finish: the run has no further action (paired with the end of the port). */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "errored", "stopped"]);

/** Exceeding the character budget loses the whole word; that is a hard loss - remove one character. */
const SUMMARY_ELLIPSIS = "…";

export function buildWorkflowRunSummary(run: WorkflowRunSummaryFacts): string {
  const now = run.generatedAt;
  const terminal = TERMINAL_STATUSES.has(run.status);

  // The first two words are the core: run where it is + go to the next step, without losing any budget.
  const required = [
    `${statusClause(run, now, terminal)}${phaseClause(run)}.`,
    `${stepsClause(run, terminal)}.`,
  ];
  const optional = [
    failureClause(run),
    questionsClause(run),
    progressClause(run, now, terminal),
    deliverableClause(run),
    ownershipClause(run),
  ].filter((clause): clause is string => clause !== undefined);

  const sentences = [...required, ...optional];
  while (
    sentences.length > required.length &&
    sentences.join(" ").length > GET_WORKFLOW_RUN_SUMMARY_MAX_CHARS
  ) {
    sentences.pop();
  }
  const text = sentences.join(" ");
  if (text.length <= GET_WORKFLOW_RUN_SUMMARY_MAX_CHARS) return text;
  return `${text.slice(0, GET_WORKFLOW_RUN_SUMMARY_MAX_CHARS - SUMMARY_ELLIPSIS.length)}${SUMMARY_ELLIPSIS}`;
}

/** state + How long has it been running / How long it ended. */
function statusClause(run: WorkflowRunSummaryFacts, now: number, terminal: boolean): string {
  const elapsed = formatWorkflowRunDuration(run.updatedAt - run.createdAt);
  if (!terminal) {
    return run.status === "pending"
      ? "Pending, not dispatched yet"
      : `Running for ${formatWorkflowRunDuration(now - run.createdAt)}`;
  }
  if (run.status === "completed") return `Completed in ${elapsed}`;
  if (run.status === "errored") return `Errored after ${elapsed}`;
  // For stopped runs, format how long ago it ended followed by total duration.
  const reason = run.stopReason === undefined ? "stopped" : run.stopReason;
  const endedAge = formatRelativeAge(now, run.updatedAt);
  const ended = endedAge === undefined ? "" : ` ${endedAge}`;
  return `Stopped (${reason})${ended} after ${elapsed}`;
}

/**
 * Formats current phase position for active workflow runs.
 */
function phaseClause(run: WorkflowRunSummaryFacts): string {
  const phases = run.phases;
  if (phases === undefined || phases.length === 0) return "";
  const index = phases.findIndex(
    (phase) => phase.state === "current" || phase.state === "unfinished",
  );
  if (index < 0) return `, across ${phases.length} phase${phases.length === 1 ? "" : "s"}`;
  return `, in phase ${index + 1} of ${phases.length} (${phases[index]!.name})`;
}

/** Node count reflects observed executions rather than a static total step count. */
function stepsClause(run: WorkflowRunSummaryFacts, terminal: boolean): string {
  const settled = run.usage.nodesCompleted + run.usage.nodesFailed;
  const leftover = run.health.leftoverRunning;
  if (terminal && leftover !== undefined && leftover > 0) {
    // The process is dead under these steps: they are not “running,” but a sign on a body — the readers know that recovery will re-send them.
    return `${settled} of ${run.usage.nodesObserved} dispatched steps settled; ${leftover} ${
      leftover === 1 ? "was" : "were"
    } still running when the owning process exited and will be re-dispatched on resume`;
  }
  if (terminal) {
    const failed = run.usage.nodesFailed > 0 ? `, ${run.usage.nodesFailed} failed` : "";
    return `${settled} step${settled === 1 ? "" : "s"} settled${failed}, ${formatWorkflowRunCount(
      run.usage.spentTokens,
    )} tokens`;
  }
  const running =
    run.usage.nodesRunning > 0 ? `, ${run.usage.nodesRunning} running${runningBreakdown(run)}` : "";
  return `${settled} of ${run.usage.nodesObserved} dispatched steps settled${running}`;
}

/**
 * What are the steps in the flight (the number of phases of the flower list) and when the flower register cannot be read, the whole number of the flow does not appear.
 *
 * **No change**: A subsidiary in a living position (`executing` / `waiting` / `parked`)There is one name that is marked
 * `running` of ask to — `waiting` it is that ask in the shadow or in the escape, `parked` it stops on a question
 * The two are not counted, so the three are `usage.nodesRunning` One of**Divided**, Together must be equal to it.
 * The number in the curve is not equal to the number outside the curve, it is only possible that the man who makes the data is throwing a piece that does not exist in reality journal.
 */
function runningBreakdown(run: WorkflowRunSummaryFacts): string {
  const counts = { executing: 0, waiting: 0, parked: 0 };
  for (const subagent of run.subagents) {
    if (subagent.state === "executing") counts.executing += 1;
    else if (subagent.state === "waiting") counts.waiting += 1;
    else if (subagent.state === "parked") counts.parked += 1;
  }
  const parts = (Object.keys(counts) as (keyof typeof counts)[])
    .filter((key) => counts[key] > 0)
    .map((key) => `${counts[key]} ${key}`);
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}

/**
 * Distinguishes between awaiting user answers versus nonexistent runs.
 */
function questionsClause(run: WorkflowRunSummaryFacts): string | undefined {
  if (!run.health.pendingQuestionsKnown) return "Pending questions are unknown from this session.";
  const count = run.pendingQuestions?.length ?? 0;
  if (count === 0) return undefined;
  return `${count} question${count === 1 ? "" : "s"} awaiting your answer.`;
}

/** The last time it was observed when it was in motion; when it was stagnated, the word was said out. */
function progressClause(
  run: WorkflowRunSummaryFacts,
  now: number,
  terminal: boolean,
): string | undefined {
  if (terminal) return undefined;
  const age = formatRelativeAge(now, run.health.lastProgressAt);
  if (age === undefined) return undefined;
  return run.health.stalledSince === undefined
    ? `Last progress ${age}.`
    : `Stalled, last progress ${age}.`;
}

/** Failure code summary: distinguishes process crashes from script errors. */
function failureClause(run: WorkflowRunSummaryFacts): string | undefined {
  if (run.error === undefined) return undefined;
  if (run.status !== "errored" && run.stopReason !== "provider") return undefined;
  return `Failure: ${run.error.code}.`;
}

/**
 * The delivery ( completed The reader should be referred to that thing, not a product list.
 *
 * The title**No indications**: This word will eventually be XML-ish to turn into `<summary>`, And that translation `"` Change to
 * `&quot;` — a pair of quotes for readability plus will become two groups of entities in front of the model kind the title has been covered.
 */
function deliverableClause(run: WorkflowRunSummaryFacts): string | undefined {
  if (run.status !== "completed") return undefined;
  const primary = run.artifacts?.find((artifact) => artifact.primary === true);
  if (primary === undefined) return undefined;
  return `Deliverable: ${primary.title ?? primary.id} (${primary.kind}, primary).`;
}

/** Not owned by Session run: notification will not come, TaskOutput I can’t see it either — summary the first sentence must be written to be affiliated. */
function ownershipClause(run: WorkflowRunSummaryFacts): string | undefined {
  return run.ownedByThisSession ? undefined : "Owned by another session.";
}
