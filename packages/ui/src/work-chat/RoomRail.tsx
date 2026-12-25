// People and context of a room (specs/bot-rooms.md, "Reads like the video"): who is here and what
// every bot reads before it answers, first; roles, scheduled work and usage tucked under More.
import { useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import type { TeamRoomChange, TeamRoomUsage, TeamRoomView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { cn } from "@/components/lib/utils.js";
import type { AgentProfileMenuItem } from "@/v4/composer/agentProfileMenuItems.js";
import { RoomMemberRow } from "@/agent-manager/TeamRoomMemberRow.js";
import { botAvatarPresentation } from "@/agent-manager/teamRoomsModel.js";
import { RoomContextPanel } from "@/work-chat/RoomContextPanel.js";
import { RoomRolesPanel } from "@/work-chat/RoomRolesPanel.js";
import { RoomSchedulesPanel } from "@/work-chat/RoomSchedulesPanel.js";
import { RoomUsagePanel } from "@/work-chat/RoomUsagePanel.js";

/** The most thread messages a delivery reads (the rooms service's history tail). */
const HISTORY_BRIEFED = 20;

/** What every bot reads first, e.g. "brief · 2 documents · 1 role · its thread (up to 20 messages)". */
export function roomContextSummary(room: TeamRoomView): string {
  const parts: string[] = [];
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (room.instructions) parts.push("brief");
  if (room.documents.length > 0) parts.push(count(room.documents.length, "document"));
  if (room.references.length > 0) parts.push(count(room.references.length, "reference"));
  if (room.roles.length > 0) parts.push(count(room.roles.length, "role"));
  // Each delivery reads the thread it works in (specs/bot-rooms.md, "What a bot reads").
  parts.push(`${parts.length === 0 ? "Its" : "its"} thread (up to ${HISTORY_BRIEFED} messages)`);
  return parts.join(" · ");
}

export function RoomRail({
  room,
  profilesById,
  inviteCandidates,
  pending,
  statusFor,
  onChange,
  onOpenTask,
  otherRoomsOf,
  onLoadUsage,
  pane,
  fill,
}: {
  room: TeamRoomView;
  profilesById: ReadonlyMap<string, AgentProfileMenuItem>;
  inviteCandidates: readonly AgentProfileMenuItem[];
  pending: boolean;
  statusFor: (taskId: string | undefined) => string;
  onChange: (change: TeamRoomChange) => void;
  onOpenTask?: (taskId: string) => void;
  otherRoomsOf?: ReadonlyMap<string, readonly string[]>;
  onLoadUsage?: (roomId: string) => Promise<TeamRoomUsage>;
  pane: boolean;
  fill: boolean;
}) {
  const [inviteId, setInviteId] = useState("");
  const [inviteAlias, setInviteAlias] = useState("");
  return (
    <div
      className={cn(
        "wc-roster flex shrink-0 flex-col gap-4",
        pane ? "min-h-0 w-full flex-1 overflow-y-auto" : "w-full border-t border-border/70 px-3 py-3 lg:w-72 lg:overflow-y-auto lg:border-t-0 lg:border-l lg:pl-4",
        fill && !pane && "min-h-0",
      )}
    >
      <div className="flex flex-col gap-2">
        <h4 className="text-ui-sm font-medium text-foreground-subtle">Bots here</h4>
        <ul className="flex flex-col gap-2">
          {room.members.map((member) => (
            <RoomMemberRow
              key={member.profileId}
              roomId={room.id}
              member={member}
              profilesById={profilesById}
              status={statusFor(member.taskId)}
              pending={pending}
              onChange={onChange}
              {...(onOpenTask ? { onOpenTask } : {})}
              otherRooms={otherRoomsOf?.get(member.profileId) ?? []}
              briefVersion={room.briefVersion}
            />
          ))}
        </ul>
        {room.members.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No bots yet — add one below.</p> : null}
        {!room.archived && inviteCandidates.length > 0 ? (
          <form
            className="flex flex-col gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (!inviteId) return;
              const alias = inviteAlias.trim();
              onChange({ kind: "member", roomId: room.id, profileId: inviteId, ...(alias ? { alias } : {}) });
              setInviteId("");
              setInviteAlias("");
            }}
          >
            <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-ui-xs text-foreground-subtle">
              <span>Bot</span>
              <Select value={inviteId} onValueChange={setInviteId}>
                <SelectTrigger size="sm" className="h-7 w-full text-ui-sm" aria-label="Bot to add">
                  <SelectValue placeholder="Add a bot…" />
                </SelectTrigger>
                <SelectContent>
                  {inviteCandidates.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {botAvatarPresentation({ label: item.name, ...(item.avatar ? { avatar: item.avatar } : {}), ...(item.color ? { color: item.color } : {}) }).glyph}{" "}
                      {item.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <span className="flex items-end gap-1">
              <label className="flex flex-col gap-0.5 text-ui-xs text-foreground-subtle">
                Display name (optional)
                <Input size="sm" value={inviteAlias} maxLength={64} placeholder="Bot name" aria-label="Bot name for the bot" onChange={(event) => setInviteAlias(event.target.value)} />
              </label>
              <Button type="submit" variant="outline" size="sm" disabled={pending || !inviteId}>
                Add
              </Button>
            </span>
          </form>
        ) : null}
      </div>
      <div className="flex flex-col gap-1" data-testid="room-context-summary">
        <h4 className="text-ui-sm font-medium text-foreground-subtle">What every bot reads first</h4>
        <p className="text-ui-sm text-foreground-subtle">{roomContextSummary(room)}</p>
      </div>
      <RoomContextPanel room={room} pending={pending} onChange={onChange} layout="rail" />
      <details className="wc-more flex flex-col gap-3" data-testid="room-more">
        <summary className="flex cursor-pointer list-none items-center gap-1 text-ui-sm font-medium text-foreground-subtle [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon className="size-3.5" aria-hidden="true" />
          More: roles, scheduled work, usage
        </summary>
        <div className="flex flex-col gap-4 pt-2">
          <RoomRolesPanel room={room} pending={pending} onChange={onChange} />
          <RoomSchedulesPanel room={room} pending={pending} onChange={onChange} />
          {onLoadUsage ? <RoomUsagePanel room={room} load={onLoadUsage} /> : null}
        </div>
      </details>
    </div>
  );
}
