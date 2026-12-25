import { WorkspaceEditorButtonGroup } from "@/WorkspaceEditorButtonGroup.js";
import { WorkspaceSidePaneToggleButton } from "@/WorkspaceSidePaneToggleButton.js";
import { WorkspaceTerminalToggleButton } from "@/WorkspaceTerminalToggleButton.js";
import type { WorkspaceHeaderActionSectionProps } from "@/WorkspaceHeaderSections/shared.js";
import { WorkspaceHelpMenuButton, WorkspaceHelpSubMenu } from "@/WorkspaceHelpMenuButton.js";
import { EnvironmentHeaderBar } from "@/environments/EnvironmentHeaderBar.js";
import {
  useWorkChatAttention,
  WorkspaceWorkChatToggleButton,
} from "@/work-chat/WorkspaceWorkChatToggleButton.js";
import {
  WorkspaceHeaderMoreMenu,
  WorkspaceToolsMenuButton,
  type WorkspaceHeaderMenuEntry,
} from "@/WorkspaceHeaderSections/WorkspaceToolsMenu.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { requestOpenInEditor } from "@/lib/openInEditorRequest.js";
import { ExternalLinkIcon, MessagesSquareIcon, SquareTerminalIcon } from "lucide-react";

/** Below this header width Panels and Terminal move into the More menu so the breadcrumb stays legible while keeping them visible on 1280px windows (1015px header with 264px sidebar). */
const WIDE_ONLY = "@max-[960px]/workspace-header:hidden";
/** Below this width lower-frequency actions (Open in editor, Help) move into More so the breadcrumb stays readable at 1280px. */
const EXTRA_WIDE_ONLY = "@max-[1120px]/workspace-header:hidden";

export type { WorkspaceHeaderActionSectionProps } from "@/WorkspaceHeaderSections/shared.js";

export function WorkspaceHeaderActionSection({
  variant = "task",
  readOnlyReason,
  workspaceAbsPath,
  workspaceIdentity,
  activeTaskId,
  remoteSessionId,
  remoteTarget,
  isDesktop,
  isTerminalOpen,
  isSidePaneOpen,
  sidePaneDock,
  onToggleTerminal,
  isWorkChatOpen = false,
  onToggleWorkChat,
  onToggleSidePane,
  alwaysShowSidePaneToggle = false,
  toggleSidePaneShortcutLabel,
  onSelectedEditorChange,
  simplifyForNarrowRemote = false,
  hideHelpMenu = false,
  toolsEntries = [],
  extraMoreEntries = [],
}: WorkspaceHeaderActionSectionProps) {
  const workChatAttention = useWorkChatAttention({
    workspaceAbsPath,
    workspaceIdentity,
  });
  const workChatEntryLabel = workChatAttention.hasPendingApproval && !isWorkChatOpen
    ? "Work chat (approval needed)"
    : workChatAttention.hasUnreadMessages && !isWorkChatOpen
      ? "Work chat (unread)"
      : "Work chat";
  const moreEntries: WorkspaceHeaderMenuEntry[] = [
    // Below the bar's width the Open in editor button collapses; the same action stays in this labeled menu.
    ...(variant === "task"
      ? [
          {
            id: "open-in-editor",
            label: "Open in editor",
            icon: ExternalLinkIcon,
            onSelect: () => void requestOpenInEditor(),
            ...(readOnlyReason ? { disabledReason: readOnlyReason } : {}),
          },
        ]
      : []),
    {
      id: "terminal",
      label: "Terminal",
      icon: SquareTerminalIcon,
      onSelect: onToggleTerminal,
      active: isTerminalOpen,
      ...(readOnlyReason ? { disabledReason: readOnlyReason } : {}),
    },
    ...(onToggleWorkChat && isLocalAuthoringTarget({ workspaceIdentity })
      ? [
          {
            id: "work-chat",
            label: workChatEntryLabel,
            icon: MessagesSquareIcon,
            onSelect: onToggleWorkChat,
            active: isWorkChatOpen,
          },
        ]
      : []),
  ];
  // Below 940px the Open in editor and Panels buttons move into the labeled More menu so opening the side pane never
  // crushes the breadcrumb or truncates button labels.
  const panelEntries: WorkspaceHeaderMenuEntry[] =
    toolsEntries.length > 0
      ? toolsEntries
          .filter((entry) => !moreEntries.some((existing) => existing.label === entry.label))
          .map((entry) => ({ ...entry, id: `panel-${entry.id}` }))
      : [];
  return (
    <div className="flex shrink-0 items-center gap-0.5 [app-region:no-drag]">
      {variant === "task" ? (
        <WorkspaceEditorButtonGroup
          disabledReason={readOnlyReason}
          workspaceAbsPath={workspaceAbsPath}
          workspaceIdentity={workspaceIdentity}
          remoteTarget={remoteTarget}
          onSelectedEditorChange={onSelectedEditorChange}
          // Lower-frequency actions collapse into More before the workspace/task breadcrumb truncates.
          className={EXTRA_WIDE_ONLY}
          menuTriggerClassName={EXTRA_WIDE_ONLY}
        />
      ) : null}
      {!simplifyForNarrowRemote ? (
        <>
          {/* Project environment actions and dev servers (specs/project-environments.md). The bar
              collapses its own action buttons; its panel trigger stays visible as the anchor. */}
          <EnvironmentHeaderBar
            workspaceAbsPath={workspaceAbsPath}
            workspaceIdentity={workspaceIdentity}
            disabledReason={readOnlyReason}
            taskId={activeTaskId}
            remoteSessionId={remoteSessionId}
          />
          {toolsEntries.length > 0 ? <WorkspaceToolsMenuButton entries={toolsEntries} className={WIDE_ONLY} /> : null}
          {/* The remote control of the mobile end head space is too narrow, the terminal entrance here will compete with the core operations.*/}
          <WorkspaceTerminalToggleButton
            isTerminalOpen={isTerminalOpen}
            onToggleTerminal={onToggleTerminal}
            disabledReason={readOnlyReason}
            showLabel
            className={WIDE_ONLY}
          />
          {onToggleWorkChat ? (
            <WorkspaceWorkChatToggleButton
              workspaceAbsPath={workspaceAbsPath}
              workspaceIdentity={workspaceIdentity}
              isWorkChatOpen={isWorkChatOpen}
              onToggleWorkChat={onToggleWorkChat}
              disabledReason={readOnlyReason}
              showLabel
              className={EXTRA_WIDE_ONLY}
            />
          ) : null}
          {!hideHelpMenu ? (
            <WorkspaceHelpMenuButton
              showLabel
              isDesktop={Boolean(isDesktop)}
              // Below the extra-wide width Help moves into the labeled More menu (never icon-only, never missing).
              className={EXTRA_WIDE_ONLY}
            />
          ) : null}
          <WorkspaceHeaderMoreMenu
            entries={[...moreEntries, ...panelEntries, ...extraMoreEntries]}
            className="@min-[1121px]/workspace-header:hidden"
          >
            {/* Help leaves the bar with the other secondary actions; its menu (docs, Report an issue, desktop entries) stays here. */}
            {!hideHelpMenu ? <WorkspaceHelpSubMenu isDesktop={Boolean(isDesktop)} /> : null}
          </WorkspaceHeaderMoreMenu>
        </>
      ) : null}
      {/* Remote control mobile end only keeps the symbols, avoiding diff The numbers put the button width leading to the title crowded. */}
      {!isSidePaneOpen || alwaysShowSidePaneToggle ? (
        <WorkspaceSidePaneToggleButton
          isSidePaneOpen={isSidePaneOpen}
          dock={sidePaneDock}
          onToggleSidePane={onToggleSidePane}
          shortcutLabel={toggleSidePaneShortcutLabel}
        />
      ) : null}
    </div>
  );
}
