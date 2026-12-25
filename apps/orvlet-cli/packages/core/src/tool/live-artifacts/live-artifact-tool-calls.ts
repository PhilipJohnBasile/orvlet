import type { PermissionDecisionResult } from "../../permission/service.js";

/**
 * Tool calls a live artifact requested (specs/live-artifacts.md). The protocol operation records
 * each call id here before the call enters the normal executor; the permission flow then forces
 * the approval prompt for it whatever the mode, rules or hooks decided, unless the user's
 * per-artifact rule allows the tool. Denies always stay denies.
 */

export interface LiveArtifactToolCallMark {
  artifactTitle: string;
  allowedByArtifactRule: boolean;
}

const liveArtifactCalls = new Map<string, LiveArtifactToolCallMark>();
const MAX_TRACKED_CALLS = 256;

export const LIVE_ARTIFACT_CALL_PREFIX = "artifact_";
export const LIVE_ARTIFACT_ASK_RULE_ID = "artifact.ask";
export const LIVE_ARTIFACT_RULE_ALLOW_ID = "artifact.rule.allow";

export function markLiveArtifactToolCall(toolCallId: string, mark: LiveArtifactToolCallMark): () => void {
  if (liveArtifactCalls.size >= MAX_TRACKED_CALLS) {
    const oldest = liveArtifactCalls.keys().next().value;
    if (oldest !== undefined) liveArtifactCalls.delete(oldest);
  }
  liveArtifactCalls.set(toolCallId, { ...mark });
  return () => {
    liveArtifactCalls.delete(toolCallId);
  };
}

export function getLiveArtifactToolCall(toolCallId: string | undefined): LiveArtifactToolCallMark | undefined {
  return toolCallId === undefined ? undefined : liveArtifactCalls.get(toolCallId);
}

/**
 * Final permission decision for a live artifact call. Deny stays deny. An ask that no per-artifact
 * rule may skip (a secret-file read, a folder outside the project) stays as it is. Otherwise the per-artifact rule allows, and
 * everything else, including Full access, project or session allow rules and hook allows, asks.
 */
export function applyLiveArtifactPermission(
  decision: PermissionDecisionResult,
  mark: LiveArtifactToolCallMark | undefined,
  /** An ask no per-artifact rule may skip: a secret-file read or a folder outside the project. */
  options: { keepAsk: boolean },
): PermissionDecisionResult {
  if (!mark || decision.decision === "deny") return decision;
  if (options.keepAsk && decision.decision === "ask") return decision;
  if (mark.allowedByArtifactRule) {
    return {
      ...decision,
      allowed: true,
      decision: "allow",
      ruleId: LIVE_ARTIFACT_RULE_ALLOW_ID,
      reason: `Always allowed for the page ${mark.artifactTitle}`,
    };
  }
  return {
    ...decision,
    allowed: false,
    decision: "ask",
    ruleId: LIVE_ARTIFACT_ASK_RULE_ID,
    reason: `The page ${mark.artifactTitle} (a live artifact) wants to run this tool`,
  };
}
