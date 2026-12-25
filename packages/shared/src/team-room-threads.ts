// Threads in a room (specs/bot-rooms.md, "Threads"). An owner's message that gives work starts a
// thread; everything the work produces lives in it. Owner replies carry their thread on the log;
// a bot's posts are filed under the thread of its latest delivery, which the rooms service records
// on the "<bot> was briefed with" line it writes at each delivery. Pure over the folded messages.
import type { TeamMessage } from "./team-board.js";

const BRIEFED = /^(?:(?:.+?) handed this to (?:.+?)\. |You handed this over\. )?(.+?) was briefed with: /u;

export interface RoomThreads {
  /** Message id → thread root id, for every message that belongs to a thread. */
  index: Map<string, string>;
  /** Lowercase bot name → the thread of its latest delivery, for bots whose latest delivery was in one. */
  delivery: Map<string, string>;
}

export function roomThreads(
  messages: readonly TeamMessage[],
  options: { systemActor: string; senderOf: (message: TeamMessage) => string },
): RoomThreads {
  const index = new Map<string, string>();
  const delivery = new Map<string, string>();
  for (const message of messages) {
    if (message.thread) index.set(message.id, message.thread);
    if (message.from === options.systemActor) {
      const briefed = BRIEFED.exec(message.body);
      // A delivery outside any thread ends the bot's previous thread for its later posts.
      if (briefed) {
        if (message.thread) delivery.set(briefed[1]!.toLowerCase(), message.thread);
        else delivery.delete(briefed[1]!.toLowerCase());
      }
      continue;
    }
    const from = options.senderOf(message);
    if (message.thread || from === "user") continue;
    const thread = delivery.get(from.toLowerCase());
    if (thread && thread !== message.id) index.set(message.id, thread);
  }
  return { index, delivery };
}

/** Message id → thread root id, for every message that belongs to a thread. */
export function roomThreadIndex(
  messages: readonly TeamMessage[],
  options: { systemActor: string; senderOf: (message: TeamMessage) => string },
): Map<string, string> {
  return roomThreads(messages, options).index;
}

/** The thread a message belongs to, or its own id when it is (or starts) a top-level message. */
export function threadRootOf(message: Pick<TeamMessage, "id">, index: ReadonlyMap<string, string>): string {
  return index.get(message.id) ?? message.id;
}
