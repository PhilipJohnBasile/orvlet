import { useState } from "react";
import {
  APPROVAL_REVIEWER_HARD_LIMIT_LABELS,
  formatApprovalReviewerApprovalReason,
  type ApprovalReviewerApproval,
  type ApprovalReviewerDenial,
  type ApprovalReviewerEscalationCause,
  type ApprovalReviewerState,
} from "@orvlet/shared/approval-reviewer";
import { LoaderIcon, ShieldCheck } from "lucide-react";

/**
 * The approval reviewer's state on a pending permission request, and the note on a tool row the
 * reviewer approved (specs/approval-reviewer.md). The user's choices are never changed here.
 */

const ESCALATION_TEXT: Record<Exclude<ApprovalReviewerEscalationCause, "hard_limit">, string> = {
  invalid_response: "The reviewer's answer could not be read, so you decide.",
  timeout: "The reviewer ran out of time, so you decide.",
  model_error: "The reviewer's model is unavailable, so you decide.",
  disagreement: "The reviewer's answer was inconsistent, so you decide.",
  settings_changed: "Reviewer settings changed during this review, so you decide.",
  missing_context: "Auto-review could not find your request or task goal, so you decide.",
};

export function describeApprovalReviewerState(state: ApprovalReviewerState): string {
  switch (state.status) {
    case "reviewing":
      if (state.mode === "auto_review") return "Auto-review is checking this action. It may allow or refuse it with a reason.";
      return state.mode === "auto_low_risk"
        ? "Reviewer is checking this request. It may approve it if it is low risk."
        : "Reviewer is checking this request…";
    case "paused":
      return state.cause === "denial_limit"
        ? "Auto-review paused after three refusals. Further requests wait for you."
        : "Reviewer paused for this task.";
    case "recommendation":
      return `Reviewer recommends: ${
        state.verdict.decision === "approve" ? "Allow" : state.verdict.decision === "deny" ? "Refuse" : "Ask you"
      } (${state.verdict.risk} risk). ${state.verdict.reason}`;
    case "escalated":
      if (state.cause === "hard_limit") {
        return `The reviewer never approves this: ${
          state.category
            ? APPROVAL_REVIEWER_HARD_LIMIT_LABELS[state.category]
            : "a protected request"
        }.`;
      }
      return ESCALATION_TEXT[state.cause];
  }
}

export function ApprovalReviewerVerdict({
  state,
  onPause,
}: {
  state: ApprovalReviewerState | undefined;
  onPause?: () => Promise<boolean> | void;
}) {
  const [pausing, setPausing] = useState(false);
  if (!state) return null;
  const canPause = onPause && state.status !== "paused";
  return (
    <div
      className="flex items-start gap-2 rounded-lg border border-border bg-background-alt px-3 py-2 text-ui-base leading-5 text-foreground"
      data-testid="permission-reviewer"
      data-reviewer-status={state.status}
    >
      {state.status === "reviewing" ? (
        <LoaderIcon className="mt-0.5 size-4 shrink-0 animate-spin text-foreground-subtle" />
      ) : (
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />
      )}
      <p className="min-w-0 flex-1">{describeApprovalReviewerState(state)}</p>
      {canPause ? (
        <button
          type="button"
          className="shrink-0 text-ui-base text-foreground-subtle underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
          disabled={pausing}
          data-testid="permission-reviewer-pause"
          onClick={() => {
            setPausing(true);
            void Promise.resolve(onPause()).finally(() => setPausing(false));
          }}
        >
          Pause reviewer for this task
        </button>
      ) : null}
    </div>
  );
}

/** Timeline note on a tool call the reviewer approved, with the undo hint. */
export function ReviewerApprovalNote({
  approval,
  onPause,
}: {
  approval: ApprovalReviewerApproval;
  onPause?: () => Promise<boolean> | void;
}) {
  const [paused, setPaused] = useState(false);
  return (
    <div
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-caption leading-5 text-foreground-subtle"
      data-testid="tool-reviewer-approval"
    >
      <ShieldCheck className="size-3.5 shrink-0" />
      <span className="min-w-0">{formatApprovalReviewerApprovalReason(approval)}</span>
      {paused ? (
        <span>Reviewer paused for this task.</span>
      ) : (
        <span>
          Not what you wanted?{" "}
          {onPause ? (
            <button
              type="button"
              className="underline underline-offset-2 hover:text-foreground"
              data-testid="tool-reviewer-pause"
              onClick={() => {
                void Promise.resolve(onPause()).then((accepted) => {
                  if (accepted !== false) setPaused(true);
                });
              }}
            >
              Pause the reviewer for this task
            </button>
          ) : (
            "Pause the reviewer for this task"
          )}
          , or turn it off in Settings.
        </span>
      )}
    </div>
  );
}

/** Compact refusal receipt; a refusal never implies the proposed action ran. */
export function ReviewerDenialNote({
  denial,
  onPause,
}: {
  denial: ApprovalReviewerDenial;
  onPause?: () => Promise<boolean> | void;
}) {
  const [paused, setPaused] = useState(Boolean(denial.paused));
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-caption leading-5 text-foreground-subtle" data-testid="tool-reviewer-denial">
      <ShieldCheck className="size-3.5 shrink-0" />
      <span>Auto-review refused this action ({denial.risk} risk). {denial.reason} The action was not run.</span>
      {paused ? <span>{denial.paused ? "Paused after three refusals. Further requests wait for you." : "Reviewer paused for this task."}</span> : onPause ? (
        <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => {
          void Promise.resolve(onPause()).then((accepted) => { if (accepted !== false) setPaused(true); });
        }}>Pause reviewer for this task</button>
      ) : null}
    </div>
  );
}
