// Every automatic decision of the approval reviewer in a task, with its rating (row 2705, specs/approval-reviewer.md
// "Automatic decisions list"). Read from the tool rows the reviewer's receipts are attached to.
export interface AutomaticDecision {
  toolCallId: string;
  toolName: string;
  decision: "approved" | "refused";
  risk: "low" | "medium" | "high";
  reason: string;
}

interface DecisionRow {
  kind: string;
  toolCallId?: string;
  toolName?: string;
  reviewerApproval?: { risk: "low"; reason: string };
  reviewerDenial?: { risk: "medium" | "high"; reason: string };
}

export function collectAutomaticDecisions(rows: readonly DecisionRow[]): AutomaticDecision[] {
  const out: AutomaticDecision[] = [];
  for (const row of rows) {
    if (row.kind !== "toolCall" || !row.toolCallId) continue;
    const toolName = row.toolName ?? "tool";
    if (row.reviewerApproval) {
      out.push({ toolCallId: row.toolCallId, toolName, decision: "approved", risk: row.reviewerApproval.risk, reason: row.reviewerApproval.reason });
    } else if (row.reviewerDenial) {
      out.push({ toolCallId: row.toolCallId, toolName, decision: "refused", risk: row.reviewerDenial.risk, reason: row.reviewerDenial.reason });
    }
  }
  return out;
}

export function describeAutomaticDecision(decision: AutomaticDecision): string {
  return `${decision.decision === "approved" ? "Approved" : "Refused"} ${decision.toolName} (${decision.risk} risk): ${decision.reason}`;
}
