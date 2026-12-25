import type { IPlatformService, UserInfo } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import type { ReactNode } from "react";
import type { CreateTaskRequest } from "@/app-shell/types.js";

export interface RootProps {
  services: IServiceAccessor;
  platform: IPlatformService;
  /** Whether the main process entry goes through the project selection page */
  initialWorkspaceAbsPath?: string;
  /** App-owned workspace display category; no real project. */
  initialWorkspacePurpose?: import("@orvlet/shared").WorkspacePurpose;
  /** Exactly when the desktop starts, an active local workspace is unavailable; only for this renderer's lifecycle. */
  unavailableWorkspacePath?: string;
  /** Initial workspace identifier key; remote workspaces must pass it in */
  initialWorkspaceIdentity?: string;
  /** Initial task to open, entered from the full task list */
  initialTaskId?: string;
  /** True for the Electron renderer, to enable the title bar */
  isDesktop?: boolean;
  /** The macOS desktop app needs to reserve the safe area for the traffic-light buttons */
  isMacDesktop?: boolean;
  /** Return to the tab page when the last one is closed: true for the first window, false for a new window */
  restoreSession?: boolean;
  /** Whether to allow access to local settings services; false for remote windows */
  supportsSettings?: boolean;
  /** Whether the current shell allows switching workspace/New Workspace */
  allowOpenWorkspace?: boolean;
  /** Prefer the server-side directory browser; regular Web mode cannot rely on the system directory selection dialog */
  preferDirectoryBrowser?: boolean;
  /** Whether the Electron embedded browser side pane is supported; desktop only */
  supportsEmbeddedBrowser?: boolean;
  /** Whether to enable remote workspace capabilities; regular Web mode initially supports only local server workspaces */
  allowRemoteWorkspace?: boolean;
  /** Non-desktop entry workspace continues to show loading before injection; not used on desktop */
  initialWorkspaceLoadingFallback?: ReactNode;
  /** Assistant code-comment Card gray; default closed, while closed, the original is kept directive. */
  assistantCodeCommentCardsEnabled?: boolean;
  /** Web workbench only: update document.title with live task status and title. */
  statusFirstWindowTitle?: boolean;
}

export interface WorkspaceSettingsLayerProps {
  workspaceScopedServices?: IServiceAccessor;
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  captionWorkspacePath?: string | null;
  onBack?: () => void;
  onCreateTask?: (request?: CreateTaskRequest) => void;
  onOpenWorkspace?: () => void;
  allowOpenWorkspace?: RootProps["allowOpenWorkspace"];
  onLogin?: () => void;
  onLogout?: () => void;
  user?: UserInfo | null;
}
