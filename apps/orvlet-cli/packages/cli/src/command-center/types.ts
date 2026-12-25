import type {
  BackgroundTaskCancelResult,
  DynamicWorkflowRunProgressPayload,
  DynamicWorkflowRunResumeResult,
  DynamicWorkflowRunSessionSummary,
  PluginLoadOutcome,
  PluginMetadata,
  WorkflowRunSnapshot,
  WorkflowRunStatus,
} from "@orvlet/contracts";
import type { ModelSelection, OrvletModelOption } from "@orvlet/shared";
import type {
  TuiPromptAttachment,
  TuiPromptInput,
  TuiSendInput,
  TuiSendInputResult,
  TuiSubmitPrompt,
  TuiSubmitPromptResult,
} from "@orvlet/tui";
import type {
  CommandCenterCustomCommandContent,
  CommandCenterCustomCommandListOutcome,
} from "../command-center-custom.js";

export type TuiSubmitOptions = Parameters<TuiSubmitPrompt>[1];
export type TuiSendInputOptions = Parameters<TuiSendInput>[1];
export type CommandCenterMode = NonNullable<TuiSubmitPromptResult["mode"]>;
export type SwitchableCommandCenterMode = Extract<
  CommandCenterMode,
  "plan" | "build" | "edit" | "yolo"
>;

export type CommandCenterModelOption = OrvletModelOption;

export type CommandCenterMcpStatus = {
  error?: string;
  status: "connecting" | "connected" | "disabled" | "disconnected" | "failed" | "untrusted";
  toolCount: number;
  hiddenToolCount?: number;
  transport: "stdio" | "http" | "sse";
  updatedAt: string;
};

export type CommandCenterPluginListOutcome = PluginLoadOutcome;

export type CommandCenterPluginSetResult = {
  enabled: boolean;
  path: string;
  plugin: PluginMetadata;
};

export type CommandCenterPluginUninstallResult = {
  // null indicates the plugin is not installed (idempotent no-op).
  removed: { id: string; name: string } | null;
};

export type CommandCenterSkill = {
  description: string;
  name: string;
  path: string;
  pluginName?: string;
  qualifiedName?: string;
  scope: string;
  source: string;
  whenToUse?: string;
  /** Display data from the skill's metadata file. */
  interface?: {
    brandColor?: string;
    defaultPrompt?: string;
    displayName?: string;
    icon?: string;
    shortDescription?: string;
  };
};

export type CommandCenterSkillListOutcome = {
  skills: CommandCenterSkill[];
  totalDiscovered: number;
};

export type CommandCenterExpertWorkflowResult = {
  reportPath?: string;
  response: string;
  runId?: string;
  snapshot?: WorkflowRunSnapshot;
  status?: WorkflowRunStatus | string;
  traceId?: string;
};

export type CommandCenterForkResult = {
  copiedMessageCount?: number;
  forkedSessionId: string;
  response: string;
  restoredFileCount?: number;
  restoredFiles?: unknown[];
};

export type CommandCenterCheckpoint = {
  checkpointId: string;
  compactBoundaryId?: string;
  coveredByCompact?: boolean;
  createdAt: Date | number | string;
  fileCount?: number;
  messageId: string;
  preview?: string;
  scope: string;
};

export type CommandCenterSession = {
  directory: string;
  id: string;
  parentId?: string;
  title: string;
  updatedAt: Date | number | string;
  createdAt?: Date | number | string;
  /** Pull requests this session created, for the picker's filter (specs/session-pull-request-links.md). */
  pullRequests?: Array<{ host: string; owner: string; repo: string; number: number; url: string }>;
  /** The Git repository the folder belongs to; linked worktrees share it (row 2419). */
  repository?: { key: string; name: string };
};

/** `/resume --all --repo --sort created` (specs/tui.md, "Resume picker"). */
export type CommandCenterSessionListOptions = { all?: boolean; repo?: boolean };

export type CommandCenterTargetStatus = "active" | "paused" | "budget_limited" | "complete";

export type CommandCenterTarget = {
  objective: string;
  sessionID: string;
  status: CommandCenterTargetStatus;
  summaryTitle?: string | null;
  targetID: string;
  tokenBudget?: number | null;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  time: {
    created: number;
    updated: number;
  };
};

export type CommandCenterApp = {
  readonly sessionId: string;
  readonly traceId: string;
  setCustomSessionTitle?(input: { title: string }): Promise<void>;
  getMode?(): CommandCenterMode;
  getModel?(): string | undefined;
  getCurrentModelOption?(): CommandCenterModelOption | undefined;
  getLocale?(): TuiSubmitPromptResult["locale"];
  getTheme?(): TuiSubmitPromptResult["theme"];
  getThoughtLevel?(): string | undefined;
  /** The runtime's per-task processing tier (specs/session-fast-mode.md); `/model <name> ... <speed>` sets it. */
  readonly runtime?: {
    getTaskServiceTier?(): import("@orvlet/contracts").TaskServiceTierSelection;
    setTaskServiceTier?(
      selection: import("@orvlet/contracts").TaskServiceTierSelection,
    ): Promise<{ status: "applied"; changed: boolean } | { status: "unavailable" }>;
    /** A user `!command` alongside the running turn (row 1852). */
    runShellCommandDuringTurn?(
      command: string,
      options?: { signal?: AbortSignal },
    ): Promise<
      | { status: "no_active_turn" }
      | { status: "not_run"; reason: string }
      | { status: "ran" | "failed"; text: string }
    >;
  };
  loadSessionTranscript?(): Promise<NonNullable<TuiSubmitPromptResult["restoredMessages"]>>;
  readSubagents?: import("@orvlet/tui").TuiReadSubagents;
  readSubagentTranscript?: import("@orvlet/tui").TuiReadSubagentTranscript;
  readTarget?(): Promise<CommandCenterTarget | null>;
  setTarget?(input: {
    objective: string;
    status?: CommandCenterTargetStatus;
    tokenBudget?: number | null;
  }): Promise<CommandCenterTarget>;
  updateTargetStatus?(status: CommandCenterTargetStatus): Promise<CommandCenterTarget | null>;
  clearTarget?(): Promise<boolean>;
  continueActiveTarget?(options?: {
    abortSignal?: AbortSignal;
    onEvent?: TuiSubmitOptions["onEvent"];
  }): Promise<TuiSubmitPromptResult | null>;
  listModels?(): CommandCenterModelOption[] | Promise<CommandCenterModelOption[]>;
  listThoughtLevels?(): string[] | Promise<string[]>;
  listPlugins?(): Promise<CommandCenterPluginListOutcome>;
  setPluginEnabled?(plugin: string, enabled: boolean): Promise<CommandCenterPluginSetResult>;
  uninstallPlugin?(plugin: string): Promise<CommandCenterPluginUninstallResult>;
  listMcpServers?(): Promise<Record<string, CommandCenterMcpStatus>>;
  /** `/context` facts (specs/context-and-doctor.md). */
  readContextReportInput?(): Promise<
    import("@orvlet/shared/session-diagnostics").ContextReportInput
  >;
  /** `/doctor` local checks (specs/context-and-doctor.md). */
  readConfigProvenance?(): Promise<import("@orvlet/contracts").ConfigProvenanceReport | undefined>;
  runDoctorChecks?(): Promise<import("@orvlet/shared/session-diagnostics").DoctorReport>;
  /** `/request`: redacted in-memory last model request (specs/request-inspector.md). */
  readLastModelRequest?(): Promise<
    import("@orvlet/shared/last-model-request").LastModelRequestRecord | null
  >;
  /** `/warm-cache`: warms this task's own engine partition (specs/provider-cache-controls.md). */
  warmPromptCache?(): Promise<import("@orvlet/shared/provider-cache-controls").PromptCacheWarmResult>;
  /** `/limits`: provider rate-limit headers, memory only (specs/rate-limits-and-reset.md). */
  readProviderRateLimits?(): Promise<
    import("@orvlet/shared/provider-rate-limits").ProviderRateLimitSnapshot[]
  >;
  listCheckpoints?(options?: { limit?: number }): Promise<CommandCenterCheckpoint[]>;
  connectMcpServer?(name: string): Promise<CommandCenterMcpStatus>;
  disconnectMcpServer?(name: string): Promise<CommandCenterMcpStatus | undefined>;
  expertWorkflowStatus?(options?: {
    abortSignal?: AbortSignal;
    runId?: string;
  }): Promise<CommandCenterExpertWorkflowResult>;
  /**
   * workflow run The face, the service `/dwf list`. Optional Capacity : dwf journal Unavailable throughout run service
   * No building, this member is absent — the command is “unusable” instead of a vacant table.
   * Server filtered on parent session listRunsByParentSession), Every line returned belongs to this session.
   */
  listDynamicWorkflowRuns?(input: { limit?: number }): Promise<DynamicWorkflowRunSessionSummary[]>;
  /**
   * workflow run The Cold Return, Service TUI Cold start of the mirror:
   * journal → and live The same progress load. optional capacity, absence conditions with {@link listDynamicWorkflowRuns}.
   */
  replayDynamicWorkflowRuns?(input: {
    excludeRunIds: ReadonlySet<string>;
  }): Promise<DynamicWorkflowRunProgressPayload[]>;
  /**
   * workflow run Cancellation of service `/dwf cancel`. runId ≡ taskId ≡ workId (the same sign).
   */
  cancelBackgroundTask?(taskId: string): Promise<BackgroundTaskCancelResult>;
  /**
   * workflow run Recovery and Service `/dwf resume`. Failure is structured reason rather than throw,
   * The order is presented as the server decision — `resumable` never redirect the client.
   */
  resumeWorkflowRun?(input: {
    workId: string;
    name?: string;
  }): Promise<DynamicWorkflowRunResumeResult>;
  forkFromCheckpoint?(options?: { targetCheckpointId?: string }): Promise<CommandCenterForkResult>;
  recallPreviousInputHistory?(
    skip?: number,
  ): Promise<{ attachments?: TuiPromptAttachment[]; text: string } | null>;
  searchInputHistory?(
    query: string,
    limit: number,
  ): Promise<ReadonlyArray<{ attachments?: TuiPromptAttachment[]; text: string }>>;
  resume(options?: { onEvent?: TuiSubmitOptions["onEvent"] }): Promise<{
    appliedMessageCount: number;
    directory: string;
    interruptedToolCount: number;
    messageCount: number;
    partCount: number;
    traceId?: string;
  }>;
  resumeExpertWorkflow?(options?: {
    abortSignal?: AbortSignal;
    onEvent?: TuiSubmitOptions["onEvent"];
    runId?: string;
  }): Promise<CommandCenterExpertWorkflowResult>;
  submitPrompt(
    prompt: TuiPromptInput,
    options?: {
      abortSignal?: AbortSignal;
      onEvent?: TuiSubmitOptions["onEvent"];
    },
  ): Promise<TuiSubmitPromptResult>;
  runExpertWorkflow?(
    input: { task: string },
    options?: {
      abortSignal?: AbortSignal;
      onEvent?: TuiSubmitOptions["onEvent"];
    },
  ): Promise<CommandCenterExpertWorkflowResult>;
  sendInput?(input: TuiPromptInput, options?: TuiSendInputOptions): Promise<TuiSendInputResult>;
  setModel?(
    modelId: string | ModelSelection,
  ):
    | Promise<{ model: string; previousModel?: string; thoughtLevel?: string }>
    | { model: string; previousModel?: string; thoughtLevel?: string };
  setThoughtLevel?(
    level: string,
  ):
    | Promise<{ previousThoughtLevel?: string; thoughtLevel: string }>
    | { previousThoughtLevel?: string; thoughtLevel: string };
  stopExpertWorkflow?(options?: {
    abortSignal?: AbortSignal;
    runId?: string;
  }): Promise<CommandCenterExpertWorkflowResult>;
};

export interface CommandCenterTask {
  id: string;
  title: string;
  directory: string;
  workspaceIdentity?: string;
  parentId?: string;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CommandCenterTaskListOptions {
  all?: boolean;
  status?: "active" | "archived" | "all";
  workspace?: string;
  /** Zero means all matching metadata for unambiguous id resolution. */
  limit?: number;
}

export type CommandCenterDeps = {
  interactive?: boolean;
  listTasks?: (options: CommandCenterTaskListOptions) => Promise<CommandCenterTask[]>;
  deleteTask?: (id: string) => Promise<void>;
  setTaskArchived?: (id: string, archived: boolean) => Promise<void>;
  currentSessionId?: () => string | undefined;
  currentTaskTitle?: () => Promise<string | undefined>;
  workspaceDirectory?: () => string;
  readUsageStats?: (range: import("@orvlet/shared").AppUsageRange) => Promise<import("@orvlet/shared").AppUsageSnapshot>;
  writeExportFile?: (path: string, content: string) => Promise<void>;
  readImportFile?: (path: string) => Promise<{ text: string; fileName: string }>;
  importTaskBundle?: (bundle: import("@orvlet/shared/task-bundle").TaskBundle, fileName: string, cursorSource?: { composerId: string }) => Promise<{ sessionId: string; title: string; messageCount: number }>;
  listCursorConversations?: () => Promise<{ found: boolean; dbPath: string; items: import("@orvlet/shared/task-bundle-cursor").CursorComposerSummary[] }>;
  readCursorConversation?: (id: string) => Promise<import("@orvlet/shared/task-bundle-converters").TaskImportFileResult>;
  now?: () => Date;

  /** Read-only workspace Git inspection; no model/runtime admission. */
  readWorkspaceDiff?: (source: "unstaged" | "staged", signal: AbortSignal) => Promise<string>;
  forkApp?: (targetCheckpointId?: string) => Promise<CommandCenterForkResult>;
  getApp(): Promise<CommandCenterApp>;
  getLocale?: () => TuiSubmitPromptResult["locale"];
  getMode?: () => CommandCenterMode;
  hasSelectableModels?: () => Promise<boolean> | boolean;
  listSessions?: (options?: CommandCenterSessionListOptions) => Promise<CommandCenterSession[]>;
  /** `~/.orvlet/cli/tui.json`; only the TUI passes it (specs/tui.md). */
  tuiPreferencesPath?: string;
  /** The user's CLI config file (`~/.orvlet/cli/config.json`) for `/config` history settings; defaults to that path. */
  userConfigPath?: string;
  /** Whether this TUI's actual output stream can save and restore a terminal title. */
  tuiTerminalTitleSupported?: boolean;
  listCustomCommands?: () => Promise<CommandCenterCustomCommandListOutcome>;
  listSkills?: () => Promise<CommandCenterSkillListOutcome>;

  loadCustomCommand?: (name: string) => Promise<CommandCenterCustomCommandContent>;
  newApp?: (title?: string) => Promise<CommandCenterApp>;
  recordInputHistory?: (
    input: TuiPromptInput,
    kind?: "slash_command",
  ) => Promise<unknown> | unknown;
  resumeApp(sessionId?: string, workingDirectory?: string): Promise<CommandCenterApp>;
  /** After the user switches successfully on their own, the full default options are saved; session recovery and automatic startup are not invoked. */
  saveDefaultModelSelection?: (selection: ModelSelection) => Promise<void>;

  setMode?: (mode: SwitchableCommandCenterMode) => Promise<CommandCenterMode> | CommandCenterMode;
};
