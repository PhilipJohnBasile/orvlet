// Work chat main view (specs/bot-rooms.md, slice 1d): the full-page home of the active local
// project's bot channels — channel column, transcript, roster. The Local Host rooms service
// owns the rooms; this view owns only the owner's read marks (renderer presentation state in
// local storage) and joins member session status from the window's task entries, exactly like
// the Agent Manager's Bot rooms section.
import { useCallback, useMemo, useState } from "react";
import { FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import { PageShell } from "@/components/ui/page-shell.js";
import type { TeamRoomView } from "@orvlet/services";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import {
  TeamRoomsPanel,
  useTeamRoomProfileLoader,
} from "@/agent-manager/AgentManagerTeamRooms.js";
import { agentManagerStatusLabel } from "@/agent-manager/agentManagerText.js";
import { teamBoardProjects } from "@/agent-manager/teamBoardModel.js";
import {
  parseWorkChatLastRead,
  teamRoomTaskKey,
  WORK_CHAT_LAST_READ_STORAGE_KEY,
  workChatLastReadKey,
} from "@/agent-manager/teamRoomsModel.js";
import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { useAgentBoardState } from "@/agent-manager/useAgentBoardState.js";
import {
  WORK_CHAT_LAST_READ_EVENT,
} from "@/work-chat/WorkspaceWorkChatToggleButton.js";
import {
  DEFAULT_WORK_CHAT_THEME,
  parseWorkChatTheme,
  WORK_CHAT_THEME_STORAGE_KEY,
  type WorkChatThemeId,
} from "@/work-chat/workChatThemes.js";
import { WorkChatThemePicker } from "@/work-chat/WorkChatThemePicker.js";

function readStoredTheme(): WorkChatThemeId {
  try {
    return parseWorkChatTheme(window.localStorage.getItem(WORK_CHAT_THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_WORK_CHAT_THEME;
  }
}

function readStoredLastRead(): Map<string, number> {
  try {
    return parseWorkChatLastRead(window.localStorage.getItem(WORK_CHAT_LAST_READ_STORAGE_KEY));
  } catch {
    return new Map();
  }
}

export function WorkChatView({
  workspacePath,
  workspaceIdentity,
  requestedRoomId = null,
  requestedRoomNonce = 0,
  onOpenTask,
  onOpenWorkspace,
  layout = "page",
  onExpand,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  requestedRoomId?: string | null;
  requestedRoomNonce?: number;
  onOpenTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  /** Opens or creates the project Work chat needs; omitted in the side pane. */
  onOpenWorkspace?: () => void;
  /** `page`: the full main view. `pane`: the right side pane column (specs/bot-rooms.md 1g). */
  layout?: "page" | "pane";
  /** Pane only: jump to the full-page view. */
  onExpand?: () => void;
}) {
  const { intl } = useOrvletIntl();
  const format = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.teamRoomsService ?? null;
  const loadProfiles = useTeamRoomProfileLoader();
  const projects = useAgentManagerProjects(format("workspaceSidebar.conversationsSection"));
  const { groups } = useAgentBoardState(projects, format);
  const [lastRead, setLastRead] = useState<Map<string, number>>(readStoredLastRead);
  const [chatTheme, setChatTheme] = useState<WorkChatThemeId>(readStoredTheme);
  const chooseChatTheme = useCallback((id: WorkChatThemeId) => {
    setChatTheme(id);
    try {
      window.localStorage.setItem(WORK_CHAT_THEME_STORAGE_KEY, id);
    } catch (cause) {
      logger.warn("[work-chat] could not store the chat style", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }, []);
  // Full view: the picker sits in the room header. Side pane: style and full view live in the
  // channel row's menu so the thread keeps the height (specs/bot-rooms.md, "Reads like the video").
  const headerActions = layout === "pane" ? null : <WorkChatThemePicker value={chatTheme} onChange={chooseChatTheme} />;
  const paneMenu = layout === "pane" ? { theme: chatTheme, onTheme: chooseChatTheme, ...(onExpand ? { onExpand } : {}) } : undefined;

  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const activeProjects = useMemo(
    () =>
      teamBoardProjects(projects).filter(
        (project) => (project.workspaceIdentity?.trim() || project.workspacePath) === workspaceKey,
      ),
    [projects, workspaceKey],
  );
  const taskStatusByTaskKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of groups) {
      for (const entry of group.entries) {
        if (entry.remoteSessionId) continue;
        map.set(teamRoomTaskKey(entry, entry.taskId), agentManagerStatusLabel(format, entry.status));
      }
    }
    return map;
  }, [format, groups]);

  const activeProject = activeProjects[0] ?? null;
  const markRoomRead = useCallback(
    (room: TeamRoomView) => {
      if (!activeProject) return;
      const latestAt = room.messages[room.messages.length - 1]?.at ?? 0;
      if (latestAt <= 0) return;
      const key = workChatLastReadKey(activeProject, room.id);
      setLastRead((current) => {
        if ((current.get(key) ?? 0) >= latestAt) return current;
        const next = new Map(current);
        next.set(key, latestAt);
        try {
          window.localStorage.setItem(WORK_CHAT_LAST_READ_STORAGE_KEY, JSON.stringify(Object.fromEntries(next)));
          window.dispatchEvent(new CustomEvent(WORK_CHAT_LAST_READ_EVENT));
        } catch (cause) {
          logger.warn("[work-chat] could not store the read mark", {
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }
        return next;
      });
    },
    [activeProject],
  );

  if (!service || !activeProject) {
    return (
      <div className="wc-root flex h-full min-h-0 flex-1 flex-col overflow-y-auto" data-chat-theme={chatTheme}>
        <PageShell width="wide" title="Work chat" className="items-start" data-testid="work-chat-unavailable">
          <Empty
            className="items-start px-0 py-0 text-left"
            icon={<FolderOpen aria-hidden="true" />}
            title="Open a project first"
            description="Open a local project folder to create channels and collaborate with your project's agents."
            action={
              onOpenWorkspace ? (
                <Button type="button" size="lg" onClick={onOpenWorkspace}>
                  Open project…
                </Button>
              ) : null
            }
          />
        </PageShell>
      </div>
    );
  }
  return (
    <div className="wc-root flex h-full min-h-0 flex-1 flex-col" data-chat-theme={chatTheme}>
    <TeamRoomsPanel
      service={service}
      projects={activeProjects}
      loadProfiles={loadProfiles}
      taskStatusByTaskKey={taskStatusByTaskKey}
      onOpenTask={onOpenTask}
      layout={layout}
      {...(headerActions ? { headerActions } : {})}
      {...(paneMenu ? { paneMenu } : {})}
      requestedRoomId={requestedRoomId}
      requestedRoomNonce={requestedRoomNonce}
      lastRead={lastRead}
      onRoomOpened={markRoomRead}
    />
    </div>
  );
}
