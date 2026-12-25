// One bot in a room's roster (specs/bot-rooms.md): avatar (the profile's glyph or initials),
// room name, its session's live status, and the open-session and remove actions.
import { useState } from "react";
import type { TeamRoomChange, TeamRoomMemberView } from "@orvlet/services";
import { Avatar, AvatarFallback } from "@/components/ui/avatar.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import type { AgentProfileMenuItem } from "@/v4/composer/agentProfileMenuItems.js";
import {
  botAvatarPresentation,
  roomAvatarInitials,
  roomMemberDisplayName,
  roomMemberStatusTone,
  type BotAvatarPresentation,
} from "@/agent-manager/teamRoomsModel.js";
import { botAccessLines } from "@/agent-manager/botAccess.js";
import { SUBAGENT_COLOR_CLASS } from "@/lib/subagentColors.js";

export function memberAvatarGlyph(
  member: TeamRoomMemberView,
  profilesById: ReadonlyMap<string, AgentProfileMenuItem>,
): string {
  return profilesById.get(member.profileId)?.avatar ?? roomAvatarInitials(roomMemberDisplayName(member));
}

/** A member's avatar as shown: the profile's glyph or initials, tinted by its identity color. */
export function memberAvatarPresentation(
  member: TeamRoomMemberView,
  profilesById: ReadonlyMap<string, AgentProfileMenuItem>,
): BotAvatarPresentation {
  const profile = profilesById.get(member.profileId);
  return botAvatarPresentation({
    label: roomMemberDisplayName(member),
    ...(profile?.avatar ? { avatar: profile.avatar } : {}),
    ...(profile?.color ? { color: profile.color } : {}),
  });
}

/** Tailwind classes of a bot avatar in its identity color (the canonical subagent colors). */
export function botAvatarClassName(presentation: BotAvatarPresentation): string {
  return SUBAGENT_COLOR_CLASS[presentation.colorName];
}

/** A bot tile's props: the app-theme colour classes plus its colour name, which light chat skins
 *  use to keep the tile readable on their white surface in a dark app (workChatThemes.css). */
export function botAvatarProps(presentation: BotAvatarPresentation): { className: string; "data-tile-color": string } {
  return { className: botAvatarClassName(presentation), "data-tile-color": presentation.colorName };
}


export function RoomMemberRow({
  roomId,
  member,
  profilesById,
  status,
  pending,
  onChange,
  onOpenTask,
  otherRooms = [],
  briefVersion = 1,
}: {
  roomId: string;
  member: TeamRoomMemberView;
  profilesById: ReadonlyMap<string, AgentProfileMenuItem>;
  status: string;
  pending: boolean;
  onChange: (change: TeamRoomChange) => void;
  onOpenTask?: (taskId: string) => void;
  /** Titles of the project's other rooms this bot belongs to. */
  otherRooms?: readonly string[];
  /** The room's current brief version (instructions and documents). */
  briefVersion?: number;
}) {
  const label = roomMemberDisplayName(member);
  const [editingTools, setEditingTools] = useState(false);
  const [toolsText, setToolsText] = useState((member.tools ?? []).join(", "));
  const saveTools = () => {
    const tools = [...new Set(toolsText.split(/[\s,]+/u).filter(Boolean))];
    onChange({ kind: "member", roomId, profileId: member.profileId, tools: tools.length ? tools : null });
    setEditingTools(false);
  };
  const [editingInbox, setEditingInbox] = useState(false);
  const [inboxText, setInboxText] = useState(member.inbox?.text ?? "");
  const saveInbox = () => {
    onChange({ kind: "member", roomId, profileId: member.profileId, inbox: inboxText.trim() ? inboxText : null });
    setEditingInbox(false);
  };
  const readLatest = member.inbox ? member.inboxRead?.inbox === member.inbox.version && member.inboxRead?.brief === briefVersion : undefined;
  const presentation = memberAvatarPresentation(member, profilesById);
  const tone = roomMemberStatusTone(status);
  const dotClass =
    tone === "running"
      ? "bg-emerald-500"
      : tone === "waiting"
        ? "bg-amber-500"
        : "bg-zinc-400 dark:bg-zinc-600";
  return (
    <li className="flex min-w-0 items-start gap-2 rounded-md px-1 py-1" data-testid="team-room-member">
      <span className="relative shrink-0">
        <Avatar size="default">
          <AvatarFallback {...botAvatarProps(presentation)}>{presentation.glyph}</AvatarFallback>
        </Avatar>
        <span
          aria-hidden
          data-testid="team-room-member-presence"
          data-tone={tone}
          className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-background ${dotClass}`}
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui-base font-medium text-foreground">{label}</span>
        <span className="block truncate text-ui-sm text-foreground-subtle">
          {member.alias ? `@${member.name} · ` : ""}
          {status}
        </span>
        <span className="block text-ui-sm text-foreground-subtle" data-testid="team-room-member-access">
          {botAccessLines(profilesById.get(member.profileId), otherRooms).join(" · ")}
        </span>
        {member.tools?.length ? (
          <span className="block text-ui-sm text-foreground-subtle" data-testid="team-room-member-room-tools">
            Limited in this room to: {member.tools.join(", ")}, TeamChannel
          </span>
        ) : null}
        {member.inbox ? (
          <span className="block text-ui-sm text-foreground-subtle" data-testid="team-room-member-inbox-status" data-read={readLatest ? "latest" : "stale"}>
            Inbox note v{member.inbox.version}: {readLatest ? "read (latest)" : member.inboxRead ? `last read v${member.inboxRead.inbox}, not yet the latest` : "not read yet"}
            {member.inboxRead?.ack ? ` · applied: ${member.inboxRead.ack}` : ""}
          </span>
        ) : null}
        {editingInbox ? (
          <form
            className="mt-1 flex flex-col gap-1"
            data-testid="team-room-member-inbox-form"
            onSubmit={(event) => {
              event.preventDefault();
              saveInbox();
            }}
          >
            <Textarea
              rows={3}
              maxLength={2000}
              value={inboxText}
              placeholder="A note this bot re-reads before every task (empty clears it)"
              aria-label={`Inbox note for ${label}`}
              onChange={(event) => setInboxText(event.target.value)}
            />
            <span className="flex gap-1">
              <Button type="submit" variant="outline" size="sm" disabled={pending}>
                Save inbox note
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setEditingInbox(false)}>
                Cancel
              </Button>
            </span>
          </form>
        ) : null}
        {editingTools ? (
          <form
            className="mt-1 flex flex-col gap-1"
            data-testid="team-room-member-tools-form"
            onSubmit={(event) => {
              event.preventDefault();
              saveTools();
            }}
          >
            <Input
              size="sm"
              value={toolsText}
              placeholder="Tools allowed here, e.g. Read, Grep (empty: the profile's own tools)"
              aria-label={`Tools ${label} may use in this room`}
              onChange={(event) => setToolsText(event.target.value)}
            />
            <span className="flex gap-1">
              <Button type="submit" variant="outline" size="sm" disabled={pending}>
                Save tool limit
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setToolsText("Read, Grep, Glob")}>
                Read-only here
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setEditingTools(false)}>
                Cancel
              </Button>
            </span>
          </form>
        ) : null}
        <span className="mt-0.5 flex flex-wrap gap-1">
          {!editingInbox ? (
            <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5" disabled={pending} aria-label={`Edit ${label}'s inbox note`} onClick={() => setEditingInbox(true)}>
              Inbox note
            </Button>
          ) : null}
          {!editingTools ? (
            <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5" disabled={pending} aria-label={`Limit ${label}'s tools in this room`} onClick={() => setEditingTools(true)}>
              Limit tools
            </Button>
          ) : null}
          {member.taskId && onOpenTask ? (
            <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5" onClick={() => onOpenTask(member.taskId!)}>
              Open session
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-1.5"
            disabled={pending}
            aria-label={`Remove ${label} from the room`}
            onClick={() => onChange({ kind: "memberRemoved", roomId, profileId: member.profileId })}
          >
            Remove
          </Button>
        </span>
      </span>
    </li>
  );
}
