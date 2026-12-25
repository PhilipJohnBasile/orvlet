// ============================================================
// security_review — records the user's decision on a finding or its patch
// (specs/security-finding-validation.md). Always asks the user, in every mode, without an
// "always allow" option; the approval reviewer never answers it. Allow records the review.
// ============================================================

import {
  SECURITY_REVIEW_TOOL_NAME,
  SecurityReviewInputJsonSchema,
  SecurityReviewInputSchema,
  SecurityReviewOutputJsonSchema,
  SecurityReviewOutputSchema,
  type SecurityFindingRecord,
  type SecurityReviewOutput,
  type SecurityReviewRecord,
} from "@orvlet/contracts";
import { readLedger, writeLedger } from "../security-validation/files.js";
import { latestRetest, stateAfterReview, summarize } from "../security-validation/ledger.js";
import type { ToolEntry, ToolHandler, ToolHandlerFailure } from "../types.js";

const DESCRIPTION = [
  "Asks the user to decide on a security finding and records the decision in the findings ledger. decision confirm",
  "(the finding is worth fixing), dismiss (a false positive or accepted risk; note required), approve_patch (the",
  "retested patch is approved) or reject_patch. The user always sees the request and decides; if they deny it,",
  "nothing is recorded. Never claim a review the user did not give.",
].join(" ");

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

const securityReviewHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityReviewInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("security_review needs file access in this session.");
  const ledger = await readLedger(context, parsed.ledger, "write");
  if (!ledger.ok) return failure(ledger.error);
  const index = ledger.ledger.findings.findIndex((finding) => finding.id === parsed.finding_id);
  if (index < 0) return failure(`No finding ${parsed.finding_id} in ${ledger.path.shown}.`);
  const finding = ledger.ledger.findings[index]!;
  const next = stateAfterReview(finding, parsed.decision, parsed.note);
  if ("error" in next) return failure(next.error);
  if (parsed.decision === "approve_patch") {
    const retest = latestRetest(finding);
    if (!retest || retest.reproduced || retest.regression?.passed === false || retest.patchApplied !== true) {
      return failure("The current patch has no passing retest; run security_validate mode patch first.");
    }
  }
  const review: SecurityReviewRecord = {
    decision: parsed.decision,
    ...(parsed.note ? { note: parsed.note } : {}),
    ...(finding.patch && (parsed.decision === "approve_patch" || parsed.decision === "reject_patch") ? { patchSha256: finding.patch.sha256 } : {}),
    stateBefore: finding.state,
    by: "user",
    // Ties the review to the approval the user gave for this call; the ledger seal (made only by
    // this handler, after that approval) keeps a file edit from adding a review.
    toolCallId: context.toolCallId,
    at: new Date().toISOString(),
  };
  const updated: SecurityFindingRecord = {
    ...finding,
    state: next.state,
    reviews: [...finding.reviews, review].slice(-200),
    updatedAt: review.at,
  };
  const findings = [...ledger.ledger.findings];
  findings[index] = updated;
  const refused = await writeLedger(context, ledger, { version: 1, findings });
  if (refused) return failure(refused);
  const output: SecurityReviewOutput = { finding: summarize(updated), review };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityReviewOutputSchema.safeParse(output);
  if (!parsed.success) return "No review was recorded.";
  const { finding, review } = parsed.data;
  return [
    `The user approved recording "${review.decision}" for ${finding.id}${review.note ? ` (note: ${review.note})` : ""}.`,
    `State: ${review.stateBefore} -> ${finding.state}.`,
    review.decision === "approve_patch" ? "The patch was not applied; applying it is a separate change the user makes or approves." : "",
  ].filter(Boolean).join("\n");
}

export const securityReviewToolEntry: ToolEntry = {
  capability: "Record the user's review of a security finding or patch",
  metadata: {
    name: SECURITY_REVIEW_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 60_000,
    maxOutputBytes: 10_000,
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
    allowedInPlanMode: false,
  },
  handler: securityReviewHandler,
  formatModelContent,
  inputSchema: SecurityReviewInputJsonSchema,
  outputSchema: SecurityReviewOutputJsonSchema,
  runtimeInputSchema: SecurityReviewInputSchema,
  runtimeOutputSchema: SecurityReviewOutputSchema,
  permission: {
    permission: "edit",
    reason: "security_review records the user's own decision; only the user can give it",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["input"],
    denyPriority: "beforeAsk",
    // The user's decision cannot be pre-approved, remembered or given by Full access or the reviewer.
    alwaysAsk: true,
    askOptions: { allowAlways: false },
  },
  resultBudget: { maxInlineBytes: 10_000, maxModelBytes: 10_000, strategy: "truncate", preview: { maxBytes: 10_000, direction: "head" } },
  timeout: { defaultMs: 60_000, maxMs: 60_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_review was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
