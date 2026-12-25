// Reading a file attached in another task (specs/internal-references.md, "attachment://"): with the user's permission only.
// The ask runs after every other permission decision, like the secret-file ask: a deny stays a deny and every other
// decision becomes an ask that no rule, hook or mode silently answers. Reading the task's own attachments never asks.
import { parseInternalReference } from "@orvlet/shared/internal-references";
import type { PermissionDecisionResult } from "../../permission/service.js";

export const CROSS_SESSION_ATTACHMENT_RULE_ID = "read.attachment.crossSession";

export interface CrossSessionAttachmentTarget {
  sessionId: string;
  name?: string;
}

/** The other task and attachment a Read call names, or undefined for any other call. */
export function resolveCrossSessionAttachmentTarget(
  toolName: string,
  input: unknown,
  currentSessionId: string,
): CrossSessionAttachmentTarget | undefined {
  if (toolName !== "Read" || !input || typeof input !== "object") return undefined;
  const path = (input as Record<string, unknown>).file_path;
  if (typeof path !== "string") return undefined;
  const parsed = parseInternalReference(path);
  if (!parsed.ok || parsed.reference.kind !== "attachment" || parsed.reference.sessionId === currentSessionId) return undefined;
  return { sessionId: parsed.reference.sessionId, ...(parsed.reference.name ? { name: parsed.reference.name } : {}) };
}

export function applyCrossSessionAttachmentPermission(
  decision: PermissionDecisionResult,
  target: CrossSessionAttachmentTarget | undefined,
): PermissionDecisionResult {
  if (!target || decision.decision === "deny") return decision;
  return {
    ...decision,
    decision: "ask",
    allowed: false,
    escalated: true,
    reason: target.name
      ? `Read “${target.name}”, a file attached in another task (${target.sessionId}). Only this read is allowed; each read asks again.`
      : `List the files attached in another task (${target.sessionId}). Only this read is allowed; each read asks again.`,
    ruleId: CROSS_SESSION_ATTACHMENT_RULE_ID,
    alwaysAsk: true,
  };
}
