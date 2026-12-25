import { HeaderMoreEntriesContext } from "@/WorkspaceHeaderSections/headerMoreEntriesContext.js";
import type {
  OrvletProvider,
  OrvletTaskMeta,
  OrvletTaskChangeSummary,
  EditorInfo,
  GitRepositorySummary,
  RemoteTarget,
  UserInfo,
} from "@orvlet/shared";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { TID_WORKSPACE_HEADER } from "@orvlet/shared";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import { cn } from "@/components/lib/utils.js";
import {
  WorkspaceHeaderActionSection,
  type WorkspaceHeaderState,
  WorkspaceHeaderTitleSection,
} from "@/WorkspaceHeaderSections.js";
import type { WorkspaceHeaderVariant } from "@/WorkspaceHeaderSections/shared.js";
import type { WorkspaceHeaderMenuEntry } from "@/WorkspaceHeaderSections/WorkspaceToolsMenu.js";
import { WindowBar } from "@/app-shell/WindowBar.js";
import { windowControlsPaddingClass } from "@/lib/windowControlsInset.js";
import type { SidePaneDock } from "@/lib/sidePaneRegionLayoutStore.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";

export function WorkspaceHeader({
  variant = "task",
  areaControls,
  councilSlot,

  draftDropTargetController,
  readOnlyReason,
  workspaceAbsPath,
  remoteSessionId,
  workspaceIdentity,
  remoteTarget,
  localWorkspacePath,
  projectName,
  activeTaskTitle,
  activeTaskChangeSummary,
  activeTaskId,
  activeTraceId,
  activeSessionId,
  activeTaskProvider,
  resolvedActiveTaskMeta,
  sessionLogPath,
  nativeSessionLogProvider,
  nativeSessionLogPath,
  nativeSessionLogExists,
  nativeSessionLogLoading,
  workspaceHeaderState,
  gitSummary,
  gitDirtyFileCount,
  isMacDesktop,
  isMacFullscreen,

  isDesktop,
  simplifyForNarrowRemote = false,
  isSidebarVisible,
  isTerminalOpen,
  isSidePaneOpen,
  sidePaneDock,
  onRefreshGit,
  onToggleTerminal,
  isWorkChatOpen = false,
  onToggleWorkChat,
  onToggleSidePane,
  alwaysShowSidePaneToggle = false,
  toggleSidePaneShortcutLabel,
  onReloadSession,
  reloadSessionDisabled,
  reloadSessionPending,
  modeSwitch,
  toolsEntries,
  extraMoreEntries,
}: {
  variant?: WorkspaceHeaderVariant;
  /** The Chat | Code switch (and layout controls): the task view's mode control lives in this one bar. */
  modeSwitch?: ReactNode;
  /** Entries of the labeled Panels menu. */
  toolsEntries?: readonly WorkspaceHeaderMenuEntry[];
  /** Additional labeled actions (such as Chat layout actions) surfaced in More when the header narrows. */
  extraMoreEntries?: readonly WorkspaceHeaderMenuEntry[];
  areaControls?: ReactNode;
  /** Optional workbench council header strip and drawer toggle slot. */
  councilSlot?: ReactNode;
  draftDropTargetController?: ConversationDropTargetController | null;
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
  user?: UserInfo | null;
  activeTraceId: string | null;
  activeSessionId: string | null;
  activeTaskProvider: OrvletProvider | null;
  resolvedActiveTaskMeta?: OrvletTaskMeta | null;
  sessionLogPath: string | null;
  nativeSessionLogProvider: OrvletProvider | null;
  nativeSessionLogPath: string | null;
  nativeSessionLogExists: boolean;
  nativeSessionLogLoading: boolean;
  workspaceHeaderState: WorkspaceHeaderState;
  gitSummary: GitRepositorySummary;
  gitDirtyFileCount: number;
  isMacDesktop?: boolean;
  isMacFullscreen?: boolean;
  reserveWindowControls?: boolean;
  isDesktop?: boolean;
  simplifyForNarrowRemote?: boolean;
  isSidebarVisible: boolean;
  isTerminalOpen: boolean;
  isSidePaneOpen: boolean;
  sidePaneDock: SidePaneDock;
  onRefreshGit: () => void;
  onToggleTerminal: () => void;
  isWorkChatOpen?: boolean;
  onToggleWorkChat?: () => void;
  onToggleBrowser: () => void;
  onToggleSidePane: () => void;
  alwaysShowSidePaneToggle?: boolean;
  toggleSidePaneShortcutLabel?: string;
  onReloadSession: (options?: {
    resumeTaskId?: string | null;
    provider?: OrvletProvider | null;
  }) => void | Promise<void>;
  reloadSessionDisabled?: boolean;
  reloadSessionPending?: boolean;
  onCreateTask: () => void;
  onOpenWorkspace: () => void;
  allowOpenWorkspace?: boolean;
}) {
  const [selectedEditor, setSelectedEditor] = useState<EditorInfo | null>(null);
  // Entries that header controls list in More, keyed by the control that registered them.
  const [registeredMoreEntries, setRegisteredMoreEntries] = useState<
    Readonly<Record<string, WorkspaceHeaderMenuEntry[]>>
  >({});
  const registerMoreEntries = useCallback((source: string, entries: WorkspaceHeaderMenuEntry[]) => {
    setRegisteredMoreEntries((current) => {
      if (entries.length === 0 && !(source in current)) return current;
      const next = { ...current };
      if (entries.length === 0) delete next[source];
      else next[source] = entries;
      return next;
    });
  }, []);
  const areaMoreEntries = useMemo(
    () => Object.values(registeredMoreEntries).flat(),
    [registeredMoreEntries],
  );
  const readOnlyTaskWindow = variant === "task" && isTaskWindow();
  const effectiveReadOnlyReason =
    readOnlyReason ?? (readOnlyTaskWindow ? "This task window is read-only." : undefined);
  const shouldOffsetHeaderForWindowControls = !isSidebarVisible;

  const headerWindowControlsPaddingClass: string | false = shouldOffsetHeaderForWindowControls
    ? windowControlsPaddingClass({ isMacDesktop, isMacFullscreen })
    : false;

  return (
    <WindowBar
      testId={TID_WORKSPACE_HEADER}
      containerClassName="@container/workspace-header"
      dataAttributes={{ "data-workspace-header-variant": variant }}
      className={cn(
        // Large session resize trace: showing titlebar padding; the animation triggers a non-composited scrollbar-color animation.
        // Explicitly limit transition-property to padding, avoiding duration-300 falling back to the default all.
        "overflow-hidden transition-[padding] duration-300",
        // After the previous caption menu is removed, the zero right margin can no longer be cleared, otherwise the terminal button will stick to the panel boundary.
        headerWindowControlsPaddingClass,
      )}
      leading={modeSwitch}
      showLeadingDivider={Boolean(modeSwitch && variant === "task")}
      title={
        variant === "task" ? (
          <WorkspaceHeaderTitleSection
            variant={variant}
            readOnlyReason={effectiveReadOnlyReason}
            workspaceAbsPath={workspaceAbsPath}
            remoteSessionId={remoteSessionId}
            workspaceIdentity={workspaceIdentity}
            remoteTarget={remoteTarget}
            localWorkspacePath={localWorkspacePath}
            projectName={projectName}
            activeTaskTitle={activeTaskTitle}
            activeTaskChangeSummary={activeTaskChangeSummary}
            activeTaskId={activeTaskId}
            activeTraceId={activeTraceId}
            activeSessionId={activeSessionId}
            activeTaskProvider={activeTaskProvider}
            resolvedActiveTaskMeta={resolvedActiveTaskMeta}
            gitSummary={gitSummary}
            gitDirtyFileCount={gitDirtyFileCount}
            sessionLogPath={sessionLogPath}
            nativeSessionLogProvider={nativeSessionLogProvider}
            nativeSessionLogPath={nativeSessionLogPath}
            nativeSessionLogExists={nativeSessionLogExists}
            nativeSessionLogLoading={nativeSessionLogLoading}
            workspaceHeaderState={workspaceHeaderState}
            isMacDesktop={isMacDesktop}
            isMacFullscreen={isMacFullscreen}
            simplifyForNarrowRemote={simplifyForNarrowRemote}
            selectedEditor={selectedEditor}
            onReloadSession={onReloadSession}
            reloadSessionDisabled={reloadSessionDisabled}
            reloadSessionPending={reloadSessionPending}
            onRefreshGit={onRefreshGit}
          />
        ) : (
          <div className="min-w-0 flex-1" aria-hidden="true" />
        )
      }
      actions={
        <HeaderMoreEntriesContext.Provider value={registerMoreEntries}>
          {areaControls}
          {councilSlot ? (
            <div
              data-testid="workspace-header-council-slot"
              className="flex shrink-0 items-center [app-region:no-drag]"
            >
              {councilSlot}
            </div>
          ) : null}
          {readOnlyTaskWindow ? (
            <span
              data-testid="task-window-read-only-indicator"
              role="status"
              className="shrink-0 rounded-full border border-border/60 bg-muted px-2 py-0.5 text-ui-xs font-medium text-muted-foreground"
            >
              Read-only
            </span>
          ) : null}
          <WorkspaceHeaderActionSection
            activeTaskId={activeTaskId}
            variant={variant}
            readOnlyReason={effectiveReadOnlyReason}
            workspaceAbsPath={workspaceAbsPath}
            workspaceIdentity={workspaceIdentity}
            remoteSessionId={remoteSessionId}
            remoteTarget={remoteTarget}
            isDesktop={isDesktop}
            isTerminalOpen={isTerminalOpen}
            isWorkChatOpen={isWorkChatOpen}
            onToggleWorkChat={onToggleWorkChat}
            isSidePaneOpen={isSidePaneOpen}
            sidePaneDock={sidePaneDock}
            onToggleTerminal={onToggleTerminal}
            onToggleSidePane={onToggleSidePane}
            alwaysShowSidePaneToggle={alwaysShowSidePaneToggle}
            toggleSidePaneShortcutLabel={toggleSidePaneShortcutLabel}
            simplifyForNarrowRemote={simplifyForNarrowRemote}
            hideHelpMenu={false}
            toolsEntries={toolsEntries}
            extraMoreEntries={[...(extraMoreEntries ?? []), ...areaMoreEntries]}
            onSelectedEditorChange={setSelectedEditor}
          />
        </HeaderMoreEntriesContext.Provider>
      }
    >
      {variant === "draft" && draftDropTargetController?.active ? (
        <div
          className="absolute inset-0 z-40 bg-accent/55 backdrop-blur-sm pointer-events-auto [app-region:no-drag]"
          data-testid="new-task-draft-drop-mask"
          onDragOver={draftDropTargetController.onDragOver}
          onDragLeave={draftDropTargetController.onDragLeave}
          onDrop={draftDropTargetController.onDrop}
        />
      ) : null}
    </WindowBar>
  );
}
