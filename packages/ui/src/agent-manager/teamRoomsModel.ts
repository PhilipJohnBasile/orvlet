// Bot rooms in the Agent Manager (specs/bot-rooms.md, "The messenger surface"). Pure: texts,
// sender resolution, slugs and the composer's @mention completion, from the Host's rooms snapshot.
// Mention rules mirror `@orvlet/shared/team-rooms` (`parseRoomMentions`): an address is a member's
// name or alias, `@` must open a word, name characters are letters, digits, `.`, `_` and `-`.
import type {
  TeamRoomMemberView,
  TeamRoomMessageView,
  TeamRoomsSnapshot,
  TeamRoomView,
} from "@orvlet/services";
import type { AgentColor } from "@orvlet/shared";
import { isSubagentColor, resolveSubagentColorFromName } from "@/lib/subagentColors.js";

/** The actor that writes room system lines (docs: `orvlet-rooms` in specs/bot-rooms.md). */
export const TEAM_ROOMS_SYSTEM_ACTOR = "orvlet-rooms";

/** Token characters allowed in `@` completion queries (bot names plus `/` for workspace file paths). */
const MENTION_TOKEN_CHAR = /[A-Za-z0-9._/-]/u;

export function teamRoomsSummaryText(snapshot: TeamRoomsSnapshot | null): string {
  const rooms = snapshot?.rooms ?? [];
  if (rooms.length === 0) return "No rooms yet";
  const open = rooms.filter((room) => !room.archived).length;
  const archived = rooms.length - open;
  const openText = open === 1 ? "1 room" : `${open} rooms`;
  return archived > 0 ? `${openText} · ${archived} archived` : openText;
}

/** The name shown for a member: its room alias when it has one, else its teammate name. */
export function roomMemberDisplayName(member: Pick<TeamRoomMemberView, "name" | "alias">): string {
  return member.alias ?? member.name;
}

export type RoomSender =
  | { kind: "you"; label: string }
  | { kind: "system"; label: string }
  | { kind: "bot"; label: string; member: TeamRoomMemberView }
  | { kind: "other"; label: string };

/** Who a room message is from, for the transcript. Bot posts carry the teammate name as actor. */
export function roomSender(room: Pick<TeamRoomView, "members">, from: string): RoomSender {
  if (from === "user") return { kind: "you", label: "You" };
  if (from === TEAM_ROOMS_SYSTEM_ACTOR) return { kind: "system", label: "Orvlet rooms" };
  const member = room.members.find((candidate) => candidate.name === from);
  return member
    ? { kind: "bot", label: roomMemberDisplayName(member), member }
    : { kind: "other", label: from };
}

/** A room slug for the create form: the channel-safe form of the title the user typed. */
export function roomSlugFromTitle(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[^a-z0-9]+/u, "")
    .replace(/-+$/u, "")
    .slice(0, 64);
  return slug || "room";
}

/** Two-letter initials for an avatar fallback, from the visible name. */
export function roomAvatarInitials(label: string): string {
  const letters = [...label].filter((char) => /[\p{L}\p{N}]/u.test(char));
  return (letters.slice(0, 2).join("") || "?").toUpperCase();
}

export interface BotAvatarPresentation {
  /** The profile's `avatar` glyph when it declares one, else initials from the visible name. */
  glyph: string;
  /** Identity color name (see `SUBAGENT_COLOR_CLASS`): the profile `color`, else a name hash. */
  colorName: AgentColor;
}

/** How a bot's avatar renders: its chosen glyph or initials, in its identity color. */
export function botAvatarPresentation(profile: {
  label: string;
  avatar?: string;
  color?: string;
}): BotAvatarPresentation {
  return {
    glyph: profile.avatar ?? roomAvatarInitials(profile.label),
    colorName:
      profile.color && isSubagentColor(profile.color)
        ? profile.color
        : resolveSubagentColorFromName(profile.label),
  };
}

export interface RoomMentionToken {
  /** Index of the `@` in the draft. */
  start: number;
  /** The partial address typed after the `@` (may be empty). */
  query: string;
}

/** The @mention being typed at `caret`, when the draft is mid-mention (bot address or workspace file path). */
export function roomMentionToken(draft: string, caret: number): RoomMentionToken | null {
  let index = caret;
  while (index > 0 && MENTION_TOKEN_CHAR.test(draft[index - 1]!)) index -= 1;
  if (index === 0 || draft[index - 1] !== "@") return null;
  const start = index - 1;
  // The @ must open a word, so an email-like `a@b` never completes.
  if (start > 0 && MENTION_TOKEN_CHAR.test(draft[start - 1]!)) return null;
  return { start, query: draft.slice(start + 1, caret) };
}

/** Format a workspace file/folder relative path for `@` insertion in Work Chat. */
export function formatRoomFileMentionAddress(entry: { relativePath: string; type: "file" | "directory" }): string {
  const clean = entry.relativePath.trim().replace(/\\/gu, "/");
  const normalized = entry.type === "directory" ? `${clean.replace(/\/+$/u, "")}/` : clean;
  return /\s/u.test(normalized) ? `"${normalized}"` : normalized;
}

export interface RoomMentionCandidate {
  member: TeamRoomMemberView;
  /** The address inserted after `@`: the alias when it matches (or is the display name), else the name. */
  address: string;
}

/** Members the partial mention can complete to, in room order. */
export function roomMentionCandidates(
  room: Pick<TeamRoomView, "members">,
  query: string,
): RoomMentionCandidate[] {
  const needle = query.toLowerCase();
  const candidates: RoomMentionCandidate[] = [];
  for (const member of room.members) {
    const alias = member.alias;
    if (alias && alias.toLowerCase().startsWith(needle)) candidates.push({ member, address: alias });
    else if (member.name.toLowerCase().startsWith(needle)) candidates.push({ member, address: member.name });
  }
  return candidates;
}

/** The draft with the mention completed, and where the caret lands (after the trailing space). */
export function applyRoomMention(
  draft: string,
  token: RoomMentionToken,
  caret: number,
  address: string,
): { draft: string; caret: number } {
  const inserted = `@${address} `;
  return {
    draft: draft.slice(0, token.start) + inserted + draft.slice(caret),
    caret: token.start + inserted.length,
  };
}

/** The local calendar day of a message time, as a comparable key. */
export function roomMessageDayKey(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** The transcript day divider for a message time: Today, Yesterday, or the date. */
export function roomMessageDayLabel(at: number, now: number): string {
  if (roomMessageDayKey(at) === roomMessageDayKey(now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (roomMessageDayKey(at) === roomMessageDayKey(yesterday.getTime())) return "Yesterday";
  return new Date(at).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

/** Messages from one sender within this gap render under one header (slice 1g). */
export const ROOM_MESSAGE_GROUP_GAP_MS = 5 * 60 * 1000;

/**
 * Which messages start a visual group: the first message, any message whose sender differs
 * from the previous non-system message, one after a system line, and one after a gap longer
 * than `ROOM_MESSAGE_GROUP_GAP_MS`. System lines always show (they have no header to group).
 */
export function roomMessageGroupStarts(
  messages: readonly TeamRoomMessageView[],
): ReadonlySet<string> {
  const starts = new Set<string>();
  let previous: TeamRoomMessageView | null = null;
  let afterSystem = true;
  for (const message of messages) {
    if (message.from === "system") {
      starts.add(message.id);
      afterSystem = true;
      continue;
    }
    if (
      afterSystem ||
      previous === null ||
      previous.from !== message.from ||
      message.at - previous.at > ROOM_MESSAGE_GROUP_GAP_MS
    ) {
      starts.add(message.id);
    }
    previous = message;
    afterSystem = false;
  }
  return starts;
}

export type RoomMemberStatusTone = "running" | "waiting" | "idle" | "none";

/** The presence tone of a member's joined session status label, for roster dots. */
export function roomMemberStatusTone(status: string): RoomMemberStatusTone {
  const text = status.toLowerCase();
  // Negations first: "Session not running" contains "running" but means idle.
  if (/no session|not running|stopped|finished|idle|done|no live/u.test(text)) return "idle";
  if (/run|work|active|busy/u.test(text)) return "running";
  if (/wait|approval|input|question|pending/u.test(text)) return "waiting";
  return "none";
}

/** The join key of a room member's task with the Agent Manager's task statuses. */
export function teamRoomTaskKey(
  project: { workspacePath: string; workspaceIdentity?: string },
  taskId: string,
): string {
  return `${project.workspaceIdentity?.trim() || project.workspacePath}\u0000${taskId}`;
}

// Work chat (specs/bot-rooms.md, slice 1d): channel rows for the sidebar and the main view's
// channel column, plus the renderer-only read marks. The Work chat main view is the single
// writer of the stored map; the sidebar only reads it.

/** Local-storage key of the owner's Work chat read marks (presentation state, never in the log). */
export const WORK_CHAT_LAST_READ_STORAGE_KEY = "orvlet.workChat.lastRead.v1";

/** The read-mark key of one channel of one project: identity first, never a bare path match. */
export function workChatLastReadKey(
  project: { workspacePath: string; workspaceIdentity?: string },
  roomId: string,
): string {
  return `${project.workspaceIdentity?.trim() || project.workspacePath}\u0000${roomId}`;
}

/** Read marks from storage; anything malformed reads as no marks. */
export function parseWorkChatLastRead(raw: string | null): Map<string, number> {
  const marks = new Map<string, number>();
  if (!raw) return marks;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return marks;
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof key === "string" && typeof value === "number" && Number.isFinite(value) && value > 0) {
        marks.set(key, value);
      }
    }
  } catch {
    return new Map();
  }
  return marks;
}

export interface WorkChatChannelRow {
  room: TeamRoomView;
  /** Time of the channel's latest message, or 0 when it has none. */
  lastActivityAt: number;
  /** True when the latest message is not the owner's and is newer than the owner's read mark. */
  unread: boolean;
}

/**
 * Channel rows in log order, archived channels last. A channel is unread when its latest
 * message (a bot's or a system line) is newer than the read mark; the owner's own last post
 * never makes a channel unread, and an archived channel is never unread.
 */
export function workChatChannels(
  snapshot: TeamRoomsSnapshot | null,
  lastRead: ReadonlyMap<string, number>,
  project: { workspacePath: string; workspaceIdentity?: string },
): WorkChatChannelRow[] {
  const rows: WorkChatChannelRow[] = (snapshot?.rooms ?? []).map((room) => {
    const latest = room.messages[room.messages.length - 1];
    const lastActivityAt = latest?.at ?? 0;
    const readAt = lastRead.get(workChatLastReadKey(project, room.id)) ?? 0;
    return {
      room,
      lastActivityAt,
      unread: !room.archived && latest !== undefined && latest.from !== "user" && lastActivityAt > readAt,
    };
  });
  return [...rows.filter((row) => !row.room.archived), ...rows.filter((row) => row.room.archived)];
}
