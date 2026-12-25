// Reasons on permission rules (specs/tool-approvals.md, "Rule reasons and the rule tester"): the
// text the model receives when a deny rule with a reason denies a call, and the prompt line of an
// ask rule with a reason.

import { PERMISSION_RULE_REASON_MAX_LENGTH, type PermissionRuleValue } from "@orvlet/contracts";

/** The rule's reason, trimmed and bounded, or undefined. */
export function permissionRuleReason(rule: PermissionRuleValue | undefined): string | undefined {
  const reason = typeof rule?.reason === "string" ? rule.reason.replace(/\s+/gu, " ").trim() : "";
  return reason ? reason.slice(0, PERMISSION_RULE_REASON_MAX_LENGTH) : undefined;
}

/** What the model receives for a call a project deny rule denied. */
export function projectDenyReason(toolName: string, rule: PermissionRuleValue | undefined): string {
  const reason = permissionRuleReason(rule);
  return reason
    ? `Denied by your rule: ${reason}`
    : `Tool ${toolName} is denied by project permission rules`;
}

/** How the ask reason of a project ask rule with a reason starts. */
export const PROJECT_ASK_REASON_PREFIX = "Your rule asks first: ";

/** The policy reason of an ask a project ask rule caused. */
export function projectAskReason(toolName: string, rule: PermissionRuleValue | undefined): string {
  const reason = permissionRuleReason(rule);
  return reason
    ? `${PROJECT_ASK_REASON_PREFIX}${reason}`
    : `Tool ${toolName} requires approval by project permission rules`;
}

/**
 * The first of `matching` that has a reason, else the first; `matching` holds the rules that match
 * the call on their own, in list order.
 */
export function pickReportedRule(
  matching: readonly PermissionRuleValue[],
): PermissionRuleValue | undefined {
  return matching.find((rule) => permissionRuleReason(rule) !== undefined) ?? matching[0];
}
