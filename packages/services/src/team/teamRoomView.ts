// The rooms view the service returns (specs/bot-rooms.md): the folded log as snapshot types, with
// bot posts attributed by their recorded session. Pure over the folded board.
import type { TeamBoardState, TeamMessage } from "@orvlet/shared/team-board";
import type { TeamRoom } from "@orvlet/shared/team-rooms";
import { roomParticipantMessages } from "./teamRoomAccess.js";
import { roomThreads } from "@orvlet/shared/team-room-threads";
import type { TeamRoomMessageView, TeamRoomsSnapshot } from "./teamRooms.js";
import { pendingManagerPlans } from "./teamRoomManager.js";

const SYSTEM_ACTOR = "orvlet-rooms";
const MESSAGE_TAIL = 200;

/**
 * Who wrote a room message. A bot post is attributed to the member whose recorded bot session
 * wrote it, whatever teammate label the bot passed to TeamChannel (a bot that omits `as` is
 * labelled `lead`); the owner (`user`) and the rooms service keep their names.
 */
export function roomMessageSender(room: TeamRoom, message: TeamMessage): string {
  if (message.from === "user" || message.from === SYSTEM_ACTOR || !message.session) return message.from;
  return room.members.find((member) => member.taskId === message.session)?.name ?? message.from;
}

export function roomsSnapshot(state: TeamBoardState): TeamRoomsSnapshot {
  return {
    rooms: state.rooms.map((room) => roomView(room, roomParticipantMessages(room, state.messages.get(room.channel)))),
  };
}

function roomView(room: TeamRoom, messages: readonly TeamMessage[]): TeamRoomsSnapshot["rooms"][number] {
  const threads = roomThreads(messages, { systemActor: SYSTEM_ACTOR, senderOf: (message) => roomMessageSender(room, message) });
  const plans = pendingManagerPlans(room, messages, SYSTEM_ACTOR, (message) => roomMessageSender(room, message));
  return {
    id: room.id,
    slug: room.slug,
    channel: room.channel,
    title: room.title,
    ...(room.instructions ? { instructions: room.instructions } : {}),
    briefVersion: room.briefVersion ?? 1,
    archived: room.archived,
    documents: room.documents.map((document) => ({
      id: document.id,
      name: document.name,
      ...(document.description ? { description: document.description } : {}),
      ...(document.instructions ? { instructions: document.instructions } : {}),
      content: document.content,
    })),
    references: room.references.map((reference) => ({
      id: reference.id,
      label: reference.label,
      target: reference.target,
      ...(reference.instructions ? { instructions: reference.instructions } : {}),
    })),
    roles: room.roles.map((role) => ({
      id: role.id,
      name: role.name,
      ...(role.instructions ? { instructions: role.instructions } : {}),
      ...(role.holder ? { holder: role.holder } : {}),
    })),
    schedules: room.schedules.map(({ id, everyMinutes, to, prompt, enabled }) => ({ id, everyMinutes, to, prompt, enabled })),
    members: room.members.map((member) => {
      const thread = threads.delivery.get(member.name.toLowerCase());
      return {
        profileId: member.profileId,
        name: member.name,
        ...(member.alias ? { alias: member.alias } : {}),
        ...(member.tools?.length ? { tools: [...member.tools] } : {}),
        ...(member.inbox ? { inbox: { ...member.inbox } } : {}),
        ...(member.inboxRead ? { inboxRead: { ...member.inboxRead } } : {}),
        ...(member.taskId ? { taskId: member.taskId } : {}),
        ...(thread ? { thread } : {}),
      };
    }),
    messages: threadedTail(room, messages, threads.index),
    ...(plans.length > 0
      ? { plans: plans.map((plan) => ({ ...plan, ...(threads.index.get(plan.messageId) ? { thread: threads.index.get(plan.messageId)! } : {}) })) }
      : {}),
  };
}

/**
 * The bounded message tail, each message tagged with its thread (specs/bot-rooms.md, "Threads"),
 * plus the root of any thread the tail reaches into, so a thread never shows without its start.
 */
function threadedTail(room: TeamRoom, messages: readonly TeamMessage[], index: ReadonlyMap<string, string>): TeamRoomMessageView[] {
  // Deduplicate by message id while preserving log order so multi-bot snapshots never duplicate rows.
  const deduped: TeamMessage[] = [];
  const seenIds = new Set<string>();
  for (const message of messages) {
    if (seenIds.has(message.id)) continue;
    seenIds.add(message.id);
    deduped.push(message);
  }
  const tail = deduped.slice(-MESSAGE_TAIL);
  const included = new Set(tail.map((message) => message.id));
  const roots = deduped.filter((message) => !included.has(message.id) && tail.some((reply) => index.get(reply.id) === message.id));
  return [...roots, ...tail].map((message) => ({
    id: message.id,
    from: roomMessageSender(room, message),
    body: message.body,
    at: message.at,
    seq: message.seq,
    ...(index.get(message.id) ? { thread: index.get(message.id)! } : {}),
  }));
}
