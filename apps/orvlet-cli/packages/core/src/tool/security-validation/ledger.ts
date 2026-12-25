// Findings ledger logic (specs/security-finding-validation.md, "Findings ledger"): finding ids,
// the only allowed state transitions and summaries. Pure.

import { createHash } from "node:crypto";
import type {
  SecurityFindingRecord,
  SecurityFindingState,
  SecurityFindingSummary,
  SecurityReviewDecision,
  SecurityValidationRecord,
} from "@orvlet/contracts";

export function findingId(input: { threatId: string; file: string; line: number; revision: string; origin: string }): string {
  return `F-${createHash("sha256").update(`${input.threatId}\0${input.file}\0${input.line}\0${input.revision}\0${input.origin}`).digest("hex").slice(0, 12)}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function summarize(finding: SecurityFindingRecord): SecurityFindingSummary {
  return {
    id: finding.id,
    threatId: finding.threatId,
    file: finding.file,
    line: finding.line,
    revision: finding.revision,
    origin: finding.origin,
    state: finding.state,
    title: finding.title,
  };
}

const PATCHABLE: ReadonlySet<SecurityFindingState> = new Set(["reproduced", "patch_proposed", "patch_retested", "patch_reviewed"]);

/** Why a patch cannot be proposed now, or undefined. */
export function proposePatchRefusal(finding: SecurityFindingRecord): string | undefined {
  if (PATCHABLE.has(finding.state)) return undefined;
  return `A patch can be proposed only for a reproduced finding; ${finding.id} is ${finding.state}. Reproduce it first with security_validate mode reproduce.`;
}

/** Why a validation mode cannot run now, or undefined. */
export function validationRefusal(finding: SecurityFindingRecord, mode: "reproduce" | "patch" | "repair", revision: string | undefined): string | undefined {
  if (finding.state === "dismissed" && mode !== "reproduce") return `${finding.id} was dismissed by the user.`;
  if (mode === "patch") {
    if (!finding.patch) return `${finding.id} has no proposed patch. Propose one with security_finding action propose_patch.`;
    if (finding.state === "repair_verified") return `${finding.id} is already verified as repaired.`;
  }
  if (mode === "repair") {
    if (finding.state !== "patch_reviewed" && finding.state !== "repair_verified") {
      return `A repair can be verified only after the user approved a retested patch; ${finding.id} is ${finding.state}.`;
    }
    if (!revision) return "mode repair needs revision: the commit where the fix was applied.";
  }
  return undefined;
}

/** The state after a validation run (only runs at the bound revision move a pre-patch state). */
export function stateAfterValidation(finding: SecurityFindingRecord, record: SecurityValidationRecord): SecurityFindingState {
  const regressionPassed = record.regression ? record.regression.passed : true;
  switch (record.kind) {
    case "reproduce":
      if (record.revision !== finding.revision || record.error) return finding.state;
      if (finding.state === "candidate" || finding.state === "not_reproduced" || finding.state === "reproduced") {
        return record.reproduced ? "reproduced" : "not_reproduced";
      }
      return finding.state;
    case "patch_retest":
      // Only a proposal that is not yet approved moves; an approved patch keeps its review.
      if (finding.state !== "patch_proposed" && finding.state !== "patch_retested") return finding.state;
      if (record.error || record.patchApplied !== true) return "patch_proposed";
      return !record.reproduced && regressionPassed ? "patch_retested" : "patch_proposed";
    case "repair_verify":
      if (record.error || record.revision === finding.revision) return finding.state;
      if (finding.state !== "patch_reviewed" && finding.state !== "repair_verified") return finding.state;
      return !record.reproduced && regressionPassed ? "repair_verified" : "patch_reviewed";
  }
}

/** The state after the user's review, or why the decision does not apply. */
export function stateAfterReview(
  finding: SecurityFindingRecord,
  decision: SecurityReviewDecision,
  note: string | undefined,
): { state: SecurityFindingState } | { error: string } {
  switch (decision) {
    case "confirm":
      if (finding.state === "candidate" || finding.state === "reproduced" || finding.state === "not_reproduced") return { state: finding.state };
      return { error: `confirm applies to candidate, reproduced or not reproduced findings; ${finding.id} is ${finding.state}.` };
    case "dismiss":
      if (!note) return { error: "dismiss needs a note saying why the finding is not a problem." };
      if (finding.state === "candidate" || finding.state === "not_reproduced" || finding.state === "reproduced") return { state: "dismissed" };
      return { error: `Only a finding without a patch in progress can be dismissed; ${finding.id} is ${finding.state}.` };
    case "approve_patch":
      if (finding.state !== "patch_retested") {
        return { error: `Only a patch that passed its retest can be approved; ${finding.id} is ${finding.state}. Run security_validate mode patch.` };
      }
      return { state: "patch_reviewed" };
    case "reject_patch":
      if (finding.state === "patch_proposed" || finding.state === "patch_retested" || finding.state === "patch_reviewed") return { state: "reproduced" };
      return { error: `${finding.id} has no patch under review (${finding.state}).` };
  }
}

/** The latest retest of the current patch, if any. */
export function latestRetest(finding: SecurityFindingRecord): SecurityValidationRecord | undefined {
  return [...finding.validations].reverse().find((record) => record.kind === "patch_retest" && record.patchSha256 === finding.patch?.sha256);
}
