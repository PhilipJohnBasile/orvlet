/* eslint-disable max-lines -- Core tool types for the registry and executor stay in one contract file. */
// ============================================================
// Tool Types - Core tool types for registry and executor
// ============================================================

import type { ToolWholeOutputFile } from "./whole-output-file.js";
import type {
  ExecutionOutputMask,
  ExecutionShellSelection,
  AutomationPort,
  ExecutionPort,
  BrowserControlPort,
  ComputerUsePort,
  FileSystemPort,
  HttpClientPort,
  ImageProcessorPort,
  PdfDocumentPort,
  PermissionRuleToolDefinition,
  ModelMessageContent,
  Model,
  CoordinatorResponsePort,
  DynamicWorkflowRunPort,
  DynamicWorkflowSnippetPort,
  ModelCatalogPort,
  RiskLevel,
  SessionId,
  SessionEvent,
  SessionModePort,
  SessionSearchPort,
  ReviewCommentResolvePort,
  SuggestedTaskPort,
  SessionStorePort,
  SkillPort,
  SkillTelemetryMetadata,
  SubagentRunOptions,
  SubagentPort,
  ToolArtifactStorePort,
  TraceContext,
  TraceId,
  TurnId,
  WorkflowPort,
  WorkflowEscalatePort,
  WorkflowSubmitPort,
} from "@orvlet/contracts";
import type {
  JsonSchema,
  ModelToolSideEffectScope,
  PermissionBrokerReasonSource,
  PermissionRuleBehavior,
  PermissionRuleValue,
  PermissionUpdate,
  ProviderNativeToolSpec,
  ToolExecutionMode,
  ToolCancellationPolicy,
  ToolContractDeclaration,
  ToolResultBudgetStrategy,
  ToolResultDisplayPayload,
  ToolTimeoutPolicy,
  ToolExecutionSpanWriter,
  ToolExecutionTelemetry,
} from "@orvlet/contracts";
import type {
  CommandSandboxState,
} from "@orvlet/shared/command-sandbox";
import type {
  TurnSandboxGrants,
} from "@orvlet/shared/command-sandbox-escalation";
import type {
  PersistedReadFileStateMetadata,
} from "./read-file-state-metadata.js";
import type {
  RuntimeTaskRegistry,
} from "../runtime-task/registry.js";

// -----------------------------------------------
// Tool Metadata
// -----------------------------------------------

export interface ToolMetadata {
  name: string;
  description?: string;
  modelInstructions?: readonly string[];
  allowedInPlanMode?: boolean;
  readOnly: boolean;
  destructive: boolean;
  concurrentSafe: boolean;
  requiresUserInteraction?: boolean;
  timeoutMs?: number;
  maxOutputBytes?: number;
  sideEffectScope: ModelToolSideEffectScope;
  riskLevel: RiskLevel;
  needsApproval: boolean;
  /**
   * Row 1978 (specs/agent-memory.md): what content the result can carry from outside the user's
   * authority. The executor marks the session from this declaration, never from the tool name.
   * `file`: file content or shell output; `outside`: web pages or MCP content.
   */
  untrustedContent?: "file" | "outside";
  providerVisible?: boolean;
  /**
   * For a hidden compatibility name of another tool (Task for Agent): the model may call it
   * whenever that tool is offered (specs/tool-approvals.md "Only offered tools run").
   */
  compatibilityAliasOf?: string;
  /**
   * A tool declaring "success ends the turn" is the final tool: once a successful result returns, executor simply hangs on that result and
   * turnControl terminates the current turn. This is a declaration of the tool's intrinsic capability (such as concurrentSafe/destructive),
   * read by executor instead of guessed at the call site from the tool name. submit_result implements actor's final submission.
   */
  stopTurnOnSuccess?: boolean;
  /**
   * The handler runs other tools through the executor (RunCode, specs/programmatic-tool-calling.md):
   * its context receives a {@link NestedToolCallPort} bound to this call's offered tools.
   */
  invokesTools?: boolean;
  /**
   * Which tools the nested port offers: `program` (RunCode's set, the default) or `routine` (the
   * offered browser and computer-use action tools, specs/routines.md), or `read` (only offered Read).
   */
  nestedToolSelection?: "program" | "routine" | "read";
  /** Reliable source of MCP discovery for display; participates only in UI projects, not in authority judgment. */
  mcpPresentation?: {
    serverName: string;
    toolName: string;
    description?: string;
    /** The authoritative MCP server declared by orvlet_official; used only to trust the structured labels in its results. */
    official?: boolean;
    /** MCP Apps `ui://` resource linked from the tool (specs/mcp-apps.md). */
    appResourceUri?: string;
  };
  /** MCP Apps visibility declared by the server; absent means ["model", "app"]. */
  mcpAppVisibility?: Array<"model" | "app">;
  /** A deferrable tool offered without tool search, within its budget (specs/mcp-always-loaded-tools.md). */
  alwaysLoad?: boolean;
}

// -----------------------------------------------
// Tool Execution Context
// -----------------------------------------------

import type {
  ToolRuntimeScope,
  BackgroundTaskControlPort,
  NetworkAccessApprovalPort,
  SandboxEscalationApprovalPort,
  ExternalDirectoryAccessGrant,
  ToolCheckpointHistoryEntry,
  NestedToolCallPort,
  ModelsClassifyPort,
  ToolEmbeddedSearchContext,
  ReadFileStateMap,
  ToolHandlerFailure,
} from "./context-support-types.js";
export type {
  ToolRuntimeScope,
  BackgroundTaskControlStopOptions,
  BackgroundTaskControlStopResult,
  BackgroundTaskControlPort,
  NetworkAccessAnswer,
  NetworkAccessDecisionLog,
  NetworkAccessApprovalPort,
  SandboxEscalationApprovalPort,
  ExternalDirectoryAccessGrant,
  NestedToolDescriptor,
  NestedToolCallResult,
  NestedToolFileMutation,
  ToolCheckpointHistoryEntry,
  NestedToolCallPort,
  ModelsClassifyPort,
  ToolEmbeddedSearchContext,
  ReadFileStateEntry,
  ReadFileStateMap,
  ToolHandlerFailure,
} from "./context-support-types.js";

export interface ToolExecutionContext {
  /** Call-local recovery guidance if an issued operation outlives the executor's deadline or cancellation. */
  setUnsettledHint?: (hint: string) => void;
  /** Admitted workflow may bind a mutation to the exact bytes the handler read. */
  verifyReadContent?: (path: string, content: string) => void;
  toolCallId: string;
  /**
   * Real-time observation writer for the current Tool. A handler can only write through a narrow interface and never touches the original OTel Span.
   */
  telemetry?: ToolExecutionSpanWriter;
  /** The current tool call is an automation writing tool; the writing tool handler uses it to perform the final authority check. */
  automationTurn?: boolean;
  traceContext?: TraceContext;
  traceId: TraceId;
  spanId?: string;
  parentSpanId?: string;
  abortSignal: AbortSignal;
  backgroundTaskControlPort?: BackgroundTaskControlPort;
  /**
   * Queues a model-visible task notification for this session (the same path as a background
   * command's completion). Used by Monitor (specs/monitor-tool.md); absent where nothing can wake the agent.
   */
  enqueueTaskNotification?: (notification: {
    taskId?: string;
    text: string;
    toolName: string;
    traceContext: TraceContext;
  }) => void;
  emitEvent?: (event: SessionEvent) => Promise<void>;
  executionPort?: ExecutionPort;
  /**
   * Call-private exact-value projection for display, log and approval fields (row 3241). It never
   * feeds execution bytes, sandbox decisions or persisted permission rules. Absent for calls
   * without resolved secrets.
   */
  projectSecretData?: <T>(value: T) => T;
  /**
   * Call-private streaming masker factory for this Bash command's output (row 3241). The values
   * stay in this closure; only the adapter's output writer receives a fresh stream from it. It is
   * not protocol data and must never be written to a request, event, log or file.
   */
  secretOutputMask?: ExecutionOutputMask;
  /** Port for browser-use control; used by agent.browsers.* in node_repl. If absent, the browser is not used. */
  browserControlPort?: BrowserControlPort;
  /** Computer Use host port (specs/computer-use.md); absent when Computer Use is off. */
  computerUsePort?: ComputerUsePort;
  /** Phone control host port (row 1706). */
  phoneControlPort?: import("@orvlet/contracts").PhoneControlPort;
  /** Asset list for the bundled browser-use plugin docs; used only by agent.browsers.documentation() when in browser-use. */
  browserDocumentationRoot?: string;
  fileSystemPort?: FileSystemPort;
  httpClientPort?: HttpClientPort;
  imageProcessorPort?: ImageProcessorPort;
  pdfDocumentPort?: PdfDocumentPort;
  videoAnalysisAvailable?: boolean;
  model?: Model;
  /** Selection override from the Core Server for the front-end child. */
  subagentModelOverride?: SubagentRunOptions["modelOverride"];
  skillPort?: SkillPort;
  subagentPort?: SubagentPort;
  /** The task's runaway caps (specs/subagent-delegation-controls.md). */
  taskCaps?: import("../subagent/delegation.js").TaskCapsPort;
  /** What a loaded skill asks of the run (row 1834). */
  skillRunPort?: import("../tool/skill-run-port.js").SkillRunPort;
  coordinatorResponsePort?: CoordinatorResponsePort;
  /** Workflow actor Submit the final result and wait for the engine decision port; only in the workflow actor The session infused. */
  workflowSubmitPort?: WorkflowSubmitPort;
  /** Runtime port for `submit_output` structured turn results (specs/typed-turn-outputs.md). */
  turnOutputSubmitPort?: import("@orvlet/contracts").TurnOutputSubmitPort;
  /** Workflow actor Upgrade blocking the question and wait for the port of the main agent to answer; only in workflow actor The session infused. */
  workflowEscalatePort?: WorkflowEscalatePort;
  artifactStore?: ToolArtifactStorePort;
  automationPort?: AutomationPort;
  /** SearchSessions host port (specs/session-search.md); absent where no task index exists. */
  sessionSearchPort?: SessionSearchPort;
  reviewCommentResolvePort?: ReviewCommentResolvePort;
  /** UserTerminalRead host port (specs/interactive-terminals.md); absent where no Host answers it. */
  userTerminalPort?: import("@orvlet/contracts").UserTerminalPort;
  /** KnowledgeSearch host port (specs/knowledge-collections.md); absent where no Host answers it. */
  knowledgeSearchPort?: import("@orvlet/contracts").KnowledgeSearchPort;
  /** GitHub issue/PR reference reader routed through the owning Local Host. */
  githubReferencePort?: import("@orvlet/contracts").GitHubReferencePort; googleWorkspacePort?: import("@orvlet/contracts").GoogleWorkspacePort;
  /** CodeMap host port (specs/code-map.md); absent where no Host answers it. */
  codeMapPort?: import("@orvlet/contracts").CodeMapPort;
  /** EngineBuild host port (specs/agent-built-inference-engines.md); absent where no Host answers it. */
  engineBuildPort?: import("@orvlet/contracts").EngineBuildPort;
  /** Motion host port (specs/editable-motion.md, "Agent tools"); absent where no Host answers it. */
  motionPort?: import("@orvlet/contracts").MotionPort;
  /**
   * Whether a project deny rule refuses another tool for this input; a tool that uses another
   * tool's capability itself checks it first (specs/search-fallback.md). Fails closed.
   */
  isPeerToolDenied?: (toolName: string, input: Record<string, unknown>) => Promise<boolean>;
  /** GenerateImage host port (specs/orvlet-engine-images.md); absent where no Host answers it. */
  imageGenerationPort?: import("@orvlet/contracts").ImageGenerationPort;
  /** GenerateMedia host port (specs/media-creation-jobs.md); absent where no Host answers it. */
  mediaGenerationPort?: import("@orvlet/contracts").MediaGenerationPort;
  /** AskAdvisor runtime port (specs/advisor-model.md); absent outside main sessions. */
  askAdvisorPort?: import("@orvlet/contracts").AskAdvisorPort;
  /** Local vision route for computer_use_ground_target (specs/computer-use-local-grounding-v153-row-1413.md). */
  computerUseGroundingModelPort?: import("@orvlet/contracts").ComputerUseGroundingModelPort;
  /** Local vision transcription for scam_review screenshots (specs/scam-review.md, parity row 1523). */
  scamReviewVisionPort?: import("@orvlet/contracts").ScamReviewVisionPort;
  /** TeamElect runtime port (specs/agent-teams.md, "Election"); absent outside main sessions. */
  teamElectionProbePort?: import("@orvlet/contracts").TeamElectionProbePort;
  /** ContextCheckpoint/ContextRewind runtime port (specs/context-rewind-tools.md); main tasks only. */
  contextRewindPort?: import("@orvlet/contracts").ContextRewindPort;
  /** Tokens the conversation uses now, so WebFetch can fit a page into the remaining window (specs/webfetch-context-fit.md). */
  contextUsagePort?: { usedTokens(): number };
  /** AgentData: this agent's private database, bound to its key (specs/agent-data.md). */
  agentDataPort?: import("@orvlet/contracts").AgentDataPort;
  /** WebSearch backend host port (specs/web-search.md); absent where no Host answers it. */
  webSearchBackendPort?: import("@orvlet/contracts").WebSearchBackendPort;
  /** Web search backend choice from the Host (specs/web-search.md); absent means provider search only. */
  webSearchPreference?: import("@orvlet/shared").WebSearchRuntimePreference;
  /** SuggestTask host port (specs/suggested-tasks.md); absent where no Host stores suggestions. */
  suggestedTaskPort?: SuggestedTaskPort;
  /** App control host port (specs/app-control-tools.md); absent where no Host runs the task. */
  appControlPort?: import("@orvlet/contracts").AppControlPort;
  modelCouncilPort?: import("@orvlet/contracts").ModelCouncilPort;
  /** Offscreen sandboxed HTML preview port (specs/visual-replies.md); absent outside desktop Host. */
  htmlPreviewPort?: import("@orvlet/contracts").HtmlPreviewPort;
  sessionStore?: SessionStorePort;
  sessionModePort?: SessionModePort;
  workflowPort?: WorkflowPort;
  /** workflow run Delivery of the port; absence CreateWorkflow Recovery of diagnosis without starting. */
  dynamicWorkflowRunPort?: DynamicWorkflowRunPort;
  /** dwf snippet Synchronization of port execution; absence EvalWorkflowSnippet Business failure of reporting capacity. */
  dynamicWorkflowSnippetPort?: DynamicWorkflowSnippetPort;
  /** Model directory port; absence ListModels Absence of reporting capacity, CreateWorkflow of subagent_model was rejected. */
  modelCatalogPort?: ModelCatalogPort;
  runtimeTaskRegistry?: RuntimeTaskRegistry;
  readFileState?: ReadFileStateMap;
  recordReadFileStateMetadata?: (metadata: PersistedReadFileStateMetadata) => void;
  /** Recorded Skill resolved metadata; only used for telemetry, No changes in the model can see results. */
  recordSkillTelemetryMetadata?: (metadata: SkillTelemetryMetadata) => void;
  bashShellSelection?: ExecutionShellSelection;
  embeddedSearch?: ToolEmbeddedSearchContext;
  setWorkingDirectory?: (cwd: string) => Promise<void> | void;
  workingDirectory: string;
  workspaceRoot: string;
  workspaceIdentity?: string;
  /** Workspace identity that keys the team board; subagents inherit their task's (specs/agent-teams.md). */
  teamWorkspaceIdentity?: string;
  /**
   * Permission rule that allowed this call when it was allowed without a prompt (for example
   * `sandbox.autoApprove`). Handlers use it to re-check a precondition at execution time.
   */
  permissionRuleId?: string;
  /**
   * The user chose Full access for the workflow actors of the run this CreateWorkflow or
   * AmendWorkflow call starts (specs/dynamic-workflows.md, "Permission mode"). Set only by the
   * permission flow from an answer to a confirmation that offered it.
   */
  workflowActorsFullAccess?: true;
  /**
   * Folders outside the workspace this call may use (specs/tool-approvals.md, "Files outside the
   * project"): the task's and project's allowed folders plus those the user just approved; in Full
   * access `unrestricted`. Set by the permission flow; handlers re-check containment with it and the
   * command sandbox adds the folders to its writable roots.
   */
  externalDirectoryAccess?: ExternalDirectoryAccessGrant;
  /** Network allowlist asks for commands this call runs (specs/command-sandbox.md). */
  networkAccessApproval?: NetworkAccessApprovalPort;
  /** Answers an MCP server's form requests during this call (specs/mcp-elicitation.md). */
  mcpElicitation?: NonNullable<import("@orvlet/contracts").McpCallToolOptions["elicitation"]>;
  /** Asks that widen the sandbox for Bash and RequestPermissions (specs/request-permissions-tool.md). */
  sandboxEscalationApproval?: SandboxEscalationApprovalPort;
  /** Sandbox access the user granted for the current turn (specs/request-permissions-tool.md). */
  turnSandboxGrants?: TurnSandboxGrants;
  /** Git rules for agent commands (specs/git-agent-policy.md); absent means no restriction. */
  gitAgentPolicy?: import("@orvlet/shared/git-agent-policy").GitAgentPolicy;
  /**
   * Aborted when Send now in Join mode moves the turn's running work to the background
   * (specs/queued-prompts.md): a Bash command eligible for backgrounding continues there.
   */
  backgroundSignal?: AbortSignal;
  /** Where an MCP call moved by that signal keeps running (row 1661); present with `backgroundSignal`. */
  mcpBackgroundCalls?: import("./mcp-background-calls.js").McpBackgroundCalls;
  /** After this many milliseconds a running MCP call moves to the background on its own (row 1794); absent: two minutes, 0: never. */
  mcpAutoBackgroundMs?: number;
  /** Records a grant the user just approved, for the rest of the current turn. */
  grantTurnSandbox?: (grants: TurnSandboxGrants) => void;
  remoteSessionId?: string;
  clientMode?: "desktop-continuous" | "web-remote-replayable";
  deliveryKind?: "desktop-continuous" | "web-remote-replayable";
  memoryRoot?: string;
  runtimeScope?: ToolRuntimeScope;
  providerVisibleToolNames?: readonly string[];
  /** Present only for tools whose metadata declares `invokesTools` (RunCode). */
  nestedToolCalls?: NestedToolCallPort;
  /** Session classify backend for `models.classify()`; present only for `invokesTools` tools when supplied. */
  modelsClassifyBackend?: ModelsClassifyPort;
  sessionId: SessionId;
  turnId?: TurnId;
}

/** A tool made available to a program, with the schema the model was given for it. */
export interface ToolInputValidationContext {
  runtimeTaskRegistry?: RuntimeTaskRegistry;
  executionPort?: ExecutionPort;
  bashShellSelection?: ExecutionShellSelection;
}

export type ToolInputValidationResult = { result: true } | ToolHandlerFailure;

/**
 * {@link ToolEntry.resolveInput} it’s short to just analyze what you
 * really need — the work list is “in the project”
 * The only entrance to where the thing lives, and the more given will turn one to the unified bond to the second execution entrance.
 */
export interface ToolInputResolutionContext {
  workingDirectory?: string;
  /** The runtime's workspace root (Read resolves `file://` references inside it). */
  workspaceRoot?: string;
  runtimeTaskRegistry?: RuntimeTaskRegistry;
  /**
   * workflow run entry point and this session id: AmendWorkflow uses them to parse `run_id` as "whether the previous session is driving forward,
   * or still not running" — the fact is still read —
   * the unified shell does not become a second execution entry point.
   */
  dynamicWorkflowRunPort?: DynamicWorkflowRunPort;
  /**
   * Model port of the directory: CreateWorkflow / AmendWorkflow Use it to `subagent_model` It is normalized and cannot be resolved
   * Confirming the window**beforehand**Returning as a business failure.
   * Sync, read-only, with `dynamicWorkflowRunPort` the same reason to
   * stay here. Giving the field when absent is refused —
   * Do not silently release a string that the host cannot solve.
   */
  modelCatalogPort?: ModelCatalogPort; googleWorkspacePort?: import("@orvlet/contracts").GoogleWorkspacePort; planMode?: boolean;
  sessionId?: string;
  /** The session transcript, read-only use: SaveRoutine resolves the steps it will write before the approval. */
  sessionStore?: SessionStorePort;
  runtimeScope?: ToolRuntimeScope;
}

export type ToolInputResolutionResult = { result: true; input: unknown } | ToolHandlerFailure;

export type ToolHandler<TInput = unknown, TOutput = unknown> = (
  input: TInput,
  context: ToolExecutionContext,
) => Promise<TOutput>;

// -----------------------------------------------
// Tool Entry
// -----------------------------------------------

/** Context of {@link ToolEntry.resolvePrivacyEgress}. */
export type ToolPrivacyEgressContext = Pick<
  ToolExecutionContext,
  "executionPort" | "workspaceRoot" | "workspaceIdentity" | "turnSandboxGrants"
>;

export interface ToolEntry extends ToolContractDeclaration {
  aliases?: readonly string[];
  /**
   * Optional provider-visible character threshold for tools whose upstream contract
   * budgets UTF-16 characters rather than UTF-8 bytes.
   */
  maxModelChars?: number;
  /**
   * MIME type for provider-visible model content persisted by the result budget.
   * Defaults to the handler result shape when omitted.
   */
  resultArtifactContentType?: string;
  metadata: ToolMetadata;
  /**
   * MCP tools: the definition "always allow" rules are pinned to (specs/tool-approvals.md, "When
   * an always-allowed MCP tool changes"). Absent for tools whose definition cannot change.
   */
  approvalDefinition?: PermissionRuleToolDefinition;
  executionMode?: ToolExecutionMode;
  /**
   * Paths (files or folders) the tool will read for this input, beyond what the built-in file tools
   * name (specs/tool-approvals.md, "Tools report the paths they read"). A path outside the project
   * asks once about the folders covering exactly these paths; the approval is never extended to other
   * paths. Must be pure and cheap; a throw is treated as no declared paths.
   */
  readPaths?: (input: unknown) => readonly string[];
  providerNative?: ProviderNativeToolSpec;
  handler: ToolHandler;
  /** current turn The ability to model provider descriptor and executor schema Projects of the source. */
  resolveModelContract?: (context: ToolExecutionModelContext) => {
    description?: string;
    inputSchema?: JsonSchema;
  };
  validateInput?: (
    input: unknown,
    context: ToolInputValidationContext,
  ) => ToolInputValidationResult;
  /**
   * Give the model in**The fact that will happen**. executor in `validateInput` after that,
   * PreToolUse hook Before calling, return value directly replaced `executionInput`.
   *
   * The location is the meaning of all hook, Project permissions rules, events charges,`prepareApproval`, handler
   * All that is read is the same assignment input, so three things come to place once:
   *   1. Strategy is not turned away — a scanning script PreToolUse hook
   *      in saved run you can also see the real script
   *   2. Viewed in version — enter channel is none for each client schema
   *      the transmission, and display the trail is not;
   *   3. Confirm and execute the same byte — only one time, the bit takes
   *      it handler, no approval A running B.
   *
   * The return value must still be satisfied `inputSchema` / `runtimeInputSchema`(hook After rewrite executor will
   * Re-examination of failure {@link ToolHandlerFailure}, executor in hook
   * before receiving — that is
   * Business failure, not infrastructure failure, should not first interrupt the user’s confirmation.
   */
  resolveInput?: (
    input: unknown,
    context: ToolInputResolutionContext,
  ) => Promise<ToolInputResolutionResult> | ToolInputResolutionResult;
  /**
   * PreToolUse edits to a resolved input default to preserving every fact. Only repeatable
   * resolvers may refresh from an edit. A snapshot can allow specific metadata edits while
   * keeping the script, provenance, approval target and other facts from its first resolution.
   */
  resolvedHookInput?: "refresh" | {
    readonly editableFields: readonly string[];
    readonly requiredSource: "script" | "code";
  };
  /**
   * Privacy filter tool egress (specs/privacy-filter.md, "Tool egress"): a short description of
   * where this call sends its input off this Mac, or undefined when it stays on this Mac. When the
   * privacy filter restored values in the model's call, a destination means the placeholders are
   * put back before hooks, approval and the handler see the input. A tool without it is local.
   */
  resolvePrivacyEgress?: (
    input: unknown,
    context: ToolPrivacyEgressContext,
  ) => Promise<string | undefined> | string | undefined;
  formatModelContent?: (output: unknown) => ModelMessageContent;
  /** Optional structured UI payload stored in part.state.output when formatModelContent returns a compact model summary. */
  formatUiContent?: (output: unknown) => string;
  formatPersistedModelContent?: (
    input: ToolPersistedModelContentInput,
  ) => ModelMessageContent | undefined;
  /**
   * A file that already holds the tool's complete text output (Bash saved its own stdout). The
   * reduced view and the ReadToolOutput hash are made from that file, not from the inline text
   * (specs/local-model-agent-aids.md "Content-aware reduced view").
   */
  wholeOutputFile?: (output: unknown) => ToolWholeOutputFile | undefined;
  resolveTimeoutBudgetMs?: (
    input: unknown,
    context?: ToolExecutionModelContext,
  ) => number | undefined;
  resolvePermissionCapability?: (
    input: unknown,
    context?: ToolRuntimePermissionCapabilityContext,
  ) => ToolRuntimePermissionCapability | undefined;
  resolvePermissionRulePolicy?: (
    input: unknown,
    context?: ToolRuntimePermissionCapabilityContext,
  ) => ToolPermissionRulePolicy | undefined;
  /**
   * Last word on an `ask` decision, owned by the tool. Runs after the permission service
   * has already decided to ask, so it can only narrow the ask to a pass (`proceed`) or
   * enrich it with a preview — it can never turn an allow into an ask.
   *
   * Synchronous like the other permission hooks: it inspects the input the executor
   * already holds and must not perform I/O on the approval path. A tool that needs to
   * read the world before it can build a preview belongs in {@link resolveInput}, which
   * runs earlier, is async, and whose result the whole downstream chain shares.
   */
  prepareApproval?: (input: unknown) => ToolApprovalGate;
  inputSchema: JsonSchema;
  runtimeInputSchema?: unknown;
  runtimeOutputSchema?: unknown;
  timeout: ToolTimeoutPolicy;
  cancellation: ToolCancellationPolicy;
}

export type ToolApprovalGate =
  | { gate: "proceed" }
  | { gate: "ask"; display?: ToolResultDisplayPayload };

export interface ToolPermissionRulePolicy {
  evaluateRules: (
    behavior: PermissionRuleBehavior,
    rules: readonly PermissionRuleValue[],
    /** `caseInsensitivePaths`: deny and ask rules ignore case (specs/tool-approvals.md). */
    options?: { caseInsensitivePaths?: boolean },
  ) => boolean;
  suggestedPermissionUpdates: PermissionUpdate[];
}

export interface ToolPersistedModelContentInput {
  output: unknown;
  content: string;
  persistedPath: string;
  originalBytes: number;
  /** Excerpt budget scaled to the model (specs/local-model-agent-aids.md "Large tool output"). */
  previewChars?: number;
  /** Budget of the reduced view's critical lines (errors, stack traces, failing tests, hunk headers). */
  criticalChars?: number;
  /** SHA-256 (hex) of the saved file's content, named in the envelope for ReadToolOutput. */
  sha256?: string;
  /** Filled with how the envelope reduced the output, for token accounting. */
  reductionSink?: import("./result-persistence-format.js").PersistedOutputReductionSink;
}

export interface ToolRuntimePermissionCapability {
  allowedInPlanMode?: boolean;
  destructive?: boolean;
  needsApproval?: boolean;
  readOnly?: boolean;
  requiresUserInteraction?: boolean;
  riskLevel?: RiskLevel;
  sideEffectScope?: ModelToolSideEffectScope;
  permission?: Partial<ToolContractDeclaration["permission"]>;
  /** Allowed without a prompt because it runs in the enforced command sandbox (explicit user switch). */
  commandSandboxAutoApprove?: boolean;
  /** Asks to run outside an enforced command sandbox; always asks (specs/command-sandbox.md). */
  commandSandboxEscape?: boolean;
  /** A declared read-only MCP tool on a server set to run them without asking (specs/approval-controls.md). */
  mcpReadOnlyAutoApprove?: boolean;
}

export interface ToolRuntimePermissionCapabilityContext {
  runtimeScope?: ToolRuntimeScope;
  sessionId?: string;
  workingDirectory?: string;
  workspaceRoot?: string;
  /** Effective command sandbox state, resolved asynchronously before the permission check. */
  commandSandbox?: CommandSandboxState;
}

export interface ToolExecutionModelContext {
  model?: Model;
}

// -----------------------------------------------
// Execution Results
// -----------------------------------------------

export interface ToolExecutionResult {
  toolCallId: string;
  toolName: string;
  /** Internal executor fact: the actual start event completed after admission and permissions. */
  executionStarted?: true;
  success: boolean;
  output: unknown;
  /** Row 1978: the result carried content the tool declared untrusted; persisted on the tool part. */
  untrustedContent?: "file" | "outside";
  /** Internal only; the runtime persists this without exposing file contents in tool output. */
  checkpointHistory?: ToolCheckpointHistoryEntry[];
  turnControl?: ToolExecutionTurnControl;
  followUpUserInput?: ToolExecutionFollowUpUserInput;
  display?: ToolResultDisplayPayload;
  modelContent?: ModelMessageContent;
  readFileStateMetadata?: PersistedReadFileStateMetadata;
  serialization?: ToolResultSerialization;
  /** Executor Internal performance facts after aggregation; not entering the model visible Tool Output. */
  performance?: ToolExecutionTelemetry;
  error?: {
    code?: string;
    detail?: string;
    type: string;
    message: string;
    reasonSource?: PermissionBrokerReasonSource;
    stack?: string;
  };
  durationMs: number;
  startedAt: Date;
  completedAt: Date;
}

export interface ToolExecutionFollowUpUserInput {
  input: string;
  reasonSource: PermissionBrokerReasonSource;
}

export interface ToolExecutionTurnControl {
  reason:
    | "automation_create_limit"
    | "plan_exit_denied"
    | "subagent_terminal"
    | "artifact_review_declined"
    | "tool_deferred";
  stopTurnAfterResult: boolean;
}

export interface ToolResultSerialization {
  content: string;
  modelContent?: ModelMessageContent;
  originalBytes: number;
  /**
   * Bytes of the serialized tool result returned to the model; used by output-size accounting
   * (setOutputBytes, turn-tool-usage, usage-observability).
   */
  returnedBytes: number;
  truncated: boolean;
  budgetStrategy: ToolResultBudgetStrategy;
  artifactPath?: string;
  /** New masked Bash artifact (row 3241); retained so a restored task can verify its receipt. */
  outputSanitized?: true;
  outputSanitizationGeneration?: string;
  /** How a saved output was reduced for the model, with original and reduced token estimates. */
  reduction?: ToolResultReduction;
}

/** Per-call record of a content-aware reduction (specs/local-model-agent-aids.md "Token accounting"). */
export interface ToolResultReduction {
  kind: import("./content-aware-reduction.js").ToolOutputReductionKind;
  sha256?: string;
  totalLines: number;
  keptLines: number;
  criticalLines: number;
  omittedCriticalLines: number;
  /** Estimated tokens of the saved original. */
  originalTokens: number;
  /** Estimated tokens of the text the model received instead. */
  reducedTokens: number;
}

export interface ToolBatchResult {
  toolCallId: string;
  results: ToolExecutionResult[];
  allSucceeded: boolean;
}

// -----------------------------------------------
// Executable Tool Call
// -----------------------------------------------

export interface ExecutableToolCall {
  id: string;
  name: string;
  input: unknown;
}

// -----------------------------------------------
// Batch Events
// -----------------------------------------------

export type ToolBatchEvent =
  | { type: "batch_start"; parallelGroupIndex: number; toolCallIds: string[] }
  | {
      type: "batch_complete";
      parallelGroupIndex: number;
      results: ToolExecutionResult[];
    }
  | { type: "tool_start"; toolCallId: string }
  | { type: "tool_complete"; result: ToolExecutionResult }
  | { type: "error"; error: Error; toolCallId?: string };

export type { ToolWholeOutputFile };
