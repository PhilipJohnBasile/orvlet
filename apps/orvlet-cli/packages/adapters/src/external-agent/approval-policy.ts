// Opt-in, mode-aware answers to an external agent's approval requests (specs/external-agents.md,
// "Approvals", row 3098). Off by default: the default stays "always ask". When the user turns it on, the
// task's permission mode decides which requests are answered without waiting, and every approval made
// this way is announced in the timeline.
import type { ExternalAgentToolKind, ExternalAgentTurnHandlers } from "@orvlet/contracts";

export type ExternalAgentApprovalMode = "ask" | "acceptEdits" | "auto" | "full";

export interface ExternalAgentApprovalPolicy {
  enabled: boolean;
  mode: ExternalAgentApprovalMode;
}

const READS: ReadonlySet<ExternalAgentToolKind> = new Set(["read", "search", "think"]);
const EDITS: ReadonlySet<ExternalAgentToolKind> = new Set(["edit", "delete", "move"]);

const MODE_LABELS: Record<ExternalAgentApprovalMode, string> = {
  ask: "Ask",
  acceptEdits: "Accept edits",
  auto: "Auto",
  full: "Full access",
};

/**
 * Answers a request from the policy, or returns undefined to ask the user. Only a one-time allow is ever
 * chosen: "always" and session-wide options are never selected on the user's behalf.
 */
export function decideByPolicy(
  policy: ExternalAgentApprovalPolicy | undefined,
  kind: ExternalAgentToolKind,
): "allow_once" | undefined {
  if (!policy?.enabled) return undefined;
  if (READS.has(kind)) return "allow_once";
  switch (policy.mode) {
    case "ask":
      return undefined;
    case "acceptEdits":
      return EDITS.has(kind) ? "allow_once" : undefined;
    case "auto":
    case "full":
      return "allow_once";
  }
}

/** Handlers whose permission requests consult the policy first; everything else is unchanged. */
export function withApprovalPolicy(
  handlers: ExternalAgentTurnHandlers,
  policy: (() => ExternalAgentApprovalPolicy | undefined) | undefined,
  title: string,
): ExternalAgentTurnHandlers {
  if (!policy) return handlers;
  return {
    ...handlers,
    requestPermission: async (request, signal) => {
      const current = policy();
      // Only a request that offers a one-time allow can be answered by the policy.
      const answer = request.hasAllowOnce ? decideByPolicy(current, request.toolCall.kind) : undefined;
      if (!answer || !current) return handlers.requestPermission(request, signal);
      if (!READS.has(request.toolCall.kind)) {
        handlers.onNotice(`${title}: approved "${request.toolCall.title}" automatically (${MODE_LABELS[current.mode]}).`);
      }
      return answer;
    },
  };
}
