// ============================================================
// Tool Contract - shared tool declaration surface
// ============================================================

import type { RiskLevel } from "../interfaces/session.port.js";

export type ToolSideEffectScope =
  | "none"
  | "workspace"
  | "git"
  | "network"
  | "system"
  | "session"
  | "userInteraction";

/**
 * Write the side effects of the workspace: file system, git,
 * and anything that cannot be proven read-only from shell / host execution. `network`, `session`, `userInteraction`, `none` do not touch the workspace.
 * dynamic-workflow's import cache uses this judgment as "written first": a tool is called a writing one after analysis if `readOnly !== true`
 * and its scope falls in this set. This is because the output label (core) and its consuming
 * driver (bootstrap) must follow the same rule.
 */
export const WORKSPACE_MUTATING_SIDE_EFFECT_SCOPES: ReadonlySet<ToolSideEffectScope> = new Set<ToolSideEffectScope>([
  "workspace",
  "git",
  "system",
]);

/** Whether a tool call modifies the workspace, according to its resolved capabilities. Treat an unspecified scope as modifying the workspace: undeclared capabilities are not trusted. */
export function isWorkspaceMutatingToolCall(capability: {
  readOnly?: boolean | undefined;
  sideEffectScope?: ToolSideEffectScope | undefined;
}): boolean {
  if (capability.readOnly === true) return false;
  return capability.sideEffectScope === undefined
    ? true
    : WORKSPACE_MUTATING_SIDE_EFFECT_SCOPES.has(capability.sideEffectScope);
}

/**
 * Only serves the protocol itself and neither observes nor mutates the outside world's side effects: `session` returns the result / asks the caller
 * (the dynamic workflow's `submit_result`, `escalate` in this section), while `userInteraction` asks the user.
 */
const PROTOCOL_ONLY_SIDE_EFFECT_SCOPES: ReadonlySet<ToolSideEffectScope> = new Set<ToolSideEffectScope>([
  "session",
  "userInteraction",
]);

/**
 * One tool call **observes or mutates the outside world** (reads files, runs commands, accesses the network……).
 *
 * Division of labor with `isWorkspaceMutatingToolCall`: that predicate covers "writing" and decides when to close amend-resume the import cache;
 * this predicate covers "touching" and decides whether a cache item is **pure**—pure = can be answered from the instructions and the translation pre-check alone, and can still be served after the gate closes.
 * Reading is touching: the scope declared by `Read` is `none` (it has no side effect, but its answer depends on the workspace). So the decision is an exclusion
 * —Only the protocol (`session` / `userInteraction`) is excluded; the rest counts as touching, and an absent scope also counts as touching.
 */
export function isWorldTouchingToolCall(capability: {
  sideEffectScope?: ToolSideEffectScope | undefined;
}): boolean {
  return capability.sideEffectScope === undefined
    ? true
    : !PROTOCOL_ONLY_SIDE_EFFECT_SCOPES.has(capability.sideEffectScope);
}

export type ToolPermissionPatternSource =
  | "none"
  | "toolName"
  | "input"
  | "path"
  | "command"
  | "network"
  | "custom";

export type ToolResultBudgetStrategy = "inline" | "truncate" | "artifact";

export type ToolExecutionMode = "client" | "providerNative";

export interface ProviderNativeToolSpec {
  kind: "provider_native";
  logicalName: string;
  providerToolName: string;
  providerIds?: string[];
  args?: Record<string, unknown>;
  fallback: "disabled";
}

export interface ToolPermissionSpec {
  permission: string;
  reason: string;
  riskLevel: RiskLevel;
  sideEffectScope: ToolSideEffectScope;
  needsApproval: boolean;
  patternSources: ToolPermissionPatternSource[];
  alwaysAllowPatternSources?: ToolPermissionPatternSource[];
  denyPriority: "beforeAsk" | "afterStaticAllow";
  /**
   * Requires explicit user approval in every permission mode. Unlike `needsApproval`, which
   * the permissive modes are allowed to short-circuit, this survives yolo's pass-through and
   * plan mode's read-only pass-through: the tool's unit of work is large enough that no
   * permissiveness setting should be able to run it unattended.
   *
   * It overrides allow-granting branches only, never deny-granting ones — an explicitly
   * disallowed tool stays denied.
   */
  alwaysAsk?: true;
  /**
   * Narrows the options offered when this tool asks. `allowAlways: false` suppresses the
   * persistent project rule: a tool whose input is different code on every call cannot
   * have a decision remembered without permanently disabling its gate. `"session"` swaps
   * the persistent rule for an in-memory, session-scoped one ("Always allow in this
   * session"): the gate stays closed for the rest of this runtime only, and every new
   * session (restart, cold resume, `/new`) asks again first.
   */
  askOptions?: { allowAlways: false | "session" };
  /**
   * Full access (yolo) does not skip this tool's prompt: in that mode the call is evaluated like
   * Build mode, so only a matching allow rule (or a session approval) runs it without asking.
   * Unlike `alwaysAsk`, project allow rules still apply (specs/device-tools.md).
   */
  fullAccessAsks?: true;
  /**
   * Shared permission rule key. Project rules stored under this key (instead of the tool name)
   * match every built-in tool that declares the same key, so one "always allow" decision covers a
   * family of tools (Computer Use: every action on one app). Only built-in tool entries carry a
   * permission spec, so an MCP tool cannot claim a key.
   */
  ruleKey?: string;
}

export interface ToolResultBudget {
  /** Inline UI/event threshold before a result should be summarized, truncated, or redirected. */
  maxInlineBytes: number;
  /**
   * Provider-visible inline threshold. For artifact strategy this is the threshold that triggers
   * artifact persistence; the successful <persisted-output> preview uses its own preview budget.
   */
  maxModelBytes: number;
  strategy: ToolResultBudgetStrategy;
  preview?: {
    maxBytes?: number;
    maxLines?: number;
    direction?: "head" | "tail";
  };
  artifact?: {
    enabled: boolean;
    retention?: "session" | "project" | "temporary";
  };
}

export interface NoToolTimeoutPolicy {
  kind: "none";
}

export interface TimedToolTimeoutPolicy {
  kind?: "timed";
  defaultMs: number;
  maxMs?: number;
  allowCallOverride: boolean;
  /**
   * Extra wall-clock budget reserved for cancellation and adapter cleanup after the
   * tool's own timeout. The user-facing timeout still comes from defaultMs/input.
   */
  cleanupGraceMs?: number;
}

export type ToolTimeoutPolicy = NoToolTimeoutPolicy | TimedToolTimeoutPolicy;

export interface ToolCancellationPolicy {
  supported: boolean;
  cleanup: "none" | "bestEffort" | "required";
  userVisibleMessage: string;
}

export interface ToolTracePolicy {
  required: true;
  propagateToAdapters: boolean;
  recordInput: "summary" | "full" | "none";
  recordOutput: "summary" | "full" | "none";
}

export interface ToolContractDeclaration {
  capability: string;
  executionMode?: ToolExecutionMode;
  providerNative?: ProviderNativeToolSpec;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  /**
   * Declares that `inputSchema` is **qualified** for provider strict models (Anthropic `strict: true`: constrained
   * decoding guarantees `tool_use.input` really satisfies the schema). Qualification only, not a requirement: the adapter, by provider /
   * model, decides whether to actually give up and is responsible for strict keywords that cannot be expressed in `description`. Absence means not strict.
   * The first user is dwf mono; the child agent typed `submit_result`.
   */
  strict?: boolean;
  requiresUserInteraction?: boolean;
  permission: ToolPermissionSpec;
  resultBudget: ToolResultBudget;
  timeout: ToolTimeoutPolicy;
  cancellation: ToolCancellationPolicy;
  trace: ToolTracePolicy;
}
