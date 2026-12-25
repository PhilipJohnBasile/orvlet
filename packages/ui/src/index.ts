export { App } from "./App.js";
export { AppErrorBoundary, ScopedErrorBoundary } from "./ErrorBoundary.js";
export type { ScopedErrorBoundaryVariant } from "./ErrorBoundary.js";
export { Button, buttonVariants } from "./components/ui/button.js";
export { DesktopWindowFrame } from "./DesktopWindowFrame.js";
export {
  AssistantCodeCommentFeatureProvider,
  useAssistantCodeCommentFeatureEnabled,
} from "./AssistantCodeCommentFeatureProvider.js";
export { Root } from "./Root.js";
export { ConfirmDialogHost } from "./ConfirmDialog.js";
export { Terminal } from "./Terminal.js";
export { GitGraphPane } from "./git-graph/GitGraphPane.js";
export { layoutGitGraph } from "./git-graph/layout.js";
export type {
  GitGraphCommit,
  GitGraphLayout,
  GitGraphLayoutEdge,
  GitGraphLayoutOptions,
  GitGraphLayoutRow,
  GitGraphRef,
  GitGraphRefKind,
} from "./git-graph/layout.js";
export { SSHDialog, RemoteConnectionDialog } from "./SSHDialog.js";
export { useTheme } from "./useTheme.js";
export { applyBootTheme } from "./lib/appearancePreferences.js";
export type { Theme } from "./useTheme.js";
export { useTestActions } from "./test-actions.js";
export type { TestActions } from "./test-actions.js";
export { StoreProvider, useOrvletStore } from "./store/StoreProvider.js";
export type { OrvletState } from "./store/index.js";
export {
  bindRemoteWorkspacePath,
  getRemoteWorkspaceSession,
  registerBaseWorkspaceServices,
  registerRemoteWorkspaceSession,
  unbindRemoteWorkspacePath,
  unregisterRemoteWorkspaceSession,
  useRemoteWorkspaceSessionStore,
} from "./store/remoteWorkspaceSessionStore.js";
export {
  REMOTE_WORKSPACE_DISCONNECTED_ERROR_CODE,
  createRemoteWorkspaceDisconnectedError,
} from "./lib/remoteWorkspaceServiceError.js";

// Hooks — unified service and platform operating access level

export { OrvletIntlProvider, useOrvletIntl } from "./i18n/index.js";
export { ResourceManagerApp } from "./resource-manager/ResourceManagerApp.js";
// Quick Entry panel (specs/desktop-windows.md).
export { QuickEntryPanel } from "./quick-entry/QuickEntryPanel.js";
export { CompanionPetOverlay } from "./companion/CompanionPetOverlay.js";
export type {
  ResourceManagerAppProps,
  ResourceManagerTab,
} from "./resource-manager/ResourceManagerApp.js";
export type { IntlInstance } from "./i18n/index.js";
export {
  FileDisplayInline,
  createFileDisplayDom,
  getFileDisplayPath,
  resolveFileDisplayDescriptor,
  setDefaultFileDisplayBasePath,
} from "./lib/fileDisplay.js";
export type { FileDisplayDescriptor, FileDisplayOptions } from "./lib/fileDisplay.js";
export { playTaskNotificationSound } from "./lib/taskNotificationSound.js";
export {
  applyUiFontSizePx,
  loadUiFontSizePx,
  subscribeToUiFontSizeStorageChanges,
} from "./lib/uiFontSize.js";
export { GlobalDatabaseStartupLoading } from "./root/GlobalDatabaseStartupLoading.js";
export { markStartupPhase, readStartupTrace } from "./lib/startupTrace.js";
export { StartupShell } from "./root/StartupShell.js";
export { getInitialStartupShellSnapshot } from "./root/useStartupShell.js";
export type { StartupTraceMark } from "./lib/startupTrace.js";
export {
  SystemPromptProfileSelector,
  type SystemPromptProfileSelectorProps,
} from "./settings/SystemPromptProfileSelector.js";
export {
  BoundaryListCard,
  type BoundaryKillSwitchUiError,
  type BoundaryKillSwitchUiReport,
  type BoundaryListCardProps,
} from "./safety/BoundaryListCard.js";
export {
  deriveWindowTaskTitleStatus,
  formatStatusFirstWindowTitle,
  useStatusFirstWindowTitle,
  WebWorkbenchWindowTitle,
  type WindowTaskTitleStatus,
} from "./lib/windowTitle.js";


export { installPageTranslationGuard } from "./lib/pageTranslationGuard.js";
