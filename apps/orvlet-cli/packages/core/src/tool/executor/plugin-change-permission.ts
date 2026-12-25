// Plugin changes ask last, whatever allowed the call (specs/plugin-manager-tool.md "Approval"):
// PluginManager install/enable/disable/remove always reaches the user with Allow once and Deny,
// even in Full access, with a project allow rule, a PreToolUse allow or the command sandbox's
// automatic approval. A deny stays a deny.
import { PLUGIN_MANAGER_TOOL_NAME, isPluginManagerChangeAction } from "@orvlet/contracts";
import type { PermissionDecisionResult } from "../../permission/service.js";

export const PLUGIN_CHANGE_RULE_ID = "plugin-change";
export const PLUGIN_CHANGE_REASON = "Orvlet asks before changing plugins";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * True for a PluginManager call that would change plugins. A plan resolved as `noChange` does not
 * ask: its handler recomputes the plan and refuses if the state no longer matches.
 */
export function isPluginChangeCall(toolName: string, input: unknown): boolean {
  if (toolName !== PLUGIN_MANAGER_TOOL_NAME || !isRecord(input)) return false;
  if (!isPluginManagerChangeAction(input.action)) return false;
  const plan = isRecord(input.plan) ? input.plan : undefined;
  return !(plan?.noChange === true && plan.action === input.action);
}

export function applyPluginChangePermission(
  decision: PermissionDecisionResult,
  pluginChange: boolean,
): PermissionDecisionResult {
  if (!pluginChange || decision.decision === "deny") return decision;
  return {
    ...decision,
    decision: "ask",
    allowed: false,
    escalated: true,
    reason: PLUGIN_CHANGE_REASON,
    ruleId: PLUGIN_CHANGE_RULE_ID,
    riskLevel: "critical",
    alwaysAsk: true,
  };
}
