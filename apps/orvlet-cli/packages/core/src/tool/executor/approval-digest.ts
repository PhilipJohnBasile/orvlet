import { createHash } from "node:crypto";
import { canonicalJson } from "./tool-definition-permission.js";

export const APPROVAL_DIGEST_MISMATCH_RULE_ID = "approval.digest_mismatch";

export const APPROVAL_DIGEST_MISMATCH_REASON =
  "The approval no longer matches this action (the request, tool or arguments changed after you approved). Nothing ran. Ask again.";

export function approvalActionDigest(action: { requestId: string; toolName: string; input: unknown }): string {
  return createHash("sha256")
    .update(canonicalJson({ requestId: action.requestId, toolName: action.toolName, input: action.input ?? null }))
    .digest("hex");
}

/** What the user was asked about: the digest and a frozen copy of the arguments. */
export function snapshotApprovedAction(action: { requestId: string; toolName: string; input: unknown }): {
  digest: string;
  inputJson: string;
} {
  return { digest: approvalActionDigest(action), inputJson: canonicalJson(action.input ?? null) };
}

export function approvedActionStillMatches(
  asked: { digest: string; inputJson: string },
  about: { requestId: string; toolName: string; input: unknown },
  answeredDigest: string | undefined,
): boolean {
  if (canonicalJson(about.input ?? null) !== asked.inputJson) return false;
  const current = approvalActionDigest(about);
  return current === asked.digest && (answeredDigest === undefined || answeredDigest === current);
}
