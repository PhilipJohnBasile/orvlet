// Restricted profile (specs/restricted-profile.md): tools the profile turns off are refused here,
// after every other check, from the profile file read for this call. No mode (Full access included),
// rule, hook, approval or session grant releases the refusal; a deny stays a deny.
import { APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { loadEffectiveRestrictedProfile } from "@orvlet/shared/managed-requirements-node";
import { restrictedProfileCallRefusal } from "@orvlet/shared/restricted-profile";
import type { PermissionDecisionResult } from "../../permission/service.js";

export const RESTRICTED_PROFILE_RULE_ID = "restrictedProfile";

/** The refusal for this call under the profile of this machine, or null (before any prompt). */
export async function resolveRestrictedProfileToolRefusal(toolName: string, input: unknown, sessionId: string): Promise<string | null> {
  const restricted = restrictedProfileCallRefusal(await loadEffectiveRestrictedProfile(), toolName, input, Date.now(), sessionId);
  return restricted ?? workOfflineDelegationRefusal(toolName);
}

/** Work offline refuses a delegation to another machine before any prompt (specs/multi-ai-chat.md, row 3230). */
export function workOfflineDelegationRefusal(toolName: string): string | null {
  if (toolName !== APP_CONTROL_TOOL_NAMES.delegateTask || !currentOfflineModeState()?.isOffline()) return null;
  return "Work offline is on, so this task cannot be delegated to another machine. Use a local model or turn Work offline off.";
}

export function applyRestrictedProfilePermission(
  decision: PermissionDecisionResult,
  refusal: string | null,
): PermissionDecisionResult {
  if (!refusal) return decision;
  return { ...decision, decision: "deny", allowed: false, escalated: false, reason: refusal, ruleId: RESTRICTED_PROFILE_RULE_ID };
}
