import type { AppProps } from "@/app-shell/types.js";
import { App } from "@/App.js";
import { ScopedErrorBoundary } from "@/ErrorBoundary.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import type { RootProps } from "@/root/types.js";
import { WorkspaceSettingsLayer } from "@/root/WorkspaceSettingsLayer.js";
import { useOpenTaskFromSettingsRoute } from "@/root/useOpenTaskFromSettingsRoute.js";
import type { IServiceAccessor } from "@orvlet/services";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { memo, useEffect } from "react";

const StableWorkspaceApp = memo(App);

interface RootWorkspaceContentProps {
  workspaceScopedServices: IServiceAccessor;
  workspaceShellPath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  activeWorkspacePath: string | null;
  isSettingsTabActive: boolean;
  handleConnectRemote: AppProps["onConnectRemote"];
  handleSelectRemoteProject: AppProps["onSelectRemoteProject"];
  handleCancelRemoteProject: AppProps["onCancelRemoteProject"];
  handleReconnectRemoteWorkspace: AppProps["onReconnectRemoteWorkspace"];
  handleCreateTask: AppProps["onCreateTask"];
  handleCreateConversationTask: NonNullable<AppProps["onCreateConversationTask"]>;
  handleResolveConversationWorkspace: NonNullable<AppProps["onResolveConversationWorkspace"]>;
  handleOpenWorkspace: AppProps["onOpenWorkspace"];
  handleOpenFolderFromWorkspaceMenu: AppProps["onOpenFolderFromWorkspaceMenu"];
  handleOpenProjectFolderPath?: AppProps["onOpenProjectFolderPath"];
  handleOpenRemoteWorkspace?: AppProps["onOpenRemoteWorkspace"];
  handleCreateScratchWorkspace: AppProps["onCreateScratchWorkspace"];
  remoteConnectionInProgress?: AppProps["remoteConnectionInProgress"];
  remoteWorkspaceSessions: NonNullable<AppProps["remoteWorkspaceSessions"]>;
  allowRemoteWorkspace: NonNullable<RootProps["allowRemoteWorkspace"]>;
  handleBackFromSettings: () => void;
  reconnectingRemoteWorkspaceKeys: AppProps["reconnectingRemoteWorkspaceKeys"];
  remoteWorkspaceErrorByWorkspaceKey: AppProps["remoteWorkspaceErrorByWorkspaceKey"];
  reconnectingRemoteWorkspaceLogsByWorkspaceKey: AppProps["reconnectingRemoteWorkspaceLogsByWorkspaceKey"];
  remoteConnectionLogs?: AppProps["remoteConnectionLogs"];
  allowOpenWorkspace: NonNullable<RootProps["allowOpenWorkspace"]>;
  isDesktop?: RootProps["isDesktop"];
  isMacDesktop?: RootProps["isMacDesktop"];
  supportsEmbeddedBrowser: NonNullable<RootProps["supportsEmbeddedBrowser"]>;
}

export function RootWorkspaceContent({
  workspaceScopedServices,
  workspaceShellPath,
  workspaceIdentity,
  workspaceRemoteSessionId,
  activeWorkspacePath,
  isSettingsTabActive,
  handleConnectRemote,
  handleSelectRemoteProject,
  handleCancelRemoteProject,
  handleReconnectRemoteWorkspace,
  handleCreateTask,
  handleCreateConversationTask,
  handleResolveConversationWorkspace,
  handleOpenWorkspace,
  handleOpenFolderFromWorkspaceMenu,
  handleOpenProjectFolderPath,
  handleOpenRemoteWorkspace,
  handleCreateScratchWorkspace,
  remoteConnectionInProgress,
  remoteWorkspaceSessions,
  allowRemoteWorkspace,
  handleBackFromSettings,
  reconnectingRemoteWorkspaceKeys,
  remoteWorkspaceErrorByWorkspaceKey,
  reconnectingRemoteWorkspaceLogsByWorkspaceKey,
  remoteConnectionLogs,
  allowOpenWorkspace,
  isDesktop,
  isMacDesktop,
  supportsEmbeddedBrowser,
}: RootWorkspaceContentProps) {
  const workspaceKey = workspaceIdentity?.trim() || workspaceShellPath;
  // Open from Settings leaves Settings to the task's own workspace (specs/dots.md, Activity).
  useOpenTaskFromSettingsRoute({
    isSettingsActive: isSettingsTabActive,
    tabStore: useTabStoreApi(),
    backToPreviousWorkspace: handleBackFromSettings,
  });

  useEffect(() => {
    logger.info("[RootWorkspaceContent] settings layer visibility changed", {
      isSettingsTabActive,
      workspaceShellPath,
      workspaceHiddenByLayout: false,
    });
  }, [isSettingsTabActive, workspaceShellPath]);

  return (
    <>
      <div
        // The shell stays visible and its sidebar usable while Settings covers the content column; the shell marks
        // its own content column inert so hidden permission cards cannot take focus from the settings form.
        className="h-full"
        data-root-workspace-surface={isSettingsTabActive ? "inert" : "interactive"}
      >
        {/* Previously, the whole page was replaced directly through a conditional branch before rendering App; when settings were closed, the main UI would unmount the entire tree and rebuild it.
            Local UI state such as the chat area and terminal would be treated as a "re-enter workspace".
            Changed to keeping the workspace shell layer mounted, with only the settings page overlaid on top.
            Also, previously workspacePath was used as a key, so when switching workspaces the entire sidebar and task list were unmounted and rebuilt,
            What users saw was the list flashing, with many mount/unmount entries in the log.
            Now the App instance stays continuous and only local state is synchronized internally according to the requested workspace, so closing settings and switching workspaces no longer triggers a full tree reload.
            We cannot simply use hidden when switching to the settings page to hide the underlying workspace shell with display:none.
            The sidebar settings entry itself hosts a Radix DropdownMenu; when the anchor node suddenly leaves the layout while the menu's close animation is still running,
            Floating UI briefly loses its positioning reference, so the menu content first flashes to the upper-left corner and then disappears.
            Previously visibility:hidden was used here; although geometric information can be retained, on some platforms the entire workspace shell is switched to visibility:hidden.
            That is perceived as a visible toggle of the sidebar, and switching to settings easily feels like "coming from the left".
            Change this to opacity-0 + pointer-events-none: keep the layout and the menu anchor point so the DropdownMenu still has a reference point,
            and at the same time turn the visible/invisible hard switch into a stable transparent overlay, reducing sidebar flicker.
            If hidden is misused, the workspace tree is still mounted, but the quickpick items inherit display:none,
            and when the user presses Cmd/Ctrl+K on the settings page the state is open but completely invisible, so the layout must remain occupied while interaction is disabled.
            Using only opacity and pointer-events still lets the underlying permission/AskUserQuestion card autofocus
            and take focus from the settings form; while the settings page is overlaid, the entire workspace must be marked inert, and interaction is restored once the user returns. */}
        <ServiceProvider services={workspaceScopedServices}>
          <ScopedErrorBoundary
            scope="workspace-app"
            resetKeys={[workspaceKey]}
            variant="panel"
            className="h-full"
          >
            <StableWorkspaceApp
              services={workspaceScopedServices}
              onConnectRemote={handleConnectRemote}
              onSelectRemoteProject={handleSelectRemoteProject}
              onCancelRemoteProject={handleCancelRemoteProject}
              onReconnectRemoteWorkspace={handleReconnectRemoteWorkspace}
              reconnectingRemoteWorkspaceKeys={reconnectingRemoteWorkspaceKeys}
              remoteWorkspaceErrorByWorkspaceKey={remoteWorkspaceErrorByWorkspaceKey}
              reconnectingRemoteWorkspaceLogsByWorkspaceKey={
                reconnectingRemoteWorkspaceLogsByWorkspaceKey
              }
              remoteConnectionLogs={remoteConnectionLogs}
              workspaceAbsPath={workspaceShellPath}
              workspaceRemoteSessionId={workspaceRemoteSessionId}
              workspaceIdentity={workspaceIdentity}
              onCreateTask={handleCreateTask}
              onCreateConversationTask={handleCreateConversationTask}
              onResolveConversationWorkspace={handleResolveConversationWorkspace}
              onOpenWorkspace={handleOpenWorkspace}
              onOpenFolderFromWorkspaceMenu={handleOpenFolderFromWorkspaceMenu}
              onOpenProjectFolderPath={handleOpenProjectFolderPath}
              onOpenRemoteWorkspace={handleOpenRemoteWorkspace}
              onCreateScratchWorkspace={handleCreateScratchWorkspace}
              remoteConnectionInProgress={remoteConnectionInProgress}
              onReturnToWorkspace={handleBackFromSettings}
              allowOpenWorkspace={allowOpenWorkspace}
              allowRemoteWorkspace={allowRemoteWorkspace}
              remoteWorkspaceSessions={remoteWorkspaceSessions}
              isWorkspaceVisible={!isSettingsTabActive}
              isDesktop={isDesktop}
              isMacDesktop={isMacDesktop}
              supportsEmbeddedBrowser={supportsEmbeddedBrowser}
            />
          </ScopedErrorBoundary>
        </ServiceProvider>
      </div>

      {isSettingsTabActive ? (
        <ScopedErrorBoundary
          scope="workspace-settings-layer"
          resetKeys={[workspaceKey, isSettingsTabActive]}
          variant="panel"
          className="absolute inset-0 z-10"
        >
          <WorkspaceSettingsLayer
            workspaceScopedServices={workspaceScopedServices}
            isDesktop={isDesktop}
            isMacDesktop={isMacDesktop}
            captionWorkspacePath={activeWorkspacePath}
            onBack={activeWorkspacePath ? handleBackFromSettings : undefined}
            onCreateTask={handleCreateTask}
            onOpenWorkspace={handleOpenWorkspace}
            allowOpenWorkspace={allowOpenWorkspace}
          />
        </ScopedErrorBoundary>
      ) : null}
    </>
  );
}
