// Collapsible list of the approval reviewer's automatic decisions in this task (row 2705).
import { useMemo } from "react";
import { collectAutomaticDecisions, describeAutomaticDecision } from "@/lib/automaticApprovalDecisions.js";

type Rows = Parameters<typeof collectAutomaticDecisions>[0];

export function AutomaticDecisionsList({ rows }: { rows: Rows | undefined }) {
  const decisions = useMemo(() => collectAutomaticDecisions(rows ?? []), [rows]);
  if (decisions.length === 0) return null;
  return (
    <details data-testid="automatic-decisions" className="mx-3 mb-1 rounded-lg border border-border bg-background-alt px-3 py-1.5 text-ui-sm text-foreground-subtle">
      <summary className="cursor-pointer select-none">Reviewer decided {decisions.length} action{decisions.length === 1 ? "" : "s"} automatically</summary>
      <ul className="mt-1 space-y-0.5">
        {decisions.map((decision) => (
          <li key={decision.toolCallId} data-testid="automatic-decision" data-decision={decision.decision} data-risk={decision.risk}>
            {describeAutomaticDecision(decision)}
          </li>
        ))}
      </ul>
    </details>
  );
}
