// Membership is the room access (specs/bot-rooms.md, "Per-bot access"). The team log is
// append-only, so a post by a non-member cannot be prevented here; it is ignored at read time
// instead: never shown in the room view, never attributed, never routed.
import type { TeamMessage } from "@orvlet/shared/team-board";
import type { TeamRoom } from "@orvlet/shared/team-rooms";

const SYSTEM_ACTOR = "orvlet-rooms";

/**
 * Whether a message on the room's channel counts as part of the room: the owner and the rooms
 * service always do; a bot post does when its writing session is a current member's recorded
 * session, or its label is a current member's name or alias (a member's session not yet
 * recorded). Anything else is a stranger's post on this channel.
 */
export function isRoomParticipantPost(room: TeamRoom, message: TeamMessage): boolean {
  if (message.from === "user" || message.from === SYSTEM_ACTOR) return true;
  if (message.session && room.members.some((member) => member.taskId === message.session)) return true;
  const label = message.from.toLowerCase();
  return room.members.some((member) => member.name.toLowerCase() === label || member.alias?.toLowerCase() === label);
}

/** The room's channel messages with non-member posts removed, order kept. */
export function roomParticipantMessages(room: TeamRoom, messages: readonly TeamMessage[] | undefined): TeamMessage[] {
  return (messages ?? []).filter((message) => isRoomParticipantPost(room, message));
}
