// Which permission answers need Touch ID (or a confirmation) first, and the fallback logic
// (specs/tool-approvals.md, "Touch ID for high-risk approvals"). Verification never replaces the
// approval: a failed or cancelled check sends nothing and the panel stays open.
import {
  WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID,
  type HighRiskApprovalVerificationRequest,
  type HighRiskApprovalVerificationResult,
  type OrvletPermissionOption,
} from "@orvlet/shared";
import { PERMISSION_FULL_ACCESS_OPTION_ID } from "@orvlet/shared/orvlet-protocol-v4";
import { getPermissionOptionDisplayKind } from "./permissionRequest.js";
import { PLUGIN_CHANGE_PERMISSION_REASON } from "./permissionPluginChange.js";

const HIGH_RISK_REASON_PATTERN = /\b(high|critical) risk tools? require/i;

export type HighRiskApprovalCategory = "alwaysAllow" | "fullAccess" | "sandboxEscape" | "highRisk";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Finds `dangerouslyDisableSandbox: true` in the tool input, wherever the request carries it. */
export function requestLeavesCommandSandbox(input: unknown): boolean {
  if (!isRecord(input)) return false;
  if (input.dangerouslyDisableSandbox === true) return true;
  for (const key of ["rawInput", "input", "toolInput"] as const) {
    const nested = input[key];
    if (isRecord(nested) && nested.dangerouslyDisableSandbox === true) return true;
  }
  return false;
}

/**
 * The reason a choice needs verification, or null. Deny choices never need it.
 */
export function classifyHighRiskApproval(input: {
  option: Pick<OrvletPermissionOption, "optionId" | "kind">;
  toolInput: unknown;
  policyReason?: string | null;
}): HighRiskApprovalCategory | null {
  if (input.option.optionId === PERMISSION_FULL_ACCESS_OPTION_ID) return "fullAccess";
  // Full access for a workflow run's actors (specs/dynamic-workflows.md) verifies like Full access.
  if (input.option.optionId === WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID) return "fullAccess";
  const kind = getPermissionOptionDisplayKind(input.option.kind);
  if (kind !== "allowOnce" && kind !== "allowAlways") return null;
  if (kind === "allowAlways") return "alwaysAllow";
  if (requestLeavesCommandSandbox(input.toolInput)) return "sandboxEscape";
  if (input.policyReason && HIGH_RISK_REASON_PATTERN.test(input.policyReason)) return "highRisk";
  // A plugin change (specs/plugin-manager-tool.md) is high risk: no notification button answers it.
  if (input.policyReason?.trim() === PLUGIN_CHANGE_PERMISSION_REASON) return "highRisk";
  return null;
}

/** Completes "Orvlet wants to …" in the Touch ID prompt. */
export function verificationReasonFor(category: HighRiskApprovalCategory): string {
  switch (category) {
    case "alwaysAllow":
      return "always allow this action";
    case "fullAccess":
      return "grant Full access to this task";
    case "sandboxEscape":
      return "run a command outside the sandbox";
    case "highRisk":
      return "approve a high-risk action";
  }
}

type Verify = (
  request: HighRiskApprovalVerificationRequest,
) => Promise<HighRiskApprovalVerificationResult>;

/**
 * Returns true when the answer may be sent. With the setting off or no category, nothing is asked.
 * On a platform without the desktop verification (web, mobile) the step is skipped. Any error or
 * cancel means "do not send".
 */
export async function verifyBeforeApproval(input: {
  enabled: boolean;
  category: HighRiskApprovalCategory | null;
  verify: Verify | undefined;
}): Promise<boolean> {
  if (!input.enabled || !input.category) return true;
  if (!input.verify) return true;
  try {
    const result = await input.verify({ reason: verificationReasonFor(input.category) });
    return result.approved === true;
  } catch {
    return false;
  }
}
