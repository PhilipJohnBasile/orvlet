import type { McpServerConfig, RuntimeConfigPatch } from "@orvlet/contracts";
import type { AiSdkModelAdapter } from "@orvlet/adapters/model";
import type {
  AgentRuntimeConfig,
  ProviderRuntimeHeadersPort,
  WorkspaceHookReviewTarget,
  WorkspaceHookPolicyProvider,
} from "@orvlet/core";
import type { WorkspaceHookReviewDecision, WorkspaceHookTrustRevokeTarget } from "@orvlet/shared/orvlet-protocol-v4";
import type { EffectiveModelSelectionResult, ModelRoleDefaults } from "@orvlet/shared/model-selection";
import type {
  PredictiveOutcomeHistory,
  PredictiveOutcomeRecord,
  PredictiveRoutingSetting,
} from "@orvlet/shared/predictive-routing";
import type { ModelProviderSourceTitle } from "../model-config.js";
import type {
  AutomationPort,
  SessionSearchPort,
  ReviewCommentResolvePort,
  SuggestedTaskPort,
  ContextSourcePort,
  ExecutionPort,
  BrowserControlPort,
  ComputerUsePort,
  FileSystemPort,
  HttpClientPort,
  ImageProcessorPort,
  PdfDocumentPort,
  VideoProcessorPort,
  InputHistoryStorePort,
  LoggerFactory,
  McpPort,
  ModelSelection,
  PermissionBrokerPort,
  SessionEventSink,
  SessionEventStorePort,
  SessionId,
  SessionMailboxPort,
  SessionStorePort,
  SkillPort,
  ToolArtifactStorePort,
  TraceContext,
  UiLocale,
  WorkflowEvent,
  ExecutionShellSelection,
} from "@orvlet/contracts";
import type { NodeReplBrowserBroker } from "./node-repl-browser-broker.js";
import type { WorkspaceHookPolicy } from "@orvlet/contracts";
import type { ProviderRegistryModelSource } from "./provider-registry-model-runtime.js";
import type { MainAgentProfileSnapshot } from "@orvlet/shared/agent-profiles";
import type { InlineSkillDefinition } from "../inline-skills.js";

export interface WorkspaceHookReviewHostContext {
  taskId: string;
  runId: string;
  workspaceLabel: string;
  remoteSessionId?: string;
}

export type RespondWorkspaceHookReviewInput = WorkspaceHookReviewTarget & {
  decision: WorkspaceHookReviewDecision;
};

export type ToggleWorkspaceHookReviewItemInput = WorkspaceHookReviewTarget & {
  reviewItemId: string;
  enabled: boolean;
};

export type RevokeWorkspaceHookTrustInput =
  | (WorkspaceHookReviewTarget & { reviewItemIds: string[] })
  | WorkspaceHookTrustRevokeTarget;

/** New Session can use the Option of the Environment Option; Recovery Session allows staying unlinked, without supplementing the default model. */
export type OrvletAppRuntimeConfigInput = AgentRuntimeConfig;

/** Host-provided isolation for `isolation: "worktree"` workflow agents (specs/worktrees.md). */
export interface WorkflowWorktreePort {
  createWorktree(input: {
    sessionId: string;
    label?: string;
    abortSignal?: AbortSignal;
  }): Promise<{ worktreePath: string; branch: string; baseCommit: string }>;
}

export interface OrvletAppOptions {
  sessionId?: SessionId;
  resume?: boolean;
  /**
   * Token of a terminal handoff (specs/terminal-handoff.md). Lets this process claim the task's
   * session driver lease when it resumes the task; never logged.
   */
  sessionHandoffToken?: string;
  /**
   * Seconds between handoff checkpoints while a turn runs (specs/agent-handoff-checkpoints.md);
   * 0 turns them off. Without it, `ORVLET_HANDOFF_CHECKPOINT_INTERVAL_SECONDS` or 60 applies.
   */
  handoffCheckpointIntervalSeconds?: number;
  version?: string;
  traceContext?: TraceContext;
  runtimeConfig?: OrvletAppRuntimeConfigInput;
  /** Validated per-process CLI configuration; merged by ConfigFactory, never persisted to config files. */
  configOverrides?: RuntimeConfigPatch;
  /**
   * Restricted mode (specs/headless-cli.md): risky tools off, MCP servers and hooks off, configured
   * allow lists and saved allow rules ignored, Full access refused.
   */
  restricted?: boolean;
  /**
   * Safe mode (specs/safe-mode.md): extensions, plugins, hooks, skills, MCP servers and custom
   * instructions are not loaded for this app. Also on when `ORVLET_SAFE_MODE=1` is in `env`.
   */
  safeMode?: boolean;
  /**
   * The session's main-agent profile snapshot (specs/agent-profiles.md). Only restricts; applied
   * by resolveAppRuntimeConfig to tool visibility, instructions, read-only enforcement and, for a
   * new session, plan mode and model.
   */
  mainAgentProfile?: MainAgentProfileSnapshot;
  /**
   * stdio: the protocol model agent process is looked up from the Electron host; the model service needs to see the Electron source.
   * Normal CLI: no; continue to use the CLI default.
   */
  sourceTitle?: ModelProviderSourceTitle;
  eventStore?: SessionEventStorePort;
  sessionStore?: SessionStorePort;
  sessionMailboxPort?: SessionMailboxPort;
  /** Hooks the embedding program registered through the SDK (specs/sdk-host-control.md, row 1758). */
  sdkHooks?: readonly import("@orvlet/core").HookRegistration[];
  inputHistoryStore?: InputHistoryStorePort;
  modelAdapter?: AiSdkModelAdapter;
  /** Worker process has a Registry; App only borrows it and is not responsible for releasing it. */
  providerRegistry: ProviderRegistryModelSource;
  resolveEffectiveModelSelection?: (selection: ModelSelection) => EffectiveModelSelectionResult;
  /** New Session uses the Environment default; only when no manifest runtime modelSelection is involved in initialization. */
  configuredDefaultModelSelection?: ModelSelection;
  /** Stored role defaults (Settings → Default models); resolved against the registry per session. */
  modelRoleDefaults?: ModelRoleDefaults;
  /** Stored predictive-routing setting (row 1595) from this Host's Personal config; absent is off. */
  predictiveRouting?: PredictiveRoutingSetting;
  /** Outcome-history snapshot read with the setting (row 1595); absent leaves ranking unchanged. */
  predictiveOutcomeHistory?: PredictiveOutcomeHistory;
  /** Persists one observed first-turn outcome through the Personal document owner. */
  predictiveOutcomeRecorder?: (record: PredictiveOutcomeRecord) => Promise<void>;
  /** Row 1717: local routing decision log and escalation classifier; present only while predictive routing is on. */
  escalationClassifier?: import("@orvlet/shared/escalation-classifier").EscalationRuntimePort;
  modelIoFullRetentionEnabled?: boolean;
  /**
   * provider runtime headers port: the main runtime calls its own session every time; child runtimes all follow
   * the parent runtime.
   */
  providerRuntimeHeadersPort?: ProviderRuntimeHeadersPort;
  openCodeTaskTransport?: import("@orvlet/shared/opencode-server").OpenCodeTaskTransport;
  /** Injected by the protocol host; absent in a plain CLI, where worktree isolation is unavailable. */
  workflowWorktreePort?: WorkflowWorktreePort;
  /** A new task carried out by an external ACP agent (specs/external-agents.md); resumed tasks restore it. */
  externalAgent?: { agentId: string; useWorktree: boolean; nativeSessionId?: string; executionRole?: "text-only" | "read-only" };
  loggerFactory?: LoggerFactory;
  officialPluginRoots?: string[];
  pluginStorageRoot?: string;
  executionPort?: ExecutionPort;
  /** Resource remote monitoring side channel; injected by the protocol host and shared by the main task and workflow implementation adapter. */
  /** browser-use control port; after injection, node_repl's agent.browsers.* is available; otherwise it is unavailable. */
  browserControlPort?: BrowserControlPort;
  /** Computer Use host port (specs/computer-use.md); used only when runtimeConfig.computerUse is enabled. */
  /** PhoneControl host port (row 1706); used only when runtimeConfig.phoneControl has a grant. */
  phoneControlPort?: import("@orvlet/contracts").PhoneControlPort;
  computerUsePort?: ComputerUsePort;
  /**
   * Host-provided built-in MCP servers for this session (e.g. `apple_data`, specs/apple-connectors.md).
   * Merged after user and plugin servers, like other built-ins, so a same-named entry cannot replace them.
   */
  hostBuiltInMcpServers?: Record<string, McpServerConfig>;
  /** Process-level node_repl Browser broker that can be injected by the protocol host; when absent, the app builds and owns it itself. */
  nodeReplBrowserBroker?: NodeReplBrowserBroker;
  fileSystemPort?: FileSystemPort;
  httpClientPort?: HttpClientPort;
  imageProcessorPort?: ImageProcessorPort;
  pdfDocumentPort?: PdfDocumentPort;
  videoProcessorPort?: VideoProcessorPort;
  artifactStore?: ToolArtifactStorePort;
  contextSourcePort?: ContextSourcePort;
  skillPort?: SkillPort;
  /** In-code skills of an SDK session, served beside the folder skills (specs/sdk-inline-skills.md). */
  inlineSkills?: readonly InlineSkillDefinition[];
  mcpPort?: McpPort;
  /** Provided by the host on a per-app lease; the port is produced entirely by the app. */
  mcpPortFactory?: (input: { workingDirectory?: string }) => McpPort;
  permissionBroker?: PermissionBrokerPort;
  eventSink?: SessionEventSink;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform | string;
  projectConfigPath?: string;
  skipUserConfig?: boolean;
  /** Skip the project config files (SDK isolation, specs/sdk-host-control.md, row 1902). */
  skipProjectConfig?: boolean;
  /**
   * Use only the MCP servers in `runtimeConfig.mcp.servers` and Orvlet's built-in ones: no
   * configured, plugin or inherited server (SDK isolation, specs/sdk-host-control.md, row 1902).
   */
  onlyRuntimeMcpServers?: boolean;
  userConfigPath?: string;
  uiDetectedLocale?: string | null;
  uiLocale?: UiLocale;
  onWorkflowEvent?: (event: WorkflowEvent) => void | Promise<void>;
  automationPort?: AutomationPort;
  /** SearchSessions host port; injected by the protocol server (specs/session-search.md). */
  sessionSearchPort?: SessionSearchPort;
  reviewCommentResolvePort?: ReviewCommentResolvePort;
  /** UserTerminalRead host port (specs/interactive-terminals.md). */
  userTerminalPort?: import("@orvlet/contracts").UserTerminalPort;
  /** Learned shortcut replay (specs/learned-shortcut-replay.md): the Host's exact-match admission. */
  learnedShortcutPort?: import("@orvlet/shared/learned-shortcuts").LearnedShortcutMatchPort;
  /** KnowledgeSearch host port; injected by the protocol server (specs/knowledge-collections.md). */
  knowledgeSearchPort?: import("@orvlet/contracts").KnowledgeSearchPort;
  /** Read-only GitHub references through the owning Local Host. */
  githubReferencePort?: import("@orvlet/contracts").GitHubReferencePort;
  /** ExportGoogleWorkspace host port; injected by the protocol server (specs/google-docs-slides-export.md). */
  googleWorkspacePort?: import("@orvlet/contracts").GoogleWorkspacePort;
  /** AccountRead / AccountWrite host port; injected by the protocol server (specs/account-connectors.md). */
  accountConnectorPort?: Pick<import("@orvlet/contracts").AccountConnectorPort, "read" | "write">;
  /** CodeMap host port; injected by the protocol server (specs/code-map.md). */
  codeMapPort?: import("@orvlet/contracts").CodeMapPort;
  /** EngineBuild host port (specs/agent-built-inference-engines.md); absent where no Host answers it. */
  engineBuildPort?: import("@orvlet/contracts").EngineBuildPort;
  /** CreateMotion / EditMotion / ReadMotion host port (specs/editable-motion.md, "Agent tools"). */
  motionPort?: import("@orvlet/contracts").MotionPort;
  /**
   * PluginManager host port (specs/plugin-manager-tool.md). Defaults to this machine's plugin
   * storage; `null` leaves the tool out.
   */
  pluginManagerPort?: import("@orvlet/contracts").PluginManagerPort | null;
  /** GenerateImage host port (specs/orvlet-engine-images.md); absent where no Host answers it. */
  imageGenerationPort?: import("@orvlet/contracts").ImageGenerationPort;
  /** GenerateMedia host port (specs/media-creation-jobs.md); absent where no Host answers it. */
  mediaGenerationPort?: import("@orvlet/contracts").MediaGenerationPort;
  /** Every-turn instructions reader; injected by the protocol server (specs/personalization.md). */
  alwaysInstructionsPort?: import("@orvlet/core").AlwaysInstructionsPort;
  /** WebSearch backend host port; injected by the protocol server (specs/web-search.md). */
  webSearchBackendPort?: import("@orvlet/contracts").WebSearchBackendPort;
  /** SuggestTask host port; injected by the protocol server (specs/suggested-tasks.md). */
  suggestedTaskPort?: SuggestedTaskPort;
  /** App control host port; injected by the protocol server (specs/app-control-tools.md). */
  appControlPort?: import("@orvlet/contracts").AppControlPort;
  modelCouncilPort?: import("@orvlet/contracts").ModelCouncilPort;
  /** Offscreen sandboxed HTML preview port; injected by the protocol server (specs/visual-replies.md). */
  htmlPreviewPort?: import("@orvlet/contracts").HtmlPreviewPort;
  /** Performed once on the first real user turn or cold-resume fallback, then cached by the app lifecycle. */
  resolveInitialBashShellSelection?: () => Promise<ExecutionShellSelection | undefined>;
  /** Trusted embedder policy; workspace/project files cannot populate this field. */
  workspaceHookPolicy?: WorkspaceHookPolicy;
  /** Protocol Host-owned provider shared by session Runtime and no-session Settings pretrust. */
  workspaceHookPolicyProvider?: WorkspaceHookPolicyProvider;
  /** Rollout gate; false keeps project Hooks hard-blocked and does not read Trust records. */
  workspaceHookTrustEnabled?: boolean;
  /** Presence means this owner Host supports the dedicated Workspace Hook review route. */
  workspaceHookReviewHost?: WorkspaceHookReviewHostContext;
}
