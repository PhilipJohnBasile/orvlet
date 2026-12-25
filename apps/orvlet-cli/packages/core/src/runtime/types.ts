import type {
  DebugToolPort,
  FormatterPort,
  MobileDevicePort,
  LspToolPort,
  RemoteExecPort,
  SandboxEnvPort,
  RuntimeInputPresentation,
} from "@orvlet/contracts";
/* eslint-disable max-lines -- core/runtime runtime types are centralized here; splitting them out requires a separate migration. */
import { PermissionService, ToolScheduler } from "./deps.js";
import type {
  JsonSchema,
  AgentExecutionTelemetryPort,
  AgentTelemetryCausation,
  BackgroundResultOriginMeta,
  ContextUsageBreakdownItem,
  ContextUsageDetail,
  CoordinatorResponsePort,
  ForkCommitBundle,
  ForkChildSessionMetadata,
  ModelCredentialOutcome,
  ModelCredentialPoolKey,
  ModelEndpointLease,
  ModelEndpointLeaseBinding,
  ModelEndpointLeaseRelease,
  ModelRequestAuth,
  ModelRequestDependencies,
  ModelSelection,
  TaskServiceTierSelection,
  PluginReferenceCatalog,
  ResolvedUserInstructions,
  StableForkGoalBoundaryMetadata,
  StableForkTargetMetadata,
  WorkspaceHookBundleSnapshot,
  WorkspaceId,
} from "@orvlet/contracts";
import type { OrvletProviderCredentialBinding } from "@orvlet/shared";
import type { LoopMonitorMetrics } from "@orvlet/shared/loop-monitor";
import type { InheritedContextBundle } from "@orvlet/shared/config-inheritance";
import type {
  EffectiveModelSelectionResult,
  ModelRoleDefaults,
} from "@orvlet/shared/model-selection";
import type { RuntimeMessageEntry } from "../agent/message-history.js";
import type {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  CollaborationMode,
  EmbeddedSearchBackend,
  Logger,
  AttachmentStorageMetadata,
  MessageId,
  MessageVisibility,
  FilePartSource,
  ModelRequestAdmission,
  Model,
  ModelNetworkStatusEvent,
  ModelMessageContentBlock,
  ModelReasoningContentBlock,
  ModelTextContentBlock,
  ModelStreamRecoveryStatus,
  ModelToolCall,
  ModelToolContract,
  ModelUsage,
  ModelUsageSummary,
  ModelInputMessage,
  MessageWithParts,
  PendingTurnInput,
  TurnInputIntentMetadata,
  TurnSteerResult,
  PartId,
  PermissionBrokerPort,
  PermissionUpdate,
  QueryId,
  RewindScope,
  RewindStrategy,
  SessionEvent,
  SessionEventSink,
  SessionEventStorePort,
  SessionId,
  SessionTaskType,
  SessionMailboxPort,
  SessionProjection,
  SessionStorePort,
  ContextSourcePort,
  DynamicWorkflowRunPort,
  DynamicWorkflowSnippetPort,
  ModelCatalogPort,
  ExecutionPort,
  BrowserControlPort,
  ComputerUsePort,
  ExecutionShellSelection,
  AutomationPort,
  SessionSearchPort,
  ReviewCommentResolvePort,
  FileSystemPort,
  HttpClientPort,
  ImageProcessorPort,
  PdfDocumentPort,
  VideoProcessorPort,
  HooksRuntimeConfig,
  SkillPort,
  McpPort,
  McpServerConfig,
  SubagentPort,
  ToolArtifactStorePort,
  ToolCallId,
  WorkflowPort,
  WorkflowEscalatePort,
  WorkflowSubmitPort,
  TraceContext,
  TraceId,
  TurnId,
  CheckpointCreatedPayload,
  RewindTargetEvaluation,
  SessionHistoryHydrationResult,
  SyntheticUserMessageSource,
  HookRunner,
  ToolExecutionResult,
  ToolExecutor,
  ToolRegistry,
  ContextBuilder,
  EnvInfo,
  ProjectContext,
  UserInstructionsOptions,
  AutoCompactPolicyConfig,
  ModelAnomalyGuardConfig,
  OutputStylePromptConfig,
} from "./deps.js";
import type { AgentProfile } from "../subagent/profile.js";
import type { RuntimeTaskRegistry } from "../runtime-task/registry.js";
import type { BashTimeoutPolicy } from "../tool/bash-timeout-policy.js";
import type { PresentationSurface } from "../context/types.js";
import type { WorkspaceHookRuntimeAdmissionPort } from "../hooks/workspace-hook-runtime-admission.js";

// -----------------------------------------------
// Agent Runtime
// -----------------------------------------------

export interface AgentRuntimeConfig {
  /** Shared-host MCP request routing metadata; desktop is the safe default. */
  clientMode?: "desktop-continuous" | "web-remote-replayable";
  deliveryKind?: "desktop-continuous" | "web-remote-replayable";
  remoteSessionId?: string;
  /**
   * How this runtime was started (specs/composer-resume-session.md). The terminal CLI entry points
   * pass `cli`; absent means `app`, so the Host and app never mark their own sessions as CLI.
   */
  sessionOrigin?: "app" | "cli";
  bashTimeoutPolicy?: BashTimeoutPolicy;
  presentationSurface?: PresentationSurface;
  mode?: CollaborationMode;
  planEnabled?: boolean;
  modelStreaming?: "off" | "on";
  streamingToolExecution?: "off" | "readOnly";
  /** Legacy per-task priority alias (specs/session-fast-mode.md). */
  fastMode?: boolean;
  /** Canonical per-task processing tier; absent inherits provider request options. */
  serviceTierSelection?: TaskServiceTierSelection;
  /** Fixed per session at creation time; there is no default budget strategy for using the shared model. */
  modelContextBudgetStrategy?: "legacy" | "preflight-v1";
  maxTurns?: number;
  /**
   * A PreToolUse hook's `defer` stops the run at the call so a person can decide later (headless and
   * SDK runs, specs/sdk-host-control.md, row 1828). Without it `defer` is the same as `ask`.
   */
  deferToolDecisions?: boolean;
  permissionTimeoutMs?: number;
  compact?: AutoCompactPolicyConfig;
  targetCompletionVerification?: { enabled?: boolean };
  midConversationSystem?: {
    mode?: "auto" | "force";
  };
  subagents?: {
    enabled?: boolean;
    // Maximum silence time for a foreground subagent with no child events; defaults to the matching model stream idle timeout.
    inactivityTimeoutMs?: number;
    autoBackgroundMs?: number;
    /** Stall-detector schedule overrides for background subagents (specs/subagent-status-row.md). */
    backgroundStall?: import("../subagent/background-stall.js").BackgroundSubagentStallClockOptions;
    backgroundBashMaxMs?: number;
    maxTurns?: number;
    /** Runaway circuit breaker overrides for each subagent run (specs/subagent-limits.md). */
    circuitBreaker?: Partial<import("@orvlet/shared/subagent-circuit-breaker").SubagentCircuitLimits>;
    outputRootDir?: string;
    profiles?: readonly AgentProfile[];
    builtInModelSelectionOverrides?: Partial<Record<"general-purpose" | "Explore", ModelSelection>>;
    /** Built-in subagents the user turned off: Explore, Research, Review or Debug (specs/builtin-specialist-subagents.md). */
    disabledBuiltInAgents?: readonly string[];
    /** How deep subagents may nest: 3 by default, 1 turns nesting off (specs/subagent-delegation-controls.md). */
    maxDepth?: number;
    /** Runaway caps for the task: concurrent subagents, total spawns, web searches. */
    caps?: import("../subagent/delegation.js").SubagentCapsConfig;
    /** Whether the agent may start subagents: off, only on request, or proactively (default). */
    delegation?: import("../subagent/delegation.js").SubagentDelegationMode;
    /** Pins the reasoning level subagents run at; wins over a profile's `effort` (row 2476). */
    effort?: string;
    /** Set by a parent runtime for its subagents: 0 is the task, 1 its subagents. Not a user setting. */
    nestingDepth?: number;
    /** Set by a parent runtime: the task's shared caps. Not a user setting. */
    budget?: import("../subagent/delegation.js").SubagentBudget;
  };
  toolAllowlist?: readonly string[];
  /**
   * True when `toolAllowlist` is an inherited full-set ceiling materialized from a parent runtime
   * rather than an explicit tool list named by a profile or caller. Keeps specialised built-in
   * tool deferral aligned with the parent (specs/provider-neutral-models.md, specs/forked-subagents.md).
   */
  toolAllowlistInherited?: boolean;
  toolDisallowlist?: readonly string[];
  /**
   * Defaults to main. Explore child runtimes use the explore toolset to opt into a
   * read-only allowlist of search tools; whether it includes direct Glob/Grep is decided by the embedded search branch.
   * When the main model allowlist directly filters only explore, the subscriber runtime also supplements the default read-only allowlist.
   */
  toolset?: "main" | "explore";
  toolConcurrency?: { maxConcurrency?: number };
  runtimeFeatures?: {
    /**
     * Whether the node_repl tools (js) are registered.
     * Enabled by bootstrap based on Orvlet official plugins, not declared by an ordinary plugin manifest.
     */
    nodeRepl?: boolean;
    /**
     * Whether node_repl is permitted to inject into agent.browsers. The host must provide browserControlPort.
     */
    browserUse?: boolean;
    /**
     * The docs asset catalogue for the bundled browser-use plugin; built by bootstrap from plugin metadata.rootPath and guidance,
     * not part of the plugin manifest schema.
     */
    browserDocumentationRoot?: string;
  };
  /**
   * Computer Use (specs/computer-use.md), from the Host's session runtime preferences. Absent
   * means off; subagent and workflow child runtimes never receive it.
   */
  computerUse?: {
    enabled: boolean;
    allowedApps?: readonly string[];
    readOnlyApps?: readonly string[];
    deniedApps?: readonly string[];
  };
  /**
   * GenerateImage (specs/orvlet-engine-images.md), from the Host's session runtime preferences:
   * enabled when the Host has an Orvlet Engine and an image model is chosen. Absent means off.
   */
  imageGeneration?: {
    enabled: boolean;
    model?: string;
  };
  /** GenerateMedia (specs/media-creation-jobs.md), from the Host's session runtime preferences. Absent means off. */
  mediaGeneration?: { enabled: boolean };
  /**
   * Account connectors of this task's project (specs/account-connectors.md), from the Host's
   * session runtime preferences: names and resources only. Absent means none.
   */
  accountConnectors?: readonly import("@orvlet/contracts").AccountConnectorPortAccount[];
  /**
   * Web search backend choice (specs/web-search.md), from the Host's session runtime preferences.
   * Absent means provider search only; subagents inherit it.
   */
  webSearch?: import("@orvlet/shared").WebSearchRuntimePreference;
  /**
   * Prompt-injection warnings (specs/prompt-injection-warnings.md), from the Host's session runtime
   * preferences. Absent means "warn"; subagents inherit it.
   */
  promptInjection?: import("@orvlet/shared/prompt-injection").PromptInjectionRuntimePreference;
  /**
   * Phone-local conversation (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706): models on
   * this Mac only, no web, browser, MCP, plugin, hook or cross-chat tools; `grant` adds PhoneControl.
   */
  phoneControl?: import("@orvlet/shared/phone-control").PhoneControlRuntimePreference;
  /** Git rules for agent commands from the Host (specs/git-agent-policy.md); absent means no restriction. */
  gitAgentPolicy?: import("@orvlet/shared/git-agent-policy").GitAgentPolicy;
  modelAnomalyGuard?: Partial<ModelAnomalyGuardConfig>;
  /** Charge each returned summary response, including bounded sections that emit no completion event. */
  onCompactModelCompletion?: (usage: ModelUsage | undefined) => void;
  /**
   * Optional per-model-step tool-batch observer (FM #79 / #3430 / #3431) receiving the authoritative
   * turn ID (`state.turnId`), monotonic `modelTurn` (`state.modelStepCount`), and committed visible tool results.
   */
  onModelStepToolBatch?: (batch: {
    readonly turnId: TurnId;
    readonly modelTurn: number;
    readonly assistantMessageId: MessageId;
    readonly toolCalls: readonly ModelToolCall[];
    readonly results: readonly ToolExecutionResult[];
  }) => Promise<void> | void;
  /** specs/tool-reflection.md: runtime switch for the reflection step; on unless `enabled` is false. */
  toolReflection?: { enabled?: boolean };
  /**
   * specs/evidence-conditioned-execution.md: opt-in ECLoop (arXiv:2607.28815) and Termination-Lag
   * Auto-Checkpoint (arXiv:2611.14960). Off by default; also enabled by env `ORVLET_ECLOOP=1` when omitted.
   */
  evidenceConditionedExecution?: import("./evidence-conditioned-execution.js").EvidenceConditionedExecutionConfig;
  mcp?: {
    enabled?: boolean;
    /** Interactive desktop sessions can start the first turn while servers are connecting. */
    asyncStartup?: boolean;
    servers?: Record<string, McpServerConfig>;
    /**
     * Names in `servers` whose configuration the Host supplied as an Orvlet built-in server
     * (node_repl for Browser Use, apple_data for the connectors). Only these are exempt from a
     * profile's `mcpServers` list; a configured server that merely uses such a name is not.
     */
    builtInServerNames?: readonly string[];
    /**
     * An MCP tool call that runs longer than this many milliseconds moves to the Background tasks
     * panel and its result reaches the agent when it finishes (ledger row 1794). Absent means two
     * minutes; 0 turns the automatic move off.
     */
    autoBackgroundMs?: number;
  };
  /**
   * Approved MCP servers inherited from other agent tools (specs/config-inheritance.md). Merged
   * after the session's own, plugin and built-in servers; any of those with the same name wins.
   */
  inheritedMcpServers?: Record<string, McpServerConfig>;
  /**
   * Session-cached plugin identity catalog.
   * Built by bootstrap from the plugin loader result when the App is created; read-only at runtime,
   * used at turn start to resolve `plugin://` references and reconcile with live inventory.
   */
  pluginReferenceCatalog?: PluginReferenceCatalog;
  hooks?: HooksRuntimeConfig;
  /** The user's MCP tool hooks (`mcpToolHooks` of the user config file, specs/hooks.md). */
  mcpToolHooks?: import("@orvlet/contracts").McpToolHooksConfig;
  bashShellSelection?: ExecutionShellSelection | undefined;
  embeddedSearchBackend?: EmbeddedSearchBackend;
  /** Roots fixed for the session runtime at creation; false only disables the Bash bfs/ugrep prelude. */
  nativeSearchEnhancementsEnabled?: boolean;
  memory?: MemoryRuntimeConfig;
  /**
   * `<orvlet data root>/task-scratch/v1` (specs/task-scratch.md): main tasks get a scratch folder
   * below it, named in the environment section; file tools may write there without asking.
   */
  taskScratchRoot?: string;
  /**
   * Temporary chat (specs/temporary-chat.md): the session records no model/turn/tool usage. Memory
   * extraction is turned off separately through `memory`.
   */
  ephemeral?: boolean;
  /**
   * The session was started from a paired phone (specs/remote-control.md; row 1936): app approvals of
   * Computer Use expire after 30 minutes instead of lasting the whole session.
   */
  startedFromDispatch?: boolean;
  /**
   * Prompt history (specs/history-persistence.md): `none` records no accepted prompt in the input
   * history store. Read by bootstrap's input facade; the Host sends it from Settings → Data & storage.
   */
  historyPersistence?: "save-all" | "none";
  /**
   * Secure wipe on delete (specs/recoverable-deletes.md): when true, reverting an agent-created file removes it with no
   * Trash copy; otherwise the file moves to the operating system Trash where the host has one.
   */
  secureWipeOnDelete?: boolean;
  /**
   * Managed requirements (specs/managed-policy.md), read by bootstrap from the administrator's file.
   * A disallowed permission mode cannot be selected, granted or resumed; tool calls are checked with
   * the least permissive allowed mode.
   */
  managedRequirements?: import("@orvlet/shared/managed-requirements").ManagedRequirements | null;
  /**
   * The application run that started this agent, already validated by the caller. Stamped on admitted
   * inputs so a resume tells a reconnect from an application restart (specs/session-auto-reconnect.md).
   */
  applicationRunId?: string;
  /** History recovery allows unlinked entries; only a complete selection can create this round's execution Model. */
  modelSelection?: ModelSelection;
  /**
   * Host-resolved role defaults (Settings → Default models). Only roles whose model was available
   * when the session was created are present; an absent role keeps the session-model behavior.
   */
  modelRoleDefaults?: ModelRoleDefaults;
  /**
   * The task's advisor model (specs/advisor-model.md): undefined or null means off. Seeded from the
   * agent profile's `advisorModel`; the task's own session entry wins on resume.
   */
  advisorModel?: ModelSelection | null;
  /**
   * Model routing and review loops (specs/model-routing-and-review-loops.md): undefined or null means
   * off. Restored from the task's session entry on resume; never inherited by child sessions.
   */
  taskRouting?: import("@orvlet/shared/task-routing").TaskRoutingState | null;
  /**
   * Finished-work model routing (row 2759): the CLI storage parent that holds
   * `routing/finished-work.json`. Absent means the runtime neither records nor consults it.
   */
  finishedWorkRoutingRoot?: string;
  /**
   * Live predictive routing (row 1595): the Host's own user setting, read from its Personal
   * provider-config document at app creation. Undefined or disabled means off — first turns keep
   * the normal model selection and no receipt is written.
   */
  predictiveRouting?: import("@orvlet/shared/predictive-routing").PredictiveRoutingSetting;
  /** Outcome history snapshot read with the setting (row 1595); absent leaves ranking unchanged. */
  predictiveOutcomeHistory?: import("@orvlet/shared/predictive-routing").PredictiveOutcomeHistory;
  /** Persists one observed first-turn outcome through the Personal document owner; never throws. */
  predictiveOutcomeRecorder?: (
    record: import("@orvlet/shared/predictive-routing").PredictiveOutcomeRecord,
  ) => Promise<void>;
  /**
   * Row 1717 escalation classifier (specs/escalation-classifier.md): the local decision log and
   * the user's trained classifier. Present only while predictive routing is on.
   */
  escalationClassifier?: import("@orvlet/shared/escalation-classifier").EscalationRuntimePort;
  titleGeneration?: {
    enabled?: boolean;
    modelSelection?: ModelSelection;
    timeoutMs?: number;
  };
  parentSessionId?: SessionId;
  taskType?: SessionTaskType;
  /**
   * Dynamic work flowing gray door: Host After the judgment
   * Orvlet Protocol to down, runtime only for consumption. **The absence is open** — TUI, headless `-p` and
   * workflow_child They do not set it, they must retain the full tool side; only trusted Host
   * created by protocol session It will be clearly written false Turn off 10 workflow tools.
   */
  dynamicWorkflowEnabled?: boolean;

  // Context Builder config
  systemPrompt?: string;
  /** Default model-tier system-prompt verbosity profile (specs/compact-prompt-profiles-and-state-handoff.md, row #3280). */
  systemPromptProfile?: import("@orvlet/shared/system-prompt-profiles").SystemPromptProfileId;
  /**
   * Dynamic workflow agent identity input: present is to
   * context builder Go to the base + Workflow Agents Agreement + persona The road, not the road persona when
   * `systemPrompt` The whole process is replaced `systemPrompt` The opposite ( builder to be wrong).
   */
  workflowActor?: { name?: string; persona?: string };
  /**
   * Selects the subagent-specific context builder for child runtimes. The
   * builder still receives env/date/model data through the normal runtime
   * context snapshot, but assembles provider-visible system sections with the
   * subagent prompt shape instead of the main ContextBuilder stack.
   */
  /**
   * Child runtimes (subagent, workflow actor): the root origin of the parent turn that started this
   * child (specs/dec-2026-audit-council-upgrades.md, row #3453). Unknown fails closed.
   */
  parentTurnOrigin?: import("@orvlet/shared/dec2026-audit-hardening").TurnOrigin;
  subagentContext?: {
    agentPrompt: string;
    userInstructions?: ResolvedUserInstructions;
  };
  /** A fork child's prefix: the parent's agent-step request that made the call (specs/forked-subagents.md). */
  forkPrefix?: import("./fork-prefix.js").ForkPrefix;
  /** Project profiles' `fork: true` is honored (the folder is trusted for automation). */
  forkProjectProfilesAllowed?: boolean;
  language?: string;
  outputStyle?: OutputStylePromptConfig;
  agentName?: string; // Default: "orvlet-agent"
  /** Private database key of a Markdown subagent profile (specs/agent-data.md); set by the parent. */
  agentDataKey?: string;
  workingDirectory?: string; // Required for context builder
  /**
   * Call the actual workspace path from the user for session Persistence with local identity restored.
   * Files and commands are executed only after standardization workingDirectory.
   */
  workspacePath?: string;
  /** Only for permanent isolation; file and command execution is still used workingDirectory. */
  workspaceIdentity?: WorkspaceId;
  /**
   * The identity that keys the team board (specs/agent-teams.md). A subagent inherits its task's
   * workspace identity here only; it does not change the child's own workspace identity.
   */
  teamWorkspaceIdentity?: string;
  envInfo?: EnvInfo; // Optional, will be auto-detected if not provided
  currentDate?: string; // YYYY-MM-DD, resolved by adapter when omitted
  userInstructions?: UserInstructionsOptions; // AGENTS.md
  /** Design-first mode: project path of the user's locked design outline (specs/design-first-mode.md). */
  designOutlinePath?: string;
  /**
   * Host-composed workspace instructions from the session runtime preferences
   * (specs/project-environments.md). Emitted as its own user-context section; subagent and
   * workflow child runtimes never receive it.
   */
  workspaceInstructions?: string;
  tasteInstructionSnapshot?: import("@orvlet/shared").TasteInstructionSnapshot;
  /** The settings files whose change raises ConfigChange hooks (specs/hooks.md, "Runtime events"). */
  settingsFiles?: { user?: string | undefined; project?: string | undefined };
  /**
   * User overrides of editable system prompt sections, resolved for this task's profile
   * (specs/prompt-templates.md). Used only by the task's own prompt: workflow actors and
   * subagents keep their prompts.
   */
  promptTemplates?: import("@orvlet/shared/prompt-templates").PromptTemplateOverrides;
  /** Project variables (`{{var.<name>}}`) of a trusted folder for those overrides (specs/prompt-templates.md). */
  promptTemplateVariables?: Record<string, string>;
  /**
   * Stream rules the task's main agent runs with (specs/stream-rules.md), resolved when the
   * runtime starts: user rules, then project rules of a trusted folder.
   */
  streamRules?: import("@orvlet/shared/stream-rules").ResolvedStreamRules;
  /** The design gate (specs/design-gate.md): on unless explicitly false. */
  designGateEnabled?: boolean;
  /**
   * Subagent limits read from the user's settings (specs/subagent-limits.md): `read` returns the
   * effective policy for this task's project. The Agent tool applies it when a turn first launches a
   * subagent, so a change reaches the task at its next idle point.
   */
  subagentLimits?: { read: () => Promise<import("@orvlet/shared/subagent-limits").ResolvedSubagentPolicy>; offAtStart?: boolean };
  /**
   * The run-wide tool-step budget this child shares with its parent's turn (specs/dots.md,
   * "Bounded runs"). Set only for subagent and workflow children; runtime-only.
   */
  toolStepBudget?: ToolStepBudget;
  /**
   * Main-agent profile (specs/agent-profiles.md). Only restricts: its instructions become a context
   * section and `readOnly` makes the permission service deny every tool call that is not read-only.
   * Subagent runtimes inherit `readOnly`.
   */
  agentProfile?: {
    id: string;
    name: string;
    instructions: string;
    readOnly: boolean;
    /** Where a custom profile came from; keys its private database (specs/agent-data.md). */
    source?: "user" | "project";
    /** A plugin agent's installed plugin id (`name@marketplace`); keys its private database. */
    pluginId?: string;
    /** Prompt size for the task's main agent, instead of each model's own. */
    promptProfile?: "full" | "compact" | "minimal";
    /** Sampling, output and speculation defaults of this agent (specs/agent-profiles.md). */
    generationDefaults?: import("@orvlet/shared").AgentGenerationDefaults;
    /** MCP servers whose tools are offered; built-in servers are hidden only by the next field. */
    mcpServers?: readonly string[];
    /** Built-in servers this profile hides too (specs/dots.md). */
    hiddenBuiltInMcpServers?: readonly string[];
    /** false: extension tools are not registered (specs/dots.md). */
    extensionTools?: false;
    /** Model steps per turn that may call tools; then one tool-free step ends the turn (specs/dots.md). */
    maxToolSteps?: number;
    /** Opt-in re-anchor of the original request after a long tool trajectory (specs/agent-loop-reanchor.md). */
    reanchor?: AgentReanchorPolicy;
  };
  /**
   * Permission profile of the task (specs/permission-profiles.md): the snapshot policy that the
   * execution port uses instead of the project's command sandbox policy. Set by bootstrap from the
   * session's snapshot; workflow actors of the task inherit it.
   */
  permissionProfile?: {
    id: string;
    name: string;
    policy: import("@orvlet/shared/command-sandbox").CommandSandboxPolicy;
  };
  /**
   * Config inherited from other agent tools (specs/config-inheritance.md): instructions for the
   * user-context message, scoped rules attached when a matching file is touched, and extra skill
   * roots. Subagent and workflow child runtimes never receive it.
   */
  inheritedContext?: InheritedContextBundle;
  projectContext?: ProjectContext; // auto-detected if not provided
  /** Include automatic skill catalog/guidance; explicit Skill calls remain available. Defaults to true. */
  skillInstructionsEnabled?: boolean;
  skillMetadataBudget?: number;
  /** Skill loading mode and the skills selected for on-demand loading (specs/skill-on-demand-loading.md). */
  skillLoading?: { mode?: "on_demand" | "inline"; onDemand?: string[] };
  /**
   * False refuses `/rewind` (except `status`) and applying a file rewind; checkpoints are still
   * recorded, and editing or retrying a message is unaffected (specs/cli-run-overrides.md). Defaults
   * to true.
   */
  rewindEnabled?: boolean;
}

/**
 * Re-anchor the original request after a long tool trajectory (specs/agent-loop-reanchor.md,
 * row 3021). Off unless a profile sets it.
 */
export interface AgentReanchorPolicy {
  /** Insert once this many tool calls have completed in the turn. */
  afterToolSteps: number;
  /** Or once the turn's tool observations reach this many estimated tokens. */
  afterToolOutputTokens?: number;
  /** Hard cap on reminders per turn; default 1. */
  maxAnchors?: number;
  /**
   * Quote the exact original request in the reminder instead of the default neutral task frame.
   * Measured worse on the row-3017 suite (RFR +8.3 pp; specs/agent-loop-reanchor.md); default false.
   */
  quoteRequest?: boolean;
}

export interface ResumeSessionOptions {
  /** Stop the cold-resume admission wait; Not to falsify Workspace Hook review decision. */
  abortSignal?: AbortSignal;
  traceContext?: TraceContext;
  /** Cold recovery callers provide the call level has been materialized results; does not enter the life cycle cache, re-read after repair by return value. */
  persistedMessages?: MessageWithParts[];
  /**
   * This time invocation has been analyzed mode. explicit --mode and headless default yolo All are covered by calling levels
   * It must be higher than history session mode; interacted resume Keep when not specified undefined, Give history mode to enter into force.
   */
  modeOverride?: CollaborationMode;
}

export interface MainTurnCacheHitAggregate {
  requestCount: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
}

export type BackgroundTaskNotificationSealReason = "subagent_terminal" | "subagent_cancelled";

export interface SealBackgroundTaskNotificationsInput {
  reason: BackgroundTaskNotificationSealReason;
  traceContext?: TraceContext;
}

export interface PendingModelChangeTimeline {
  createdAt: number;
  fromModel?: ModelSelection;
  fromModelLabel?: string;
  requestId: string;
  toModel: ModelSelection;
  toModelLabel: string;
}

export interface EnqueueSubagentMessageInput {
  responseId: string;
  agentId: string;
  agentType: string;
  childSessionId: SessionId;
  childToolCallId: string;
  parentToolCallId?: string;
  summary: string;
  message: string;
  traceContext: TraceContext;
}

export interface MemoryRuntimeConfig {
  cliStorageRoot?: string;
  enabled?: boolean;
  /** Are the shifts successful? Main turn Automated after Extraction; The lack of true to deal. */
  extractionEnabled?: boolean;
  storageRoot?: string;
  use?: boolean;
  workspaceIdentity?: string;
  /**
   * Per-task switch (specs/instruction-controls.md): false turns project memory off for this task.
   * It never turns on memory that `enabled`/`use` turned off.
   */
  taskEnabled?: boolean;
  /**
   * Recall relevant memories into each user turn (specs/memory-auto-recall.md). Only `true` turns
   * it on, and only while project memory itself is available to the task.
   */
  autoRecall?: boolean;
}

/** Reads the every-turn instructions (the reminder body), or undefined when there are none. */
export interface AlwaysInstructionsPort {
  read(input: { workspaceRoot: string; workspaceIdentity?: string }): Promise<string | undefined>;
}

export interface AgentRuntimeDeps {
  agentTelemetry?: AgentExecutionTelemetryPort;
  agentTelemetryCausation?: AgentTelemetryCausation;
  agentTelemetryCausationMode?: "child" | "linked_root";
  appVersion?: string;
  eventStore: SessionEventStorePort;
  sessionStore?: SessionStorePort;
  sessionMailboxPort?: SessionMailboxPort;
  /**
   * Hooks the embedding program registered through the SDK (specs/sdk-host-control.md, row 1758).
   * They run after the configured hooks, which keep their own trust rules.
   */
  sdkHooks?: readonly import("../hooks/types.js").HookRegistration[];
  modelFactory: RuntimeModelFactory;
  /** Optional host capacity: analyze the obvious intention of future implementation; not to modify the frozen Model. */
  resolveEffectiveModelSelection?: (selection: ModelSelection) => EffectiveModelSelectionResult;
  modelIoDir?: string;
  providerRuntimeHeadersPort?: ProviderRuntimeHeadersPort;
  permissionService?: PermissionService;
  permissionBroker?: PermissionBrokerPort;
  toolScheduler?: ToolScheduler;
  toolRegistry?: ToolRegistry;
  toolExecutor?: ToolExecutor;
  hookRunner?: HookRunner;
  workspaceHookAdmission?: WorkspaceHookRuntimeAdmissionPort;
  workspaceHookSnapshot?: WorkspaceHookBundleSnapshot;
  executionPort?: ExecutionPort;
  /** browser-use Control of the port; transmission to ToolExecutionContext.browserControlPort of node_repl to use. */
  browserControlPort?: BrowserControlPort;
  /** Computer Use host port; the tools are registered only with `config.computerUse.enabled`. */
  computerUsePort?: ComputerUsePort;
  /** PhoneControl host port (row 1706); the tool is registered only with `config.phoneControl.grant`. */
  phoneControlPort?: import("@orvlet/contracts").PhoneControlPort;
  fileSystemPort?: FileSystemPort;
  httpClientPort?: HttpClientPort;
  imageProcessorPort?: ImageProcessorPort;
  pdfDocumentPort?: PdfDocumentPort;
  videoProcessorPort?: VideoProcessorPort;
  /** Language servers for the lsp_* tools and post-edit diagnostics (specs/lsp.md). */
  lspPort?: LspToolPort;
  /** Format after edits (specs/auto-format.md): per-project opt-in and formatter detection. */
  formatterPort?: FormatterPort;
  /** Worktree tree snapshots at turn start and end, for shell-made edits (specs/review-and-diff.md). */
  turnWorktreeTreePort?: TurnWorktreeTreePort;
  /** Structural search engine for ast_grep / ast_edit (specs/patch-and-structural-edit-tools.md). */
  structuralSearchPort?: import("@orvlet/contracts").StructuralSearchPort;
  /** Extensions loaded for this task (specs/extensions.md): tools, event handlers, context. */
  extensionPort?: import("../extensions/types.js").RuntimeExtensionPort;
  /** Debug adapters for the Debug tool (specs/debugging.md); main sessions only. */
  debugPort?: DebugToolPort;
  /** Simulators and emulators for the device tools (specs/device-tools.md); main sessions only. */
  mobileDevicePort?: MobileDevicePort;
  /** Runner environments for RemoteExec (specs/remote-exec-environments.md). */
  remoteExecPort?: RemoteExecPort;
  /** Sandbox environments for SandboxEnv (specs/portable-sandbox-environments.md, "Agent tasks"). */
  sandboxEnvPort?: SandboxEnvPort;
  skillPort?: SkillPort;
  mcpPort?: McpPort;
  subagentPort?: SubagentPort;
  coordinatorResponsePort?: CoordinatorResponsePort;
  /** Workflow actor The port to submit the final result; exists as submit_result Registration of the tool. */
  workflowSubmitPort?: WorkflowSubmitPort;
  /**
   * mono The child agent typed `submit_result`: The instrument declaration registered at the time of appearance is `{ result: <This one schema> }` and not
   * by arbitrary JSON. Only change
   * provider visible statements and strict the qualification; handler, authority, termination of the word and workflowSubmitPort The same when alone.
   * No ports are ignored (port is the registration gate).
   */
  workflowSubmitSchema?: JsonSchema;
  /**
   * Workflow actor Upgrade blocking problem port; existing is as escalate The registration door of the tool. and workflowSubmitPort The same method of injection with the same door.
   */
  workflowEscalatePort?: WorkflowEscalatePort;
  /**
   * Model request process level access port: when present
   * Each model requests to try to take the bills first through it; along the call above the following adapter. dwf actor runtime Take it driver of per-actor
   * The Lord is the Lord, runtime Take the governor observer (The signal is not available; the absence is not a gate.
   */
  modelRequestAdmission?: ModelRequestAdmission;
  /**
   * A child runtime whose permission mode follows another runtime's live state (workflow actors,
   * specs/dynamic-workflows.md "Permission mode"). When present it is read on every tool call and
   * replaces the runtime's own mode and plan state for permission decisions and reminders.
   */
  inheritedExecutionState?: () => { mode: CollaborationMode; planEnabled: boolean };
  workflowPort?: WorkflowPort;
  /** workflow run The submission/observed/Cancellation of the port; there is CreateWorkflow The real start, the absence is recovered to the diagnosis. */
  dynamicWorkflowRunPort?: DynamicWorkflowRunPort;
  dynamicWorkflowSnippetPort?: DynamicWorkflowSnippetPort;
  /** Model directory port; absence ListModels Absence of reporting capacity, CreateWorkflow of subagent_model was rejected. */
  modelCatalogPort?: ModelCatalogPort;
  runtimeTaskRegistry?: RuntimeTaskRegistry;
  artifactStore?: ToolArtifactStorePort;
  automationPort?: AutomationPort;
  /** External ACP agent that carries out this task's turns (specs/external-agents.md). */
  externalAgent?: import("@orvlet/contracts").ExternalAgentPort;
  /**
   * The privacy filter options the hand-over to an external agent is masked with: the union of every
   * configured provider that has the filter on; undefined when none has (specs/external-agents.md).
   */
  externalAgentHandoffPrivacy?: () => import("@orvlet/shared/privacy-filter").PrivacyFilterDetectorOptions | undefined;
  /** The hand-over budget in characters (setting `contextHandoffMaxChars`); clamped by the selection. */
  aiHandoffMaxChars?: () => number | undefined;
  /**
   * Instructions applied every turn (specs/personalization.md): read at the start of each user
   * turn; the text is added to every model request of that turn and never stored in the history.
   */
  alwaysInstructionsPort?: AlwaysInstructionsPort;
  /** SearchSessions host port (specs/session-search.md). */
  sessionSearchPort?: SessionSearchPort;
  reviewCommentResolvePort?: ReviewCommentResolvePort;
  /** UserTerminalRead host port (specs/interactive-terminals.md); absent where no Host answers it. */
  userTerminalPort?: import("@orvlet/contracts").UserTerminalPort;
  /** Learned shortcut replay (specs/learned-shortcut-replay.md): the Host's exact-match admission. */
  learnedShortcutPort?: import("@orvlet/shared/learned-shortcuts").LearnedShortcutMatchPort;
  /** KnowledgeSearch host port (specs/knowledge-collections.md). */
  knowledgeSearchPort?: import("@orvlet/contracts").KnowledgeSearchPort;
  /** GitHub internal-reference reader from the owning Local Host. */
  githubReferencePort?: import("@orvlet/contracts").GitHubReferencePort;
  /** ExportGoogleWorkspace host port (specs/google-docs-slides-export.md). */
  googleWorkspacePort?: import("@orvlet/contracts").GoogleWorkspacePort;
  /** AccountRead / AccountWrite host port (specs/account-connectors.md); local main sessions only. */
  accountConnectorPort?: Pick<import("@orvlet/contracts").AccountConnectorPort, "read" | "write">;
  /** Per-agent private databases (specs/agent-data.md); the runtime binds its own key. */
  agentDataStore?: import("@orvlet/contracts").AgentDataStorePort;
  /** CodeMap host port (specs/code-map.md). */
  codeMapPort?: import("@orvlet/contracts").CodeMapPort;
  /** EngineBuild host port (specs/agent-built-inference-engines.md); absent where no Host answers it. */
  engineBuildPort?: import("@orvlet/contracts").EngineBuildPort;
  /** CreateMotion / EditMotion / ReadMotion host port (specs/editable-motion.md, "Agent tools"). */
  motionPort?: import("@orvlet/contracts").MotionPort;
  /** PluginManager host port (specs/plugin-manager-tool.md); main sessions only. */
  pluginManagerPort?: import("@orvlet/contracts").PluginManagerPort;
  /** GenerateImage host port (specs/orvlet-engine-images.md); absent where no Host answers it. */
  imageGenerationPort?: import("@orvlet/contracts").ImageGenerationPort;
  /** GenerateMedia host port (specs/media-creation-jobs.md); absent where no Host answers it. */
  mediaGenerationPort?: import("@orvlet/contracts").MediaGenerationPort;
  /** WebSearch backend host port (specs/web-search.md). */
  webSearchBackendPort?: import("@orvlet/contracts").WebSearchBackendPort;
  /** SuggestTask host port (specs/suggested-tasks.md). */
  suggestedTaskPort?: import("@orvlet/contracts").SuggestedTaskPort;
  /** App control host port (specs/app-control-tools.md). */
  appControlPort?: import("@orvlet/contracts").AppControlPort;
  modelCouncilPort?: import("@orvlet/contracts").ModelCouncilPort;
  /** Offscreen sandboxed HTML preview port (specs/visual-replies.md). */
  htmlPreviewPort?: import("@orvlet/contracts").HtmlPreviewPort;
  contextSourcePort?: ContextSourcePort;
  eventSink?: SessionEventSink;
  logger?: Logger;
  traceContext?: TraceContext;
  contextBuilder?: ContextBuilder; // Optional, will be created from config
  now?: () => Date;
  isRemoteWorkspace?: () => boolean;
  /** A Host-provided deletable cache of memory value; core keeps no SQLite dependency. */
  memoryValueIndexFactory?: import("../memory/value-index-port.js").MemoryValueIndexFactory;
  memoryRoot?: string;
}

export interface RuntimeModelFactoryInput {
  selection: ModelSelection;
  /** It is linked to this creation Model, Not entering the public ModelRequest or Session Persistence. */
  requestDependencies?: ModelRequestDependencies;
}

export type RuntimeModelFactory = (input: RuntimeModelFactoryInput) => Model;

/**
 * Protocol-oriented client provider runtime headers The port.
 *
 * entered sessionId You must be able to direct to the client’s session. child runtime The account itself cannot
 * Directly used for client requests, otherwise the client cannot find the session and return the response, the first model requests will always wait.
 * The child runtime through deriveChildClientPorts The derivative port, will be requested to router to the parent port linked client meeting.
 */
export interface ProviderRuntimeHeadersPort {
  shouldRefreshBeforeModelRequest?(input: { providerId: string; modelId: string }): boolean;
  refreshBeforeModelRequest(input: {
    credentialBinding?: OrvletProviderCredentialBinding;
    credentialOutcome?: ModelCredentialOutcome;
    credentialRefresh?: boolean;
    /** The local endpoint lease this logical request already holds (specs/ollama-endpoint-pools.md). */
    endpointLease?: ModelEndpointLeaseBinding;
    abortSignal?: AbortSignal;
    modelId: string;
    providerId: string;
    reason: "model-request" | "hybrid-load";
    sessionId: SessionId;
    traceContext: TraceContext;
    turnId?: TurnId;
  }): Promise<{
    headersApplied: boolean;
    hybridLoad?: import("@orvlet/shared/hybrid-routing").HybridLoad;
    requestAuth?: ModelRequestAuth;
    credentialPool?: ModelCredentialPoolKey;
    credentialRefreshable?: boolean;
    endpointLease?: ModelEndpointLease;
  }>;
  /** Reports the end of a logical request that held a local endpoint lease (specs/ollama-endpoint-pools.md). */
  releaseEndpointLease?(input: ModelEndpointLeaseRelease & { sessionId: SessionId; traceContext: TraceContext }): Promise<void>;
}

/** A run-wide count of model steps, shared by a bounded turn and all its children. */
export interface ToolStepBudget {
  readonly limit: number;
  used: number;
}

export interface TurnResult {
  response: string;
  turnId: TurnId;
  traceId: TraceId;
  usage?: ModelUsageSummary;
  events: SessionEvent[];
  projection: SessionProjection;
  /** Validated structured JSON output submitted via `submit_output` during this turn (specs/typed-turn-outputs.md). */
  output?: unknown;
}

export interface ActiveTurnOutputState {
  readonly turnId: string;
  readonly schema: Record<string, unknown>;
  hasOutput: boolean;
  output: unknown;
}

/**
 * The standard Submission Selection The term of execution is limited. it does not carry Provider/Model static fact,
 * It will not be Session Selection The second source.
 */
export interface ModelExecutionContext {
  /** Only Current Turn The automatic jump Project Memory Extraction; not modified Session Memory The configuration. */
  memoryExtraction?: "skip";
  selectionScope: "execution";
  requestDependencies?: ModelRequestDependencies;
  subagents?: {
    foregroundModel: "submission";
    background: "deny";
  };
}

export interface ExecuteTurnOptionsBase {
  freshProviderSession?: true;
  abortSignal?: AbortSignal;
  browserAmbientContext?: {
    tabCount: number;
    currentUrl?: string;
  };
  continueActiveTargetAfterTurn?: boolean;
  displayInput?: string;
  /**
   * `input` This is the result of the engine text added by the calling party ( dwf ask Following / nudge). Only to enter TurnStarted with users
   * message metadata of GUI Close; model history, durable text part It is the full text ( amend-resume The translation must be copied in full).
   */
  epilogueStart?: number;
  inputId?: string;
  intent?: TurnInputIntentMetadata;
  sharedContextRefs?: TurnInputIntentMetadata["sharedContextRefs"];
  queryId?: QueryId;
  inputSource?: SyntheticUserMessageSource;
  inputPresentation?: RuntimeInputPresentation;
  /**
   * Verbatim prompt (specs/client-protocol-extensions.md, row 1863): the text reaches the model as
   * written. No composer-context expansion (`!command`, `@url`, `@diff`, `@git:`, `@rule:`, resource
   * mentions), no referenced-task or plugin-reference reminder derived from the text.
   */
  verbatim?: boolean;
  inputVisibility?: MessageVisibility;
  originMeta?: BackgroundResultOriginMeta;
  /** Only for freezing background notification batch The whole set of causes source is not to be shown. */
  backgroundSource?: BackgroundResultOriginMeta["backgroundSource"];
  /** by runtime command drain The calculation indicates that the round has been consumed subagent The background result. */
  backgroundSubagentResultConsumed?: boolean;
  /** by runtime command drain The calculation indicates that the round has been consumed dynamic-workflow run Notification is completed / The question). */
  workflowResultConsumed?: boolean;
  recordedInputMessageId?: MessageId;
  skipInputRecord?: boolean;
  skipUserPromptSubmitHooks?: boolean;
  targetId?: string;
  /** Only Current turn Yes provider Hidden tools; not modified session runtime The permanent tool. */
  toolDisallowlist?: readonly string[];
  /** Whether the agent may start subagents in this turn; absent uses the task's setting. */
  subagentDelegation?: import("../subagent/delegation.js").SubagentDelegationMode;
  traceContext?: TraceContext;
  /** current Submission of Selection Only for this execution, and can be linked by request dependency. */
  modelExecution?: ModelExecutionContext;
  /**
   * The admitted retry of a user-denied action this turn runs once before the model is asked
   * (specs/denied-action-retry.md).
   */
  deniedActionRetry?: import("../permission/denied-action-retry.js").AdmittedDeniedActionRetry;
  /** Caller-supplied JSON Schema (<= 32 KB) requiring `submit_output` on this turn (specs/typed-turn-outputs.md). */
  outputSchema?: Record<string, unknown>;
  /** Explicit turn origin for structural capability attenuation (row #3453). */
  turnOrigin?: import("@orvlet/shared/dec2026-audit-hardening").TurnOrigin;
}

export type ExecuteTurnOptions = ExecuteTurnOptionsBase &
  import("@orvlet/contracts").TurnBackgroundAttribution;

/**
 * Core prompt admission The calling parameters. Bootstrap provide only input facts and the intended delivery semantics,
 * start/queue The choice is to hold session The state AgentRuntime The atom is completed.
 */
export type PromptAdmissionOptions = ExecuteTurnOptions & {
  /** Local owner receipt, awaited under the turn reservation before execution is queued. */
  persistAdmission?: () => Promise<void>;
  commandKind?: "sendText" | "sendGoalCommand" | "compact";
  delivery?: "auto" | "start_turn" | "steer_active_turn";
  expectedTurnId?: TurnId;
  /** busy The time of product group lists; attached or not steer The time by Core fallback queue. */
  queueDelivery?: "guide" | "queue";
  /** queue promotion Internal call requests admission must idle, Otherwise directly reject. */
  requireIdle?: boolean;
};

export type PromptAdmissionReceipt =
  | {
      kind: "started";
      completion: Promise<TurnResult>;
      turnId: TurnId;
    }
  | TurnSteerResult;

export type ActiveTargetLoopTrigger = "manual" | "user-prompt" | "task-notification";

export interface ContinueActiveTargetLoopOptions {
  abortSignal?: AbortSignal;
  inputId?: string;
  intent?: TurnInputIntentMetadata;
  /** The stamp of the turn the continuation follows (row #3453); missing fails closed. */
  originStamp?: import("@orvlet/shared/dec2026-audit-hardening").TurnOriginStamp;
  traceContext?: TraceContext;
  trigger: ActiveTargetLoopTrigger;
  verifyBeforeFirstContinue?: boolean;
}

export interface ActiveForegroundExecutionState {
  controller: AbortController;
  disposeParentAbort: () => void;
  foregroundExecutionId: string;
  preserveQueueAutoDrainOnCancel: boolean;
  /**
   * Who stopped it: "system" when Orvlet stopped it itself (sleep watchdog, protocol runtime
   * stopping). Interrupt hooks run only for a stop the user caused (specs/hooks.md).
   */
  stopOrigin?: "user" | "system";
}

export interface StopActiveForegroundExecutionOptions {
  expectedForegroundExecutionId?: string;
  preserveQueueAutoDrainOnCancel?: boolean;
  reason?: string;
  /** "system" when Orvlet stops the turn itself; default "user". */
  origin?: "user" | "system";
  /**
   * Append a `turn_stop_requested` event before aborting, so the projection shows "Stopping…"
   * (specs/stop.md, "Feedback"). Only the v4 `stop` command asks for it.
   */
  recordStopRequest?: boolean;
}

export type StopActiveForegroundExecutionResult =
  | {
      kind: "stopped";
      foregroundExecutionId: string;
      /** Active turn id when a turn was in flight at cancellation time (row #3402 reclaim matching). */
      turnId?: string;
      /** Settles once the `turn_stop_requested` event was appended; present only when it was asked for. */
      stopRequestRecorded?: Promise<void>;
    }
  | { kind: "idle" }
  | { kind: "mismatch"; activeForegroundExecutionId: string };

export type ForegroundPromotionLeaseMode = "after-current" | "idle-only" | "auto-drain";

export interface ForegroundPromotionLeaseState {
  leaseId: string;
  promotedInputId: string;
}

export type AcquireForegroundPromotionLeaseResult =
  | { kind: "held" }
  | { kind: "acquired"; leaseId: string }
  | { kind: "busy" }
  | { kind: "conflict"; leaseId: string };

export interface ActiveTurnInfo {
  kind: ActiveTurnKind;
  /** This round inputId (TurnStarted.inputId the same value); workflow run The starting point comes from here. */
  inputId?: string;
  queueLength: number;
  steerable: boolean;
  turnId: TurnId;
}

export interface WorkspaceRewindRestoredFile {
  action: "delete" | "restore";
  bytesWritten?: number;
  path: string;
}

export interface WorkspaceRewindResult {
  checkpoint?: CheckpointCreatedPayload;
  evaluation?: RewindTargetEvaluation;
  restoredFiles: WorkspaceRewindRestoredFile[];
  response: string;
  rewindId: string;
  strategy: RewindStrategy;
}

export type WorkspaceFileRewindAction = "restore" | "delete";

export type WorkspaceFileRewindUnsafeReason =
  | "checkpoint_missing"
  | "checkpoint_unreadable"
  | "external_modified"
  | "file_read_failed"
  | "unsupported_checkpoint";

export interface WorkspaceFileRewindSafeFile {
  action: WorkspaceFileRewindAction;
  operationCount: number;
  path: string;
  toolNames: string[];
}

export interface WorkspaceFileRewindUnsafeFile {
  currentHash?: string;
  expectedHash?: string;
  message?: string;
  operationCount: number;
  path: string;
  reason: WorkspaceFileRewindUnsafeReason;
  toolNames: string[];
}

export interface WorkspaceFileRewindIgnoredFile {
  operationCount: number;
  path: string;
  reason: "bash_ignored";
  toolNames: string[];
}

export interface WorkspaceFileRewindPreview {
  canApply: boolean;
  ignoredFiles: WorkspaceFileRewindIgnoredFile[];
  safeFiles: WorkspaceFileRewindSafeFile[];
  unsafeFiles: WorkspaceFileRewindUnsafeFile[];
}

export interface WorkspaceFileRewindApplyResult {
  applied: boolean;
  preview: WorkspaceFileRewindPreview;
  response: string;
}

export interface ConversationRewindResult {
  branchGeneration?: number;
  evaluation?: RewindTargetEvaluation;
  keptMessageCount: number;
  response: string;
  rewindId: string;
  strategy: RewindStrategy;
  targetMessageId: MessageId;
}

export interface WorkspaceForkResult {
  checkpoint?: CheckpointCreatedPayload;
  copiedMessageCount: number;
  forkedSessionId: SessionId;
  parentSessionId: SessionId;
  targetMessageId: MessageId;
  targetCheckpointId?: string;
  restoredFiles: WorkspaceRewindRestoredFile[];
  response: string;
}

/** V4 resolver a fixed goal product turn raw transcript segment. */
export type StableConversationForkTarget = StableForkTargetMetadata;

/** explicit none or complete fork Point of goal/verifier The picture; undefined It is not new data. */
export type StableConversationForkGoalBoundary = StableForkGoalBoundaryMetadata;

export type StableConversationForkChildMetadata = ForkChildSessionMetadata;

export interface StableConversationForkOptions {
  forkedSessionId?: SessionId;
  modelSelection?: ModelSelection;
  goalBoundary: StableConversationForkGoalBoundary;
  sourceCommandId: string;
  revisionAtDecision?: number;
  target: StableConversationForkTarget;
  traceContext?: TraceContext;
}

/** Create hidden screens from parent session stabilizer border child; Not copied goal/queue/block the operation. */
export interface SelectionSideChatCreateOptions {
  modelSelection?: ModelSelection;
  sourceCommandId: string;
  revisionAtDecision?: number;
  traceContext?: TraceContext;
}

export interface ConversationBeforeInputForkOptions {
  modelSelection?: ModelSelection;
  forkedSessionId?: SessionId;
  goalBoundary: StableConversationForkGoalBoundary;
  sourceCommandId: string;
  targetMessageId: MessageId;
  targetProductTurnId: string;
  targetTranscriptTurnId: string;
  initialInput: ForkCommitBundle["initialInput"];
  commandFact: ForkCommitBundle["commandFact"];
  traceContext?: TraceContext;
}

export interface WorkspaceCheckpointSummary {
  checkpointId: string;
  compactBoundaryId?: string;
  coveredByCompact?: boolean;
  createdAt: Date;
  diffRef?: string;
  fileCount?: number;
  messageId: MessageId;
  targetMessageId?: MessageId;
  toolMessageId?: MessageId;
  preview?: string;
  scope: RewindScope;
  snapshotRef: string;
}

export interface RuntimeTurnFileChangeEntry {
  afterContent?: string;
  beforeContent: string | null;
  fallbackAdditions: number;
  fallbackDeletions: number;
  path: string;
  toolNames: Set<string>;
  writeCount: number;
}

export type RuntimeTurnFileChangeMap = Map<string, RuntimeTurnFileChangeEntry>;

/** A worktree captured as a Git tree id (specs/review-and-diff.md, "Last turn"). */
export interface TurnWorktreeTreeHandle {
  /** The folder that was captured (the runtime's working folder at capture time). */
  folder: string;
  /** Git work tree top folder. */
  root: string;
  /** The project folder relative to `root` ("" for the top folder). */
  scope: string;
  tree: string;
  /** The worktree's HEAD commit at capture time, when the port records it (row 3046); null without HEAD. */
  head?: string | null;
}

export type TurnWorktreeTreeCapture =
  | { ok: true; handle: TurnWorktreeTreeHandle }
  | { ok: false; reason: string };

export interface TurnWorktreeTreeChange {
  /** Path relative to the work tree's top folder, with "/" separators. */
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
}

/**
 * Captures the worktree as a tree through a private temporary index and compares two trees. An
 * implementation never changes HEAD, the real index, the reflog or any ref. Owned by the Host.
 */
export interface TurnWorktreeTreePort {
  capture(folder: string): Promise<TurnWorktreeTreeCapture>;
  diff(start: TurnWorktreeTreeHandle, end: TurnWorktreeTreeHandle): Promise<TurnWorktreeTreeChange[]>;
  /**
   * Git step checkpoints (row 3408): a commit object of the folder's files kept by the private `ref` in
   * Orvlet's own checkpoint store, never in the user's repository.
   */
  checkpoint?(folder: string, ref: string, label: string, options?: GitStepCheckpointOptions): Promise<GitStepCheckpointCapture>;
  /** Paths (relative to `root`, under `scope`) that differ between two checkpoint commits. */
  checkpointChanges?(root: string, scope: string, from: string, to: string): Promise<string[]>;
  /** A file's bytes in a checkpoint commit, bounded; never runs a filter or text conversion. */
  readCheckpointFile?(root: string, commit: string, path: string, maxBytes: number): Promise<GitCheckpointFile>;
  /**
   * Whether the checkpoint can still be read: its store (`store`, recorded with it) is the repository's
   * own and holds the commit. False after expiry, deletion or a moved repository.
   */
  checkpointAvailable?(root: string, commit: string, store: string | undefined): Promise<boolean>;
}

export interface GitStepCheckpointOptions {
  /** The project whose Settings decide whether checkpoints are on. */
  workspace?: { workspacePath?: string; workspaceIdentity?: string };
  /** Ends the capture (its time limit, or the next tool batch would otherwise wait). */
  signal?: AbortSignal;
  /** No checkpoint when more than this many bytes changed since the last one. */
  maxNewBytes?: number;
}

export type GitStepCheckpointCapture =
  | {
      ok: true;
      root: string;
      scope: string;
      commit: string;
      /** HEAD when the checkpoint was taken; null on an unborn branch. */
      head: string | null;
      /** Orvlet's checkpoint store that holds the commit. */
      store?: string;
      /** Untracked files left out (over the size or count budget, nested repositories). */
      skippedFiles: string[];
      /** Untracked files left out because their names say they hold credentials. */
      skippedCredentialFiles?: string[];
    }
  | { ok: false; notGit: boolean; off?: boolean; reason: string };

export type GitCheckpointFile =
  | { kind: "text"; content: string }
  | { kind: "absent" }
  | { kind: "binary" }
  | { kind: "tooLarge" };

export interface CompactTimelineContext {
  operationId: string;
  messageId: MessageId;
  partId: PartId;
  trigger: CompactTrigger;
  phase: CompactPhase;
  compactReason: CompactReason;
  sourceCommandId?: string;
  startedAt: number;
  preCompactTokenCount?: number;
}

export interface ResumeSessionResult extends SessionHistoryHydrationResult {
  directory: string;
  /** Current Restoration of Candidates: Only valid model identity is allowed for interface supplementary archives, not represented Runtime has been linked. */
  modelSelection?: ModelSelection;
  /** resume Writing back to the present materialization Not fully reflected compact Repair the facts. */
  persistedMessagesReloadRequired: boolean;
  readFileStateRestoredCount: number;
  readFileStateSkippedRangeReadCount: number;
  readFileStateSkippedUnreadableEditCount: number;
  traceId: TraceId;
}

export interface PermissionDecisionResult {
  allowed: boolean;
  reason?: string;
  modifiedInput?: unknown;
  permissionUpdates?: PermissionUpdate[];
}

export interface ExecuteToolsOptions {
  automationTurn?: boolean;
  /** Explicit turn origin for structural capability attenuation (row #3453). */
  turnOrigin?: import("@orvlet/shared/dec2026-audit-hardening").TurnOrigin;
  signal?: AbortSignal;
  traceContext?: TraceContext;
  /** Only to the present turn Synchronized waiting Agent child. */
  subagentModelOverride?: import("@orvlet/contracts").SubagentRunOptions["modelOverride"];
  model?: Model;
  /** The tools offered to the model for this step; other tools are refused (see ToolExecuteOptions). */
  offeredToolNames?: ReadonlySet<string>;
  onBatchStart?: (toolCallIds: string[]) => Promise<void>;
}

export interface ExecuteToolsResult {
  results: ToolExecutionResult[];
  events: SessionEvent[];
}

export type ActiveTurnKind = "regular" | "compact" | "rewind";

export const INLINE_TEXT_ATTACHMENT_MAX_BYTES = 64 * 1024;

export const INLINE_MEDIA_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

/** The largest long edge an image attachment may keep ("Original quality" in Settings). */
export const MAX_IMAGE_ATTACHMENT_DIMENSION = 2000;

/** Default long edge for an attached image: the size vision models document as their native ceiling. */
export const DEFAULT_IMAGE_ATTACHMENT_DIMENSION = 1568;

/** The long edge for attached images: `ORVLET_IMAGE_MAX_EDGE` (set by the Host from Settings), clamped to 256-2000 px; 1568 when unset or invalid. */
export function imageAttachmentMaxDimension(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt(env.ORVLET_IMAGE_MAX_EDGE ?? "", 10);
  if (!Number.isFinite(parsed)) return DEFAULT_IMAGE_ATTACHMENT_DIMENSION;
  return Math.min(MAX_IMAGE_ATTACHMENT_DIMENSION, Math.max(256, parsed));
}

export interface ResolvedTurnAttachment {
  contentBlock: ModelMessageContentBlock;
  filename?: string;
  metadata: AttachmentStorageMetadata;
  mime: string;
  source?: FilePartSource;
  url: string;
}

export interface PreparedImageData {
  dataUrl: string;
  mediaType: string;
  metadata?: AttachmentStorageMetadata["image"];
}

export interface ActiveTurnSteeringState {
  kind: ActiveTurnKind;
  // active turn being Stop The time, goal reminder We can’t stick in something that’s not closed yet tool results.
  // deferral only when regular model/tool loop Open inside and leave loop Start with refining pending.
  goalStateChangeReminderDeferralOpen: boolean;
  pendingGoalStateChangeReminder?: {
    text: string;
  };
  pendingInputs: PendingTurnInput[];
  steerable: boolean;
  traceContext: TraceContext;
  turnId: TurnId;
  /** This round inputId (and TurnStarted.inputId the same source); regular turn in beginActiveTurn Time to record. */
  inputId?: string;
  /** Set once the turn applied its own submission: the YOLO latch origin (row #3453). */
  unattendedOrigin?: import("@orvlet/shared/dec2026-audit-hardening").TurnOrigin;
  /** The automation this turn runs for, carried with its origin into runtime-started turns. */
  unattendedAutomationId?: string;
}

export interface ActiveTurnStartReservation {
  kind: ActiveTurnKind;
  traceContext: TraceContext;
  turnId: TurnId;
}

export interface DrainedPendingInputDiagnostics {
  injectedMessageIds: MessageId[];
  /** within Guide Atoms carrying themselves Submission The next time; the next time model-step the border consumption. */
  intent?: TurnInputIntentMetadata;
  latestMessageId: MessageId | undefined;
  pendingInputIds: string[];
  queryIds?: QueryId[];
  /** This time drain has been submitted canonical history Unchanged entries, of turn-local query Synchronize the progress. */
  runtimeEntries: readonly RuntimeMessageEntry[];
  /** This time drain Injected input accompanied by the tool hidden list, the next time provider The request must continue to enter into force. */
  toolDisallowlist?: readonly string[];
}

export interface ProviderContextUsageSnapshot {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextUsageTokens?: number;
  inputTokens: number;
  messageCount: number;
  model: { providerId: Model["providerId"]; modelId: Model["modelId"] };
  outputTokens?: number;
  recordedAt: number;
  traceId: TraceId;
  turnId?: TurnId;
}

export interface RunModelTextRequestOptions {
  abortSignal?: AbortSignal;
  assistantMessageId: MessageId;
  events: SessionEvent[];
  maxOutputTokens?: number;
  latestRealUserMessageIndex?: number;
  messages: ModelInputMessage[];
  /** and messages according to the index canonical The source is used only for local intake statistics. */
  sourceEntries?: readonly (RuntimeMessageEntry | undefined)[];
  /** Unmerged current request entries used only for document receipts. */
  documentSourceEntries?: readonly RuntimeMessageEntry[];
  model: Model;
  onStreamSnapshot?: (snapshot: RuntimeModelStreamSnapshot) => void;
  onStreamReasoningDelta?: (text: string) => void;
  onStreamTextDelta?: (text: string, forceMetrics?: boolean) => LoopMonitorMetrics | undefined;
  onStreamToolCall?: (toolCall: ModelToolCall) => void;
  onModelNetworkStatus?: (event: ModelNetworkStatusEvent) => void;
  streamRecovery?: ModelStreamRecoveryStatus;
  tools: ModelToolContract[];
  /** Registered tools withheld from this turn's offered set, with reasons; shown in the request inspector. */
  withheldTools?: readonly import("./helpers/turn-withheld-tools.js").WithheldToolReportEntry[];
  /** Authoritative monotonic model-step index from the runtime turn loop (FM #79 / #3430). */
  modelStepIndex?: number;
  traceContext: TraceContext;
}

export interface RuntimeModelStreamSnapshot {
  providerToolRounds?: readonly import("./provider-tool-rounds/rounds.js").ProviderToolRound[];
  reasoning: ModelReasoningContentBlock[];
  text: string;
  textBlocks?: ModelTextContentBlock[];
}

export interface StreamedToolExecutionResult {
  input: Record<string, unknown>;
  ledgerRecorded?: boolean;
  partID: PartId;
  result: ToolExecutionResult;
  toolCallId: ToolCallId;
}

export interface RuntimeModelTextResult {
  appendedMessages?: ModelInputMessage[];
  contextUsageBreakdown?: ContextUsageBreakdownItem[];
  contextUsageDetail?: ContextUsageDetail;
  finishReason: string;
  providerMetadata?: Record<string, unknown>;
  providerToolRounds?: import("./provider-tool-rounds/rounds.js").ProviderToolRound[];
  reasoning?: ModelReasoningContentBlock[];
  signedReasoningReset?: boolean;
  text: string;
  textBlocks?: ModelTextContentBlock[];
  toolCalls?: ModelToolCall[];
  usage: ModelUsage;
}

export type ParsedRewindCommand =
  | {
      action: "apply";
      targetCheckpointId?: string;
    }
  | {
      action: "fork";
      targetCheckpointId?: string;
    }
  | {
      action: "cascade-message";
      scope: RewindScope;
      targetMessageId: MessageId;
    }
  | {
      action: "message";
      scope: RewindScope;
      targetMessageId: MessageId;
    }
  | {
      action: "status";
    };

export type ContextUsageTokenMethod = "estimated" | "provider_count" | "proportional_estimate";

export type ContextUsageConfidence = "high" | "medium" | "low";

export interface ContextUsageMetric {
  chars: number;
  confidence: ContextUsageConfidence;
  tokenMethod: ContextUsageTokenMethod;
  tokenizer: string;
  tokens: number;
}

export interface ContextUsageCategory extends ContextUsageMetric {
  name: string;
  percentTokens: number;
  source:
    | "system_prompt"
    | "meta_user_context"
    | "skills"
    | "tool_prompt"
    | "system_tool_schemas"
    | "mcp_tool_schemas"
    | "instructions"
    | "memory"
    | "messages";
}

export interface ContextUsageToolDetail extends ContextUsageMetric {
  name: string;
  readOnly?: boolean;
  serverName?: string;
  sideEffectScope?: string;
  source: "system_tool" | "mcp_tool";
}

export interface ContextUsageSkillDetail extends ContextUsageMetric {
  name: string;
  path: string;
  scope: string;
  source: string;
  /** How the skill's instructions reach the model (specs/skill-on-demand-loading.md). */
  loadMode?: "inline" | "on_demand";
  /** Estimated tokens of the skill's instructions: in the request when inline, kept out when selected on demand. */
  instructionTokens?: number;
  /** Tokens kept out of the request because the skill is selected for on-demand loading. */
  savedTokens?: number;
}

export interface ContextUsageMessageRoleBreakdown extends ContextUsageMetric {
  count: number;
  role: string;
}

/** Persistent rendered leading system prompt messages for main-session prompt-cache stability. */
export interface PromptSnapshot {
  model: { providerId: string; modelId: string };
  /** Canonical SHA-256 digest of user-controlled prompt profile inputs; absent on legacy entries. */
  promptProfileDigest?: string;
  system: ModelInputMessage[];
}
