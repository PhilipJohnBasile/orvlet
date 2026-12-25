// Board lookup and transcript helpers shared by the rooms service (specs/bot-rooms.md).
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { TeamMessage } from "@orvlet/shared/team-board";
import { teamBoardDir, teamBoardWorkspaceKey } from "@orvlet/shared/team-board-node";
import { routeRoomMessage, type TeamRoom } from "@orvlet/shared/team-rooms";
import { getOrvletDataRootDir } from "../paths.js";
import type { TeamBoardRef } from "./teamBoard.js";
import { roomMessageSender } from "./teamRoomView.js";

export interface RoomBoard {
  dir: string;
  key: string;
  workspacePath: string;
}

export async function boardOf(ref: TeamBoardRef): Promise<RoomBoard> {
  if (!ref.workspacePath || !isAbsolute(ref.workspacePath)) throw new Error("The project path must be absolute.");
  const workspacePath = resolve(ref.workspacePath);
  if (!(await stat(workspacePath)).isDirectory()) throw new Error("The project path is not a folder.");
  const workspace = { workspaceIdentity: ref.workspaceIdentity, workspacePath };
  return { dir: teamBoardDir(getOrvletDataRootDir(), workspace), key: teamBoardWorkspaceKey(workspace), workspacePath };
}

/** The bot most recently reached in this room, replaying routes over the transcript tail. */
export function lastAddressed(room: TeamRoom, messages: readonly TeamMessage[], profileOfName: (name: string) => string | undefined): string | undefined {
  let last: string | undefined;
  for (const message of messages) {
    const from = roomMessageSender(room, message);
    const sender = from === "user" ? "user" : profileOfName(from);
    if (!sender) continue;
    const routed = routeRoomMessage({ room, sender, body: message.body, lastAddressedProfileId: last });
    if (routed.length > 0) last = routed[routed.length - 1];
  }
  return last;
}

/** Within this long after a bot's last activity, an untagged channel message follows up with it. */
export const CHANNEL_FOLLOW_UP_MS = 5 * 60 * 1000;
const BRIEFED_BOT = /^(?:(?:.+?) handed this to (?:.+?)\. |You handed this over\. )?(.+?) was briefed with: /u;

/**
 * The bot an untagged owner message follows up with (specs/bot-rooms.md, "Threads", after Switch):
 * in a thread, the bot that last spoke, was last tagged or was last handed the work there (its
 * delivery's briefed line); in the channel, the bot last
 * addressed among top-level messages, but only within CHANNEL_FOLLOW_UP_MS of its last activity
 * (its last post or delivery in the room).
 */
export function followUpTarget(input: {
  room: TeamRoom;
  messages: readonly TeamMessage[];
  threadOf: (message: TeamMessage) => string | undefined;
  thread: string | undefined;
  now: number;
  systemActor: string;
  profileOfName: (name: string) => string | undefined;
}): string | undefined {
  const { room, messages, threadOf, thread, now, systemActor, profileOfName } = input;
  if (thread) {
    let last: string | undefined;
    for (const message of messages) {
      if (message.id !== thread && threadOf(message) !== thread) continue;
      const from = roomMessageSender(room, message);
      if (from === systemActor) {
        const briefed = BRIEFED_BOT.exec(message.body)?.[1];
        const handedTo = briefed ? profileOfName(briefed) : undefined;
        if (handedTo) last = handedTo;
        continue;
      }
      const bot = from === "user" ? undefined : profileOfName(from);
      if (bot) last = bot;
      else {
        const routed = routeRoomMessage({ room, sender: "user", body: message.body, lastAddressedProfileId: last });
        if (routed.length > 0) last = routed[routed.length - 1];
      }
    }
    return last;
  }
  const topLevel = messages.filter((message) => !threadOf(message));
  const last = lastAddressed(room, topLevel, profileOfName);
  if (!last) return undefined;
  const member = room.members.find((candidate) => candidate.profileId === last);
  if (!member) return undefined;
  let activity = 0;
  for (const message of messages) {
    const from = roomMessageSender(room, message);
    const briefed = from === systemActor ? BRIEFED_BOT.exec(message.body)?.[1] : undefined;
    if (from.toLowerCase() === member.name.toLowerCase() || briefed?.toLowerCase() === member.name.toLowerCase()) activity = Math.max(activity, message.at);
  }
  return now - activity <= CHANNEL_FOLLOW_UP_MS ? last : undefined;
}

/** Consecutive back-and-forth hand-offs between the same two bots allowed before the owner. */
export const PAIR_EXCHANGE_LIMIT = 3;

/**
 * Records a bot-to-bot hand-off and says whether it may be delivered (specs/bot-rooms.md, "No
 * courtesy ping-pong"): the same two bots alternating more than PAIR_EXCHANGE_LIMIT times in a row
 * since the owner last posted wait for the owner.
 */
export function allowPairHop(state: { lastHop?: { from: string; to: string }; pairRun?: number }, from: string, to: string): boolean {
  const reverse = state.lastHop?.from === to && state.lastHop.to === from;
  state.pairRun = reverse ? (state.pairRun ?? 1) + 1 : 1;
  state.lastHop = { from, to };
  return state.pairRun <= PAIR_EXCHANGE_LIMIT;
}
