import type {
  AgentExecutionTelemetryPort,
  AgentTelemetryActorKind,
  BackgroundResultOriginMeta,
  CollaborationMode,
  CoordinatorResponsePort,
  DynamicWorkflowRunPort,
  DynamicWorkflowSnippetPort,
  ModelCatalogPort,
  SessionSearchPort,
  ReviewCommentResolvePort,
  SuggestedTaskPort,
  EmbeddedSearchBackend,
  ExecutionPort,
  BrowserControlPort,
  ComputerUsePort,
  ExecutionShellSelection,
  AutomationPort,
  FileSystemPort,
  HttpClientPort,
  ImageProcessorPort,
  PdfDocumentPort,
  Logger,
  Model,
  PermissionBrokerPort,
  SessionEvent,
  SessionId,
  SessionModePort,
  SessionStorePort,
  SkillPort,
  SubagentRunOptions,
  SubagentPort,
  ToolArtifactStorePort,
  TraceContext,
  TurnId,
  WorkflowPort,
  WorkflowEscalatePort,
  WorkflowSubmitPort,
} from "@orvlet/contracts";
import type { HookRunner } from "../../hooks/index.js";
import type { PermissionService } from "../../permission/service.js";
import type { RuntimeTaskRegistry } from "../../runtime-task/registry.js";
import type { ToolRegistry } from "../registry.js";
import type { ToolSchedule } from "../scheduler.js";
import type {
  ExecutableToolCall,
  ReadFileStateMap,
  ToolBatchEvent,
  BackgroundTaskControlPort,
  ToolExecutionResult,
  ToolRuntimeScope,
} from "../types.js";

export interface BackgroundTaskNotificationCommand {
  originMeta?: BackgroundResultOriginMeta;
  taskId?: string;
  text: string;
  toolName?: string;
  traceContext: TraceContext;
}

export type EnqueueBackgroundTaskNotification = (
  notification: BackgroundTaskNotificationCommand,
) => undefined;

export interface BackgroundTaskNotificationPolicyInput {
  runtimeScope: ToolRuntimeScope;
  status: string;
  taskId: string;
  toolName: string;
  traceContext: TraceContext;
}

export type ShouldEnqueueBackgroundTaskNotification = (
  input: BackgroundTaskNotificationPolicyInput,
) => boolean;

/** Same-model review of a model's tool call before it runs (specs/model-routing-and-review-loops.md). */
export interface ToolCallReviewPort {
  /** Whether a call of a tool with this read-only status is reviewed (the setting is read per call). */
  shouldReview(tool: { readonly readOnly: boolean }): boolean;
  review(input: {
    toolName: string;
    input: unknown;
    model: import("@orvlet/contracts").Model;
    signal?: AbortSignal;
    traceContext: import("@orvlet/contracts").TraceContext;
  }): Promise<
    | { decision: "allow" }
    | { decision: "block"; reason: string }
    /** The review could not see the input as written: the call asks the user (never auto-runs). */
    | { decision: "ask"; reason: string }
    | { decision: "unavailable"; reason: string }
  >;
}

export interface ToolExecutorOptions {
  agentTelemetry?: AgentExecutionTelemetryPort;
  agentTelemetryActorKind?: AgentTelemetryActorKind;
  registry: ToolRegistry;
  permissionService: PermissionService;
  permissionBroker?: PermissionBrokerPort;
  emitEvent: (event: SessionEvent) => Promise<void>;
  enqueueBackgroundTaskNotification?: EnqueueBackgroundTaskNotification;
  shouldEnqueueBackgroundTaskNotification?: ShouldEnqueueBackgroundTaskNotification;
  sessionId: SessionId;
  turnId?: TurnId;
  defaultTimeoutMs?: number;
  permissionTimeoutMs?: number;
  /** The session was started from a paired phone: Computer Use app approvals expire (row 1936). */
  startedFromDispatch?: boolean;
  logger?: Logger;
  backgroundTaskControlPort?: BackgroundTaskControlPort;
  executionPort?: ExecutionPort;
  browserControlPort?: BrowserControlPort;
  /** Computer Use host port; present only when Computer Use is enabled for the session. */
  computerUsePort?: ComputerUsePort;
  /** Phone control host port (row 1706): the PhoneControl tool and phone-local read checks. */
  phoneControlPort?: import("@orvlet/contracts").PhoneControlPort;
  browserDocumentationRoot?: string;
  fileSystemPort?: FileSystemPort;
  httpClientPort?: HttpClientPort;
  imageProcessorPort?: ImageProcessorPort;
  pdfDocumentPort?: PdfDocumentPort;
  videoAnalysisAvailable?: boolean;
  model?: Model;
  embeddedSearchBackend?: EmbeddedSearchBackend;
  nativeSearchEnhancementsEnabled?: boolean;
  skillPort?: SkillPort;
  subagentPort?: SubagentPort;
  /** The task's runaway caps (specs/subagent-delegation-controls.md). */
  taskCaps?: import("../../subagent/delegation.js").TaskCapsPort;
  /** What a loaded skill asks of the run (row 1834). */
  toolSequencePort?: import("../sequence-port.js").ToolSequencePort;
  skillRunPort?: import("../../tool/skill-run-port.js").SkillRunPort;
  coordinatorResponsePort?: CoordinatorResponsePort;
  workflowSubmitPort?: WorkflowSubmitPort;
  turnOutputSubmitPort?: import("@orvlet/contracts").TurnOutputSubmitPort;
  /** Actor escalation port; must be registered for the session escalate. */
  workflowEscalatePort?: WorkflowEscalatePort;
  artifactStore?: ToolArtifactStorePort;
  /** Saved large outputs by content hash, for ReadToolOutput (specs/local-model-agent-aids.md). */
  toolOutputIndex?: import("../tool-output-retrieval.js").ToolOutputIndex;
  automationPort?: AutomationPort;
  sessionSearchPort?: SessionSearchPort;
  reviewCommentResolvePort?: ReviewCommentResolvePort;
  /** UserTerminalRead host port (specs/interactive-terminals.md); absent where no Host answers it. */
  userTerminalPort?: import("@orvlet/contracts").UserTerminalPort;
  knowledgeSearchPort?: import("@orvlet/contracts").KnowledgeSearchPort;
  githubReferencePort?: import("@orvlet/contracts").GitHubReferencePort;
  googleWorkspacePort?: import("@orvlet/contracts").GoogleWorkspacePort;
  /** CodeMap host port (specs/code-map.md); absent where no Host answers it. */
  codeMapPort?: import("@orvlet/contracts").CodeMapPort;
  /** EngineBuild host port (specs/agent-built-inference-engines.md); absent where no Host answers it. */
  engineBuildPort?: import("@orvlet/contracts").EngineBuildPort;
  motionPort?: import("@orvlet/contracts").MotionPort;
  /** GenerateImage host port (specs/orvlet-engine-images.md); absent where no Host answers it. */
  imageGenerationPort?: import("@orvlet/contracts").ImageGenerationPort;
  /** GenerateMedia host port (specs/media-creation-jobs.md); absent where no Host answers it. */
  mediaGenerationPort?: import("@orvlet/contracts").MediaGenerationPort;
  askAdvisorPort?: import("@orvlet/contracts").AskAdvisorPort;
  /** Local vision route for computer_use_ground_target (specs/computer-use-local-grounding-v153-row-1413.md). */
  computerUseGroundingModelPort?: import("@orvlet/contracts").ComputerUseGroundingModelPort;
  /** Local vision transcription for scam_review screenshots (specs/scam-review.md, parity row 1523). */
  scamReviewVisionPort?: import("@orvlet/contracts").ScamReviewVisionPort;
  teamElectionProbePort?: import("@orvlet/contracts").TeamElectionProbePort;
  /** Tool-call review before permission checks (specs/model-routing-and-review-loops.md); main tasks only. */
  toolCallReviewPort?: ToolCallReviewPort;
  /** ContextCheckpoint/ContextRewind (specs/context-rewind-tools.md); main tasks only. */
  contextRewindPort?: import("@orvlet/contracts").ContextRewindPort;
  /** Tokens the conversation uses now, so WebFetch can fit a page into the remaining window (specs/webfetch-context-fit.md). */
  contextUsagePort?: { usedTokens(): number };
  agentDataPort?: import("@orvlet/contracts").AgentDataPort;
  webSearchBackendPort?: import("@orvlet/contracts").WebSearchBackendPort;
  webSearchPreference?: import("@orvlet/shared").WebSearchRuntimePreference;
  suggestedTaskPort?: SuggestedTaskPort;
  appControlPort?: import("@orvlet/contracts").AppControlPort;
  modelCouncilPort?: import("@orvlet/contracts").ModelCouncilPort;
  htmlPreviewPort?: import("@orvlet/contracts").HtmlPreviewPort;
  sessionStore?: SessionStorePort;
  sessionModePort?: SessionModePort;
  workflowPort?: WorkflowPort;
  /** Workflow run ports; the lifecycle provider checked for the tool named CreateWorkflow. */
  dynamicWorkflowRunPort?: DynamicWorkflowRunPort;
  dynamicWorkflowSnippetPort?: DynamicWorkflowSnippetPort;
  /** Model directory port; when ListModels is absent, no capability is reported, and CreateWorkflow's subagent_model is rejected. */
  modelCatalogPort?: ModelCatalogPort;
  runtimeTaskRegistry?: RuntimeTaskRegistry;
  /** Session classify backend for `models.classify()` in RunCode programs (row 3401); absent fails closed. */
  modelsClassifyBackend?: import("../context-support-types.js").ModelsClassifyPort;
  readFileState?: ReadFileStateMap;
  subagentBackgroundBashMaxMs?: number;
  bashShellSelection?: ExecutionShellSelection;
  getBashShellSelection?: () => ExecutionShellSelection | undefined;
  workingDirectory?: string;
  workspaceRoot?: string;
  workspaceIdentity?: string;
  /** Workspace identity that keys the team board; subagents inherit their task's (specs/agent-teams.md). */
  teamWorkspaceIdentity?: string;
  remoteSessionId?: string;
  clientMode?: "desktop-continuous" | "web-remote-replayable";
  deliveryKind?: "desktop-continuous" | "web-remote-replayable";
  runtimeScope?: ToolRuntimeScope;
  /** A subagent of a person's attended interactive turn keeps that turn's Full access (row #3453). */
  attendedSubagent?: boolean;
  /** Mark web tool results as untrusted data for the model (workflow actors). */
  markUntrustedWebContent?: boolean;
  /** Prompt-injection warnings (specs/prompt-injection-warnings.md); absent means "warn". */
  promptInjectionOnDetection?: import("@orvlet/shared/prompt-injection").PromptInjectionOnDetection;
  /** Git rules for agent commands (specs/git-agent-policy.md); absent means no restriction. */
  gitAgentPolicy?: import("@orvlet/shared/git-agent-policy").GitAgentPolicy;
  getWorkingDirectory?: () => string;
  setWorkingDirectory?: (cwd: string) => Promise<void> | void;
  getWorkspaceRoot?: () => string;
  getMemoryRoot?: () => string | undefined;
  /** Folders the outside-the-project check never asks for (specs/tool-approvals.md); defaults to the temporary and Orvlet data folders. */
  externalDirectoryExemptions?: { readWrite: readonly string[]; readOnly: readonly string[] };
  traceContext?: TraceContext;
  mode?: CollaborationMode;
  getMode?: () => CollaborationMode;
  maxConcurrency?: number;
  hookRunner?: HookRunner;
  /**
   * Shell policy review (specs/approval-reviewer.md, "Shell policy"). Resolves to undefined when the
   * policy is not active; otherwise the outcome for a shell command about to run without a prompt.
   */
  shellPolicyReview?: ShellPolicyReviewPort;
  /** The turn's Join signal (specs/queued-prompts.md, "Send now: Interrupt or Join"). */
  getBackgroundSignal?: () => AbortSignal | undefined;
  /** MCP calls moved to the background by a Join (row 1661); main tasks only. */
  mcpBackgroundCalls?: import("../mcp-background-calls.js").McpBackgroundCalls;
  /** Milliseconds after which a running MCP call moves to the background by itself (row 1794). */
  mcpAutoBackgroundMs?: number;
  /** The session's retry authority for user-denied actions (specs/denied-action-retry.md). */
  deniedActions?: import("../../permission/denied-action-retry.js").DeniedActionRetryPort;
  /** Deferred tool calls of a headless or SDK run (specs/sdk-host-control.md, row 1828); main tasks only. */
  deferredTools?: import("../../permission/deferred-tool-calls.js").DeferredToolPort;
  /** Opt-in ECLoop + Termination-Lag ledger (specs/evidence-conditioned-execution.md); absent when off. */
  evidenceLedger?: import("../../runtime/evidence-conditioned-execution.js").EvidenceConditionLedger;
}

export interface ShellPolicyReviewRequest {
  toolName: string;
  input: unknown;
  /**
   * What the policy reviews (`describeShellPolicySubject`): complete redacted text for the model, or
   * the reason the call goes to the user without a model call. Applied only while the policy is on.
   */
  subject: { kind: "review"; text: string } | { kind: "ask"; reason: string };
  workingDirectory: string;
  signal?: AbortSignal;
  traceContext: TraceContext;
}

export type ShellPolicyReviewPort = (
  request: ShellPolicyReviewRequest,
) => Promise<import("../../permission/reviewer/shell-policy.js").ShellPolicyReviewOutcome | undefined>;

export interface ToolExecutor {
  execute(toolCall: ExecutableToolCall, options?: ToolExecuteOptions): Promise<ToolExecutionResult>;
  executeBatch(
    toolCalls: ExecutableToolCall[],
    options?: ToolBatchExecuteOptions,
  ): Promise<ToolExecutionResult[]>;
  executeSchedule(
    toolCalls: ExecutableToolCall[],
    schedule: ToolSchedule,
    options?: ToolBatchExecuteOptions,
  ): AsyncGenerator<ToolBatchEvent, ToolExecutionResult[], void>;
  /**
   * Marks a background track **not launched by this round's tool call** that is included in tracking (the dwf run resume heavy arm). `toolCall` is a caller-side synthesized description (id = the original
   * toolCallId, name determined per-tool by the lifecycle division) — the tracker is read-only, it has id/name/input,
   * and there is no need to call a real running tool. The effect and the submit route come from exactly the same source: runtime-task registry registration
   * (meets the recovery threshold, BackgroundTaskStarted (backgroundWorks panel + cancellable),
   * the question/final waiter, settlement notification). Repeated poller calls to the tracker with the same taskId are deduplicated (idempotent).
   */
  trackExternalBackgroundTask(
    toolCall: ExecutableToolCall,
    output: Record<string, unknown>,
    traceContext: TraceContext,
    turnId?: TurnId,
  ): Promise<void>;
}

export interface ToolExecuteOptions {
  automationTurn?: boolean;
  /** Explicit turn origin for structural capability attenuation (row #3453). */
  turnOrigin?: import("@orvlet/shared/dec2026-audit-hardening").TurnOrigin;
  signal?: AbortSignal;
  traceContext?: TraceContext;
  subagentModelOverride?: SubagentRunOptions["modelOverride"];
  model?: Model;
  /**
   * Names of the tools offered to the model for the request that produced these calls (plus the
   * deferred tools ToolSearch could load in that step). When set, a call to any other tool is
   * refused before hooks, permissions or the handler run (specs/tool-approvals.md "Only offered
   * tools run"). Calls the runtime makes itself leave it unset.
   */
  offeredToolNames?: ReadonlySet<string>;
}

export interface ToolBatchExecuteOptions extends ToolExecuteOptions {
  maxConcurrency?: number;
}

export interface ToolExecutorDeps {
  agentTelemetry?: AgentExecutionTelemetryPort;
  agentTelemetryActorKind?: AgentTelemetryActorKind;
  registry: ToolRegistry;
  permissionService: PermissionService;
  permissionBroker: PermissionBrokerPort;
  emitEvent: (event: SessionEvent) => Promise<void>;
  enqueueBackgroundTaskNotification?: EnqueueBackgroundTaskNotification;
  shouldEnqueueBackgroundTaskNotification?: ShouldEnqueueBackgroundTaskNotification;
  sessionId: SessionId;
  turnId?: TurnId;
  defaultTimeoutMs: number;
  permissionTimeoutMs?: number;
  /** The session was started from a paired phone: Computer Use app approvals expire (row 1936). */
  startedFromDispatch?: boolean;
  logger?: Logger;
  backgroundTaskControlPort?: BackgroundTaskControlPort;
  executionPort?: ExecutionPort;
  browserControlPort?: BrowserControlPort;
  /** Computer Use host port; present only when Computer Use is enabled for the session. */
  computerUsePort?: ComputerUsePort;
  /** Phone control host port (row 1706): the PhoneControl tool and phone-local read checks. */
  phoneControlPort?: import("@orvlet/contracts").PhoneControlPort;
  browserDocumentationRoot?: string;
  fileSystemPort?: FileSystemPort;
  httpClientPort?: HttpClientPort;
  imageProcessorPort?: ImageProcessorPort;
  pdfDocumentPort?: PdfDocumentPort;
  videoAnalysisAvailable?: boolean;
  model?: Model;
  embeddedSearchBackend?: EmbeddedSearchBackend;
  nativeSearchEnhancementsEnabled?: boolean;
  skillPort?: SkillPort;
  subagentPort?: SubagentPort;
  /** The task's runaway caps (specs/subagent-delegation-controls.md). */
  taskCaps?: import("../../subagent/delegation.js").TaskCapsPort;
  /** What a loaded skill asks of the run (row 1834). */
  toolSequencePort?: import("../sequence-port.js").ToolSequencePort;
  skillRunPort?: import("../../tool/skill-run-port.js").SkillRunPort;
  coordinatorResponsePort?: CoordinatorResponsePort;
  workflowSubmitPort?: WorkflowSubmitPort;
  turnOutputSubmitPort?: import("@orvlet/contracts").TurnOutputSubmitPort;
  /** Actor escalation port; must be registered for the session escalate. */
  workflowEscalatePort?: WorkflowEscalatePort;
  artifactStore?: ToolArtifactStorePort;
  /** Saved large outputs by content hash, for ReadToolOutput (specs/local-model-agent-aids.md). */
  toolOutputIndex?: import("../tool-output-retrieval.js").ToolOutputIndex;
  automationPort?: AutomationPort;
  sessionSearchPort?: SessionSearchPort;
  reviewCommentResolvePort?: ReviewCommentResolvePort;
  /** UserTerminalRead host port (specs/interactive-terminals.md); absent where no Host answers it. */
  userTerminalPort?: import("@orvlet/contracts").UserTerminalPort;
  knowledgeSearchPort?: import("@orvlet/contracts").KnowledgeSearchPort;
  githubReferencePort?: import("@orvlet/contracts").GitHubReferencePort;
  googleWorkspacePort?: import("@orvlet/contracts").GoogleWorkspacePort;
  /** CodeMap host port (specs/code-map.md); absent where no Host answers it. */
  codeMapPort?: import("@orvlet/contracts").CodeMapPort;
  /** EngineBuild host port (specs/agent-built-inference-engines.md); absent where no Host answers it. */
  engineBuildPort?: import("@orvlet/contracts").EngineBuildPort;
  motionPort?: import("@orvlet/contracts").MotionPort;
  /** GenerateImage host port (specs/orvlet-engine-images.md); absent where no Host answers it. */
  imageGenerationPort?: import("@orvlet/contracts").ImageGenerationPort;
  /** GenerateMedia host port (specs/media-creation-jobs.md); absent where no Host answers it. */
  mediaGenerationPort?: import("@orvlet/contracts").MediaGenerationPort;
  askAdvisorPort?: import("@orvlet/contracts").AskAdvisorPort;
  /** Local vision route for computer_use_ground_target (specs/computer-use-local-grounding-v153-row-1413.md). */
  computerUseGroundingModelPort?: import("@orvlet/contracts").ComputerUseGroundingModelPort;
  /** Local vision transcription for scam_review screenshots (specs/scam-review.md, parity row 1523). */
  scamReviewVisionPort?: import("@orvlet/contracts").ScamReviewVisionPort;
  teamElectionProbePort?: import("@orvlet/contracts").TeamElectionProbePort;
  /** Tool-call review before permission checks (specs/model-routing-and-review-loops.md); main tasks only. */
  toolCallReviewPort?: ToolCallReviewPort;
  /** ContextCheckpoint/ContextRewind (specs/context-rewind-tools.md); main tasks only. */
  contextRewindPort?: import("@orvlet/contracts").ContextRewindPort;
  /** Tokens the conversation uses now, so WebFetch can fit a page into the remaining window (specs/webfetch-context-fit.md). */
  contextUsagePort?: { usedTokens(): number };
  agentDataPort?: import("@orvlet/contracts").AgentDataPort;
  webSearchBackendPort?: import("@orvlet/contracts").WebSearchBackendPort;
  webSearchPreference?: import("@orvlet/shared").WebSearchRuntimePreference;
  suggestedTaskPort?: SuggestedTaskPort;
  appControlPort?: import("@orvlet/contracts").AppControlPort;
  modelCouncilPort?: import("@orvlet/contracts").ModelCouncilPort;
  htmlPreviewPort?: import("@orvlet/contracts").HtmlPreviewPort;
  sessionStore?: SessionStorePort;
  sessionModePort?: SessionModePort;
  workflowPort?: WorkflowPort;
  /** Workflow run ports; the lifecycle provider checked for the tool named CreateWorkflow. */
  dynamicWorkflowRunPort?: DynamicWorkflowRunPort;
  dynamicWorkflowSnippetPort?: DynamicWorkflowSnippetPort;
  /** Model directory port; when ListModels is absent, no capability is reported, and CreateWorkflow's subagent_model is rejected. */
  modelCatalogPort?: ModelCatalogPort;
  runtimeTaskRegistry?: RuntimeTaskRegistry;
  /** Session classify backend for `models.classify()` in RunCode programs (row 3401); absent fails closed. */
  modelsClassifyBackend?: import("../context-support-types.js").ModelsClassifyPort;
  readFileState: ReadFileStateMap;
  subagentBackgroundBashMaxMs?: number;
  bashShellSelection?: ExecutionShellSelection;
  getBashShellSelection?: () => ExecutionShellSelection | undefined;
  getWorkingDirectory: () => string;
  setWorkingDirectory?: (cwd: string) => Promise<void> | void;
  getWorkspaceRoot: () => string;
  workspaceIdentity?: string;
  /** Workspace identity that keys the team board; subagents inherit their task's (specs/agent-teams.md). */
  teamWorkspaceIdentity?: string;
  remoteSessionId?: string;
  clientMode?: "desktop-continuous" | "web-remote-replayable";
  deliveryKind?: "desktop-continuous" | "web-remote-replayable";
  getMemoryRoot?: () => string | undefined;
  /** Folders the outside-the-project check never asks for (specs/tool-approvals.md); defaults to the temporary and Orvlet data folders. */
  externalDirectoryExemptions?: { readWrite: readonly string[]; readOnly: readonly string[] };
  runtimeScope: ToolRuntimeScope;
  /** A subagent of a person's attended interactive turn keeps that turn's Full access (row #3453). */
  attendedSubagent?: boolean;
  /** Mark web tool results as untrusted data for the model (workflow actors). */
  markUntrustedWebContent?: boolean;
  /** Prompt-injection warnings (specs/prompt-injection-warnings.md); absent means "warn". */
  promptInjectionOnDetection?: import("@orvlet/shared/prompt-injection").PromptInjectionOnDetection;
  /** Git rules for agent commands (specs/git-agent-policy.md); absent means no restriction. */
  gitAgentPolicy?: import("@orvlet/shared/git-agent-policy").GitAgentPolicy;
  traceContext?: TraceContext;
  getMode: () => CollaborationMode;
  maxConcurrency: number;
  hookRunner?: HookRunner;
  shellPolicyReview?: ShellPolicyReviewPort;
  /** The turn's Join signal (specs/queued-prompts.md, "Send now: Interrupt or Join"). */
  getBackgroundSignal?: () => AbortSignal | undefined;
  /** MCP calls moved to the background by a Join (row 1661); main tasks only. */
  mcpBackgroundCalls?: import("../mcp-background-calls.js").McpBackgroundCalls;
  /** Milliseconds after which a running MCP call moves to the background by itself (row 1794). */
  mcpAutoBackgroundMs?: number;
  /** The session's retry authority for user-denied actions (specs/denied-action-retry.md); main tasks only. */
  deniedActions?: import("../../permission/denied-action-retry.js").DeniedActionRetryPort;
  /** Deferred tool calls of a headless or SDK run (specs/sdk-host-control.md, row 1828); main tasks only. */
  deferredTools?: import("../../permission/deferred-tool-calls.js").DeferredToolPort;
  /** Opt-in ECLoop + Termination-Lag ledger (specs/evidence-conditioned-execution.md); absent when off. */
  evidenceLedger?: import("../../runtime/evidence-conditioned-execution.js").EvidenceConditionLedger;
}
