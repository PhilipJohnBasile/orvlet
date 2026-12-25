// Rooms (specs/model-rooms.md, "Turn-taking modes"): who acts next. Pure: the decision depends only
// on the configuration, the transcript and the run state.
import {
  findMentions,
  hasYield,
  type RoomConfig,
  type RoomMessage,
  type RoomRunState,
  type RoomStopReason,
} from "@orvlet/shared/model-rooms";
import { speakersOf } from "./roomModel.js";

export type RoomStep =
  | { kind: "speak"; participantId: string; via: "mention" | "pick" | "order" | "handover" | "fallback" }
  | { kind: "moderate"; moderatorId: string }
  | { kind: "judge"; judgeId: string }
  | { kind: "wait-user"; reason: "user-turn" | "user-pick" }
  | { kind: "finish"; reason: RoomStopReason; detail: string };

interface SeatEvent {
  seat: string;
  message: RoomMessage;
  index: number;
}

/** Turns of the models and the person, plus the person's skipped turns, in transcript order. */
export function seatEvents(messages: readonly RoomMessage[]): SeatEvent[] {
  const events: SeatEvent[] = [];
  messages.forEach((message, index) => {
    if (!message.speaker) return;
    const counts =
      (message.kind === "turn" && message.status !== "error" && message.status !== "streaming") ||
      (message.kind === "notice" && message.speaker.kind === "user");
    if (!counts) return;
    events.push({ seat: message.speaker.kind === "user" ? "user" : message.speaker.participantId, message, index });
  });
  return events;
}

function isSpeaker(config: RoomConfig, id: string | undefined): id is string {
  return Boolean(id) && speakersOf(config).some((speaker) => speaker.id === id);
}

function lastModelEvent(config: RoomConfig, events: readonly SeatEvent[]): SeatEvent | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (isSpeaker(config, events[index]!.seat)) return events[index];
  }
  return undefined;
}

function userSpokeAfter(events: readonly SeatEvent[], after: SeatEvent | undefined): boolean {
  const from = after ? after.index : -1;
  return events.some((event) => event.seat === "user" && event.index > from);
}

/** Free-form monopoly cap: within the last 2 × speakers turns nobody has more than ceil(W / n) + 1. */
export function cappedSpeakers(config: RoomConfig, events: readonly SeatEvent[]): Set<string> {
  const speakers = speakersOf(config);
  const window = 2 * speakers.length;
  const cap = Math.ceil(window / speakers.length) + 1;
  const recent = events.filter((event) => isSpeaker(config, event.seat)).slice(-window);
  const counts = new Map<string, number>();
  for (const event of recent) counts.set(event.seat, (counts.get(event.seat) ?? 0) + 1);
  return new Set([...counts].filter(([, count]) => count >= cap).map(([id]) => id));
}

/** The speaker heard least recently (never heard first, in listed order), excluding some ids. */
export function leastRecentlyHeard(config: RoomConfig, events: readonly SeatEvent[], exclude: ReadonlySet<string>): string | undefined {
  const candidates = speakersOf(config).filter((speaker) => !exclude.has(speaker.id));
  let best: { id: string; last: number } | undefined;
  for (const candidate of candidates) {
    let last = -1;
    for (const event of events) if (event.seat === candidate.id) last = event.index;
    if (!best || last < best.last) best = { id: candidate.id, last };
  }
  return best?.id;
}

/** Round-robin seats: the speakers in listed order, then the participating user. */
export function roundRobinOrder(config: RoomConfig): string[] {
  const order = speakersOf(config).map((speaker) => speaker.id);
  if (config.userParticipates) order.push("user");
  return order;
}

/**
 * The rotation after the seat at `run.rotation` took its turn in order. Out-of-order turns (an
 * @mention, a pick) and interjections never move the rotation.
 */
export function advanceRotation(config: RoomConfig, run: RoomRunState): number {
  const order = roundRobinOrder(config);
  return (((run.rotation ?? 0) % order.length) + 1) % order.length;
}

function roundRobin(config: RoomConfig, events: readonly SeatEvent[], run: RoomRunState): RoomStep {
  const order = roundRobinOrder(config);
  if (run.rotation !== undefined) {
    const seat = order[run.rotation % order.length]!;
    return seat === "user" ? { kind: "wait-user", reason: "user-turn" } : { kind: "speak", participantId: seat, via: "order" };
  }
  // Rooms saved before the rotation existed: derive it from the transcript.
  const last = lastModelEvent(config, events);
  if (!last) return { kind: "speak", participantId: order[0]!, via: "order" };
  const position = order.indexOf(last.seat);
  const candidate = order[(position + 1) % order.length]!;
  if (candidate !== "user") return { kind: "speak", participantId: candidate, via: "order" };
  if (!userSpokeAfter(events, last)) return { kind: "wait-user", reason: "user-turn" };
  return { kind: "speak", participantId: order[(position + 2) % order.length]!, via: "order" };
}

function freeForm(config: RoomConfig, events: readonly SeatEvent[]): RoomStep {
  const speakers = speakersOf(config);
  const last = lastModelEvent(config, events);
  if (!last) return { kind: "speak", participantId: speakers[0]!.id, via: "order" };
  const capped = cappedSpeakers(config, events);
  const targets = speakers.filter((speaker) => speaker.id !== last.seat).map((speaker) => ({ id: speaker.id, name: speaker.name }));
  if (config.userParticipates) targets.push({ id: "user", name: "You" });
  const text = last.message.text;
  const mentions = hasYield(text) ? [] : findMentions(text, targets);
  if (mentions[0] === "user" && !userSpokeAfter(events, last)) return { kind: "wait-user", reason: "user-turn" };
  const handover = mentions.find((id) => id !== "user" && !capped.has(id));
  if (handover) return { kind: "speak", participantId: handover, via: "handover" };
  const fallback =
    leastRecentlyHeard(config, events, new Set([last.seat, ...capped])) ?? leastRecentlyHeard(config, events, new Set([last.seat]));
  return { kind: "speak", participantId: fallback ?? speakers[0]!.id, via: "fallback" };
}

function debate(config: RoomConfig, messages: readonly RoomMessage[], events: readonly SeatEvent[], run: RoomRunState): RoomStep {
  const speakers = speakersOf(config);
  const judge = config.participants.find((participant) => participant.role === "judge");
  const spoken = events.filter((event) => isSpeaker(config, event.seat)).length;
  const done = spoken >= config.debateRounds * speakers.length || run.turnCount >= run.turnBudget;
  if (done) {
    if (messages.some((message) => message.kind === "verdict" && message.status === "done")) {
      return { kind: "finish", reason: "verdict", detail: "The judge has decided." };
    }
    if (judge) return { kind: "judge", judgeId: judge.id };
    return { kind: "finish", reason: "max-turns", detail: "The debate rounds are over." };
  }
  return { kind: "speak", participantId: speakers[spoken % speakers.length]!.id, via: "order" };
}

/** The next step of a running room. */
export function decideNextStep(config: RoomConfig, messages: readonly RoomMessage[], run: RoomRunState): RoomStep {
  const events = seatEvents(messages);
  if (config.turnMode === "debate") {
    const step = debate(config, messages, events, run);
    if (step.kind !== "speak") return step;
  } else if (run.turnCount >= run.turnBudget) {
    return { kind: "finish", reason: "max-turns", detail: `The room reached its limit of ${run.turnBudget} turns.` };
  }
  if (isSpeaker(config, run.pendingMentionId)) return { kind: "speak", participantId: run.pendingMentionId, via: "mention" };
  if (isSpeaker(config, run.nextSpeakerId)) return { kind: "speak", participantId: run.nextSpeakerId, via: "pick" };
  switch (config.turnMode) {
    case "round-robin":
      return roundRobin(config, events, run);
    case "free-form":
    // Live rooms are not scheduled by turns (the live runner decides); this is only a fallback.
    case "live":
      return freeForm(config, events);
    case "debate":
      return debate(config, messages, events, run);
    case "moderated": {
      const moderator = config.participants.find((participant) => participant.role === "moderator");
      return moderator ? { kind: "moderate", moderatorId: moderator.id } : { kind: "wait-user", reason: "user-pick" };
    }
  }
}

/** Round-robin order after the last model speaker; the fallback when a moderator's answer is invalid. */
export function roundRobinFallback(config: RoomConfig, messages: readonly RoomMessage[]): string {
  const events = seatEvents(messages);
  const speakers = speakersOf(config);
  const last = lastModelEvent(config, events);
  if (!last) return speakers[0]!.id;
  const position = speakers.findIndex((speaker) => speaker.id === last.seat);
  return speakers[(position + 1) % speakers.length]!.id;
}
