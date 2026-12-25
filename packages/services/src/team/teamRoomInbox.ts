// Recording what a room bot read of its inbox note and the room brief, and its acknowledgement
// (specs/bot-rooms.md, "Coordinator inbox notes for agent teams").
import type { TeamMessage, TeamRoom, TeamRoomMember } from "@orvlet/shared/team-board";
import { commitTeamBoardEvents } from "@orvlet/shared/team-board-node";

interface Board {
  dir: string;
  key: string;
}
interface Logger {
  warn(message: string, data?: Record<string, unknown>): void;
}

/** Called when a delivery starts: the bot reads the latest note and brief with this task. */
export async function recordInboxRead(input: { board: Board; room: TeamRoom; member: TeamRoomMember; log: Logger }): Promise<void> {
  const { board, room, member } = input;
  await commitTeamBoardEvents(
    board.dir,
    { name: "user" },
    [{ type: "room.inboxRead", roomId: room.id, profileId: member.profileId, inbox: member.inbox?.version ?? 0, brief: room.briefVersion ?? 1 }],
    Date.now,
    board.key,
  ).catch((cause: unknown) => input.log.warn("inbox read could not be recorded", { cause: String(cause) }));
}

/** The bot's own "Inbox applied: ..." line in its reply is its acknowledgement of the note it just read. */
export async function recordInboxAck(input: {
  board: Board;
  room: TeamRoom;
  member: TeamRoomMember;
  taskMessages: readonly TeamMessage[];
  sinceSeq: number;
  senderOf: (message: TeamMessage) => string;
  log: Logger;
}): Promise<void> {
  const { board, room, member } = input;
  if (!member.inbox) return;
  const mine = input.taskMessages.filter((message) => message.seq > input.sinceSeq && input.senderOf(message).toLowerCase() === member.name.toLowerCase());
  const ack = mine.map((message) => /^\W*Inbox applied:\s*(.+)$/imu.exec(message.body)?.[1]).find(Boolean);
  if (!ack) return;
  await commitTeamBoardEvents(
    board.dir,
    { name: "user" },
    [{ type: "room.inboxRead", roomId: room.id, profileId: member.profileId, inbox: member.inbox.version, brief: room.briefVersion ?? 1, ack }],
    Date.now,
    board.key,
  ).catch((cause: unknown) => input.log.warn("inbox acknowledgement could not be recorded", { cause: String(cause) }));
}
