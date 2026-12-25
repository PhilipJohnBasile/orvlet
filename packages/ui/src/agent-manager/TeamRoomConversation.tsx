// One bot room (specs/bot-rooms.md): the channel or one of its threads, and the composer, with who
// is here and what they read beside it (full view) or one click away (side pane). It reads like a
// chat — a message that gives work opens its thread, where the bot shows as working, asks for
// permission and replies — and owns the scroll, pinned to the newest message while the owner is at
// the bottom. This view only reads the room snapshot and asks for changes through its callbacks.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeftIcon } from "lucide-react";
import type { TeamRoomApprovalView, TeamRoomChange, TeamRoomPostResult, TeamRoomUsage, TeamRoomView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import type { AgentProfileMenuItem } from "@/v4/composer/agentProfileMenuItems.js";
import { roomMemberStatusTone } from "@/agent-manager/teamRoomsModel.js";
import { RoomComposer } from "@/work-chat/RoomComposer.js";
import { RoomRail } from "@/work-chat/RoomRail.js";
import { RoomSettingsPanel } from "@/work-chat/RoomSettingsPanel.js";
import { RoomTranscript } from "@/work-chat/RoomTranscript.js";
import { listNames } from "@/work-chat/RoomThreadChip.js";
import type { TeamRoomLiveStream } from "@/work-chat/teamRoomsLiveState.js";
import { waitingThreads } from "@/work-chat/transcriptModel.js";
import type { RoomWorkspaceFileSearch } from "@/work-chat/useRoomFileMentions.js";

export function TeamRoomConversation({
  room,
  profilesById,
  inviteCandidates,
  pending,
  statusFor,
  streams,
  workspacePath,
  workspaceIdentity,
  searchWorkspaceFiles,
  onChange,
  onPost,
  onOpenTask,
  otherRoomsOf,
  onAnswerApproval,
  onSaveTemplate,
  onLoadUsage,
  layout = "section",
  headerActions,
  paneView = "chat",
  settingsOpen: settingsOpenProp,
  onSettingsOpenChange,
}: {
  room: TeamRoomView;
  profilesById: ReadonlyMap<string, AgentProfileMenuItem>;
  inviteCandidates: readonly AgentProfileMenuItem[];
  pending: boolean;
  statusFor: (taskId: string | undefined) => string;
  /** Live streaming partial text and active steps per bot profile id in this room. */
  streams?: ReadonlyMap<string, TeamRoomLiveStream>;
  /** Workspace root path for `@file` mentions in the room composer. */
  workspacePath?: string;
  /** Canonical workspace identity (never inferred from path alone). */
  workspaceIdentity?: string;
  /** Optional workspace file search override (defaults to `IFileService.searchWorkspaceFiles`). */
  searchWorkspaceFiles?: RoomWorkspaceFileSearch;
  onChange: (change: TeamRoomChange) => void;
  onPost: (roomId: string, body: string, threadId?: string) => Promise<TeamRoomPostResult | null>;
  onOpenTask?: (taskId: string) => void;
  /** Titles of the other rooms each bot (profile id) belongs to, shown in its roster row. */
  otherRoomsOf?: ReadonlyMap<string, readonly string[]>;
  /** Answer a bot's pending tool permission with one of the request's options (slice 1h). */
  onAnswerApproval?: (approval: TeamRoomApprovalView, optionId: string) => Promise<void>;
  /** Save this room's setup as the owner's own template (slice "Room templates"). */
  onSaveTemplate?: (name: string) => void;
  /** Read this room's usage report (specs/bot-rooms.md, "Usage"). */
  onLoadUsage?: (roomId: string) => Promise<TeamRoomUsage>;
  /** `section`: Agent Manager block. `fill`: full-page view. `pane`: right side pane column. */
  layout?: "section" | "fill" | "pane";
  /** Extra controls at the header's right edge (the chat-style picker in the full view). */
  headerActions?: ReactNode;
  /** Side pane: the thread or the people-and-context view (chosen on the channel row). */
  paneView?: "chat" | "people";
  /** Side pane: Room settings open state, controlled by the channel row's menu. */
  settingsOpen?: boolean;
  onSettingsOpenChange?: (open: boolean) => void;
}) {
  const [settingsOpenState, setSettingsOpenState] = useState(false);
  const settingsOpen = settingsOpenProp ?? settingsOpenState;
  const setSettingsOpen = (open: boolean) => (onSettingsOpenChange ? onSettingsOpenChange(open) : setSettingsOpenState(open));
  const transcriptRef = useRef<HTMLUListElement>(null);
  const pinnedToBottom = useRef(true);
  // The open thread (its first message's id); the channel when null or when it left the snapshot.
  const [threadState, setThreadState] = useState<string | null>(null);
  const thread = threadState && room.messages.some((message) => message.id === threadState) ? threadState : null;
  const openThread = (next: string | null) => {
    pinnedToBottom.current = true;
    setThreadState(next);
  };
  useEffect(() => {
    setSettingsOpen(false);
    setThreadState(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetting when the room changes only.
  }, [room.id]);

  const working = new Set(
    room.members
      .filter((member) => roomMemberStatusTone(statusFor(member.taskId)) === "running" || streams?.has(member.profileId))
      .map((member) => member.profileId),
  );
  const waiting = thread ? [] : waitingThreads(room);
  const streamScrollSig = streams
    ? [...streams.values()].map((entry) => `${entry.profileId}:${entry.seq}:${entry.text.length}`).join(",")
    : "";
  const scrollKey = `${room.messages.length}:${room.approvals?.length ?? 0}:${room.plans?.length ?? 0}:${working.size}:${streamScrollSig}:${thread ?? ""}`;
  useEffect(() => {
    const node = transcriptRef.current;
    if (node && pinnedToBottom.current) node.scrollTop = node.scrollHeight;
  }, [scrollKey, room.id]);

  const fill = layout !== "section";
  const pane = layout === "pane";
  const showChat = !pane || paneView === "chat";
  const showRail = !pane || paneView === "people";

  return (
    <div className={fill ? "flex min-h-0 min-w-0 flex-1 flex-col" : "flex min-w-0 flex-col"} data-testid="team-room-conversation">
      {pane ? null : (
        <div className="flex min-w-0 items-center gap-2 border-b border-border px-1 py-2">
          <div className="min-w-0 flex-1">
            <h3 className="wc-room-title truncate text-ui-base font-medium text-foreground">
              <span className="text-foreground-subtlest">#</span> {room.slug}
              {room.title.trim() && room.title.trim().toLowerCase() !== room.slug.toLowerCase() ? (
                <span className="text-foreground-subtle"> · {room.title}</span>
              ) : null}
              {room.archived ? <span className="text-ui-sm text-foreground-subtle"> (archived)</span> : null}
            </h3>
            <p className="truncate text-ui-sm text-foreground-subtle">
              {room.members.length === 0 ? "No bots yet" : `${room.members.length} bot${room.members.length === 1 ? "" : "s"}`}
              {room.instructions ? ` · ${room.instructions}` : ""}
            </p>
          </div>
          {headerActions}
          {!room.archived ? (
            <Button type="button" variant="ghost" size="sm" aria-expanded={settingsOpen} data-testid="room-settings-toggle" onClick={() => setSettingsOpen(!settingsOpen)}>
              {layout === "fill" ? "Channel settings" : "Room settings"}
            </Button>
          ) : null}
        </div>
      )}
      {settingsOpen && !room.archived ? (
        <RoomSettingsPanel room={room} pending={pending} onChange={onChange} {...(onSaveTemplate ? { onSaveTemplate } : {})} />
      ) : null}
      <div className={cn("flex min-w-0 gap-3", pane ? "min-h-0 flex-1 flex-col" : "flex-col lg:flex-row", fill && "min-h-0 flex-1")}>
        {showChat ? (
          <div className={cn("flex min-w-0 flex-1 flex-col gap-2", fill && "min-h-0")}>
            {thread ? (
              <div className="wc-thread-head flex min-w-0 items-center gap-1.5 border-b border-border px-1 pb-1.5" data-testid="team-room-thread-head">
                <button type="button" className="wc-thread-back" aria-label={`Back to #${room.slug}`} title={`Back to #${room.slug}`} onClick={() => openThread(null)}>
                  <ArrowLeftIcon aria-hidden />
                </button>
                <span className="wc-thread-title text-ui-base font-semibold text-foreground">Thread</span>
                <span className="truncate text-ui-sm text-foreground-subtlest"># {room.slug}</span>
              </div>
            ) : null}
            <RoomTranscript
              ref={transcriptRef}
              room={room}
              profilesById={profilesById}
              working={working}
              {...(streams ? { streams } : {})}
              thread={thread}
              onOpenThread={openThread}
              pending={pending}
              fill={fill}
              onScroll={(node) => {
                pinnedToBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 120;
              }}
              onChange={onChange}
              {...(onAnswerApproval ? { onAnswerApproval } : {})}
            />
            {waiting.length > 0 ? (
              <button type="button" className="wc-waiting-bar" data-testid="team-room-waiting" onClick={() => openThread(waiting[0]!.thread)}>
                <span aria-hidden className="wc-waiting-dot" />
                <span className="min-w-0 flex-1 truncate">
                  {listNames(waiting.flatMap((entry) => entry.names))} {waiting.flatMap((entry) => entry.names).length === 1 ? "needs" : "need"} your OK in a thread
                </span>
                <span className="shrink-0 font-medium">Open</span>
              </button>
            ) : null}
            <RoomComposer
              room={room}
              onPost={onPost}
              {...(thread ? { threadId: thread } : {})}
              {...(workspacePath ? { workspacePath } : {})}
              {...(workspaceIdentity ? { workspaceIdentity } : {})}
              {...(searchWorkspaceFiles ? { searchWorkspaceFiles } : {})}
              onPosted={(result) => {
                // A message that reached a bot opens its thread, where the bot works and answers.
                if (!thread && result.thread && result.deliveredTo.length > 0) openThread(result.thread);
              }}
            />
          </div>
        ) : null}
        {showRail ? (
          <RoomRail
            room={room}
            profilesById={profilesById}
            inviteCandidates={inviteCandidates}
            pending={pending}
            statusFor={statusFor}
            onChange={onChange}
            {...(onOpenTask ? { onOpenTask } : {})}
            {...(otherRoomsOf ? { otherRoomsOf } : {})}
            {...(onLoadUsage ? { onLoadUsage } : {})}
            pane={pane}
            fill={fill}
          />
        ) : null}
      </div>
    </div>
  );
}
