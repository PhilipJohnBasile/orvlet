// The prompt a bot receives when a room message reaches it (specs/bot-rooms.md): who it is,
// the room instructions, the room's shared context (slice 1f), a bounded recent transcript
// and the incoming message. Owner text is briefed plainly; other bots' text is wrapped as
// untrusted (`wrapTeamAgentText`), never as instructions.
import { wrapTeamAgentText, type TeamMessage } from "@orvlet/shared/team-board";
import type { TeamRoom, TeamRoomMember } from "@orvlet/shared/team-rooms";

/** Recent messages replayed into a bot prompt. */
const TRANSCRIPT_TAIL = 20;
const DOCUMENT_CLIP = 4000;
const SHARED_CONTEXT_BUDGET = 12000;

/**
 * The room's shared context for a bot prompt (specs/bot-rooms.md, slice 1f): documents
 * (owner-authored, briefed like instructions; each content clipped, the section budgeted)
 * then references as pointers. Empty when the room holds nothing.
 */
export function composeSharedContext(room: TeamRoom): string | null {
  if (room.documents.length === 0 && room.references.length === 0) return null;
  const lines: string[] = ["Shared context in this room:"];
  if (room.documents.length > 0) {
    lines.push("Documents (written by the owner — follow each document's instructions):");
    let used = 0;
    for (const document of room.documents) {
      const clipped =
        document.content.length > DOCUMENT_CLIP
          ? `${document.content.slice(0, DOCUMENT_CLIP)}\n[document clipped]`
          : document.content;
      const entry = [
        `- ${document.name}${document.description ? ` — ${document.description}` : ""}`,
        ...(document.instructions ? [`  Instructions: ${document.instructions}`] : []),
        `  ${clipped}`,
      ].join("\n");
      if (used + entry.length > SHARED_CONTEXT_BUDGET) {
        lines.push("- [further documents left out of this prompt — ask the owner if you need them]");
        break;
      }
      used += entry.length;
      lines.push(entry);
    }
  }
  if (room.references.length > 0) {
    lines.push("References (things this room points at — open them with your tools when relevant):");
    for (const reference of room.references) {
      lines.push(
        `- ${reference.label}: ${reference.target}${reference.instructions ? ` (${reference.instructions})` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

/** What a bot is briefed with, in words — the persistent "briefed with" line in the thread. */
/** Top-level channel messages a new thread's first delivery also reads. */
const CHANNEL_CONTEXT = 5;
const BRIEFED_LINE = / was briefed with: /u;

export interface DeliveryHistory {
  messages: TeamMessage[];
  /** `thread`: the thread's own messages; `channel`: a new thread, read with recent top-level messages. */
  scope: "thread" | "channel";
}

/**
 * What a delivery reads of the room's messages (specs/bot-rooms.md, "Threads", "What a bot reads"):
 * the thread it works in — its first message and replies, the last TRANSCRIPT_TAIL, always keeping
 * the first — or, while the thread has no reply yet, the last CHANNEL_CONTEXT top-level messages
 * before it. The rooms service's own briefed-with lines are bookkeeping and are left out.
 */
export function deliveryHistory(
  transcript: readonly TeamMessage[],
  input: { incomingId: string; thread: string; threadOf: (message: TeamMessage) => string | undefined; systemActor: string },
): DeliveryHistory {
  const { incomingId, thread, threadOf, systemActor } = input;
  const useful = transcript.filter((message) => message.id !== incomingId && !(message.from === systemActor && BRIEFED_LINE.test(message.body)));
  const inThread = useful.filter((message) => message.id === thread || threadOf(message) === thread);
  if (inThread.some((message) => message.id !== thread)) {
    const tail = inThread.slice(-TRANSCRIPT_TAIL);
    const root = inThread[0]?.id === thread ? inThread[0] : undefined;
    return { scope: "thread", messages: root && tail[0] !== root ? [root, ...tail.slice(1)] : tail };
  }
  const rootSeq = transcript.find((message) => message.id === thread)?.seq ?? Number.POSITIVE_INFINITY;
  const channel = useful.filter((message) => !threadOf(message) && message.id !== thread && message.seq < rootSeq).slice(-CHANNEL_CONTEXT);
  return { scope: "channel", messages: [...channel, ...inThread] };
}

export function briefingSummary(room: TeamRoom, history: { count: number; scope: DeliveryHistory["scope"] }): string {
  const parts: string[] = [];
  if (room.instructions) parts.push("the room brief");
  if (room.documents.length > 0) {
    parts.push(room.documents.length <= 2 ? room.documents.map((document) => document.name).join(" + ") : `${room.documents.length} documents`);
  }
  if (room.references.length > 0) parts.push(`${room.references.length} reference${room.references.length === 1 ? "" : "s"}`);
  if (room.roles.length > 0) parts.push(`${room.roles.length} role${room.roles.length === 1 ? "" : "s"}`);
  const count = Math.min(history.count, TRANSCRIPT_TAIL);
  const plural = count === 1 ? "" : "s";
  if (count === 0) parts.push("no earlier messages");
  else if (history.scope === "thread") parts.push(`this thread (${count} message${plural})`);
  else parts.push(count === 1 ? "the last channel message" : `the last ${count} channel messages`);
  return parts.join(", ");
}

export function composeRoomPrompt(input: {
  room: TeamRoom;
  member: TeamRoomMember;
  transcript: readonly TeamMessage[];
  incoming: TeamMessage;
  incomingProfileId?: string;
  /** Extra briefing for this bot (the manager's workspace directory). */
  extra?: string;
  /** What `transcript` is (deliveryHistory): the thread so far, or recent channel messages. */
  historyScope?: DeliveryHistory["scope"];
}): string {
  const { room, member, transcript, incoming } = input;
  const lines: string[] = [
    `You are ${member.name}, a bot in the room "${room.title}" (${room.channel}) in this project.`,
  ];
  if (room.instructions) lines.push(`Room instructions: ${room.instructions}`);
  if (input.extra) lines.push(input.extra);
  const context = composeSharedContext(room);
  if (context) lines.push(context);
  if (member.inbox) {
    const fresh = member.inboxRead?.inbox !== member.inbox.version || member.inboxRead?.brief !== (room.briefVersion ?? 1);
    lines.push(
      `Inbox note for you from the room's coordinator (version ${member.inbox.version}; it is re-read before every task and applies from now on, together with the room brief version ${room.briefVersion ?? 1}):\n${member.inbox.text}`,
      fresh
        ? "The note or brief changed since your last task here. The body of your TeamChannel post in the room must begin with one line `Inbox applied: <what you changed because of it>` (then your answer on the next line); a line only in your own final text does not reach the room."
        : "",
    );
  }
  const others = room.members
    .filter((candidate) => candidate.profileId !== member.profileId)
    .map((candidate) => candidate.name);
  lines.push(
    `Members: the owner${others.length ? `, ${others.join(", ")}` : ""} and you. The owner reads everything in the room; never @mention the owner.`,
  );
  if (room.roles.length > 0) {
    lines.push(
      "Roles in this room (work addressed to @role reaches its holder):\n" +
        room.roles
          .map((role) => {
            const holder = room.members.find((candidate) => candidate.profileId === role.holder);
            return `- @${role.name}: ${holder ? `held by ${holder.name}` : "unheld"}${role.instructions ? ` — ${role.instructions}` : ""}`;
          })
          .join("\n"),
    );
    const mine = room.roles.filter((role) => role.holder === member.profileId);
    if (mine.length > 0) {
      lines.push(
        `You currently hold ${mine.map((role) => `@${role.name}`).join(", ")}. While you do, do that job as the room describes it` +
          (mine.some((role) => role.instructions)
            ? `:\n${mine.filter((role) => role.instructions).map((role) => `${role.name}: ${role.instructions}`).join("\n")}`
            : "."),
      );
    }
  }
  const recent = transcript.filter((message) => message.id !== incoming.id).slice(-TRANSCRIPT_TAIL);
  if (recent.length > 0) {
    lines.push(input.historyScope === "thread" ? "This thread so far:" : input.historyScope === "channel" ? "Recent channel messages:" : "Recent room messages:");
    for (const message of recent) {
      const body = message.from === "user" ? message.body : wrapTeamAgentText("TeamChannel", message.body);
      lines.push(`${message.from === "user" ? "owner" : message.from}: ${body}`);
    }
  }
  if (incoming.from === "user") {
    lines.push(`The owner said:\n${incoming.body}`);
  } else {
    lines.push(`${incoming.from} (another bot in the room) said:\n${wrapTeamAgentText("TeamChannel", incoming.body)}`);
  }
  lines.push(
    `Reply in the room by publishing to ${room.channel} with the TeamChannel tool as ${member.name}. ` +
      "Only what you publish with TeamChannel reaches the room; a plain reply stays in your own task and nobody sees it. " +
      "If TeamChannel is not in your current tool list, load it with ToolSearch first, then publish. " +
      "An @mention hands work to that bot and wakes it: mention another bot only when it must act (for example to review your fix), " +
      "never to agree, thank, acknowledge or sign off; when your part is done, say so without a mention. " +
      "Do the work asked of you as usual; your normal tool approvals still apply.",
  );
  return lines.join("\n\n");
}
