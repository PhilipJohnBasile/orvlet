import type { SidePaneDock } from "@/lib/sidePaneRegionLayoutStore.js";
import type { WorkspaceHeaderMenuEntry } from "@/WorkspaceHeaderSections/WorkspaceToolsMenu.js";
import type {
  OrvletTaskMeta,
  OrvletProvider,
  OrvletTaskChangeSummary,
  EditorInfo,
  GitRepositorySummary,
  RemoteTarget,
} from "@orvlet/shared";

export interface WorkspaceHeaderState {
  selectedProvider: OrvletProvider;
}

export type WorkspaceHeaderVariant = "task" | "draft";

export interface WorkspaceHeaderReloadSessionOptions {
  resumeTaskId?: string | null;
  provider?: OrvletProvider | null;
}

export interface WorkspaceHeaderTitleSectionProps {
  variant?: WorkspaceHeaderVariant;
  readOnlyReason?: string;
  workspaceAbsPath: string;
  remoteSessionId?: string;
  workspaceIdentity?: string;
  remoteTarget?: RemoteTarget;
  localWorkspacePath?: string;
  projectName: string;
  activeTaskTitle: string;
  activeTaskChangeSummary?: OrvletTaskChangeSummary | null;
  activeTaskId: string | null;
  activeTraceId: string | null;
  activeSessionId: string | null;
  activeTaskProvider: OrvletProvider | null;
  resolvedActiveTaskMeta?: OrvletTaskMeta | null;
  gitSummary: GitRepositorySummary;
  gitDirtyFileCount: number;
  sessionLogPath: string | null;
  nativeSessionLogProvider: OrvletProvider | null;
  nativeSessionLogPath: string | null;
  nativeSessionLogExists: boolean;
  nativeSessionLogLoading: boolean;
  onReloadSession?: (options?: WorkspaceHeaderReloadSessionOptions) => void | Promise<void>;
  reloadSessionDisabled?: boolean;
  reloadSessionPending?: boolean;
  onRefreshGit: () => void;
  workspaceHeaderState: WorkspaceHeaderState;
  isMacDesktop?: boolean;
  isMacFullscreen?: boolean;
  simplifyForNarrowRemote?: boolean;
  selectedEditor: EditorInfo | null;
  compact?: boolean;
}

export interface WorkspaceHeaderActionSectionProps {
  activeTaskId?: string | null;
  variant?: WorkspaceHeaderVariant;
  readOnlyReason?: string;
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
  isDesktop?: boolean;
  isTerminalOpen: boolean;
  isSidePaneOpen: boolean;
  sidePaneDock: SidePaneDock;
  onToggleTerminal: () => void;
  /** Work chat side pane (specs/bot-rooms.md, slice 1g). */
  isWorkChatOpen?: boolean;
  onToggleWorkChat?: () => void;
  onToggleSidePane: () => void;
  /** Keep the side-pane toggle visible in the WindowBar even while the side pane is open (full-width WindowBar layout). */
  alwaysShowSidePaneToggle?: boolean;
  toggleSidePaneShortcutLabel?: string;
  onSelectedEditorChange?: (editor: EditorInfo | null) => void;
  simplifyForNarrowRemote?: boolean;
  hideHelpMenu?: boolean;
  /** Entries of the labeled Panels menu: Files, Changes, Terminal, Run & Debug, Preview. */
  toolsEntries?: readonly WorkspaceHeaderMenuEntry[];
  /** Entries other header controls contribute to the labeled More menu (the area placement moves at narrow widths). */
  extraMoreEntries?: readonly WorkspaceHeaderMenuEntry[];
}
