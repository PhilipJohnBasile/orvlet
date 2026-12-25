/* eslint-disable max-lines -- The runtime class constructs every owned port and lifecycle hook in one place; row 3096 only adds its binding fields. */
import { requestExternalAppApproval, type ExternalAppAction } from "./methods/external-mcp-app-approval.js";
import { cancelTurnBriefs } from "./turn-briefs/generation.js";
import { disposeShellCheckpoint } from "./methods/turn-shell-checkpoint.js";
import { deferredToolRegistryFor, ensureDeferredToolCallsLoaded } from "./deferred-tools.js";
import { reconcileRuntimeMcpConfig } from "./methods/mcp.js";
import * as mcpControlFunctions from "./mcp-control.js";
import { DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY, resolveExecutionState } from "@orvlet/shared";
import type {
  AutomationPort,
  FormatterPort,
  LspToolPort,
} from "@orvlet/contracts";
import { createChannelRelayPermissionBroker } from "../mcp/channels.js";
import {
  createDenyPermissionBroker,
  createRootTraceContext,
  createToolRegistry,
  defaultPermissionConfig,
  EventReducer,
  MessageHistoryImpl,
  PermissionService,
  ToolScheduler,
  traceContextToLogContext,
  type Logger,
  type MessageId,
  type ModelSelection,
  type ModelToolContract,
  type PermissionBrokerPort,
  type SessionEventSink,
  type SessionEventStorePort,
  type SessionId,
  type SessionStorePort,
  type ContextSourcePort,
  type ExecutionPort,
  type FileSystemPort,
  type ImageProcessorPort,
  type PdfDocumentPort,
  type VideoProcessorPort,
  type McpConnectionSnapshot,
  type SkillLoadOutcome,
  type SkillPort,
  type McpPort,
  type DynamicWorkflowRunPort,
  type ModelCatalogPort,
  type SubagentPort,
  type ToolArtifactStorePort,
  type TraceContext,
  type MessageHistory,
  type ReadFileStateMap,
  type ToolExecutor,
  type ToolRegistry,
  type ContextBuilder,
  type ContextBuildResult,
  type ContextSourceSnapshot,
  type HookRunner,
  type TurnId,
} from "./deps.js";
import { installAgentRuntimeMethods } from "./methods/index.js";
import {
  attachExternalAgentCommandProjection,
  detachExternalAgentCommandProjection,
  externalAgentCommandsOf,
} from "./methods/external-agent-commands.js";
import { createRuntimeCommandQueue, type RuntimeCommandQueue } from "./command-queue.js";
import { initializeRuntimeTooling } from "./helpers/runtime-tools.js";
import type {
  ActiveForegroundExecutionState,
  ActiveTurnStartReservation,
  ActiveTurnSteeringState,
  AgentRuntimeConfig,
  AgentRuntimeDeps,
  ForegroundPromotionLeaseState,
  PendingModelChangeTimeline,
  MainTurnCacheHitAggregate,
  RuntimeTurnFileChangeMap,
} from "./types.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { InMemoryRuntimeTaskRegistry, type RuntimeTaskRegistry } from "../runtime-task/registry.js";
import type { ProjectMemoryExtractionScheduler } from "./helpers/project-memory-types.js";
import { projectPersistentAgentMemoryTools } from "../subagent/persistent-memory.js";
import { RuntimeTelemetryFacade } from "../telemetry/runtime-telemetry.js";
import type { WorkspaceHookRuntimeAdmissionPort } from "../hooks/workspace-hook-runtime-admission.js";
import { disposeNodeReplSession } from "../tool/handlers/node-repl.js";
import { cloneModelSelection } from "./model-selection.js";
import { TranscriptWriteQueue } from "./methods/transcript-write-queue.js";
import { withInheritedSkillRoots } from "./helpers/inherited-skill-port.js";
import { stopSessionMonitors } from "../tool/handlers/monitor.js";
import { createKeyedInstructionStore, type KeyedInstructionStore } from "../plugin-reference/keyed-instructions.js";
import {
  EvidenceConditionLedger,
  resolveEvidenceConditionedExecutionConfig,
  type GreenPatchCheckpoint,
} from "./evidence-conditioned-execution.js";
import type { AgentRuntimeTaskMethods } from "./agent-runtime-task-methods.js";
import type { AgentRuntimeSessionMethods } from "./agent-runtime-session-methods.js";
import type { AgentRuntimeWorkspaceMethods } from "./agent-runtime-workspace-methods.js";

// oxlint-disable typescript-eslint/no-unsafe-declaration-merging
export class AgentRuntime {
  private sessionId: SessionId;
  private turnNumber: number;
  private config: AgentRuntimeConfig;
  private appVersion: string;
  private permissionService: PermissionService;
  private permissionBroker: PermissionBrokerPort;
  private readonly externalAppApprovals: PermissionBrokerPort;
  private toolScheduler: ToolScheduler;
  private eventReducer: EventReducer;
  private eventStore: SessionEventStorePort;
  private rootTraceContext: TraceContext;
  private logger?: Logger;
  private eventSinks = new Set<SessionEventSink>();
  private now: () => Date;
  private isRemoteWorkspace: () => boolean;
  private registry: ToolRegistry;
  private executor: ToolExecutor;
  private hookRunner?: HookRunner;
  private workspaceHookAdmission?: WorkspaceHookRuntimeAdmissionPort;
  private modelFactory: AgentRuntimeDeps["modelFactory"];
  private modelIoDir?: string;
  private providerRuntimeHeadersPort?: AgentRuntimeDeps["providerRuntimeHeadersPort"];
  private browserControlPort?: AgentRuntimeDeps["browserControlPort"];
  /** Model request access port; calls the following text for each model request. */
  private modelRequestAdmission?: AgentRuntimeDeps["modelRequestAdmission"];
  private inheritedExecutionState?: AgentRuntimeDeps["inheritedExecutionState"];
  private sessionModelSelection: ModelSelection | undefined;
  private messageHistory: MessageHistory;
  private readFileState: ReadFileStateMap;
  private evidenceLedger?: EvidenceConditionLedger;
  private cachedTools: ModelToolContract[] | null = null;
  private lastProviderStreamActivityAt: number | undefined = undefined;
  private contextBuilder: ContextBuilder | null = null;
  private contextInitialized = false;
  private contextSourceSnapshot?: ContextSourceSnapshot;
  private latestContextBuildResult?: ContextBuildResult;
  private memoryRoot?: string;
  private memoryIndexContent?: string;
  private memoryPinnedContent?: string;
  private autoCompactAskNoticeTurnId?: string;
  private promptSessionStartedAt?: string;
  private contextRewindState?: import("./methods/context-rewind.js").ContextRewindState;
  private memoryExtractionScheduler?: ProjectMemoryExtractionScheduler;
  private idleMemoryConsolidation?: import("../memory/idle-consolidation.js").IdleConsolidationScheduler;
  private memoryValueIndexFactory?: import("../memory/value-index-port.js").MemoryValueIndexFactory;
  private contextSourcePort?: ContextSourcePort;
  private skillPort?: SkillPort;
  private mcpPort?: McpPort;
  private mcpStartupPromise?: Promise<McpConnectionSnapshot>;
  private mcpFullStartupPromise?: Promise<McpConnectionSnapshot>;
  private residencyBlockingWorkCount = 0;
  private mcpInitialized = false;
  private mcpToolsRegistered = false;
  private subagentPort?: SubagentPort;
  private dynamicWorkflowRunPort?: DynamicWorkflowRunPort;
  private modelCatalogPort?: ModelCatalogPort;
  private runtimeTaskRegistry: RuntimeTaskRegistry;
  private branchGeneration = 0;
  /** Observes this existing runtime's branch and foreground admission state; owns no new work. */
  getRepairBoundary(): { branchGeneration: number; busy: boolean } {
    return { branchGeneration: this.branchGeneration, busy: this.hasActiveOrQueuedTurnWork() };
  }
  private artifactStore?: ToolArtifactStorePort;
  private executionPort?: ExecutionPort;
  private fileSystemPort?: FileSystemPort;
  private imageProcessorPort?: ImageProcessorPort;
  private pdfDocumentPort?: PdfDocumentPort;
  private videoProcessorPort?: VideoProcessorPort;
  private lspPort?: LspToolPort;
  private formatterPort?: FormatterPort;
  private turnWorktreeTreePort?: import("./types.js").TurnWorktreeTreePort;
  private currentTurnStartTree?: Promise<import("./types.js").TurnWorktreeTreeCapture | undefined>;
  /** Learned shortcut replay (specs/learned-shortcut-replay.md): the Host's pre-model admission. */
  private learnedShortcutPort?: import("@orvlet/shared/learned-shortcuts").LearnedShortcutMatchPort;
  private structuralSearchPort?: import("@orvlet/contracts").StructuralSearchPort;
  private knowledgeSearchPort?: import("@orvlet/contracts").KnowledgeSearchPort;
  private extensionPort?: import("../extensions/types.js").RuntimeExtensionPort;
  private pluginInstructions: KeyedInstructionStore = createKeyedInstructionStore();
  private extensionContext?: string;
  private skillLoadOutcome?: SkillLoadOutcome;
  private skillLoadingPlan?: import("@orvlet/shared/skill-loading").SkillLoadingPlan;
  private skillInlineText?: string;
  private workingDirectory: string;
  private workspaceRoot: string;
  private sessionStore?: SessionStorePort;
  private transcriptWrites?: TranscriptWriteQueue;
  private automationPort?: AutomationPort;
  private externalAgent?: import("@orvlet/contracts").ExternalAgentPort;
  externalAgentHandoffPrivacy?: () => import("@orvlet/shared/privacy-filter").PrivacyFilterDetectorOptions | undefined;
  /** The hand-over budget in characters (setting `contextHandoffMaxChars`); clamped by the selection. */
  aiHandoffMaxChars?: () => number | undefined;
  /** Row 3096: every installed binding has a fresh generation; stale callbacks compare against it. */
  externalAgentBindingGeneration = 0;
  externalAgentCommandsSnapshot: import("@orvlet/contracts").ExternalAgentCommandInfo[] = [];
  externalAgentCommandsUnsubscribe?: () => void;
  externalAgentCommandsPublish: Promise<void> = Promise.resolve();
  private alwaysInstructionsPort?: import("./types.js").AlwaysInstructionsPort;
  private sessionPersisted = false;
  private needsPlanModeExitReminder = false;
  private taskDisabledMcpServers: ReadonlySet<string> = new Set();
  private taskContextLimit: number | undefined = undefined;
  private latestConversationMessageId?: MessageId;
  private latestAssistantMessageId?: MessageId;
  private latestAssistantTurnId?: TurnId;
  private mainTurnCacheHitAggregate: MainTurnCacheHitAggregate = {
    requestCount: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
  };
  private currentTurnFileChanges: RuntimeTurnFileChangeMap = new Map();
  private lastAssistantCompletedAtMs?: number;
  private lastEmittedLocalDate?: string;
  private autoCompactConsecutiveFailures = 0;
  lastAutoCompactPostTokens?: number;
  private runtimeCommandQueue: RuntimeCommandQueue;
  private runtimeCommandDrainActive = false;
  private activeForegroundExecution?: ActiveForegroundExecutionState;
  /** Core change token for sendQueuedNow; lives only in the current process and is consumed when the matching runtime command exits. */
  private foregroundPromotionLease?: ForegroundPromotionLeaseState;
  private activeTurn?: ActiveTurnSteeringState;
  private activeTurnStartReservation?: ActiveTurnStartReservation;
  private turnFileWatcher?: import("./helpers/turn-file-watcher.js").TurnFileWatcher;
  private hookWatchers?: import("./helpers/runtime-hook-watchers.js").RuntimeHookWatchers;
  private mcpChannelUnsubscribe?: () => void;
  private pendingInputSequence = 0;
  /** sendQueuedNow reservation; lives only in the current CLI process and guards against drain/multiple repeated upgrades. */
  private pendingInputReservations = new Map<string, string>();
  // With v4 setAutoDrain: false, line input is not consumed automatically
  // (turn-stop is not run; no roundtrip during drain), retained for explicit consumption.
  private queueAutoDrain = true;
  // After the team CLI restarts, this window is disabled per the project FIFO; core only looks at the present.
  // activeTurn.pendingInputs must be drained within drain; otherwise new incoming messages will overtake the old pending inputs remaining in the project.
  private queueExternalDrainActive = false;
  private shuttingDown = false;
  private readonly shutdownController = new AbortController();
  private readonly shutdownSignal = this.shutdownController.signal;
  private backgroundTaskNotificationsSealed = false;
  private backgroundTaskNotificationSealReason?: "subagent_terminal" | "subagent_cancelled";
  private pendingModelChangeTimeline?: PendingModelChangeTimeline;
  private sessionStartHookRan = false;
  private sessionEndHookRan = false;
  private pendingModelSwitchHookContexts: string[] = [];
  private pendingContextFitFrom?: ModelSelection;
  private sendNowJoinController?: AbortController;
  private lastMainRequestUsage?: import("./methods/prompt-cache-facts.js").MainRequestUsageFact;
  private lastPrefillTokensPerSecond?: number;
  private sessionTitleGenerationAttempted = false;
  private agentTelemetry: RuntimeTelemetryFacade;

  constructor(sessionId: SessionId, config: AgentRuntimeConfig, deps: AgentRuntimeDeps) {
    const runtime = this as unknown as AgentRuntimeInternal;
    this.sessionId = sessionId;
    this.turnNumber = 0;
    // 3.12.2: compatible with the legacy Host/Internal call entry points; in this version Runtime, Diary and child Agent only use preflight.
    this.config = projectPersistentAgentMemoryTools({
      ...config,
      modelContextBudgetStrategy: DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY,
    });
    Object.assign(this.config, resolveExecutionState(config));
    this.agentTelemetry = new RuntimeTelemetryFacade({
      agentName: config.agentName,
      causation: deps.agentTelemetryCausation,
      causationMode: deps.agentTelemetryCausationMode,
      parentSessionId: config.parentSessionId,
      port: deps.agentTelemetry,
      sessionId,
      taskType: config.taskType,
    });
    this.permissionService =
      deps.permissionService ?? new PermissionService(defaultPermissionConfig);
    this.permissionBroker = deps.permissionBroker ?? createDenyPermissionBroker();
    this.externalAppApprovals = this.permissionBroker;
    // A channel server may answer ordinary tool approvals (specs/mcp-channels.md); a task without
    // such a server keeps its broker unchanged.
    if (config.taskType !== "subagent_child") {
      this.permissionBroker = createChannelRelayPermissionBroker(this.permissionBroker, deps.mcpPort, config.mcp?.servers);
    }
    this.toolScheduler =
      deps.toolScheduler ??
      new ToolScheduler({
        maxConcurrency: this.config.toolConcurrency?.maxConcurrency,
      });
    this.eventReducer = new EventReducer();
    this.eventStore = deps.eventStore;
    this.sessionStore = deps.sessionStore;
    this.transcriptWrites = deps.sessionStore ? new TranscriptWriteQueue() : undefined;
    this.automationPort = deps.automationPort;
    this.externalAgent = deps.externalAgent;
    this.externalAgentHandoffPrivacy = deps.externalAgentHandoffPrivacy;
    this.aiHandoffMaxChars = deps.aiHandoffMaxChars;
    this.alwaysInstructionsPort = deps.alwaysInstructionsPort;
    this.rootTraceContext = deps.traceContext ?? createRootTraceContext({ sessionId });
    this.appVersion = deps.appVersion ?? "0.0.0";
    this.logger = deps.logger?.child({
      ...traceContextToLogContext(this.rootTraceContext),
      module: "core.runtime",
    });
    if (deps.eventSink) {
      this.eventSinks.add(deps.eventSink);
    }
    this.now = deps.now ?? (() => new Date());
    this.isRemoteWorkspace = deps.isRemoteWorkspace ?? (() => false);
    this.modelFactory = deps.modelFactory;
    this.modelIoDir = deps.modelIoDir;
    this.providerRuntimeHeadersPort = deps.providerRuntimeHeadersPort;
    this.browserControlPort = deps.browserControlPort;
    this.modelRequestAdmission = deps.modelRequestAdmission;
    this.inheritedExecutionState = deps.inheritedExecutionState;
    // A missing selection in an old session must not block history recovery; do not create default models here.
    this.sessionModelSelection =
      config.modelSelection && cloneModelSelection(config.modelSelection);
    this.messageHistory = new MessageHistoryImpl();
    this.readFileState = new Map();
    this.runtimeCommandQueue = createRuntimeCommandQueue();
    this.workingDirectory = config.workingDirectory ?? ".";
    this.contextSourcePort = deps.contextSourcePort;
    // Subagent runtimes never receive inherited config (specs/config-inheritance.md).
    this.skillPort = config.subagentContext
      ? deps.skillPort
      : withInheritedSkillRoots(deps.skillPort, config.inheritedContext);
    this.mcpPort = deps.mcpPort;
    this.runtimeTaskRegistry = deps.runtimeTaskRegistry ?? new InMemoryRuntimeTaskRegistry();
    this.runtimeTaskRegistry.setActiveBranchGeneration?.(this.branchGeneration);
    this.artifactStore = deps.artifactStore;
    this.executionPort = deps.executionPort;
    this.fileSystemPort = deps.fileSystemPort;
    this.memoryValueIndexFactory = deps.memoryValueIndexFactory;
    this.imageProcessorPort = deps.imageProcessorPort;
    this.pdfDocumentPort = deps.pdfDocumentPort;
    this.videoProcessorPort = deps.videoProcessorPort;
    this.lspPort = deps.lspPort;
    this.formatterPort = deps.formatterPort;
    this.turnWorktreeTreePort = deps.turnWorktreeTreePort;
    this.structuralSearchPort = deps.structuralSearchPort;
    this.knowledgeSearchPort = deps.knowledgeSearchPort;
    this.extensionPort = deps.extensionPort;
    // Plugin extensions change the task's keyed instructions through this sink
    // (specs/plugin-keyed-instructions.md); the turn loop appends the change at the next step.
    this.extensionPort?.setInstructionSink?.({
      set: (pluginId, key, text) => this.pluginInstructions.set(pluginId, key, text),
      remove: (pluginId, key) => this.pluginInstructions.remove(pluginId, key),
    });
    this.subagentPort = deps.subagentPort ?? runtime.createDefaultSubagentPort(deps);
    this.dynamicWorkflowRunPort = deps.dynamicWorkflowRunPort;
    // GUI "Configure the directory for the analysis sub-agent model (same port as the tool below).
    this.modelCatalogPort = deps.modelCatalogPort;
    this.registry = deps.toolRegistry ?? createToolRegistry();
    this.workspaceRoot = this.workingDirectory;
    const ecloop = resolveEvidenceConditionedExecutionConfig(this.config.evidenceConditionedExecution);
    if (ecloop.enabled) {
      const fsPort = this.fileSystemPort;
      const defaultFsExists = fsPort
        ? async (absolutePath: string) => {
            try {
              await fsPort.stat({ path: absolutePath, trace: this.rootTraceContext });
              return true;
            } catch {
              return false;
            }
          }
        : undefined;
      this.evidenceLedger = new EvidenceConditionLedger({
        workspaceRoot: this.workspaceRoot,
        maxCheckpointBytes: ecloop.maxCheckpointBytes,
        now: ecloop.now ?? (() => this.now().getTime()),
        ...(ecloop.captureDiff ? { captureDiff: ecloop.captureDiff } : {}),
        ...(ecloop.fileExists ? { fileExists: ecloop.fileExists } : defaultFsExists ? { fileExists: defaultFsExists } : {}),
      });
    }
    const tooling = initializeRuntimeTooling(runtime, deps, sessionId);
    this.hookRunner = tooling.hookRunner;
    this.workspaceHookAdmission = deps.workspaceHookAdmission;
    this.executor = tooling.executor;
    this.learnedShortcutPort = deps.learnedShortcutPort;

    this.contextBuilder = deps.contextBuilder ?? null;
    if (this.contextBuilder) {
      runtime.initializeMessageHistoryFromContext(this.contextBuilder, this.rootTraceContext);
      this.contextInitialized = true;
    }
    runtime.startMcpStartup(this.rootTraceContext);
    // A task created with a binding (or resumed with one) starts at generation 1; the composer
    // receives the current list at the next binding publish or live announcement (row 3096).
    if (deps.externalAgent) {
      this.externalAgentBindingGeneration = 1;
      this.externalAgentCommandsSnapshot = externalAgentCommandsOf(deps.externalAgent);
      attachExternalAgentCommandProjection(runtime, deps.externalAgent, 1);
    }
  }

  async closeBrowserSession(): Promise<void> {
    this.beginShutdown();
    disposeNodeReplSession(this.sessionId);
    try {
      await this.browserControlPort?.closeSession?.({
        sessionId: this.sessionId,
        traceContext: this.rootTraceContext,
      });
    } catch (error) {
      // A browser-backend cleanup failure must not block execution/MCP/session store shutdown.
      this.logger?.warn("Browser session cleanup failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "browser.session_cleanup.failed",
      });
    }
  }

  /** Adopt only the desktop app's policy-filtered server snapshot. */
  reconcileDesktopMcpServers(servers: Record<string, import("@orvlet/contracts").McpServerConfig>, enabled: boolean) {
    return reconcileRuntimeMcpConfig(this as unknown as AgentRuntimeInternal, servers, { enabled, nonBlocking: true });
  }

  /**
   * Runtime MCP server control for SDK hosts (specs/sdk-host-control.md, row 1810): add, remove,
   * reconnect, enable or disable servers, set a timeout or a tool policy, read each server's state,
   * and call a tool or read a resource directly. Every change reaches the next turn.
   */
  mcpControl() {
    const runtime = this as unknown as AgentRuntimeInternal;
    return {
      status: () => mcpControlFunctions.mcpControlStatus(runtime),
      addServer: (name: string, config: import("@orvlet/contracts").McpServerConfig) => mcpControlFunctions.mcpControlAddServer(runtime, name, config),
      removeServer: (name: string) => mcpControlFunctions.mcpControlRemoveServer(runtime, name),
      reconnectServer: (name: string) => mcpControlFunctions.mcpControlReconnectServer(runtime, name),
      setEnabled: async (name: string, enabled: boolean) => {
        await runtime.setTaskMcpServerEnabled({ server: name, enabled });
        return (await mcpControlFunctions.mcpControlStatus(runtime)).find((server) => server.name === name);
      },
      setTimeout: (name: string, timeoutMs: number) => mcpControlFunctions.mcpControlSetTimeout(runtime, name, timeoutMs),
      setToolPolicy: (server: string, tool: string, policy: mcpControlFunctions.McpToolPolicy) =>
        mcpControlFunctions.mcpControlSetToolPolicy(runtime, server, tool, policy),
      resolveTool: (server: string, tool: string) => mcpControlFunctions.mcpControlResolveTool(runtime, server, tool),
      callTool: (server: string, tool: string, args: Record<string, unknown>) =>
        mcpControlFunctions.mcpControlCallTool(runtime, server, tool, args),
      readResource: (server: string, uri: string) => mcpControlFunctions.mcpControlReadResource(runtime, server, uri),
    };
  }

  /** Reads the stored deferred tool calls (once); call it before listing or deciding after a resume. */
  loadDeferredToolCalls(): Promise<void> {
    return ensureDeferredToolCallsLoaded(this as unknown as AgentRuntimeInternal);
  }

  /** Deferred tool calls of this task: pending and decided (specs/sdk-host-control.md, row 1828). */
  listDeferredToolCalls(): import("../permission/deferred-tool-calls.js").DeferredToolCall[] {
    return deferredToolRegistryFor(this as unknown as AgentRuntimeInternal).list();
  }

  /** A person's decision for a pending deferred call; it applies once when the call is repeated. */
  decideDeferredToolCall(
    toolCallId: string,
    decision: import("../permission/deferred-tool-calls.js").DeferredToolDecision,
  ): import("../permission/deferred-tool-calls.js").DeferredToolCall {
    return deferredToolRegistryFor(this as unknown as AgentRuntimeInternal).decide(toolCallId, decision);
  }

  /** What the resumed run tells the model about the decisions made since the run stopped. */
  deferredDecisionsNote(): string | undefined {
    return deferredToolRegistryFor(this as unknown as AgentRuntimeInternal).decisionsNote();
  }

  /** The names of the tools registered for this task (SDK introspection, specs/sdk-host-control.md). */
  listToolNames(): string[] {
    return this.registry.list();
  }

  approveExternalAppAction(action: ExternalAppAction): Promise<boolean> {
    return requestExternalAppApproval(this as unknown as AgentRuntimeInternal, this.externalAppApprovals, action);
  }

  /** The external agent carrying out this task, if any (specs/external-agents.md). */
  getExternalAgent(): import("@orvlet/contracts").ExternalAgentPort | undefined {
    return this.externalAgent;
  }

  /** Latest First-Test-Green / passing-test patch checkpoint when ECLoop is enabled (specs/evidence-conditioned-execution.md). */
  getLastGreenPatchCheckpoint(): GreenPatchCheckpoint | undefined {
    return this.evidenceLedger?.getLastGreenPatchCheckpoint();
  }

  /** First passing-test patch checkpoint captured after a workspace mutation when ECLoop is enabled. */
  getFirstGreenPatchCheckpoint(): GreenPatchCheckpoint | undefined {
    return this.evidenceLedger?.getFirstGreenPatchCheckpoint();
  }

  /** Task-scoped ECLoop evidence ledger when opt-in evidence-conditioned execution is enabled. */
  getEvidenceLedger(): EvidenceConditionLedger | undefined {
    return this.evidenceLedger;
  }

  beginShutdown(): void {
    // ExecutionPort.close() will cancel accepted background Bash; if permitted
    // The teardown terminal event re-awakens the model and races with the later session store close.
    this.shuttingDown = true;
    disposeShellCheckpoint(this as unknown as AgentRuntimeInternal);
    detachExternalAgentCommandProjection(this as unknown as AgentRuntimeInternal);
    // Extensions must not reach a closed task's keyed instruction store any more.
    this.extensionPort?.setInstructionSink?.(undefined);
    // Background model calls (title generation) stop retrying once the session is closing.
    this.shutdownController.abort(new DOMException("The agent runtime is shutting down.", "AbortError"));
    cancelTurnBriefs(this as unknown as AgentRuntimeInternal);
    // Monitors only read output files; stop them with the session (specs/monitor-tool.md).
    stopSessionMonitors(String(this.sessionId));
    this.turnFileWatcher?.stop();
    this.turnFileWatcher = undefined;
    this.hookWatchers?.stop();
    this.hookWatchers = undefined;
    this.mcpChannelUnsubscribe?.();
    this.mcpChannelUnsubscribe = undefined;
    // Closing an individual session leaves the process alive.
    // It must be terminated first runtime of Extraction, You can’t give up waiting only after overtime.
    this.memoryExtractionScheduler?.shutdown();
    this.idleMemoryConsolidation?.cancel();
    this.transcriptWrites?.stop();
  }
}


export interface AgentRuntime extends AgentRuntimeTaskMethods, AgentRuntimeSessionMethods, AgentRuntimeWorkspaceMethods {}

installAgentRuntimeMethods(AgentRuntime);
