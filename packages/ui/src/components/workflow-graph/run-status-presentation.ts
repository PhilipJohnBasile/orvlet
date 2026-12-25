import type { WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import type { StepRunStatus } from "@/components/workflow-graph/types.js";

/**
 * All shapes and colors of the status dot; the consumer supplies its own size and
 * `rounded-full`. Only the shape differs (pulsing / solid dot / rings), along with color. Timeline status lights, side
 * lists, run task lists — a feature has only one set of "status" visuals.
 *
 * running uses warning (activity, not primary: primary is colored through the theme (light down near black), reads as "accent"
 * rather than "in motion"; the active color shows what is actually moving (light, walking dot in an empty line, spinning circle).
 */
export const STATUS_DOT: Record<StepRunStatus, string> = {
  done: "bg-success",
  failed: "bg-destructive ring-2 ring-destructive/30",
  pending: "border-[1.5px] border-foreground-subtlest bg-transparent",
  running: "animate-pulse bg-warning motion-reduce:animate-none",
};

/**
 * The status ring's appearance, shaped like "compiled";
 * the starting stance is the same as the empty ring: nothing runs. The color only tells whether attention is still pending — `open` is the latest version of the arc (the cycle is still
 * running, or the model stops here), `settled` has an updated post. No destructiveness needed: the red in this character is only the failed run.
 */
export const DRAFT_FEEDBACK_DOT = {
  open: "border-[1.5px] border-warning bg-transparent",
  settled: STATUS_DOT.pending,
} as const;

/**
 * run **full** visual dictionary of status (five values), driven by the four values of `STATUS_DOT`
 * (the final ones = completed / errored / stopped).
 * `stopped` is non-destructive in color: stop (user cancelled, process lost, model-side error) is a recoverable
 * state, not a script failure; only `errored` is destructive.
 */
export const RUN_STATUS_DOT: Record<WorkflowRunState["status"], string> = {
  pending: STATUS_DOT.pending,
  running: STATUS_DOT.running,
  completed: STATUS_DOT.done,
  errored: STATUS_DOT.failed,
  stopped: STATUS_DOT.pending,
};

/** The status dot follows the same set of judgments, just expressed through the text channel (status always has words, not only color). */
export const RUN_STATUS_TEXT: Record<WorkflowRunState["status"], string> = {
  pending: "text-foreground-subtle",
  running: "text-warning",
  completed: "text-success",
  errored: "text-destructive",
  stopped: "text-foreground-subtle",
};

/**
 * `stopped` reason (a plain-language explanation of the cancellation) + a line of reasons. The reading object may be a projected run, a query summary, or a tool card display — the three schemas differ as the
 * protocol layers evolve, so here you read an optional key structurally, not by binding to a specific type.
 */
export const WORKFLOW_RUN_STOP_REASONS = [
  "user",
  "model",
  "provider",
  "interrupted",
  // previously AmendWorkflow Stop and replace:
  // The dot stays the neutral empty ring for stopped; the difference lies in the wording referring to the latter link.
  "superseded",
] as const;
export type WorkflowRunStopReason = (typeof WORKFLOW_RUN_STOP_REASONS)[number];

export function readWorkflowRunStopReason(run: {
  status?: string;
  stopReason?: unknown;
}): WorkflowRunStopReason | undefined {
  if (run.status !== "stopped") return undefined;
  const reason = run.stopReason;
  return typeof reason === "string" &&
    (WORKFLOW_RUN_STOP_REASONS as readonly string[]).includes(reason)
    ? (reason as WorkflowRunStopReason)
    : undefined;
}

/** The i18n key for the stop-reason wording (`chat.toolCall.workflow.run.stopReason.*`). */
export function workflowRunStopReasonMessageId(reason: WorkflowRunStopReason): string {
  return `chat.toolCall.workflow.run.stopReason.${reason}`;
}

/** run If one modified stops and replaces: card and detail pages according to this change word, hiding Resume Place, painting indicates the link to the latter. */
export function isWorkflowRunSuperseded(run: { status?: string; stopReason?: unknown }): boolean {
  return readWorkflowRunStopReason(run) === "superseded";
}
