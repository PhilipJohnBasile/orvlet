import type { PermissionRuleset } from "@orvlet/contracts";
import type { ToolPermissionRulePolicy } from "../tool/types.js";
import { projectDenyReason } from "./rule-reasons.js";
import type {
  PermissionContext,
  PermissionDecisionResult,
  ResolvedPermissionCapability,
  PermissionEvaluationState,
} from "./permission-evaluation-contract.js";
import {
  matchesProjectRules,
  reportedProjectRule,
  isOwnedWorkflowAmend,
} from "./permission-rule-evaluation.js";
import {
  allow,
  ask,
  deny,
} from "./permission-capability-evaluation.js";

export function checkAlwaysAsk(state: PermissionEvaluationState,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    projectRules?: PermissionRuleset | null,
    rulePolicy?: ToolPermissionRulePolicy,
  ): PermissionDecisionResult {
    if (context.mode === "auto") {
      return deny(state,
        context,
        capability,
        "mode.auto.unimplemented",
        "Auto mode is reserved but not implemented yet",
      );
    }
    if (state.config.disallowedTools.has(context.toolName)) {
      return deny(state,
        context,
        capability,
        "rule.disallowedTools",
        `Tool ${context.toolName} is explicitly disallowed`,
      );
    }
    if (matchesProjectRules(state, projectRules, "deny", context, rulePolicy, capability.ruleKey)) {
      return deny(state,
        context,
        capability,
        "rule.project.deny",
        projectDenyReason(
          context.toolName,
          reportedProjectRule(state, projectRules, "deny", context, rulePolicy, capability.ruleKey),
        ),
      );
    }
    // Turbo mode (specs/command-sandbox.md, "Turbo") bypasses the always-ask gate;
    // the hard denies above still apply.
    if (context.mode === "turbo") {
      return allow(state,
        context,
        capability,
        "mode.turbo",
        "Turbo mode bypasses the always-ask gate",
      );
    }
    // Session approval is after hard denies and before ask. A match allows without
    // emitting a permission event, consistently across yolo, plan and build modes.
    if (
      matchesProjectRules(state, state.sessionRules, "allow", context, rulePolicy, capability.ruleKey)
    ) {
      return allow(state,
        context,
        capability,
        "rule.session.allow",
        `Tool ${context.toolName} was allowed for this session`,
      );
    }
    // An amendment may be preapproved only when its predecessor run was started
    // by this session and was not explicitly stopped by the user. Like session
    // rules, this check is after hard denies and before ask, independent of mode.
    // resolveInput supplies predecessor facts from the journal's parent session
    // and stop reason, so ownership survives restart without mutable grant state.
    // Other sessions' runs and user-stopped runs still ask: ownership, not merely
    // the presence of a predecessor field, is the authority.
    if (isOwnedWorkflowAmend(state, context)) {
      return allow(state,
        context,
        capability,
        "rule.session.workflowOwner",
        `Tool ${context.toolName} amends a run this session started`,
      );
    }
    return ask(state,
      context,
      capability,
      "tool.alwaysAsk",
      `Tool ${context.toolName} always requires explicit approval`,
    );
  }

export function checkPlanMode(state: PermissionEvaluationState,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): PermissionDecisionResult {
    if (capability.readOnly && !capability.destructive) {
      return allow(state,
        context,
        capability,
        "mode.plan.readOnly",
        "Plan mode allows read-only tool execution",
      );
    }

    if (isMcpToolCapability(state, capability) && !capability.destructive) {
      return allow(state,
        context,
        capability,
        "mode.plan.mcp",
        "Plan mode allows non-destructive MCP tool execution",
      );
    }

    if (
      capability.allowedInPlanMode &&
      capability.sideEffectScope === "session" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return allow(state,
        context,
        capability,
        "mode.plan.explicitSessionCapability",
        "Plan mode allows this explicit non-destructive session control action",
      );
    }

    return deny(state,
      context,
      capability,
      "mode.plan.nonReadOnly",
      "Plan mode only allows read-only, non-destructive tools",
    );
  }

function isMcpToolCapability(_state: PermissionEvaluationState, capability: ResolvedPermissionCapability): boolean {
    return capability.permissionName === "mcp";
  }

export function checkBuildMode(state: PermissionEvaluationState,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): PermissionDecisionResult {
    if (capability.readOnly && !capability.destructive && !capability.needsApproval) {
      return allow(state,
        context,
        capability,
        "mode.build.readOnly",
        "Build mode allows read-only tools",
      );
    }

    if (capability.riskLevel === "critical") {
      return ask(state,
        context,
        capability,
        "mode.build.criticalRisk",
        "Critical risk tools require explicit approval",
      );
    }

    if (capability.riskLevel === "high" && !state.config.autoApproveHighRisk) {
      return ask(state,
        context,
        capability,
        "mode.build.highRisk",
        "High risk tools require explicit approval",
      );
    }

    if (
      capability.sideEffectScope === "session" &&
      capability.riskLevel === "low" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return allow(state,
        context,
        capability,
        "mode.build.sessionState",
        "Build mode allows low-risk session-local state updates",
      );
    }

    if (
      capability.needsApproval ||
      capability.destructive ||
      capability.sideEffectScope !== "none"
    ) {
      return ask(state,
        context,
        capability,
        "mode.build.sideEffect",
        "Tool has side effects and requires approval",
      );
    }

    return allow(state,
      context,
      capability,
      "mode.build.lowRisk",
      "Build mode allows low-risk tool execution",
    );
  }

export function checkEditMode(state: PermissionEvaluationState,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): PermissionDecisionResult {
    if (capability.permissionName === "edit" && capability.sideEffectScope === "workspace") {
      return allow(state,
        context,
        capability,
        "mode.edit.fileEdit",
        "Edit mode allows file edit tools",
      );
    }

    return checkBuildMode(state, context, capability);
  }
