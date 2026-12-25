// Plan block comments in the plan approval panel (specs/plan-approval.md): how many comments the
// answer will send, and Revise to ask for a revision from the comments alone.
import { useState, type ReactNode } from "react";
import { PLAN_APPROVAL_NOTE_MAX_CHARS, PLAN_APPROVAL_REVISE_ANSWER } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  getPlanComments,
  getPlanEdit,
  planCommentsKey,
  getPlanNote,
  setPlanNote,
  usePlanComments,
  usePlanEdit,
  usePlanNote,
  withPlanApprovalComments,
  withPlanEdit,
  withPlanNote,
} from "@/lib/planComments.js";
import { Input } from "@/components/ui/input.js";

/** One short note sent with the decision, for Approve and for Revise (specs/app-ui-refresh-2026-10.md §9). */
function PlanDecisionNote({ commentsKey }: { commentsKey: string }) {
  const { intl } = useOrvletIntl();
  const note = usePlanNote(commentsKey);
  return (
    <Input
      value={note}
      maxLength={PLAN_APPROVAL_NOTE_MAX_CHARS}
      onChange={(event) => setPlanNote(commentsKey, event.target.value)}
      aria-label={intl.formatMessage({ id: "planComments.noteLabel" })}
      placeholder={intl.formatMessage({ id: "planComments.notePlaceholder" })}
      data-testid="plan-approval-note"
      className="mb-2"
    />
  );
}

export function PlanApprovalCommentsBar({
  commentsKey,
  onRevise,
}: {
  commentsKey: string;
  /** Sends the revision answer; resolves true when the agent accepted it. */
  onRevise: (content: Record<string, unknown>) => Promise<boolean>;
}) {
  const { intl } = useOrvletIntl();
  const comments = usePlanComments(commentsKey);
  const editedPlan = usePlanEdit(commentsKey);
  const [pending, setPending] = useState(false);
  if (comments.length === 0 && !editedPlan) {
    return (
      <>
        <p className="mb-2 px-1 text-ui-sm text-foreground-subtlest">
          {intl.formatMessage({ id: "planComments.tip" })}
        </p>
        <PlanDecisionNote commentsKey={commentsKey} />
      </>
    );
  }
  const revise = () => {
    if (pending) return;
    setPending(true);
    void onRevise(
      withPlanNote(
        withPlanEdit(withPlanApprovalComments({ answer: PLAN_APPROVAL_REVISE_ANSWER }, comments), editedPlan),
        getPlanNote(commentsKey),
      ) ?? {},
    )
      .then((accepted) => {
        if (!accepted) {
          toast(intl.formatMessage({ id: "planComments.reviseFailed" }), { variant: "warning" });
        }
      })
      .finally(() => setPending(false));
  };
  return (
    <>
    <PlanDecisionNote commentsKey={commentsKey} />
    <div
      role="status"
      data-testid="plan-approval-comments-bar"
      className="mb-2 flex items-center gap-3 rounded-lg border border-border bg-card px-3 py-2"
    >
      <p className="min-w-0 flex-1 text-ui-sm text-foreground-subtle">
        {comments.length === 0
          ? null
          : comments.length === 1
            ? intl.formatMessage({ id: "planComments.countOne" })
            : intl.formatMessage({ id: "planComments.countMany" }, { count: comments.length })}
        {editedPlan ? (
          <span data-testid="plan-approval-edited-note">
            {comments.length > 0 ? " " : ""}You edited the plan; Approve sends your version.
          </span>
        ) : null}
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={pending}
        aria-busy={pending || undefined}
        data-testid="plan-approval-revise"
        onClick={revise}
      >
        {intl.formatMessage({ id: "planComments.revise" })}
      </Button>
    </div>
    </>
  );
}

export { freshPlanPrompt, startFreshContextTask, withPlanFreshContext } from "@/v4/planFreshContext.js";

/** The comment drafts of a pending plan approval, or null for any other request. */
export function resolvePlanApprovalCommentsKey(
  sessionId: string,
  payload: { toolName?: string; toolCallId?: string },
): string | null {
  return payload.toolName?.trim().toLowerCase() === "exitplanmode" && payload.toolCallId
    ? planCommentsKey(sessionId, payload.toolCallId)
    : null;
}

/** An accepted plan answer carries every block comment; other answers are unchanged. */
export function withPendingPlanComments(
  commentsKey: string | null,
  action: string,
  content: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return commentsKey && action === "accept"
    ? withPlanNote(
        withPlanEdit(withPlanApprovalComments(content, getPlanComments(commentsKey)), getPlanEdit(commentsKey)),
        getPlanNote(commentsKey),
      )
    : content;
}

/** The approval panel with the comments bar above it (plain panel for other requests). */
export function PlanApprovalFrame({
  commentsKey,
  onRevise,
  children,
}: {
  commentsKey: string | null;
  onRevise: (content: Record<string, unknown>) => Promise<boolean>;
  children: ReactNode;
}) {
  if (!commentsKey) return <>{children}</>;
  return (
    <div className="flex flex-col">
      <PlanApprovalCommentsBar commentsKey={commentsKey} onRevise={onRevise} />
      {children}
    </div>
  );
}
