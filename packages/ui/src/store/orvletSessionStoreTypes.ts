/* oxlint-disable eslint(max-lines) -- Orvlet Agent store types and default state are centralized and exported, avoiding duplicated shared definitions between slices. */
/**
 * Orvlet Session Store type definitions, interfaces, constants, and default value factory
 *
 * Split out from orvletSessionStore.ts so the store body and the selectors/navigation submodules can share them.
 */
import {
  buildNativeSupplierKey,
  ORVLET_AGENT_PROVIDER,
  type OrvletApiRetryStatus,
  type ModelSelectionGhostReason,
  type ModelSelectionResolution,
  type OrvletWorkspaceInitStatus,
  type OrvletTaskRuntimeStatus,
  type OrvletProvider,
  type OrvletTaskMeta,
  type OrvletContextCacheUsage,
  type OrvletConfigOption,
  type OrvletSlashCommand,
  type OrvletPermissionRequest,
  type OrvletElicitationRequest,
  type OrvletBackgroundTaskControlItem,
  type OrvletSessionActiveTurnKind,
  type OrvletContextUsageBreakdownItem,
  type InputId,
  type SessionCreateSource,
} from "@orvlet/shared";
import type { OrvletUiError } from "@/lib/orvletUiError.js";
import type {
  AutomationsNavigationTab,
  TaskNavigationHistory,
  WorkspaceNavEntry,
} from "@/lib/taskNavigationHistory.js";
import type { MentionCategory, MentionItemData } from "@/mentions/mentionTypes.js";

// ────────────────────────────────────────────
// Interfaces
// ────────────────────────────────────────────

export interface WorkspaceInitState {
  status: OrvletWorkspaceInitStatus;
  error: string | null;
  attempts: number;
}

export type GroupedDraftTaskPlacement = { type: "top" } | { type: "group"; groupId: string };

export interface GroupedDraftTaskState {
  draftId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  placement: GroupedDraftTaskPlacement;
  createdAt: number;
}

export interface TaskRuntimeState {
  status: OrvletTaskRuntimeStatus;
  error: string | null;
  /** Whether the current task operation is connected to the Orvlet Agent process provider, used for the workspace-level process busy lock on renewal. */
  provider?: OrvletProvider;
  /** Current model window capacity; model state events only update this value, not the real usage.used. */
  contextWindow: number | null;
  usage: TaskUsageState | null;
  apiRetry: OrvletApiRetryStatus | null;
  /** Background task control points explicitly reported by the Agent; unstable while the host is running. */
  backgroundTaskControls: OrvletBackgroundTaskControlItem[];
  /** The current session's active turn type; used to distinguish normal generation from compact maintenance. */
  activeTurnKind?: OrvletSessionActiveTurnKind;
  activeInputId?: InputId;
  activeInputOwnerClientId?: string;
}

export interface DraftRuntimeState {
  status: OrvletTaskRuntimeStatus;
  error: string | null;
}

export interface TaskUsageState {
  /** Number of tokens currently used in the window */
  used: number;
  /** Current window token capacity */
  size: number;
  /** Agent's cumulative reported cost */
  cost?: { amount: number; currency: string } | null;
  /** Agent/app protocol cache information returned by the current main loop. */
  cache?: OrvletContextCacheUsage;
  /** Agent source token estimate; only used to display the context usage window ratio. */
  breakdown?: OrvletContextUsageBreakdownItem[];
}

/** Row 3142: a file attached to a free-text answer; the agent receives its stored path. */
export interface ElicitationAnswerAttachment {
  id: string;
  filename: string;
  /** Absolute path of the stored file; empty while uploading or after a failure. */
  localPath: string;
  state: "uploading" | "ready" | "failed";
  error?: string;
}

export interface ElicitationAnswerDraft {
  selectedValues: string[];
  customAnswer: string;
  attachments?: ElicitationAnswerAttachment[];
}

export interface ElicitationFormDraft {
  questionIndex: number;
  drafts: Record<string, ElicitationAnswerDraft>;
}

/**
 * End of store: TaskUiState — "Remote broadcast needs to be re-established
 * through manual intervention." Permissions/ask window pending queue,
 * renderer-local ask draft + error state. The plan/goal/token debug waiting
 * text shown by the old ChatView page has been deleted with the old protocol
 * link; reads by the v4 conversation project are accepted.
 */
export interface TaskUiState {
  permissionRequest: OrvletPermissionRequest | null;
  pendingPermissionRequests: OrvletPermissionRequest[];
  elicitationRequest: OrvletElicitationRequest | null;
  pendingElicitationRequests: OrvletElicitationRequest[];
  elicitationFormDraftsByRequestId: Record<string, ElicitationFormDraft>;
  error: OrvletUiError | null;
}

export type ModelSwitchStage =
  | "idle"
  | "settingModel"
  | "fallbackConfigOption"
  | "applyingCustomProvider"
  | "restartingRuntime"
  | "syncingSession"
  | "persistingWorkspace";

export type ConfigOptionsStatus = "idle" | "loading" | "ready" | "error";

export interface ComposerMentionPrefill {
  id: string;
  category: MentionCategory;
  label: string;
  value: string;
  markdown: string;
  description?: string;
  data?: MentionItemData;
  /** Row 3139: dashed outline while the payload (e.g. a re-fetched PR title) is pending or unavailable. */
  pending?: boolean;
}

export interface ComposerTextInsertRequest {
  requestId: number;
  text: string;
  mention?: ComposerMentionPrefill;
  mode?: "replace" | "prepend-if-missing";
  /** Quick Entry (specs/desktop-windows.md): send the text once the draft composer is ready. */
  submit?: boolean;
}

export interface WorkspaceOrvletUIState {
  /** Currently active task in the workspace */
  activeTaskId: string | null;
  /**
   * Orvlet Agent of workspace The initial state.
   *
   * The Single Orvlet Agent After the migration continues provider The bar will retain a number of parts that will not be updated when they are actually running anymore
   * UI in task / draft / remote identity It is easy to read history when switching provider of ready/failed. Here the state is shrinking
   * workspace A single source of fact provider Parameters are only as old call compatible entries.
   */
  workspaceInit: WorkspaceInitState;
  /** The draft is not created yet taskId Previous short-term operating state; already existing task The state from taskRuntimeByTaskId of origin. */
  draftRuntime: DraftRuntimeState;
  /** No corresponding draft agent draft session; Not entering task List, up to real at the start task. */
  draftSessionId: string | null;
  /**
   * Projects fail when running; plugins, Skill Capacity increases when changes.
   * legacy Proposal approved draftSessionId and closed, protocol-v4 Reproduction with this version pane Internal heat session.
   */
  draftRuntimeInvalidationVersion: number;
  composerTextInsertVersion: number;
  composerTextInsertRequest: ComposerTextInsertRequest | null;
  /** Planning errors need to be kept across the page, to avoid cutting back and then calling to be locally state Remove together */
  draftError: OrvletUiError | null;
  /** Protecting in the model change requestId; Only the latest request is allowed */
  modelSwitchRequestId: string | null;
  /** Models are switched or not (to be used in the blocking and toolbar) loading) */
  modelSwitchPending: boolean;
  /** Models change phase (for division) loading The document) */
  modelSwitchStage: ModelSwitchStage;
  /** each of task Each of the operating times state for the task list and state bar to read the real task state */
  taskRuntimeByTaskId: Record<string, TaskRuntimeState>;
  /** each of task His own temporary UI Stage, avoid missing plan panels and permissions after switching tasks */
  taskUiByTaskId: Record<string, TaskUiState>;
  taskConfigOptionsByTaskId: Record<string, OrvletConfigOption[]>;
  taskConfigOptionsStatusByTaskId: Record<string, ConfigOptionsStatus>;
  /** task Unread state compatible cache; real unread state task meta.unreadAt for the */
  taskUnreadByTaskId: Record<string, boolean>;
  /** Optimistic metadata in the task list, solving new task The front-left list shows a slow half-shot problem */
  optimisticTaskListByTaskId: Record<string, OrvletTaskMeta>;
  /** grouped mode Click down New task after the UI-only Not to get into the real task index. */
  groupedDraftTask: GroupedDraftTaskState | null;
  /** The user starts the entry of the current draft; the pre-heating does not change the source. */
  draftCreateSource: SessionCreateSource;
  /** After the first creation, grouped sqlite order Before the land, the real task Local location of the draft draft. */
  promotedGroupedDraftTaskByTaskId: Record<string, GroupedDraftTaskState>;
  /** current workspace The chosen Orvlet Agent provider */
  selectedProvider: OrvletProvider;
  /** The current model supplier selects the key ( native/custom/ghost) */
  selectedSupplierKey: string;
  /** The current supplier is ghost The state */
  isGhostSupplier: boolean;
  /** current ghost The source */
  supplierMismatchReason: ModelSelectionGhostReason | null;
  /** Orvlet Agent configOptions (Model, model, level of thinking, etc */
  configOptions: OrvletConfigOption[] | null;
  /** configOptions state of load */
  configOptionsStatus: ConfigOptionsStatus;
  /** Available slash commands */
  slashCommands: OrvletSlashCommand[];
  /** task-list revision, on each creation/increment when deleting a task, driving TaskList refresh */
  taskListVersion: number;
  /** Cache the fetched task list to prevent the component from remount The time shines */
  taskListCache: OrvletTaskMeta[] | null;
  /** The new draft is increasing, the drive input box is actively focused after cutting to the draft mode */
  draftFocusVersion: number;
}

export interface OrvletSessionStoreState {
  /** by workspace Maintaining the conversation UI state */
  workspaces: Record<string, WorkspaceOrvletUIState>;
  getWorkspaceState: (workspacePath: string, workspaceIdentity?: string) => WorkspaceOrvletUIState;

  setActiveTaskId: (workspacePath: string, id: string | null, workspaceIdentity?: string) => void;
  promoteGroupedDraftTask: (
    workspacePath: string,
    taskId: string,
    draft: GroupedDraftTaskState,
    workspaceIdentity?: string,
  ) => void;
  clearPromotedGroupedDraftTask: (
    workspacePath: string,
    taskId: string,
    workspaceIdentity?: string,
  ) => void;
  setDraftSessionId: (
    workspacePath: string,
    sessionId: string | null,
    workspaceIdentity?: string,
  ) => void;
  invalidateDraftRuntime: (workspacePath: string, workspaceIdentity?: string) => void;
  invalidateAllDraftRuntimes: () => void;
  requestComposerTextInsert: (
    workspacePath: string,
    text: string,
    workspaceIdentity?: string,
    mention?: ComposerMentionPrefill,
    mode?: "replace" | "prepend-if-missing",
    options?: { submit?: boolean },
  ) => number;
  clearComposerTextInsertRequest: (
    workspacePath: string,
    requestId: number,
    workspaceIdentity?: string,
  ) => void;
  startDraft: (
    workspacePath: string,
    provider?: OrvletProvider,
    workspaceIdentity?: string,
    options?: {
      groupedDraftPlacement?: GroupedDraftTaskPlacement;
      createSource?: SessionCreateSource;
    },
  ) => void;
  clearGroupedDraftTask: (workspacePath: string, workspaceIdentity?: string) => void;
  bindRuntimeProvider: (
    workspacePath: string,
    provider: OrvletProvider,
    workspaceIdentity?: string,
  ) => void;
  setModelSelectionResolution: (
    workspacePath: string,
    resolution: Pick<
      ModelSelectionResolution,
      "selectedSupplierKey" | "isGhostSupplier" | "supplierMismatchReason"
    >,
    workspaceIdentity?: string,
  ) => void;
  setWorkspaceInitState: (
    workspacePath: string,
    status: OrvletWorkspaceInitStatus,
    error?: string | null,
    workspaceIdentity?: string,
  ) => void;
  setWorkspaceInitAttempts: (
    workspacePath: string,
    attempts: number,
    workspaceIdentity?: string,
  ) => void;
  setTaskState: (
    workspacePath: string,
    status: OrvletTaskRuntimeStatus,
    error?: string | null,
    workspaceIdentity?: string,
  ) => void;
  setTaskRuntimeState: (
    workspacePath: string,
    taskId: string,
    status: OrvletTaskRuntimeStatus,
    error?: string | null,
    workspaceIdentity?: string,
    provider?: OrvletProvider,
  ) => void;
  setTaskUsage: (
    workspacePath: string,
    taskId: string,
    usage: TaskUsageState | null,
    workspaceIdentity?: string,
  ) => void;
  setTaskContextWindow: (
    workspacePath: string,
    taskId: string,
    contextWindow: number | null,
    workspaceIdentity?: string,
  ) => void;
  setTaskApiRetryStatus: (
    workspacePath: string,
    taskId: string,
    apiRetry: OrvletApiRetryStatus | null,
    workspaceIdentity?: string,
  ) => void;
  setTaskPermissionRequest: (
    workspacePath: string,
    taskId: string,
    request: OrvletPermissionRequest | null,
    workspaceIdentity?: string,
  ) => void;
  removeTaskPermissionRequest: (
    workspacePath: string,
    taskId: string,
    requestId: string,
    workspaceIdentity?: string,
  ) => void;
  setTaskElicitationRequest: (
    workspacePath: string,
    taskId: string,
    request: OrvletElicitationRequest | null,
    workspaceIdentity?: string,
  ) => void;
  removeTaskElicitationRequest: (
    workspacePath: string,
    taskId: string,
    requestId: string,
    workspaceIdentity?: string,
  ) => void;
  setTaskElicitationFormDraft: (
    workspacePath: string,
    taskId: string,
    requestId: string,
    draft: ElicitationFormDraft,
    workspaceIdentity?: string,
  ) => void;
  removeTaskElicitationFormDraft: (
    workspacePath: string,
    taskId: string,
    requestId: string,
    workspaceIdentity?: string,
  ) => void;
  setTaskError: (
    workspacePath: string,
    taskId: string,
    error: OrvletUiError | null,
    workspaceIdentity?: string,
  ) => void;
  setDraftError: (
    workspacePath: string,
    error: OrvletUiError | null,
    workspaceIdentity?: string,
  ) => void;
  startModelSwitch: (
    workspacePath: string,
    requestId: string,
    stage?: ModelSwitchStage,
    workspaceIdentity?: string,
    options?: { pending?: boolean },
  ) => void;
  updateModelSwitchStage: (
    workspacePath: string,
    requestId: string,
    stage: ModelSwitchStage,
    workspaceIdentity?: string,
  ) => void;
  finishModelSwitch: (workspacePath: string, requestId: string, workspaceIdentity?: string) => void;
  setTaskConfigOptions: (
    workspacePath: string,
    taskId: string,
    options: OrvletConfigOption[],
    workspaceIdentity?: string,
    status?: ConfigOptionsStatus,
  ) => void;
  initializeBackgroundTaskRuntime: (
    workspacePath: string,
    params: {
      task: OrvletTaskMeta;
      provider: OrvletProvider;
      activeInputId: InputId;
      workspaceIdentity?: string;
    },
  ) => void;
  upsertOptimisticTaskListItem: (
    workspacePath: string,
    task: OrvletTaskMeta,
    workspaceIdentity?: string,
  ) => void;
  removeOptimisticTaskListItem: (
    workspacePath: string,
    taskId: string,
    workspaceIdentity?: string,
  ) => void;
  /** Synchronize the selection and optimism after deletion, and avoid the right side to continue displaying the deleted task */
  removeTaskState: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;

  setConfigOptions: (
    workspacePath: string,
    options: OrvletConfigOption[],
    workspaceIdentity?: string,
  ) => void;
  setConfigOptionsStatus: (
    workspacePath: string,
    status: "idle" | "loading" | "ready" | "error",
    workspaceIdentity?: string,
  ) => void;
  setSlashCommands: (
    workspacePath: string,
    commands: OrvletSlashCommand[],
    workspaceIdentity?: string,
  ) => void;
  setCurrentModeId: (
    workspacePath: string,
    modeId: string | null,
    workspaceIdentity?: string,
  ) => void;
  /** called when the task list changes (creation/Delete the task, drive orvletTaskMetaMerge Remove the list */
  bumpTaskListVersion: (workspacePath: string, workspaceIdentity?: string) => void;
  /** Updates the taken task list cache */
  setTaskListCache: (
    workspacePath: string,
    tasks: OrvletTaskMeta[],
    workspaceIdentity?: string,
  ) => void;
  /** update task Unread tips, control the left blue point display */
  setTaskUnreadIndicator: (
    workspacePath: string,
    taskId: string,
    hasUnread: boolean,
    workspaceIdentity?: string,
  ) => void;

  /** workspace History of navigation (Global, Transitional) workspace, Included task and Automations) */
  taskNavHistory: TaskNavigationHistory;
  /** Recorded Automations Main view or detailed navigation. */
  taskNavPushAutomations: (
    workspacePath: string,
    workspaceIdentity?: string,
    automationId?: string,
    automationTab?: AutomationsNavigationTab,
  ) => void;
  /** Record Plugins Market Main View Navigation. */
  taskNavPushPluginStore: (workspacePath: string, workspaceIdentity?: string) => void;
  /** Returning and Returning the Goal entry; Finally back null */
  taskNavGoBack: () => WorkspaceNavEntry | null;
  /** Going forward, return to the goal entry; Finally back null */
  taskNavGoForward: () => WorkspaceNavEntry | null;
  /** task Clean the match in the navigation history when deleted task Articles */
  removeTaskFromNavHistory: (taskId: string) => void;
}

// ────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────

export const DEFAULT_WORKSPACE_INIT_STATE: WorkspaceInitState = {
  status: "idle",
  error: null,
  attempts: 0,
};

const FALLBACK_PROVIDER: OrvletProvider = ORVLET_AGENT_PROVIDER;

export const DEFAULT_TASK_UI_STATE: TaskUiState = {
  permissionRequest: null,
  pendingPermissionRequests: [],
  elicitationRequest: null,
  pendingElicitationRequests: [],
  elicitationFormDraftsByRequestId: {},
  error: null,
};

export const DEFAULT_TASK_RUNTIME_STATE: TaskRuntimeState = {
  status: "notReady",
  error: null,
  provider: undefined,
  contextWindow: null,
  usage: null,
  apiRetry: null,
  backgroundTaskControls: [],
  activeTurnKind: undefined,
  activeInputId: undefined,
  activeInputOwnerClientId: undefined,
};

// ────────────────────────────────────────────
// Factory functions
// ────────────────────────────────────────────

export function createDefaultWorkspaceState(
  selectedProvider: OrvletProvider,
): WorkspaceOrvletUIState {
  return {
    activeTaskId: null,
    workspaceInit: { ...DEFAULT_WORKSPACE_INIT_STATE },
    draftRuntime: { status: "idle", error: null },
    draftSessionId: null,
    draftRuntimeInvalidationVersion: 0,
    composerTextInsertVersion: 0,
    composerTextInsertRequest: null,
    draftError: null,
    modelSwitchRequestId: null,
    modelSwitchPending: false,
    modelSwitchStage: "idle",
    taskRuntimeByTaskId: {},
    taskUiByTaskId: {},
    taskConfigOptionsByTaskId: {},
    taskConfigOptionsStatusByTaskId: {},
    taskUnreadByTaskId: {},
    optimisticTaskListByTaskId: {},
    groupedDraftTask: null,
    draftCreateSource: "session",
    promotedGroupedDraftTaskByTaskId: {},
    selectedProvider,
    selectedSupplierKey: buildNativeSupplierKey(selectedProvider),
    isGhostSupplier: false,
    supplierMismatchReason: null,
    configOptions: null,
    configOptionsStatus: "idle",
    slashCommands: [],
    taskListVersion: 0,
    taskListCache: null,
    draftFocusVersion: 0,
  };
}

const DEFAULT_WORKSPACE_STATE = createDefaultWorkspaceState(FALLBACK_PROVIDER);

export function getDefaultWorkspaceState(): WorkspaceOrvletUIState {
  // With a single Orvlet agent provider the default state never varies. Return a stable reference so consecutive
  // selector reads of a workspace without its own bucket do not produce different snapshots.
  return DEFAULT_WORKSPACE_STATE;
}
