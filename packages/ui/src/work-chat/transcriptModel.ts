// The room as rows (specs/bot-rooms.md, "Threads" and "Reads like the video"). The channel shows
// top-level messages, each with a reply summary like a chat app's thread chip; a thread shows its
// root, a replies divider and everything the work produced. The rooms service's bookkeeping lines
// are folded: "<bot> was briefed with …" becomes a caption on that bot's next reply (or its live
// row), answered approvals collapse into one quiet line, a hand-off becomes a thin divider, a
// scheduled run a small note. A bot whose turn is live gets a "Working on it" row in its thread.
import type { TeamRoomMessageView, TeamRoomView } from "@orvlet/services";
import { dedupeTeamRoomMessages, type TeamRoomLiveStream } from "@/work-chat/teamRoomsLiveState.js";

export const SYSTEM_SENDER = "orvlet-rooms";

type RoomRows = Pick<TeamRoomView, "messages" | "members" | "approvals" | "plans">;
type NoteIcon = "check" | "handoff" | "schedule" | "plan" | "alert" | "info";

export interface ThreadSummary {
  count: number;
  lastAt: number;
  /** Names of those who replied, most recent first, without repeats. */
  repliers: string[];
  /** Bots working in this thread right now. */
  working: string[];
  /** Bots in this thread waiting for the owner's OK. */
  waiting: string[];
  /** The latest problem line in the thread (a failed turn, a paused chain) not yet followed by a reply. */
  alert?: string;
}

export type TranscriptRow =
  | { kind: "day"; key: string; at: number }
  | { kind: "message"; key: string; message: TeamRoomMessageView; grouped: boolean; caption?: string; summary?: ThreadSummary }
  | { kind: "note"; key: string; icon: NoteIcon; text: string; detail?: string; messageId?: string; summary?: ThreadSummary }
  | { kind: "replies"; key: string; count: number }
  | { kind: "live"; key: string; profileId: string; name: string; since?: number; caption?: string; step?: string; streamText?: string };

const BRIEFED = /^(?:(.+?) handed this to (.+?)\. |You handed this over\. )?(.+?) was briefed with: (.+?)\.?$/u;
const CHOSE = /^You chose "(.+?)" for (.+?): (.+)$/u;
const SCHEDULED = /^Scheduled \(every (\d+) min\) for (.+?): ([\s\S]+)$/u;
const PLAN = /^Plan \S+ (approved|declined)(?::\s*([\s\S]*))?/u;
/** The rooms service's problem lines: failed or empty turns, bots that could not start, paused chains. */
const ALERT = / hit an error and did not answer| could not start| could not be reached just now| finished without saying anything| went back and forth | chain stopped at the hop limit/u;
const GROUP_GAP_MS = 5 * 60 * 1000;

function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** What a briefed-with line becomes on the bot's reply: "Read the room brief, Pricing rules, …";
 *  "no earlier messages" says nothing the owner needs, so a bare first briefing has no caption. */
export function briefingCaption(summary: string): string | undefined {
  const parts = summary.split(", ").filter((part) => part !== "no earlier messages");
  return parts.length > 0 ? `Read ${parts.join(", ")}` : undefined;
}

const nameOf = (member: TeamRoomView["members"][number]) => member.alias ?? member.name;
const planSender = (room: RoomRows, plan: NonNullable<TeamRoomView["plans"]>[number]) =>
  room.messages.find((message) => message.id === plan.messageId)?.from ?? "manager";
const pushOnce = (list: string[], name: string) => {
  if (!list.includes(name)) list.push(name);
};

/** Per root message: how many replies, who replied, who is working or waiting there. */
export function threadSummaries(
  room: RoomRows,
  working: ReadonlySet<string>,
  streams?: ReadonlyMap<string, TeamRoomLiveStream>,
): Map<string, ThreadSummary> {
  const summaries = new Map<string, ThreadSummary>();
  const ensure = (root: string) => {
    let summary = summaries.get(root);
    if (!summary) summaries.set(root, (summary = { count: 0, lastAt: 0, repliers: [], working: [], waiting: [] }));
    return summary;
  };
  for (const message of dedupeTeamRoomMessages(room.messages)) {
    if (!message.thread) continue;
    if (message.from === SYSTEM_SENDER) {
      if (ALERT.test(message.body)) ensure(message.thread).alert = message.body;
      continue;
    }
    const summary = ensure(message.thread);
    delete summary.alert;
    summary.count += 1;
    summary.lastAt = Math.max(summary.lastAt, message.at);
    summary.repliers = [message.from, ...summary.repliers.filter((name) => name !== message.from)];
  }
  for (const member of room.members) {
    const stream = streams?.get(member.profileId);
    const activeThread = stream?.thread ?? member.thread;
    if (!activeThread) continue;
    if (working.has(member.profileId) || stream !== undefined) pushOnce(ensure(activeThread).working, nameOf(member));
    if (room.approvals?.some((approval) => approval.profileId === member.profileId)) pushOnce(ensure(activeThread).waiting, nameOf(member));
  }
  for (const plan of room.plans ?? []) {
    if (plan.thread) pushOnce(ensure(plan.thread).waiting, planSender(room, plan));
  }
  return summaries;
}

/** Whether a member's current work is shown in this scope (a thread, or the channel when null). */
const inThread = (memberThread: string | undefined, thread: string | null) => (thread ? memberThread === thread : !memberThread);

/** The rows of the channel (`thread` null) or of one thread. */
export function buildTranscriptRows(
  room: RoomRows,
  working: ReadonlySet<string>,
  thread: string | null = null,
  streams?: ReadonlyMap<string, TeamRoomLiveStream>,
): TranscriptRow[] {
  const messages = dedupeTeamRoomMessages(room.messages);
  const inScope = (message: TeamRoomMessageView) => (thread ? message.id === thread || message.thread === thread : !message.thread);
  const summaries = thread ? new Map<string, ThreadSummary>() : threadSummaries(room, working, streams);
  const rows: TranscriptRow[] = [];
  const pendingCaption = new Map<string, string>();
  const briefedAt = new Map<string, number>();
  const latestBodyBySender = new Map<string, string>();
  let lastDay = "";
  let previous: TeamRoomMessageView | undefined;
  let replies = 0;
  let approvalRun: { key: string; bot: string; lines: string[] } | undefined;
  const flushApprovals = () => {
    if (!approvalRun) return;
    const count = approvalRun.lines.length;
    rows.push({
      kind: "note",
      key: approvalRun.key,
      icon: "check",
      text: count === 1 ? `You answered ${approvalRun.bot}: ${approvalRun.lines[0]}` : `You answered ${count} requests from ${approvalRun.bot}`,
      detail: approvalRun.lines.join("\n"),
    });
    approvalRun = undefined;
    previous = undefined;
  };
  const note = (message: TeamRoomMessageView, icon: NoteIcon, text: string, detail?: string) => {
    const summary = summaries.get(message.id);
    rows.push({ kind: "note", key: `${icon}-${message.id}`, icon, text, messageId: message.id, ...(detail ? { detail } : {}), ...(summary ? { summary } : {}) });
    // A note between two messages of one sender breaks their grouping.
    previous = undefined;
  };
  for (const message of messages) {
    if (!inScope(message)) continue;
    const day = dayKey(message.at);
    if (day !== lastDay) {
      flushApprovals();
      rows.push({ kind: "day", key: `day-${message.id}`, at: message.at });
      lastDay = day;
      previous = undefined;
    }
    if (message.from === SYSTEM_SENDER) {
      const chose = CHOSE.exec(message.body);
      if (chose) {
        const line = `${chose[1]} — ${chose[3]}`;
        if (approvalRun && approvalRun.bot === chose[2]) approvalRun.lines.push(line);
        else {
          flushApprovals();
          approvalRun = { key: `appr-${message.id}`, bot: chose[2]!, lines: [line] };
        }
        continue;
      }
      flushApprovals();
      const briefed = BRIEFED.exec(message.body);
      if (briefed) {
        if (briefed[1] && briefed[2]) note(message, "handoff", `${briefed[1]} handed this to ${briefed[2]}`);
        else if (message.body.startsWith("You handed this over.")) note(message, "handoff", `You handed this to ${briefed[3]}`);
        const caption = briefingCaption(briefed[4]!);
        const targetKey = briefed[3]!.toLowerCase();
        if (caption) pendingCaption.set(targetKey, caption);
        else pendingCaption.delete(targetKey);
        briefedAt.set(targetKey, message.at);
        latestBodyBySender.delete(targetKey);
        continue;
      }
      const scheduled = SCHEDULED.exec(message.body);
      const plan = PLAN.exec(message.body);
      if (scheduled) note(message, "schedule", `Scheduled run for ${scheduled[2]}`, scheduled[3]!.trim());
      else if (plan) note(message, "plan", plan[1] === "approved" ? `You approved the manager's plan${plan[2] ? `: ${plan[2]}` : ""}` : "You declined the manager's plan");
      else note(message, ALERT.test(message.body) ? "alert" : "info", message.body);
    } else {
      flushApprovals();
      const senderKey = message.from.toLowerCase();
      const caption = pendingCaption.get(senderKey);
      if (caption) pendingCaption.delete(senderKey);
      latestBodyBySender.set(senderKey, message.body.trim());
      const summary = summaries.get(message.id);
      const grouped =
        !caption && !summary && previous !== undefined && previous.from === message.from && message.at - previous.at < GROUP_GAP_MS && !summaries.get(previous.id);
      rows.push({ kind: "message", key: message.id, message, grouped, ...(caption ? { caption } : {}), ...(summary ? { summary } : {}) });
      previous = message;
      if (thread && message.id !== thread) replies += 1;
    }
    // The thread's root comes first, then a divider counting the replies under it.
    if (thread && message.id === thread) rows.push({ kind: "replies", key: "replies", count: 0 });
  }
  flushApprovals();
  const divider = rows.find((row): row is Extract<TranscriptRow, { kind: "replies" }> => row.kind === "replies");
  if (divider) divider.count = replies;
  for (const member of room.members) {
    const stream = streams?.get(member.profileId);
    const isLive = working.has(member.profileId) || stream !== undefined;
    if (!isLive || !inThread(stream?.thread ?? member.thread, thread)) continue;
    const keys = member.alias ? [member.name.toLowerCase(), member.alias.toLowerCase()] : [member.name.toLowerCase()];
    const caption = keys.map((key) => pendingCaption.get(key)).find(Boolean);
    const since = keys.map((key) => briefedAt.get(key)).find((at) => at !== undefined);
    const rawStreamText = stream?.text.trim() ? stream.text : undefined;
    const persistedAlready =
      rawStreamText !== undefined && keys.some((key) => latestBodyBySender.get(key) === rawStreamText.trim());
    const streamText = persistedAlready ? undefined : rawStreamText;
    const step = stream?.step?.trim() || undefined;
    rows.push({
      kind: "live",
      key: `live-${member.profileId}`,
      profileId: member.profileId,
      name: nameOf(member),
      ...(since !== undefined ? { since } : {}),
      ...(caption ? { caption } : {}),
      ...(step ? { step } : {}),
      ...(streamText ? { streamText } : {}),
    });
  }
  return rows;
}

/** The approvals shown in this scope: a thread's, or (channel) those of bots working outside threads. */
export function approvalsInScope(room: RoomRows, thread: string | null): NonNullable<TeamRoomView["approvals"]> {
  return (room.approvals ?? []).filter((approval) => inThread(room.members.find((member) => member.profileId === approval.profileId)?.thread, thread));
}

/** The manager plans shown in this scope. */
export function plansInScope(room: RoomRows, thread: string | null): NonNullable<TeamRoomView["plans"]> {
  return (room.plans ?? []).filter((plan) => (thread ? plan.thread === thread : !plan.thread));
}

/** Threads with a request waiting for the owner, newest first, for the channel's "needs you" bar. */
export function waitingThreads(room: RoomRows): { thread: string; names: string[] }[] {
  const waiting = new Map<string, string[]>();
  const add = (thread: string | undefined, name: string) => {
    if (!thread) return;
    const names = waiting.get(thread) ?? [];
    pushOnce(names, name);
    waiting.set(thread, names);
  };
  for (const approval of room.approvals ?? []) {
    const member = room.members.find((candidate) => candidate.profileId === approval.profileId);
    add(member?.thread, member ? nameOf(member) : approval.botName);
  }
  for (const plan of room.plans ?? []) add(plan.thread, planSender(room, plan));
  return [...waiting].map(([thread, names]) => ({ thread, names })).reverse();
}

/** "0:42", "3:05", "1:02:10" — the live row's elapsed time. */
export function elapsedLabel(since: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** "just now", "3m ago", "2h ago" — for a thread chip's last reply. */
export function agoLabel(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}
