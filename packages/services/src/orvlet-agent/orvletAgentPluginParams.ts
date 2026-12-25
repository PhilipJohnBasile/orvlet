import type {
  OrvletAgentMcpServer,
  OrvletAutomationScheduleRule,
  OrvletAutomationRunBudget,
  OrvletAutomationEventTrigger,
  OrvletAutomationCatchUpPolicy,
  OrvletAutomationCreateParams,
  OrvletMcpListMode,
  ModelSelection,
} from "@orvlet/shared";

export interface OrvletAgentWorkspaceTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Session identity of the remote workspace during operation; used only for isolation/Router and cannot replace workspacePath. */
  remoteSessionId?: string;
}

export interface OrvletAgentPluginViewParams extends OrvletAgentWorkspaceTarget {
  configScope?: "user" | "workspace";
}

export interface OrvletAgentListMcpServerStatusesParams extends OrvletAgentWorkspaceTarget {
  mcpServers?: OrvletAgentMcpServer[];
  mode?: OrvletMcpListMode;
  /** False: report a timeout instead of retrying once on a newly started status process. */
  timeoutRetry?: boolean;
}

export interface OrvletAgentAddPluginMarketplaceParams extends OrvletAgentWorkspaceTarget {
  dryRun?: boolean;
  operationId?: string;
  source: string;
}

export interface OrvletAgentRemovePluginMarketplaceParams extends OrvletAgentWorkspaceTarget {
  marketplace: string;
}

export type OrvletAgentRestoreDefaultPluginMarketplacesParams = OrvletAgentWorkspaceTarget;

export interface OrvletAgentUpdatePluginMarketplaceParams extends OrvletAgentWorkspaceTarget {
  marketplace?: string;
  operationId?: string;
}

export interface OrvletAgentInstallPluginParams extends OrvletAgentWorkspaceTarget {
  reviewContent?: boolean;
  contentReviewId?: string;
  dryRun?: boolean;
  marketplace: string;
  operationId?: string;
  pluginName: string;
  scope?: "user" | "workspace";
}

export interface OrvletAgentCancelPluginOperationParams {
  operationId: string;
}

export interface OrvletAgentUninstallPluginParams extends OrvletAgentWorkspaceTarget {
  marketplace?: string;
  pluginId?: string;
  pluginName?: string;
  removeCache?: boolean;
}

export interface OrvletAgentUpdatePluginParams extends OrvletAgentWorkspaceTarget {
  reviewContent?: boolean;
  contentReviewId?: string;
  pluginId?: string;
  marketplace?: string;
}

export interface OrvletAgentRestoreBuiltinPluginParams extends OrvletAgentWorkspaceTarget {
  reviewContent?: boolean;
  contentReviewId?: string;
  pluginId: string;
}

export interface OrvletAgentConfigurePluginParams extends OrvletAgentWorkspaceTarget {
  clearOptionKeys?: string[];
  dryRun?: boolean;
  options: Record<string, unknown>;
  pluginId: string;
  scope?: "user" | "workspace";
}

export interface OrvletAgentResetPluginConfigParams extends OrvletAgentWorkspaceTarget {
  pluginId: string;
  scope?: "user" | "workspace";
}

export interface OrvletAgentValidatePluginParams extends OrvletAgentWorkspaceTarget {
  marketplace?: string;
  pluginName?: string;
  source?: string;
}

export interface OrvletAgentDescribePluginParams extends OrvletAgentWorkspaceTarget {
  marketplace: string;
  pluginName: string;
}

export interface OrvletAgentSetPluginEnabledParams extends OrvletAgentWorkspaceTarget {
  enabled: boolean;
  operationId?: string;
  pluginId: string;
  scope?: "user" | "workspace";
}

// Plugin reference to the Dialogue catalog:
// with sessionId → the session-owned Colded catalog (must point to the workspace client that holds the session);
// without it → the workspace's current catalog (for the new draft Picker).
export interface OrvletAgentPluginReferenceCatalogParams extends OrvletAgentWorkspaceTarget {
  sessionId?: string;
}

// Composer Skill catalog: same reference as Plugin; sessionId distinguishes the workspace's current catalog, and
// is unrelated to the resident Session runtime; it does not involve the Settings management directory.
export interface OrvletAgentSkillReferenceCatalogParams extends OrvletAgentWorkspaceTarget {
  sessionId?: string;
}

// ---- Scheduled task (automation) parameter management ----

export interface OrvletAgentCreateAutomationParams extends OrvletAgentWorkspaceTarget {
  contextMode?: import("@orvlet/shared").AutomationContextMode;
  /** Runs on a user-owned runner the user chose (specs/runner-scheduled-automations-row1361.md). */
  executionTarget?: import("@orvlet/shared").AutomationExecutionTarget;
  /** An idle-time task the user submitted (specs/idle-time-tasks.md). */
  idleConditions?: import("@orvlet/shared").IdleTaskConditions;
  title: string;
  cronExpr: string;
  relativeDelayMinutes?: number;
  prompt: string;
  outputSchema?: Record<string, unknown>;
  modelSelection?: ModelSelection;
  mode?: string;
  recurring?: boolean;
  maxRuns?: number;
  endAt?: number;
  scheduleRule?: OrvletAutomationScheduleRule;
  budget?: OrvletAutomationRunBudget;
  /** Event trigger instead of a schedule (specs/automation-triggers.md). */
  eventTrigger?: OrvletAutomationEventTrigger;
  /** Missed-run behaviour (specs/scheduled-tasks.md); absent means run-once. */
  catchUpPolicy?: OrvletAutomationCatchUpPolicy;
  /** Interval carrier (every N hours, …); see OrvletAutomationCreateParams. */
  intervalUnit?: OrvletAutomationCreateParams["intervalUnit"];
  interval?: number;
  /** RFC 5545 recurrence rule instead of cron (specs/scheduled-tasks.md, "Recurrence rules"). */
  rrule?: string;
  /** More projects the task runs in (specs/scheduled-tasks.md, "Several projects"). */
  extraProjects?: import("@orvlet/shared").OrvletAutomationProjectTarget[];
  /** No schedule: the task runs only from Run now. */
  manualOnly?: boolean;
  /** Optional base branch: each run starts in a worktree made from it (ledger row 3219). */
  baseBranch?: string;
}

export interface OrvletAgentUpdateAutomationParams extends OrvletAgentWorkspaceTarget {
  contextMode?: import("@orvlet/shared").AutomationContextMode;
  automationId: string;
  title?: string;
  cronExpr?: string;
  prompt?: string;
  outputSchema?: Record<string, unknown> | null;
  modelSelection?: ModelSelection | null;
  mode?: string | null;
  recurring?: boolean;
  maxRuns?: number | null;
  endAt?: number | null;
  scheduleRule?: OrvletAutomationScheduleRule | null;
  scheduleEditedByUser?: boolean;
  /** undefined=not modified; null=no budget (specs/model-cost-and-budgets.md). */
  budget?: OrvletAutomationRunBudget | null;
  /** undefined=not modified; null=back to a schedule (specs/automation-triggers.md). */
  eventTrigger?: OrvletAutomationEventTrigger | null;
  /** undefined=not modified (specs/scheduled-tasks.md). */
  catchUpPolicy?: OrvletAutomationCatchUpPolicy;
  /** null dismisses the "missed" notice. */
  missedRunAt?: null;
  /** Text: use this RFC 5545 rule; null: back to cron. */
  rrule?: string | null;
  /** undefined: unchanged; null or []: only the task's own workspace. */
  extraProjects?: import("@orvlet/shared").OrvletAutomationProjectTarget[] | null;
  /** true: Run now only; false: scheduled again (send the schedule too). */
  manualOnly?: boolean;
  /** undefined: unchanged; null or "": no base branch (ledger row 3219). */
  baseBranch?: string | null;
  /** undefined: unchanged; taskId: move scheduled task to another thread; null: detach to standalone. */
  targetTaskId?: string | null;
  /** Repeat carrier (every N hours, …); see OrvletAutomationUpdateParams. */
  intervalUnit?: import("@orvlet/shared").OrvletAutomationIntervalUnit;
  interval?: number;
}

export interface OrvletAgentAutomationIdParams extends OrvletAgentWorkspaceTarget {
  automationId: string;
}

export interface OrvletAgentSetAutomationEnabledParams extends OrvletAgentWorkspaceTarget {
  automationId: string;
  enabled: boolean;
}

export interface OrvletAgentDeleteAutomationRunParams extends OrvletAgentWorkspaceTarget {
  runId: string;
}
