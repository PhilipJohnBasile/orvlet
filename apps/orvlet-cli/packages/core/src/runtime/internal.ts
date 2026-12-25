import { PermissionService, ToolScheduler } from "./deps.js";
import type {
  Logger,
  ModelSelection,
  EventReducer,
  MessageId,
  TurnId,
  ModelToolContract,
  PermissionBrokerPort,
  SessionEventSink,
  SessionEventStorePort,
  SessionId,
  SessionMailboxPort,
  SessionStorePort,
  AutomationPort,
  ContextSourcePort,
  ContextSourceSnapshot,
  ExecutionPort,
  FileSystemPort,
  HookRunner,
  ImageProcessorPort,
  PdfDocumentPort,
  VideoProcessorPort,
  McpConnectionSnapshot,
  SkillLoadOutcome,
  SkillPort,
  McpPort,
  DynamicWorkflowRunPort,
  ModelCatalogPort,
  SubagentPort,
  ToolArtifactStorePort,
  TraceContext,
  MessageHistory,
  ReadFileStateMap,
  ToolExecutor,
  ToolRegistry,
  ContextBuilder,
  ContextBuildResult,
} from "./deps.js";
import type {
  ActiveTurnSteeringState,
  ActiveTurnStartReservation,
  ActiveForegroundExecutionState,
  ForegroundPromotionLeaseState,
  AgentRuntimeConfig,
  AgentRuntimeDeps,
  BackgroundTaskNotificationSealReason,
  PendingModelChangeTimeline,
  PromptSnapshot,
  ProviderRuntimeHeadersPort,
  MainTurnCacheHitAggregate,
  RuntimeTurnFileChangeMap,
  ActiveTurnOutputState,
} from "./types.js";
import type { FormatterPort, LspToolPort } from "@orvlet/contracts";
import type { RuntimeCommandQueue } from "./command-queue.js";
import type { RuntimeTaskRegistry } from "../runtime-task/registry.js";
import type { AgentRuntimeCoreMethods } from "./internal-methods.js";
import type { AgentRuntimeResilienceMethods } from "./resilience-methods.js";
import type { AgentRuntimeTurnMethods } from "./internal-turn-methods.js";
import type { AgentRuntimeHookMethods } from "./internal-hook-methods.js";
import type { ProjectMemoryExtractionScheduler } from "./helpers/project-memory-types.js";
import type { RuntimeTelemetryFacade } from "../telemetry/runtime-telemetry.js";
import type { WorkspaceHookRuntimeAdmissionPort } from "../hooks/workspace-hook-runtime-admission.js";

export interface AgentRuntimeInternal
  extends AgentRuntimeCoreMethods,
    AgentRuntimeTurnMethods,
    AgentRuntimeHookMethods,
    AgentRuntimeResilienceMethods {
  sessionId: SessionId;
  turnNumber: number;
  config: AgentRuntimeConfig;
  permissionService: PermissionService;
  permissionBroker: PermissionBrokerPort;
  toolScheduler: ToolScheduler;
  eventReducer: EventReducer;
  eventStore: SessionEventStorePort;
  rootTraceContext: TraceContext;
  /** The latest automatic difficulty-routing decision of this task (row 2565); read by the request layer. */
  autoRoutingDecision?: import("@orvlet/shared/auto-routing").AutoRoutingDecision;
  /** The turn that just started asked for the model card instead of its task preset (row 2927). */
  useModelCardDefaults?: boolean;
  /** The open turn's finished-work record and the route decision of this task (row 2759). */
  finishedWorkTurn?: import("../finished-work-routing/index.js").FinishedWorkTurn | undefined;
  finishedWorkTaskKind?: import("../finished-work-routing/index.js").FinishedWorkTaskKind;
  finishedWorkDecision?: { route: import("../finished-work-routing/index.js").Route; source: string; reason: string };
  appVersion: string;
  logger?: Logger;
  eventSinks: Set<SessionEventSink>;
  now: () => Date;
  isRemoteWorkspace: () => boolean;
  registry: ToolRegistry;
  executor: ToolExecutor;
  /** Learned shortcut replay (specs/learned-shortcut-replay.md): the Host's exact-match admission. */
  learnedShortcutPort?: import("@orvlet/shared/learned-shortcuts").LearnedShortcutMatchPort;
  /** The exact input of the running turn (learned shortcut matching; no context is added). */
  currentTurnInput?: string;
  /** Active turn's caller-requested JSON Schema and accepted `submit_output` value (specs/typed-turn-outputs.md). */
  activeTurnOutput?: ActiveTurnOutputState;
  hookRunner?: HookRunner;
  workspaceHookAdmission?: WorkspaceHookRuntimeAdmissionPort;
  modelFactory: AgentRuntimeDeps["modelFactory"];
  modelIoDir?: string;
  providerRuntimeHeadersPort?: ProviderRuntimeHeadersPort;
  browserControlPort?: AgentRuntimeDeps["browserControlPort"];
  modelRequestAdmission?: AgentRuntimeDeps["modelRequestAdmission"];
  inheritedExecutionState?: AgentRuntimeDeps["inheritedExecutionState"];
  sessionModelSelection: ModelSelection | undefined;
  messageHistory: MessageHistory;
  readFileState: ReadFileStateMap;
  /** Opt-in ECLoop + Termination-Lag ledger (specs/evidence-conditioned-execution.md); absent when off. */
  evidenceLedger?: import("./evidence-conditioned-execution.js").EvidenceConditionLedger;
  cachedTools: ModelToolContract[] | null;
  /** Last raw provider stream event of a main request (specs/interrupted-turns.md, sleep watch). */
  lastProviderStreamActivityAt?: number;
  contextBuilder: ContextBuilder | null;
  contextInitialized: boolean;
  contextSourceSnapshot?: ContextSourceSnapshot;
  latestContextBuildResult?: ContextBuildResult;
  /** Persistent rendered system prompt snapshot for main-session prompt-cache stability (row 3321). */
  promptSnapshot?: PromptSnapshot | null;
  memoryRoot?: string;
  memoryIndexContent?: string;
  /** Pinned memories for the request user context (specs/agent-memory.md, "Layers"). */
  memoryPinnedContent?: string;
  /** Turn in which the "ask" compaction notice was last shown (specs/model-context-compaction.md). */
  autoCompactAskNoticeTurnId?: string;
  /** `{{session_start}}` of prompt template overrides, fixed when the context is first built. */
  promptSessionStartedAt?: string;
  /** Agent-requested context checkpoints and a pending rewind (specs/context-rewind-tools.md). */
  contextRewindState?: import("./runtime-method-types.js").ContextRewindState;
  memoryExtractionScheduler?: ProjectMemoryExtractionScheduler;
  idleMemoryConsolidation?: import("../memory/idle-consolidation.js").IdleConsolidationScheduler;
  memoryValueIndexFactory?: import("../memory/value-index-port.js").MemoryValueIndexFactory;
  contextSourcePort?: ContextSourcePort;
  skillPort?: SkillPort;
  mcpPort?: McpPort;
  mcpStartupPromise?: Promise<McpConnectionSnapshot>;
  /** The whole MCP startup when optional servers may still connect after the first turn. */
  mcpFullStartupPromise?: Promise<McpConnectionSnapshot>;
  residencyBlockingWorkCount: number;
  mcpInitialized: boolean;
  mcpToolsRegistered: boolean;
  subagentPort?: SubagentPort;
  dynamicWorkflowRunPort?: DynamicWorkflowRunPort;
  modelCatalogPort?: ModelCatalogPort;
  runtimeTaskRegistry: RuntimeTaskRegistry;
  branchGeneration: number;
  artifactStore?: ToolArtifactStorePort;
  executionPort?: ExecutionPort;
  fileSystemPort?: FileSystemPort;
  imageProcessorPort?: ImageProcessorPort;
  pdfDocumentPort?: PdfDocumentPort;
  videoProcessorPort?: VideoProcessorPort;
  lspPort?: LspToolPort;
  formatterPort?: FormatterPort;
  turnWorktreeTreePort?: import("./types.js").TurnWorktreeTreePort;
  /** The start-of-turn worktree capture of the running main turn (shell-inclusive receipts). */
  currentTurnStartTree?: Promise<import("./types.js").TurnWorktreeTreeCapture | undefined>;
  structuralSearchPort?: import("@orvlet/contracts").StructuralSearchPort;
  /** The Host's knowledge search and local encoder; automatic memory recall encodes through it. */
  knowledgeSearchPort?: import("@orvlet/contracts").KnowledgeSearchPort;
  /** Extensions loaded for this task and their context text (specs/extensions.md). */
  extensionPort?: import("../extensions/types.js").RuntimeExtensionPort;
  extensionContext?: string;
  /** Per-session plugin instruction entries (specs/plugin-keyed-instructions.md). */
  pluginInstructions: import("../plugin-reference/keyed-instructions.js").KeyedInstructionStore;
  skillLoadOutcome?: SkillLoadOutcome;
  /** Inline and selected on-demand skills, read once at context start (specs/skill-on-demand-loading.md). */
  skillLoadingPlan?: import("@orvlet/shared/skill-loading").SkillLoadingPlan;
  skillInlineText?: string;
  /** `provider/model` keys that rejected images in this task (specs/provider-neutral-models.md). */
  imageRejectingModels?: Set<string>;
  /** Derived image descriptions for this runtime and branch; never a second transcript owner. */
  visionAssistState?: import("./runtime-method-types.js").VisionAssistState;
  workingDirectory: string;
  workspaceRoot: string;
  sessionStore?: SessionStorePort;
  transcriptSaveState?: { state: "failed" | "disabled"; since: number; reason?: string };
  /** Ordered retry queue for transcript writes (row 2602); present whenever a session store is. */
  transcriptWrites?: import("./methods/transcript-write-queue.js").TranscriptWriteQueue;
  /** Reads an automation's run budget (specs/model-cost-and-budgets.md "Automation budget"). */
  automationPort?: AutomationPort;
  /** External ACP agent that carries out this task's turns (specs/external-agents.md). */
  externalAgent?: import("@orvlet/contracts").ExternalAgentPort;
  externalAgentHandoffPrivacy?: () => import("@orvlet/shared/privacy-filter").PrivacyFilterDetectorOptions | undefined;
  /** The hand-over budget in characters (setting `contextHandoffMaxChars`); clamped by the selection. */
  aiHandoffMaxChars?: () => number | undefined;
  /** The next external prompt carries the hand-over (specs/external-agents.md); memory only. */
  externalAgentHandoffPending?: boolean;
  /**
   * Set when a switch re-bound an agent to its own earlier session (row 3227): the message this agent last saw.
   * The first prompt then carries only what came after it, and a fresh-start selection as the fallback.
   */
  externalAgentResumeCovered?: { coveredThroughMessageId: string };
  /** Increments on every binding installation, including a same-agent-id replacement (row 3096). */
  externalAgentBindingGeneration: number;
  /** The commands last received from the current port; the composer reads the snapshot, not this. */
  externalAgentCommandsSnapshot: import("@orvlet/contracts").ExternalAgentCommandInfo[];
  externalAgentCommandsUnsubscribe?: () => void;
  /** Serializes command projection appends without becoming a second accepted state. */
  externalAgentCommandsPublish: Promise<void>;
  alwaysInstructionsPort?: import("./types.js").AlwaysInstructionsPort;
  sessionMailboxPort?: SessionMailboxPort;
  sessionPersisted: boolean;
  needsPlanModeExitReminder: boolean;
  /** MCP servers turned off for this task (specs/composer-controls.md, "Connectors for this task"). */
  taskDisabledMcpServers: ReadonlySet<string>;
  /** The context limit the user set for this task (row 2624); undefined means the model's own window. */
  taskContextLimit: number | undefined;
  latestConversationMessageId?: MessageId;
  latestAssistantMessageId?: MessageId;
  latestAssistantTurnId?: TurnId;
  mainTurnCacheHitAggregate: MainTurnCacheHitAggregate;
  /** `/reset-cache` generation of the prompt cache scope (specs/provider-neutral-models.md); 0 when unset. */
  promptCacheGeneration?: number;
  /** A fork child that dropped its seed near the context window (specs/forked-subagents.md "5."). */
  forkPrefixDropped?: boolean;
  /** The current agent-step request of a task's main session, in memory only (specs/forked-subagents.md). */
  forkStepSnapshot?: import("./fork-prefix.js").ForkStepSnapshot;
  /** A private `!!` command is running: the approval reviewer never sees it (specs/composer-context-references.md). */
  privateShellCommandActive?: boolean;
  /** Outputs of `!command` runs alongside a running turn, waiting for the next request boundary (row 1852). */
  pendingSideShellContext?: string[];
  currentTurnFileChanges: RuntimeTurnFileChangeMap;
  lastAssistantCompletedAtMs?: number;
  lastEmittedLocalDate?: string;
  autoCompactConsecutiveFailures: number;
  lastAutoCompactPostTokens?: number;
  runtimeCommandQueue: RuntimeCommandQueue;
  runtimeCommandDrainActive: boolean;
  activeForegroundExecution?: ActiveForegroundExecutionState;
  foregroundPromotionLease?: ForegroundPromotionLeaseState;
  activeTurn?: ActiveTurnSteeringState;
  activeTurnStartReservation?: ActiveTurnStartReservation;
  /** Live file-change notices for the running turn (specs/file-watcher-interruption.md). */
  turnFileWatcher?: import("./helpers/turn-file-watcher.js").TurnFileWatcher;
  /** FileChanged, ConfigChange and WorkspaceFolderAdded event sources (specs/hooks.md). */
  hookWatchers?: { sync(): Promise<void>; stop(): void };
  /** Unsubscribes the task from MCP channel events (specs/mcp-channels.md). */
  mcpChannelUnsubscribe?: () => void;
  pendingInputSequence: number;
  pendingInputReservations: Map<string, string>;
  permissionFullAccessPending?: boolean;
  pendingInputDrains?: number;
  lastPermissionGrantId?: string;
  queueAutoDrain: boolean;
  queueExternalDrainActive: boolean;
  shuttingDown: boolean;
  /** Aborted when the runtime begins shutting down; background model calls (title generation) end with it. */
  shutdownSignal: AbortSignal;
  backgroundTaskNotificationsSealed: boolean;
  backgroundTaskNotificationSealReason?: BackgroundTaskNotificationSealReason;
  pendingModelChangeTimeline?: PendingModelChangeTimeline;
  sessionStartHookRan: boolean;
  sessionEndHookRan: boolean;
  /** PostModelSwitch hook context waiting for the next model request (specs/hooks.md). */
  pendingModelSwitchHookContexts?: string[];
  /** The last main-turn model request's input size and time (specs/prompt-cache-idle.md). */
  lastMainRequestUsage?: import("./runtime-method-types.js").MainRequestUsageFact;
  /** The task's latest measured prefill speed from server timings (specs/prompt-cache-idle.md). */
  lastPrefillTokensPerSecond?: number;
  /** Send now (Join): aborted to move this turn's running work to the background (specs/queued-prompts.md). */
  sendNowJoinController?: AbortController;
  /** The model the context was built with before a switch (specs/model-context-compaction.md). */
  pendingContextFitFrom?: import("@orvlet/contracts").ModelSelection;
  sessionTitleGenerationAttempted: boolean;
  agentTelemetry: RuntimeTelemetryFacade;
}
