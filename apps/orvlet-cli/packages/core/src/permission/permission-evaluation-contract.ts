import type {
  CollaborationMode,
  ModelToolSideEffectScope,
  PermissionRuleset,
  RiskLevel,
  ToolPermissionSpec,
} from "@orvlet/contracts";

export const WORKFLOW_DRAFT_PREAPPROVED_RULE_ID = "tool.workflowDraft.preapproved";

/** Rule identifier for browser-only node_repl cells covered by a per-task site grant. */
export const BROWSER_SITE_GRANT_RULE_ID = "session.browserSite";
export const BROWSER_PROJECT_FILES_RULE_ID = "browser.projectFiles";

/** Reason recorded when a site grant approves a call (and when the user grants one). */
export function browserSiteGrantReason(origin: string): string {
  return `Allowed for ${origin} in this task`;
}

export interface PermissionContext {
  toolName: string;
  input: unknown;
  riskLevel: RiskLevel;
  mode: CollaborationMode;
  planEnabled?: boolean;
  prePlanMode?: Exclude<CollaborationMode, "plan">;
  /**
   * Set when the session runs a read-only main-agent profile (specs/agent-profiles.md): every tool
   * call that is not read-only is denied before any mode, rule or Full access is considered.
   */
  readOnlyProfileName?: string;
  /**
   * Session working directory, used to resolve relative draft-write destinations.
   * Optional: callers without it still follow all other permission checks and do
   * not lose an approval requirement merely because this field is absent.
   */
  workingDirectory?: string;
  /**
   * Last known http(s) origin of this task's browser tab, tracked by the CLI process from browser
   * command results. Only used for the per-site approval of node_repl `js` cells; unknown asks.
   */
  browserTabOrigin?: string;
  /**
   * Origins where the user set Browse to "Always allow" in Settings > Browser (row 1806): a node_repl
   * `js` cell the analyzer proves browser-only on such an origin needs no approval. Same rule id and
   * the same runtime restriction to that origin as a per-task site grant.
   */
  browserSiteAlwaysAllowed?: (origin: string) => boolean;
  /**
   * The cell is a browser-only step that opens only files of this project (row 1771, computed by the
   * permission flow from the cell and the real paths): it needs no approval in Ask before changes
   * and Edit automatically.
   */
  browserProjectFilesOnly?: boolean;
  /**
   * The workspace volume ignores case (specs/tool-approvals.md, "Path rules for file tools"): deny
   * and ask rules of file tools then also match case variants of a path. Allow rules stay exact.
   */
  caseInsensitivePaths?: boolean;
}

/** What a read-only profile may call: the plan-mode read-only set without the MCP exception. */
export function isReadOnlyProfileCapability(capability: {
  readOnly: boolean;
  destructive: boolean;
  allowedInPlanMode: boolean;
  sideEffectScope: string;
  needsApproval: boolean;
}): boolean {
  if (capability.destructive) return false;
  if (capability.readOnly) return true;
  return (
    capability.allowedInPlanMode &&
    capability.sideEffectScope === "session" &&
    !capability.needsApproval
  );
}

export interface PermissionToolCapability {
  allowedInPlanMode?: boolean;
  alwaysAsk?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
  requiresUserInteraction?: boolean;
  sideEffectScope?: ModelToolSideEffectScope;
  riskLevel?: RiskLevel;
  needsApproval?: boolean;
  permission?: ToolPermissionSpec;
  /** Bash command that runs in an enforced command sandbox with automatic approval switched on. */
  commandSandboxAutoApprove?: boolean;
  /** Bash command that asks to run outside an enforced command sandbox. */
  commandSandboxEscape?: boolean;
  /**
   * An MCP tool its server declares read-only, on a server the user set to run read-only tools
   * without asking (specs/approval-controls.md, "Read-only MCP tools").
   */
  mcpReadOnlyAutoApprove?: boolean;
}

/** Rule id of an MCP read-only tool allowed by its server's "read-only tools without asking" setting. */
export const MCP_READ_ONLY_AUTO_APPROVE_RULE_ID = "mcp.readOnlyAutoApprove";

/** Rule id of the ask for running a command outside an enforced command sandbox. */
export const COMMAND_SANDBOX_ESCAPE_RULE_ID = "sandbox.escape";

export type PermissionBehavior = "allow" | "ask" | "deny";

export interface PermissionDecisionResult {
  decision: PermissionBehavior;
  allowed: boolean;
  reason?: string;
  modifiedInput?: unknown;
  escalated: boolean;
  mode: CollaborationMode;
  ruleId: string;
  riskLevel: RiskLevel;
  sideEffectScope?: ModelToolSideEffectScope;
  /**
   * This ask comes from the tool's alwaysAsk declaration, not mode/rule inference.
   * Downstream PreToolUse allow overrides use this structured flag to preserve
   * non-overridable confirmation rather than matching a ruleId string.
   */
  alwaysAsk?: boolean;
  /** Origin whose per-task site grant allowed this call (ruleId `session.browserSite` only). */
  browserSiteOrigin?: string;
}

// -----------------------------------------------
// Permission Service
// -----------------------------------------------

export interface ResolvedPermissionCapability {
  allowedInPlanMode: boolean;
  alwaysAsk: boolean;
  readOnly: boolean;
  destructive: boolean;
  requiresUserInteraction: boolean;
  sideEffectScope: ModelToolSideEffectScope;
  riskLevel: RiskLevel;
  needsApproval: boolean;
  permissionName?: string;
  /** Shared rule key declared by a built-in tool family (ToolPermissionSpec.ruleKey). */
  ruleKey?: string;
  commandSandboxAutoApprove?: boolean;
  commandSandboxEscape?: boolean;
  mcpReadOnlyAutoApprove?: boolean;
  /** Yolo does not skip this tool's prompt (ToolPermissionSpec.fullAccessAsks). */
  fullAccessAsks?: boolean;
}

// -----------------------------------------------
// Configuration
// -----------------------------------------------

export interface PermissionConfig {
  allowedTools: Set<string>;
  disallowedTools: Set<string>;
  autoApproveHighRisk: boolean;
  allowMediumRiskInAutoMode: boolean;
  /** Restricted mode: the project's saved "always allow" rules are not consulted. */
  ignoreSavedAllowRules?: boolean;
}

export const defaultPermissionConfig: PermissionConfig = {
  allowedTools: new Set(),
  disallowedTools: new Set(),
  autoApproveHighRisk: false,
  allowMediumRiskInAutoMode: false,
};

export interface PermissionEvaluationState {
  readonly config: PermissionConfig;
  readonly sessionRules: PermissionRuleset;
  matchBrowserSiteGrant(context: PermissionContext): string | undefined;
}
