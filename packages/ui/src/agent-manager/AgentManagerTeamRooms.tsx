// Bot rooms section of the Agent Manager (specs/bot-rooms.md, "The messenger surface"): the rooms
// of a local project where the owner and the project's bots (main-agent profiles) talk, including
// bot-to-bot. The Local Host owns the rooms and the delivery; this view keeps only the last
// snapshot it read and re-reads it every few seconds while it is shown.
import { otherRoomsByProfile } from "@/agent-manager/botAccess.js";
import { useCallback, useEffect, useMemo, useState } from "react";
import { MessagesSquareIcon, RefreshCw } from "lucide-react";
import { ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import type { ITeamRoomsService, TeamBoardRef, TeamRoomChange, TeamRoomPostResult, TeamRoomsSnapshot } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { builtInAgentProfileItems, customAgentProfileItems, type AgentProfileMenuItem } from "@/v4/composer/agentProfileMenuItems.js";
import { teamBoardProjectKey, type TeamBoardProject } from "@/agent-manager/teamBoardModel.js";
import { TeamRoomConversation } from "@/agent-manager/TeamRoomConversation.js";
import { useRoomApprovalAnswer } from "@/work-chat/useRoomApprovalAnswer.js";
import { useRoomTemplates } from "@/work-chat/useRoomTemplates.js";
import { RoomPlanContext, useRoomManager } from "@/work-chat/useRoomManager.js";
import { teamRoomsSummaryText, teamRoomTaskKey, workChatChannels } from "@/agent-manager/teamRoomsModel.js";
import { WorkChatChannelNav } from "@/work-chat/WorkChatChannelNav.js";
import { WorkChatEmptyLanding } from "@/work-chat/WorkChatEmptyLanding.js";
import { WorkChatPaneChrome } from "@/work-chat/WorkChatPaneChrome.js";
import { RoomPaneHeader, type RoomPaneMenu } from "@/work-chat/RoomPaneHeader.js";
import { useTeamRooms } from "@/work-chat/useTeamRooms.js";
export { useTeamRooms } from "@/work-chat/useTeamRooms.js";
import { roomStreamsOf } from "@/work-chat/teamRoomsLiveState.js";
import type { RoomWorkspaceFileSearch } from "@/work-chat/useRoomFileMentions.js";
import { RoomProjectSelect, useRoomCreateForm } from "@/work-chat/useRoomCreateForm.js";
import type { TeamRoomView } from "@orvlet/services";


/** Loads the main-agent profiles (built-in + Markdown) that can be room bots of a project. */
export type TeamRoomProfileLoader = (ref: TeamBoardRef) => Promise<readonly AgentProfileMenuItem[]>;

/** Bot profiles a room can invite: built-ins plus the project's Markdown profiles. */
export function useTeamRoomProfileLoader(): TeamRoomProfileLoader {
  const services = useOptionalBaseWorkspaceServices();
  const subagentsService = services?.subagentsService;
  const { intl } = useOrvletIntl();
  return useCallback<TeamRoomProfileLoader>(
    async (ref) => {
      const items = builtInAgentProfileItems((descriptor, values) => intl.formatMessage(descriptor, values));
      if (!subagentsService) return items;
      const result = await subagentsService.list({ ...ref, provider: ORVLET_AGENT_PROVIDER, mode: "allRuntimeScopes" });
      return [...items, ...customAgentProfileItems(result.agents)];
    },
    [intl, subagentsService],
  );
}

export function AgentManagerTeamRooms({
  projects,
  taskStatusByTaskKey,
  onOpenTask,
}: {
  projects: readonly TeamBoardProject[];
  taskStatusByTaskKey: ReadonlyMap<string, string>;
  onOpenTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.teamRoomsService ?? null;
  const loadProfiles = useTeamRoomProfileLoader();
  return (
    <TeamRoomsPanel
      service={service}
      projects={projects}
      loadProfiles={loadProfiles}
      taskStatusByTaskKey={taskStatusByTaskKey}
      onOpenTask={onOpenTask}
    />
  );
}

/** The bot rooms of one of the given local projects, read from and written through `service`. */
export function TeamRoomsPanel({
  service,
  projects,
  loadProfiles,
  taskStatusByTaskKey,
  onOpenTask,
  layout = "section",
  headerActions,
  paneMenu,
  requestedRoomId = null,
  requestedRoomNonce = 0,
  lastRead,
  onRoomOpened,
  searchWorkspaceFiles,
}: {
  service: ITeamRoomsService | null;
  projects: readonly TeamBoardProject[];
  loadProfiles: TeamRoomProfileLoader;
  taskStatusByTaskKey: ReadonlyMap<string, string>;
  onOpenTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  /** `section`: Agent Manager block. `page`: full-page view. `pane`: right side pane column. */
  layout?: "section" | "page" | "pane";
  /** Extra controls at the room header's right edge (chat-style picker, expand). */
  headerActions?: import("react").ReactNode;
  /** Side pane: chat style and full view, offered in the channel row's menu. */
  paneMenu?: RoomPaneMenu;
  /** A channel the owner asked to open (from the sidebar); applied once per nonce. */
  requestedRoomId?: string | null;
  requestedRoomNonce?: number;
  /** The owner's read marks, for channel emphasis in the page layout. */
  lastRead?: ReadonlyMap<string, number>;
  /** The channel on screen changed (or gained a message); the Work chat view marks it read. */
  onRoomOpened?: (room: TeamRoomView) => void;
  /** Optional workspace file search override for `@file` completion (defaults to `IFileService`). */
  searchWorkspaceFiles?: RoomWorkspaceFileSearch;
}) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected = useMemo(
    () => projects.find((project) => teamBoardProjectKey(project) === selectedKey) ?? projects[0] ?? null,
    [projects, selectedKey],
  );
  const workspacePath = selected?.workspacePath ?? null;
  const workspaceIdentity = selected?.workspaceIdentity;
  const ref = useMemo<TeamBoardRef | null>(
    () => (workspacePath ? { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } : null),
    [workspaceIdentity, workspacePath],
  );
  const { snapshot, setSnapshot, streams, error, refresh } = useTeamRooms(service, selected);
  const [profiles, setProfiles] = useState<readonly AgentProfileMenuItem[]>([]);
  const [profilesError, setProfilesError] = useState<string | null>(null);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [paneView, setPaneView] = useState<"chat" | "people">("chat");
  const [paneSettings, setPaneSettings] = useState(false);

  useEffect(() => {
    setRoomId(null);
    if (!ref) return;
    let cancelled = false;
    loadProfiles(ref)
      .then((items) => {
        if (!cancelled) {
          setProfiles(items);
          setProfilesError(null);
        }
      })
      .catch((cause: unknown) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[team-rooms] could not list bot profiles", { error: message });
        if (!cancelled) {
          setProfiles([]);
          setProfilesError(message);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [loadProfiles, ref]);

  const rooms = snapshot?.rooms ?? [];
  const room = rooms.find((candidate) => candidate.id === roomId) ?? rooms.find((candidate) => !candidate.archived) ?? rooms[0] ?? null;

  // A channel chosen in the sidebar opens here once it exists in the snapshot.
  useEffect(() => {
    if (!requestedRoomId) return;
    if (rooms.some((candidate) => candidate.id === requestedRoomId)) setRoomId(requestedRoomId);
  }, [requestedRoomId, requestedRoomNonce, rooms]);

  const openedRoomId = room?.id ?? null;
  const openedRoomLatestAt = room?.messages[room.messages.length - 1]?.at ?? 0;
  useEffect(() => {
    if (room) onRoomOpened?.(room);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- room identity changes on every poll; id + latest time are the signal.
  }, [openedRoomId, openedRoomLatestAt]);

  const channels = useMemo(
    () => (selected ? workChatChannels(snapshot, lastRead ?? new Map(), selected) : []),
    [lastRead, selected, snapshot],
  );
  const profilesById = useMemo(() => new Map(profiles.map((item) => [item.id, item])), [profiles]);
  const inviteCandidates = useMemo(
    () => (room ? profiles.filter((item) => !room.members.some((member) => member.profileId === item.id)) : []),
    [profiles, room],
  );

  const change = useCallback(
    async (next: TeamRoomChange): Promise<TeamRoomsSnapshot | null> => {
      if (!service || !ref) return null;
      setPending(true);
      try {
        const result = await service.changeTeamRoom({ ...ref, change: next });
        setSnapshot(result.rooms);
        setNotice(result.ok ? null : result.message);
        return result.rooms;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[team-rooms] change failed", { error: message });
        setNotice(message);
        return null;
      } finally {
        setPending(false);
      }
    },
    [ref, service, setSnapshot],
  );
  const post = useCallback(
    async (targetRoomId: string, body: string, threadId?: string): Promise<TeamRoomPostResult | null> => {
      if (!service || !ref) return null;
      try {
        const result = await service.postRoomMessage({ ...ref, roomId: targetRoomId, body, ...(threadId ? { threadId } : {}) });
        setSnapshot(result.rooms);
        setNotice(result.ok ? null : result.message);
        return result;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        logger.warn("[team-rooms] post failed", { error: message });
        setNotice(message);
        return null;
      }
    },
    [ref, service, setSnapshot],
  );
  const roomTemplates = useRoomTemplates(service, ref, setSnapshot, setNotice);
  const create = useRoomCreateForm({ profiles, profilesError, pending, change, templates: roomTemplates, onCreated: setRoomId });
  const manager = useRoomManager(service, ref, setSnapshot, setNotice);
  const answerApproval = useRoomApprovalAnswer(service, ref, room?.id ?? null, setSnapshot, setNotice);
  const statusFor = useCallback(
    (taskId: string | undefined): string => {
      if (!taskId || !selected) return "No session yet";
      return taskStatusByTaskKey.get(teamRoomTaskKey(selected, taskId)) ?? "Session not running";
    },
    [selected, taskStatusByTaskKey],
  );

  if (!service || projects.length === 0) return null;
  const alerts = (
    <>
      {notice ? (
        <p role="alert" className="px-2 text-ui-sm text-destructive">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="px-2 text-ui-sm text-destructive">
          Could not read the rooms: {error}
        </p>
      ) : null}
    </>
  );
  const conversation =
    room && selected ? (
      <RoomPlanContext.Provider value={manager.answerPlan}>
      <TeamRoomConversation
        key={room.id}
        room={room}
        profilesById={profilesById}
        inviteCandidates={inviteCandidates}
        pending={pending}
        statusFor={statusFor}
        streams={roomStreamsOf(streams, room.id)}
        workspacePath={selected.workspacePath}
        {...(selected.workspaceIdentity ? { workspaceIdentity: selected.workspaceIdentity } : {})}
        {...(searchWorkspaceFiles ? { searchWorkspaceFiles } : {})}
        layout={layout === "page" ? "fill" : layout}
        {...(headerActions ? { headerActions } : {})}
        {...(layout === "pane" ? { paneView, settingsOpen: paneSettings, onSettingsOpenChange: setPaneSettings } : {})}
        onChange={(next) => void change(next)}
        onPost={post}
        otherRoomsOf={otherRoomsByProfile(rooms, room.id)}
        onAnswerApproval={answerApproval}
        {...(service && ref ? { onLoadUsage: (roomId: string) => service.getRoomUsage({ ...ref, roomId }) } : {})}
        onSaveTemplate={(name) => void roomTemplates.saveAsTemplate(room.id, name)}
        onOpenTask={(taskId) => onOpenTask(selected.workspacePath, taskId, selected.workspaceIdentity)}
      />
      </RoomPlanContext.Provider>
    ) : layout === "page" ? (
      <WorkChatEmptyLanding
        projects={projects}
        selected={selected}
        onSelectProject={setSelectedKey}
        alerts={alerts}
        hasChannels={rooms.length > 0}
        creating={create.open}
        draftTitle={create.title}
        createForm={
          channels.length === 0 && create.open
            ? create.render(true, "channel", undefined, {
                hideTemplateSelect: true,
                activePresetLabel:
                  create.title.trim().toLowerCase() === "general"
                    ? "#general"
                    : create.title.trim().toLowerCase() === "code review"
                      ? "#code-review"
                      : create.title.trim().toLowerCase() === "releases"
                        ? "#releases"
                        : null,
              })
            : null
        }
        onNewChannel={() => create.setOpen(true)}
        onStartPreset={create.openWithPreset}
      />
    ) : (
      <div className="flex flex-col items-start gap-2 px-2 py-3 text-left">
        <Empty
          className="items-start px-0 py-0 text-left"
          icon={<MessagesSquareIcon aria-hidden="true" />}
          title={rooms.length > 0 ? "No channel selected" : "No channels yet"}
          description="Create a channel to talk with your project's agents in one place and mention any agent with @name."
          action={null}
        />
      </div>
    );

  if (layout === "pane") {
    return (
      <WorkChatPaneChrome
        channels={channels}
        selectedRoomId={room?.id ?? null}
        onSelect={setRoomId}
        creating={create.open}
        onToggleCreating={() => create.setOpen((open) => !open)}
        createForm={create.render(true, "channel")}
        trailing={
          <RoomPaneHeader
            room={room}
            profilesById={profilesById}
            view={paneView}
            onView={setPaneView}
            onSettings={() => setPaneSettings((open) => !open)}
            {...(rooms.some((candidate) => candidate.slug === "manager" && !candidate.archived) ? {} : { onSetupManager: () => void manager.setupManager() })}
            {...(paneMenu ? { menu: paneMenu } : {})}
          />
        }
      >
        <div className="wc-main flex min-h-0 min-w-0 flex-1 flex-col px-2">
          {alerts}
          {conversation}
        </div>
      </WorkChatPaneChrome>
    );
  }
  if (layout === "page") {
    const showChannelRail = channels.length > 0;
    return (
      <div className="wc-page flex min-h-0 flex-1" data-testid="work-chat-panel">
        {showChannelRail ? (
          <WorkChatChannelNav
            key={create.nonce}
            channels={channels}
            selectedRoomId={room?.id ?? null}
            onSelect={setRoomId}
            creating={create.open}
            onToggleCreating={() => create.setOpen((open) => !open)}
            createForm={create.render(true, "channel")}
          />
        ) : null}
        <div className={room ? "wc-main flex min-h-0 min-w-0 flex-1 flex-col gap-2 px-4 py-3" : "wc-main flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"}>
          {room ? (
            <>
              <RoomProjectSelect projects={projects} selected={selected} onSelect={setSelectedKey} className="self-start" />
              {alerts}
            </>
          ) : null}
          {conversation}
        </div>
      </div>
    );
  }
  return (
    <section aria-label="Agent rooms" data-testid="agent-manager-team-rooms" className="flex flex-col gap-2 border-t border-border/60 pt-3">
      <div className="flex min-w-0 items-center gap-2 px-2 py-0.5">
        <MessagesSquareIcon aria-hidden className="size-4 shrink-0 text-foreground-subtle" />
        <h2 className="text-ui-sm font-medium text-foreground-subtle">Agent rooms</h2>
        <span className="min-w-0 truncate text-ui-sm text-foreground-subtlest">{teamRoomsSummaryText(snapshot)}</span>
        <RoomProjectSelect projects={projects} selected={selected} onSelect={setSelectedKey} className="ml-auto" />
        <Button type="button" variant="ghost" size="icon-sm" className={`${projects.length > 1 ? "" : "ml-auto"} text-foreground-subtle hover:text-foreground`} aria-label="Refresh agent rooms" title="Refresh agent rooms" onClick={() => void refresh()}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      {create.render(true)}
      {alerts}
      {rooms.length > 0 ? (
        <div role="group" aria-label="Rooms" className="flex flex-wrap gap-1 px-2">
          {rooms.map((candidate) => (
            <Button
              key={candidate.id}
              type="button"
              size="sm"
              variant={room?.id === candidate.id ? "secondary" : "ghost"}
              aria-pressed={room?.id === candidate.id}
              data-testid={`team-room-tab-${candidate.slug}`}
              onClick={() => setRoomId(candidate.id)}
            >
              #{candidate.slug}
              {candidate.archived ? " (archived)" : ""}
            </Button>
          ))}
        </div>
      ) : null}
      {room && selected ? <div className="px-2">{conversation}</div> : conversation}
    </section>
  );
}
