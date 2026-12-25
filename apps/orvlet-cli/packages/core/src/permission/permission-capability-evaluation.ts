import type { RiskLevel } from "@orvlet/contracts";
import type {
  PermissionContext,
  PermissionToolCapability,
  PermissionBehavior,
  PermissionDecisionResult,
  ResolvedPermissionCapability,
  PermissionEvaluationState,
} from "./permission-evaluation-contract.js";

export function getRiskLevel(state: PermissionEvaluationState, toolName: string, toolCapability?: PermissionToolCapability): RiskLevel {
    if (toolCapability?.riskLevel) {
      return toolCapability.riskLevel;
    }

    if (isReadOnlyTool(state, toolName)) {
      return "low";
    }

    if (isWriteTool(state, toolName)) {
      return "medium";
    }

    if (isDestructiveTool(state, toolName)) {
      return "high";
    }

    return "medium";
  }

function isReadOnlyTool(_state: PermissionEvaluationState, name: string): boolean {
    return new Set([
      "Read",
      "Glob",
      "Grep",
      "WebSearch",
      "ImageSearch",
      "WebFetch",
      "TodoRead",
      "TodoWrite",
      "AskUserQuestion",
      "Agent",
      "Task",
      "Skill",
    ]).has(name);
  }

function isWriteTool(_state: PermissionEvaluationState, name: string): boolean {
    return new Set(["Write", "Edit", "NotebookEdit", "ApplyPatch", "HashlineEdit", "Bash", "GenerateImage", "CreateDocument", "EditDocumentElements", "SpecCreate", "SpecEditFrontmatter"]).has(name);
  }

function isDestructiveTool(_state: PermissionEvaluationState, name: string): boolean {
    return new Set(["Bash"]).has(name);
  }

export function resolveCapability(state: PermissionEvaluationState,
    context: PermissionContext,
    toolCapability?: PermissionToolCapability,
  ): ResolvedPermissionCapability {
    return {
      allowedInPlanMode: toolCapability?.allowedInPlanMode ?? false,
      alwaysAsk:
        toolCapability?.permission?.alwaysAsk ?? toolCapability?.alwaysAsk ?? false,
      readOnly: toolCapability?.readOnly ?? isReadOnlyTool(state, context.toolName),
      destructive: toolCapability?.destructive ?? isDestructiveTool(state, context.toolName),
      requiresUserInteraction:
        toolCapability?.requiresUserInteraction ??
        (toolCapability?.permission?.sideEffectScope ?? toolCapability?.sideEffectScope) ===
          "userInteraction",
      sideEffectScope:
        toolCapability?.permission?.sideEffectScope ??
        toolCapability?.sideEffectScope ??
        (isReadOnlyTool(state, context.toolName) ? "none" : "workspace"),
      riskLevel:
        toolCapability?.permission?.riskLevel ??
        getRiskLevel(state, context.toolName, toolCapability),
      needsApproval:
        toolCapability?.permission?.needsApproval ??
        toolCapability?.needsApproval ??
        !isReadOnlyTool(state, context.toolName),
      permissionName: toolCapability?.permission?.permission,
      ...(toolCapability?.permission?.ruleKey ? { ruleKey: toolCapability.permission.ruleKey } : {}),
      ...(toolCapability?.commandSandboxAutoApprove ? { commandSandboxAutoApprove: true } : {}),
      ...(toolCapability?.commandSandboxEscape ? { commandSandboxEscape: true } : {}),
      ...(toolCapability?.mcpReadOnlyAutoApprove ? { mcpReadOnlyAutoApprove: true } : {}),
      ...(toolCapability?.permission?.fullAccessAsks ? { fullAccessAsks: true } : {}),
    };
  }

export function allow(state: PermissionEvaluationState,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason?: string,
  ): PermissionDecisionResult {
    return result(state, "allow", context, capability, ruleId, reason);
  }

export function ask(state: PermissionEvaluationState,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason: string,
  ): PermissionDecisionResult {
    return result(state, "ask", context, capability, ruleId, reason);
  }

export function deny(state: PermissionEvaluationState,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason: string,
  ): PermissionDecisionResult {
    return result(state, "deny", context, capability, ruleId, reason);
  }

function result(_state: PermissionEvaluationState,
    decision: PermissionBehavior,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason?: string,
  ): PermissionDecisionResult {
    return {
      decision,
      allowed: decision === "allow",
      escalated: decision === "ask",
      mode: context.mode,
      reason,
      riskLevel: capability.riskLevel,
      ruleId,
      sideEffectScope: capability.sideEffectScope,
      ...(capability.alwaysAsk ? { alwaysAsk: true } : {}),
    };
  }
