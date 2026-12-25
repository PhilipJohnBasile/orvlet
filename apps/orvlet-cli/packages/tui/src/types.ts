import type {
  CollaborationMode,
  InputDelivery,
  McpServerStatus,
  ModelUsageSummary,
  PermissionBrokerRequest,
  PermissionBrokerRequestOptions,
  PermissionBrokerResult,
  SessionEvent,
  SessionProjection,
  SupportedLocale,
  ToolResultDisplayPayload,
  TurnId,
  TurnSteerResult,
  UiThemeMode,
  UiThemePreference,
} from "@orvlet/contracts";
import type { ModelSelection, OrvletModelOption } from "@orvlet/shared";
import type { WorkflowRunProgressEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import type { TuiPreferencesInput } from "./app-preferences.js";
import type { TuiTerminalEnv } from "./app-notifications.js";

export type TuiContextUsage = Pick<SessionProjection, "contextUsed" | "contextWindow">;

export type TuiSessionMetadata = Pick<
  TuiSubmitPromptResult,
  | "locale"
  | "model"
  | "theme"
  | "thoughtLevel"
  | "modelOptions"
  | "effortOptions"
  | "modelSetupRequired"
>;

export type TuiSwitchableMode = Extract<CollaborationMode, "plan" | "build" | "edit" | "yolo">;

export type TuiSetModeResult = {
  mode: CollaborationMode;
  response?: string;
};

export type TuiSetMode = (mode: TuiSwitchableMode) => Promise<TuiSetModeResult> | TuiSetModeResult;

export type TuiPromptAttachment = {
  type: "file" | "image" | "pdf" | "url";
  path?: string;
  content?: string;
};

export type TuiPromptInput =
  | string
  | {
      text: string;
      attachments?: TuiPromptAttachment[];
      /** Model picker commands retain the reference separately from their display text. */
      modelSelection?: ModelSelection;
    };

export type TuiImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export type TuiClipboardImage = {
  dataUrl: string;
  mediaType: TuiImageMediaType;
  sizeBytes?: number;
};

export type TuiReadClipboardImage = (options?: {
  abortSignal?: AbortSignal;
}) => Promise<TuiClipboardImage | null>;

export type TuiWriteClipboardText = (text: string) => Promise<void> | void;

/** Clipboard text for right-click paste; null when the clipboard holds no text. */
export type TuiReadClipboardText = () => Promise<string | null>;

export type TuiWorkspacePathKind = "directory" | "file";

export type TuiWorkspacePathSuggestion = {
  kind: TuiWorkspacePathKind;
  path: string;
};

export type TuiWorkspacePathSuggestionResult = {
  items: readonly TuiWorkspacePathSuggestion[];
  truncated: boolean;
};

export type TuiListWorkspacePathSuggestions = (request: {
  abortSignal?: AbortSignal;
  limit?: number;
  token: string;
}) => Promise<TuiWorkspacePathSuggestionResult>;

export type TuiSelectionItem = {
  command: string;
  disabledReason?: string;
  id: string;
  input?: TuiSelectionInput;
  keywords?: readonly string[];
  meta?: string;
  pending?: TuiSelectionPending;
  primary: string;
  secondary?: string;
};

export type TuiSelectionInput = {
  cancelStatus?: string;
  clearStatus?: string;
  emptyStatus?: string;
  help?: string;
  mask?: boolean;
  placeholder?: string;
  primary: string;
  secondary?: string;
  status?: string;
  submitStatus?: string;
};

export type TuiSelectionPending = {
  cancelStatus?: string;
  help?: string;
  primary: string;
  secondary?: string;
  status?: string;
};

export type TuiSelection = {
  emptyMessage: string;
  filterable?: boolean;
  help?: string;
  items: TuiSelectionItem[];
  placement?: "action" | "composer";
  prompt: string;
  selectedIndex?: number;
  title: string;
};

export type TuiRestoredTranscriptPart =
  | {
      text: string;
      type: "text";
    }
  | {
      text: string;
      type: "thought";
    }
  | {
      error?: string;
      input: Record<string, unknown>;
      output?: string;
      resultDisplay?: ToolResultDisplayPayload;
      status: "pending" | "running" | "completed" | "failed";
      title?: string;
      toolCallId: string;
      toolName: string;
      type: "tool";
    };

export type TuiSubmitPromptResult = {
  /** Local command failure status, also honored by headless output. */
  exitCode?: 0 | 1;
  effortOptions?: readonly TuiEffortOption[];
  modelOptions?: readonly TuiModelOption[];
  locale?: SupportedLocale;
  modelSetupRequired?: boolean;
  mode?: CollaborationMode;
  model?: string;
  theme?: UiThemePreference;
  projection?: Partial<TuiContextUsage>;
  response: string;
  resetSessionProjection?: boolean;
  restoredMessages?: Array<{
    id?: string;
    content: string;
    parts?: TuiRestoredTranscriptPart[];
    role: "agent" | "system" | "user";
  }>;
  selection?: TuiSelection;
  sessionId?: string;
  thoughtLevel?: string;
  traceId?: string;
  turnId?: string;
  usage?: ModelUsageSummary;
  /** Preferences a preference command changed and saved (specs/tui.md). */
  tuiPreferences?: TuiPreferencesInput;
};

export type TuiRequestPermission = (
  request: PermissionBrokerRequest,
  options?: PermissionBrokerRequestOptions,
) => Promise<PermissionBrokerResult>;

export type TuiSubmitPrompt = (
  prompt: TuiPromptInput,
  options: {
    abortSignal: AbortSignal;
    onEvent?: (event: SessionEvent) => void | Promise<void>;
    requestPermission?: TuiRequestPermission;
  },
) => Promise<TuiSubmitPromptResult>;

export type TuiSendInputResult =
  | {
      kind: "started_turn";
      result: TuiSubmitPromptResult;
    }
  | {
      kind: "command_result";
      result: TuiSubmitPromptResult;
    }
  | TurnSteerResult;

export type TuiSendInput = (
  input: TuiPromptInput,
  options: {
    abortSignal?: AbortSignal;
    delivery?: InputDelivery;
    expectedTurnId?: TurnId;
    onEvent?: (event: SessionEvent) => void | Promise<void>;
    requestPermission?: TuiRequestPermission;
  },
) => Promise<TuiSendInputResult>;

/** The result of editing the draft in the user's external editor (row 1933). */
export type TuiExternalEditorResult =
  | { status: "edited"; text: string }
  | { status: "unchanged" }
  | { status: "failed"; reason: string };

/**
 * Opens the draft in `$VISUAL` / `$EDITOR`. `lastResponse` is set when the setting asks for the agent's
 * last response as commented-out context; the implementation removes it again before returning.
 */
export type TuiEditDraftExternally = (request: {
  text: string;
  lastResponse?: string;
}) => Promise<TuiExternalEditorResult>;

/**
 * Runs a user `!command` alongside the running turn (row 1852, specs/composer-context-references.md).
 * `no_active_turn`: the turn ended first, so the message is sent the normal way.
 */
export type TuiRunShellDuringTurn = (
  command: string,
  options: { signal?: AbortSignal },
) => Promise<
  | { status: "no_active_turn" }
  | { status: "not_run"; reason: string }
  | { status: "ran" | "failed"; text: string }
>;

/** Voice input (specs/cli-voice.md); the CLI owns the helper, the TUI owns the draft. */
export interface TuiVoice {
  command(action: "on" | "off" | "allow"): Promise<string>;
  dictate(options: { signal: AbortSignal; onPartial(text: string): void }): Promise<{ text: string } | { message: string }>;
}

export type TuiRecallPreviousInput = (
  skip?: number,
) => Promise<{ attachments?: TuiPromptAttachment[]; text: string } | null>;

/**
 * Prompt-history search (specs/tui-v508-terminal-additions.md): the user's stored prompts that
 * contain `query` (case-insensitive), current workspace first, then other workspaces, newest first.
 * Empty when history persistence is off.
 */
export type TuiSearchInputHistory = (
  query: string,
  limit: number,
) => Promise<ReadonlyArray<{ attachments?: TuiPromptAttachment[]; text: string }>>;

export type TuiCancelBackgroundTask = (taskId: string) => Promise<unknown>;

export type TuiReadSubagents = (input?: {
  endedCursor?: string;
  endedLimit?: number;
}) => Promise<import("@orvlet/shared").OrvletSessionSubagentsResult>;
export type TuiSubagentTranscriptSnapshot = {
  sessionId: string;
  sequenceNumber: number;
  messages: NonNullable<TuiSubmitPromptResult["restoredMessages"]>;
  events: SessionEvent[];
  replayMessageIds: string[];
};
export type TuiReadSubagentTranscript = (
  childSessionId: string,
) => Promise<TuiSubagentTranscriptSnapshot>;

/**
 * Persistent session-event subscription across turns.
 *
 * Why not reuse the per-turn `onEvent` of `submitPrompt` / `sendInput`: dwf progress is **around the incident**
 * (empty turnId; the per-turn sink dies at the end of the cycle—this is exactly the structural cause of the dwf incident the TUI loses today).
 * Background completed notifications are driven by the model callback contract (they are self-driven by the runtime Commander, with no per-turn sink to listen on).
 *
 * Returns an unsubscribe; `replaceApp` (`/new` `/resume` `/fork`) hangs and the CLI takes over focus at that time.
 */
export type TuiSubscribeSessionEvents = (sink: (event: SessionEvent) => void) => () => void;

/**
 * Session-level workflow run summary (`app.listDynamicWorkflowRuns`), used for cold start / repairing the mirror on restore.
 *
 * `label` / `updatedAt` are additively optional: the old server does not send these two keys, so read back the runId and do not show a time.
 * `resumable` is decided by the service side;**never**redirect in the TUI.
 */
export type TuiWorkflowRunSummary = {
  runId: string;
  toolCallId?: string;
  status: "completed" | "errored" | "pending" | "running" | "stopped";
  stopReason?: "user" | "model" | "provider" | "interrupted" | "superseded";
  label?: string;
  updatedAt?: number;
  resumable?: boolean;
};

export type TuiListWorkflowRuns = () => Promise<readonly TuiWorkflowRunSummary[]>;

/**
 * workflow run cold return: register this session by name so that, in the mirror,
 * before the run replays progress events from the journal, each piece is fed to the mirror's shared reducer—after restart / `/resume`
 * the card below shows the real number of steps, doses and subactors, not the empty 0/0 shell.
 */
export type TuiReplayWorkflowRuns = (input: {
  excludeRunIds: ReadonlySet<string>;
}) => Promise<readonly WorkflowRunProgressEnvelope[]>;

/**
 * Current **main session** id. It is a getter, not a value: `/new` `/resume` `/fork` will change the session,
 * and a captured id expires immediately, turning the whole thing into a spurious error event.
 */
export type TuiGetMainSessionId = () => string | undefined;

export type TuiListMcpServers = () => Promise<Record<string, McpServerStatus>>;

/** Runs `orvlet mcp add` with these arguments for the `/mcp-add` wizard; the text is what the command printed. */
export type TuiAddMcpServer = (argv: readonly string[]) => Promise<{ ok: boolean; message: string }>;

export type TuiSlashCommandSuggestion = {
  aliases?: readonly string[];
  name: string;
  summary: string;
  usage: string;
};

export type TuiModelOption = OrvletModelOption;

export type TuiEffortOption = {
  description?: string;
  id: string;
  label: string;
};

export type TuiModeOption = {
  description: string;
  id: TuiSwitchableMode;
  label: string;
};

export type TuiOptions = {
  /** Optional CLI-owned offline renderer; TUI owns only its projection/cache. */
  markdownRasterizer?: import("./app-markdown-raster.js").TuiMarkdownRasterizer;
  /** Text typed on the startup screen (specs/tui.md, "Typing while the TUI starts"). */
  initialDraft?: string;
  /** The startup draft was queued with Enter: submit it once, when the app is ready. */
  submitInitialDraft?: boolean;
  /** Called after the startup screen has painted; runtime ownership stays in CLI. */
  loadStartupOptions?: () => Promise<TuiStartupOptions>;
  initialMode?: CollaborationMode;
  initialModel?: string;
  initialResult?: TuiSubmitPromptResult;
  initialThoughtLevel?: string;
  modelSetupRequired?: boolean;
  locale?: SupportedLocale;
  theme?: UiThemePreference;
  initialThemeMode?: UiThemeMode;
  developerMode?: boolean;
  version?: string;
  workspaceDirectory?: string;
  workspaceGitBranch?: string;
  noColor: boolean;
  /**
   * The look for this run (specs/tui-retro-look.md): the CLI's `--look` flag or the saved
   * preference, known before startup so the startup screen is drawn in it. Defaults to `retro`.
   */
  look?: import("@orvlet/contracts").TuiLook;
  stderr: NodeJS.WriteStream;
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  cancelBackgroundTask?: TuiCancelBackgroundTask;
  readSubagents?: TuiReadSubagents;
  readSubagentTranscript?: TuiReadSubagentTranscript;
  listWorkspacePathSuggestions?: TuiListWorkspacePathSuggestions;
  listMcpServers?: TuiListMcpServers;
  addMcpServer?: TuiAddMcpServer;
  listWorkflowRuns?: TuiListWorkflowRuns;
  replayWorkflowRuns?: TuiReplayWorkflowRuns;
  getMainSessionId?: TuiGetMainSessionId;
  readClipboardImage?: TuiReadClipboardImage;
  recallPreviousInput?: TuiRecallPreviousInput;
  searchInputHistory?: TuiSearchInputHistory;
  sendInput?: TuiSendInput;
  /** Edits the draft in the user's editor; the renderer owner releases the screen around it (row 1933). */
  editDraftExternally?: TuiEditDraftExternally;
  /** Suspends the terminal UI to the shell (Ctrl+Z); provided by the renderer owner. False when unsupported (row 1917). */
  suspendTui?: () => boolean;
  /** A `!command` typed while a turn runs executes alongside it (row 1852). */
  runShellDuringTurn?: TuiRunShellDuringTurn;
  voice?: TuiVoice;
  setMode?: TuiSetMode;
  effortOptions?: readonly TuiEffortOption[];
  modelOptions?: readonly TuiModelOption[];
  listModelOptions?: () => Promise<readonly TuiModelOption[]>;
  slashCommands?: readonly TuiSlashCommandSuggestion[];
  submitPrompt: TuiSubmitPrompt;
  subscribeSessionEvents?: TuiSubscribeSessionEvents;
  subscribeThemeMode?: (listener: (mode: UiThemeMode) => void) => () => void;
  setTerminalBackgroundColor?: (color: import("./theme/index.js").TuiColor) => void;
  writeClipboardText?: TuiWriteClipboardText;
  readClipboardText?: TuiReadClipboardText;
  /** `~/.orvlet/cli/tui.json`, validated by the CLI (specs/tui.md). */
  preferences?: TuiPreferencesInput;
  /** Writes kept/dismissed warnings beside the preferences (specs/tui-warnings-viewer.md). */
  saveWarnings?: (state: import("@orvlet/contracts").TuiWarningsState) => void;
  /** Why the preferences file was not used, for the status bar. */
  preferenceProblems?: readonly string[];
  /** TERM, TERM_PROGRAM, TMUX, STY and SSH_*, for choosing the notification sequence. */
  terminalEnv?: TuiTerminalEnv;
  /** The terminal's answer to the startup graphics query (specs/tui.md, "Inline image previews"). */
  queriedTerminalGraphics?: import("./terminal-graphics.js").TerminalGraphics;
  /**
   * Posts a native macOS banner (the `macos` notification method) through osascript. Present only
   * when the CLI runs on macOS; resolves false when the banner could not be posted.
   */
  postMacosNotification?: (notification: { title: string; text: string }) => Promise<boolean>;
  /** Terminal focus reports (the renderer's focus and blur events). */
  subscribeTerminalFocus?: (listener: (focus: "focused" | "blurred") => void) => () => void;
  /** Writes a notification escape sequence to the terminal. */
  writeTerminalNotification?: (sequence: string) => void;
  /**
   * Whether to report run state with OSC 7501 (decided once by the CLI at start from
   * ORVLET_PROGRAM_STATUS or the terminal's answer; specs/program-status-osc7501.md).
   */
  programStatusReports?: boolean;
  /** CLI-owned title session; undefined restores the saved title. Never pass prompt content. */
  runStatusLineScript?: import("@orvlet/contracts").TuiStatusLineScriptRunner;
  /** Reads the branch, its changes and its pull request for the status line (specs/tui.md); the CLI owns Git and `gh`. */
  loadGitStatus?: import("@orvlet/contracts").TuiGitStatusLoader;
  setTerminalTitle?: (title: string | undefined) => void;
};

export type TuiStartupOptions = Pick<
  TuiOptions,
  | "markdownRasterizer"
  | "initialMode"
  | "initialModel"
  | "initialThoughtLevel"
  | "modelSetupRequired"
  | "locale"
  | "theme"
  | "modelOptions"
  | "effortOptions"
  | "slashCommands"
  | "workspaceGitBranch"
  | "preferences"
  | "preferenceProblems"
>;
