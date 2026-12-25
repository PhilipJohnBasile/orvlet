// Inbox-note folding (specs/bot-rooms.md, "Coordinator inbox notes for agent teams"). Pure.
/** The inbox fields of a room member (TeamRoomMember in team-rooms.ts), kept here so the two modules don't import each other. */
interface InboxMember {
  inbox?: { text: string; version: number };
  inboxRead?: { inbox: number; brief: number; ack?: string; at: number };
}

export const INBOX_NOTE_MAX = 2000;
export const INBOX_ACK_MAX = 500;

/** Sets or clears the note; an identical text keeps its version, a changed one bumps it. */
export function applyMemberInbox(member: InboxMember, inbox: string | null): void {
  const text = inbox === null ? "" : inbox.trim().slice(0, INBOX_NOTE_MAX);
  if (!text) delete member.inbox;
  else if (member.inbox?.text !== text) member.inbox = { text, version: (member.inbox?.version ?? 0) + 1 };
}

/** Records the versions a bot read and, when given, what it said it applied (kept for the same inbox version). */
export function applyInboxRead(
  member: InboxMember,
  event: { inbox: number; brief: number; ack?: string | null; at: number },
): void {
  const ack = event.ack ? event.ack.trim().slice(0, INBOX_ACK_MAX) : member.inboxRead?.inbox === event.inbox ? member.inboxRead?.ack : undefined;
  member.inboxRead = { inbox: event.inbox, brief: event.brief, ...(ack ? { ack } : {}), at: event.at };
}
