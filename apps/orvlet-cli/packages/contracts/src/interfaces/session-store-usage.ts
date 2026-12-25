import type {
  MessageId,
  SessionId,
  ToolCallId,
  TraceId,
  TurnId,
} from "./shared.js";
import type { ModelId, ModelProviderId, ModelToolSideEffectScope } from "../model/index.js";
import type { PromptCacheMissCause, PromptCacheMissUsage } from "@orvlet/shared";
import type { SessionTaskType } from "./session-store-identities.js";

export type UsageQuerySource =
  | "main_turn"
  | "compact"
  | "session_title"
  | "goal_completion_verification"
  | "subagent"
  | "workflow_child"
  | "unknown";

export type UsageStatus = "running" | "completed" | "error" | "cancelled";

export interface ModelUsageRecord {
  id: string;
  logicalRequestId: string;
  attemptIndex?: number;
  sessionID: SessionId;
  turnID?: TurnId;
  traceID?: TraceId;
  spanID?: string;
  assistantMessageID?: MessageId;
  parentUserMessageID?: MessageId;
  querySource: UsageQuerySource | string;
  providerId: ModelProviderId | string;
  modelId: ModelId | string;
  reasoningLevel?: string;
  agent?: string;
  mode?: string;
  taskType?: SessionTaskType;
  status: UsageStatus;
  startedAt: number;
  firstTokenAt?: number;
  completedAt?: number;
  durationMs?: number;
  timeToFirstTokenMs?: number;
  finishReason?: string;
  toolCallCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheMissCause?: PromptCacheMissCause;
  /** Physical completed adapter request that supplied this cause. */
  cacheMissRequestId?: string;
  providerTotalTokens?: number;
  computedTotalTokens?: number;
  /** Priced cost in US dollars (specs/model-cost-and-budgets.md); absent when the model has no price. */
  costUsd?: number;
  retryCount?: number;
  retryable?: boolean;
  cancelledByUser?: boolean;
  contextExceeded?: boolean;
  errorType?: string;
  errorCode?: string;
  errorMessage?: string;
  rawUsage?: unknown;
  providerMetadata?: unknown;
}

export interface TurnUsageRecord {
  sessionID: SessionId;
  turnID: TurnId;
  traceID?: TraceId;
  userMessageID?: MessageId;
  status: UsageStatus;
  startedAt: number;
  firstModelStartAt?: number;
  firstTokenAt?: number;
  completedAt?: number;
  durationMs?: number;
  timeToFirstTokenMs?: number;
  modelRequestCount?: number;
  modelRetryCount?: number;
  toolCallCount?: number;
  toolErrorCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  computedTotalTokens?: number;
  retryable?: boolean;
  cancelledByUser?: boolean;
  contextExceeded?: boolean;
  errorType?: string;
  errorCode?: string;
}

export interface ToolUsageRecord {
  id: string;
  sessionID: SessionId;
  turnID?: TurnId;
  traceID?: TraceId;
  toolCallID: ToolCallId | string;
  toolName: string;
  sideEffectScope?: ModelToolSideEffectScope | string;
  readOnly?: boolean;
  destructive?: boolean;
  approvalStatus?: "none" | "requested" | "allowed" | "denied";
  status: UsageStatus;
  startedAt: number;
  firstOutputAt?: number;
  completedAt?: number;
  durationMs?: number;
  timeToFirstOutputMs?: number;
  exitCode?: number;
  outputBytes?: number;
  stdoutBytes?: number;
  stderrBytes?: number;
  truncated?: boolean;
  retryCount?: number;
  retryable?: boolean;
  cancelledByUser?: boolean;
  errorType?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface AppUsageQueryInput {
  /** Included (since, until] The bottom line ( unix ms). */
  since: number;
  /** The Upper ( unix ms), Usually for now. */
  until: number;
  /** Relative time zone UTC The fixed distribution ( ms), It is used for local day. */
  tzOffsetMs: number;
}

export interface AppUsageTotalsRow {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  modelRequestCount: number;
  modelErrorCount: number;
  avgTimeToFirstTokenMs: number | null;
  /** Sum of priced request costs; null when no request in the range had a price. */
  costUsd: number | null;
  /** Tokens of requests without a price. */
  unpricedTokens: number;
}

export interface AppUsageTurnTotalsRow {
  totalSessions: number;
  totalTurns: number;
  avgTurnDurationMs: number | null;
  longestSessionMs: number;
}

export interface AppUsageToolTotalsRow {
  toolCallCount: number;
  toolErrorCount: number;
}

export interface AppUsageModelRow {
  modelId: string | null;
  /** The provider of this aggregated pair; a view can scope a model to one provider. */
  providerId?: string | null;
  /** Prompt tokens read from / written to the provider's cache, parts of `inputTokens` (rows 3118, 3119). */
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
  costUsd: number | null;
  unpricedTokens: number;
}

/** Usage of the sessions of one local workspace directory (specs/model-cost-and-budgets.md). */
export interface AppUsageProjectRow {
  directory: string;
  sessionCount: number;
  totalTokens: number;
  costUsd: number | null;
  unpricedTokens: number;
}

/**
 * A top-level task of the range with its own and its child sessions' usage
 * (specs/model-cost-and-budgets.md "Tool activity and top tasks"). No message text.
 */
export interface AppUsageTopTaskRow {
  sessionId: string;
  title: string;
  directory: string;
  totalTokens: number;
  requestCount: number;
  costUsd: number | null;
  unpricedTokens: number;
  lastActiveAt: number;
  /** Requests of the task that ended in an error (row 2426). */
  errorCount?: number;
  /** When the task's first request in the range started (row 2426). */
  firstActiveAt?: number;
}

export interface AppUsageToolRow {
  toolName: string;
  callCount: number;
  errorCount: number;
  avgDurationMs: number | null;
}

export type UsageAttributionKind = "skill" | "plugin" | "mcp" | "loop" | "always_on";

/** One attribution fact (specs/model-cost-and-budgets.md "Usage attribution"). */
export interface UsageAttributionRecord {
  id: string;
  sessionID: SessionId;
  turnID?: TurnId;
  kind: UsageAttributionKind;
  name: string;
  startedAt: number;
  outputBytes?: number;
  estimatedTokens?: number;
}

export interface AppUsageAttributionRow {
  name: string;
  runs: number;
  tokens: number;
  tokensPerRun: number;
  lastRunAt: number | null;
}

export interface AppUsageCostDriver {
  kind: "max-effort" | "always-on-context" | "large-tool-results" | "workflows";
  flagged: boolean;
  count: number;
  tokens: number;
  /** Largest tool names for `large-tool-results`; empty otherwise. */
  detail: string[];
}

export interface AppUsageAttribution {
  skills: AppUsageAttributionRow[];
  subagents: AppUsageAttributionRow[];
  plugins: AppUsageAttributionRow[];
  mcpServers: AppUsageAttributionRow[];
  loops: AppUsageAttributionRow[];
  costDrivers: AppUsageCostDriver[];
}

export interface AppUsageDayRow {
  dayIndex: number;
  totalTokens: number;
  turnCount: number;
  toolCallCount: number;
}

export interface AppUsageDayModelRow {
  dayIndex: number;
  modelId: string | null;
  /**
   * The provider of this aggregated pair, the same identity as `AppUsageModelRow`.
   * Earlier query implementations omitted it; it is then unknown, not inferred.
   */
  providerId?: string | null;
  totalTokens: number;
}

export interface AppUsageQueryResult {
  totals: AppUsageTotalsRow;
  turnTotals: AppUsageTurnTotalsRow;
  toolTotals: AppUsageToolTotalsRow;
  models: AppUsageModelRow[];
  projects: AppUsageProjectRow[];
  tools: AppUsageToolRow[];
  topTasks: AppUsageTopTaskRow[];
  days: AppUsageDayRow[];
  dayModels: AppUsageDayModelRow[];
  attribution?: AppUsageAttribution;
}

export interface TaskUsageQueryInput {
  sessionID: SessionId;
}

export interface TaskUsageQueryResult {
  sessionID: SessionId;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  modelRequestCount: number;
  modelErrorCount: number;
  inputBaselineBySource: Record<string, number>;
  cacheMisses?: PromptCacheMissUsage[];
  cacheMissesTruncated?: boolean;
  /** Per serving model, every request billed in full (specs/model-cost-and-budgets.md). */
  models: TaskUsageModelRow[];
  /**
   * Per agent: the task's own session and each child session (subagents and workflow actors, at
   * any depth) that recorded usage (specs/model-cost-and-budgets.md, "Per agent").
   */
  agents?: TaskUsageAgentRow[];
  /** Exact descendant session lineage and validated run identities; no inferred AI names. */
  descendantAiUsage?: Array<{ sessionId: string; runs: import("@orvlet/shared/ai-participants").AiRunRecord[]; models: TaskUsageModelRow[] }>;
}

export interface TaskUsageAgentRow {
  sessionId: string;
  /** Null for the task's own session. */
  parentSessionId: string | null;
  /** 0 for the task, 1 for its subagents, 2 for theirs. */
  depth: number;
  /** The agent's type (for example `general-purpose`); empty for the task itself. Never the prompt. */
  agentType: string;
  requestCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd: number | null;
  unpricedTokens: number;
}

export interface TaskUsageModelRow {
  providerId: string;
  modelId: string;
  requestCount: number;
  /** Prompt tokens of every request, including cached ones. */
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd: number | null;
  unpricedTokens: number;
  /**
   * The models the server reported it served for these requests (`/session`, "Served model"),
   * distinct, in the order of their first request, at most 4; absent when none was reported.
   */
  servedModelIds?: string[];
}

export interface UsageStorePort {
  recordModelUsage(input: ModelUsageRecord): Promise<void>;
  upsertTurnUsage(input: TurnUsageRecord): Promise<void>;
  upsertToolUsage(input: ToolUsageRecord): Promise<void>;
  recordUsageAttribution?(input: UsageAttributionRecord): Promise<void>;
  pruneUsage(input?: { beforeTime?: number }): Promise<void>;
  queryAppUsage(input: AppUsageQueryInput): Promise<AppUsageQueryResult>;
  queryTaskUsage(input: TaskUsageQueryInput): Promise<TaskUsageQueryResult>;
  /**
   * Sum of priced request costs of a session since a time (specs/model-cost-and-budgets.md
   * "Goal budget"); null when none of those requests had a price.
   */
  querySessionCostSince?(input: { sessionID: SessionId; since: number }): Promise<number | null>;
  /** Actual auxiliary request facts, including running/unknown usage; no transcript-derived totals. */
  queryModelUsageSince?(input: { sessionID: SessionId; since: number; querySource?: string }): Promise<{
    totalTokens: number; costUsd: number | null; unknownRequests: number; unknownCostRequests: number;
    /** False when the requested window predates retained usage facts. */
    historyComplete: boolean;
  }>;
  /**
   * Usage of the session's child sessions (subagents and workflow actors, at any depth) since a
   * time, counted toward the parent's goal and automation budgets. `costUsd` is null when none of
   * those requests had a price.
   */
  queryDescendantUsageSince?(input: {
    sessionID: SessionId;
    since: number;
  }): Promise<{ totalTokens: number; costUsd: number | null }>;
}
