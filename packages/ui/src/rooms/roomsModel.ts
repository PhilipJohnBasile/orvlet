// Rooms (specs/model-rooms.md): pure presentation helpers for the Rooms view. The Host owns every
// room; nothing here keeps state.
import {
  ROOM_USER_NAME,
  type RoomConfig,
  type RoomMessage,
  type RoomParticipantStats,
  type RoomRunStatus,
  type RoomSnapshot,
  type RoomStopReason,
  type RoomTurnMode,
} from "@orvlet/shared/model-rooms";
import { formatModelDisplayName } from "@orvlet/shared";

/** The nine avatar colours of DESIGN.md (workflow agent faces). */
export const ROOM_COLORS = ["#54B9A6", "#F19D38", "#6464EF", "#9468F7", "#3C82F6", "#ED712E", "#EB4699", "#5BC67A", "#EE4F54"] as const;

function channelLuminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast ratio of two `#rrggbb` colors. */
export function hexContrast(a: string, b: string): number {
  const [hi, lo] = [channelLuminance(a), channelLuminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** Initials ink for an avatar fill: white or near-black, whichever reads better (council round 1, finding 14). */
export function roomColorInk(fill: string): string {
  return hexContrast(fill, "#FFFFFF") >= hexContrast(fill, "#18181B") ? "#FFFFFF" : "#18181B";
}

export function roomColor(index: number): string {
  return ROOM_COLORS[((index % ROOM_COLORS.length) + ROOM_COLORS.length) % ROOM_COLORS.length]!;
}

export const TURN_MODE_LABELS: Record<RoomTurnMode, string> = {
  "round-robin": "Round robin",
  moderated: "Moderated",
  "free-form": "Free-form",
  debate: "Debate with a judge",
  live: "Live",
};

export const TURN_MODE_HELP: Record<RoomTurnMode, string> = {
  "round-robin": "Speakers take turns in the listed order.",
  moderated: "A moderator model, or you, picks who speaks next.",
  "free-form": "Each model hands over with @name; nobody may monopolise.",
  debate: "Speakers argue for a number of rounds, then the judge decides.",
  live: "No turns: anyone may speak any time, sometimes at the same time.",
};

const STATUS_LABELS: Record<RoomRunStatus, string> = {
  ready: "Ready",
  running: "Running",
  paused: "Paused",
  "waiting-for-user": "Waiting for you",
  "waiting-for-approval": "Waiting for approval",
  stopped: "Stopped",
  finished: "Finished",
};

const STOP_LABELS: Record<RoomStopReason, string> = {
  "stopped-by-user": "Stopped by you",
  "max-turns": "Reached the turn limit",
  "token-budget": "Reached the token budget",
  "cost-budget": "Reached the cost budget",
  verdict: "The judge decided",
  consensus: "They agreed",
  loop: "Stopped repeating",
  "app-quit": "Orvlet closed",
};

export function roomStatusLabel(status: RoomRunStatus, reason?: RoomStopReason): string {
  if ((status === "finished" || status === "stopped") && reason) return STOP_LABELS[reason];
  return STATUS_LABELS[status];
}

export function participantStatusLabel(stats: RoomParticipantStats | undefined): string {
  switch (stats?.status) {
    case "thinking":
      return "Thinking";
    case "speaking":
      return "Speaking";
    case "queued":
      return "Waiting for the local model";
    case "error":
      return "Error";
    case "done":
    case "waiting":
    default:
      return "Waiting";
  }
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1_000)}K`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

export function formatCost(value: number | null): string | null {
  if (value === null) return null;
  return value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
}

export function roomTotals(room: RoomSnapshot): { tokens: number; cost: number | null; unpriced: boolean } {
  let tokens = 0;
  let cost: number | null = null;
  let unpriced = false;
  for (const stats of room.stats) {
    tokens += stats.inputTokens + stats.outputTokens;
    if (stats.costUsd !== null) cost = (cost ?? 0) + stats.costUsd;
    else if (stats.turns > 0) unpriced = true;
  }
  return { tokens, cost, unpriced };
}

export function speakerLabel(config: RoomConfig, message: RoomMessage): { name: string; color: string | null } {
  if (!message.speaker) return { name: "Orvlet", color: null };
  if (message.speaker.kind === "user") return { name: ROOM_USER_NAME, color: null };
  const speakerId = message.speaker.participantId;
  const participant = config.participants.find((entry) => entry.id === speakerId);
  return participant ? { name: participant.name, color: roomColor(participant.colorIndex) } : { name: "Removed participant", color: null };
}

export function modelLabel(selection: { providerId: string; modelId: string }): string {
  return formatModelDisplayName(selection.modelId);
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/u).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0]}${parts[1]![0]}`.toUpperCase();
}

export function isRoomBusy(room: RoomSnapshot): boolean {
  return room.run.status === "running" || room.run.status === "waiting-for-approval";
}

/** The prompt that "Continue this as a task" prefills (never sent by itself). */
export function continueAsTaskPrompt(room: RoomSnapshot): string {
  const lines = [`Continue from the room "${room.config.title}".`, "", `Topic: ${room.config.topic}`];
  if (room.verdict) lines.push("", `Verdict: ${room.verdict}`);
  const summary = [...room.messages].reverse().find((message) => message.kind === "summary" && message.status === "done");
  if (summary) lines.push("", "Summary:", summary.text);
  const finals: string[] = [];
  for (const participant of room.config.participants) {
    const last = [...room.messages]
      .reverse()
      .find((message) => message.kind === "turn" && message.speaker?.kind === "model" && message.speaker.participantId === participant.id && message.text.trim());
    if (last) finals.push(`- ${participant.name}: ${last.text.trim().slice(0, 1_200)}`);
  }
  if (finals.length) lines.push("", "Final positions:", ...finals);
  lines.push("", "Next step: ");
  return lines.join("\n");
}
