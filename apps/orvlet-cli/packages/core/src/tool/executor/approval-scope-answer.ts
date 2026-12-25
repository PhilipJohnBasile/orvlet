// Editable approval scope at the persistence point (specs/tool-approvals.md, "Editable approval
// scope"): an "Always allow" answer that carries an edited pattern is validated against the core's
// own request (tool, input, working folder, options policy, risk) and then stores exactly one rule
// with that pattern. Anything that fails stores nothing and the call is approved once.
import type { PermissionBrokerResult, PermissionOptionsPolicy } from "@orvlet/contracts";
import { validateApprovalScope } from "../../permission/approval-scope.js";

export function applyEditedApprovalScope(
  result: PermissionBrokerResult,
  request: {
    toolName: string;
    input: unknown;
    workingDirectory?: string;
    optionsPolicy?: PermissionOptionsPolicy;
    riskLevel?: string;
  },
): PermissionBrokerResult {
  const scope = result.approvalScope;
  if (!scope) return result;
  const { approvalScope: _approvalScope, ...rest } = result;
  // Only an allow that would have stored a project rule may store the edited one instead.
  if (rest.decision !== "allow" || !rest.permissionUpdates?.length || typeof scope.ruleContent !== "string") {
    return rest;
  }
  const validation = validateApprovalScope({ ...request, ruleContent: scope.ruleContent });
  if (!validation.ok) {
    const { permissionUpdates: _dropped, ...once } = rest;
    return { ...once, reason: `Approved once; the edited rule was not saved: ${validation.message}` };
  }
  return {
    ...rest,
    permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [validation.rule] }],
    reason: "Approved for this project with an edited rule",
  };
}
