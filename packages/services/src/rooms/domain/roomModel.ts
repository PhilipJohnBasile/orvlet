// Rooms (specs/model-rooms.md): pure helpers over a room snapshot — participants by role, the
// transcript sent to the agent process, the latest summary, list rows, search and Markdown export.
import {
  ROOM_USER_NAME,
  type RoomConfig,
  type RoomListItem,
  type RoomMessage,
  type RoomParticipant,
  type RoomParticipantStats,
  type RoomSnapshot,
  type RoomTranscriptEntry,
} from "@orvlet/shared/model-rooms";

export function speakersOf(config: RoomConfig): RoomParticipant[] {
  return config.participants.filter((participant) => participant.role === "speaker");
}

export function participantById(config: RoomConfig, id: string | undefined): RoomParticipant | undefined {
  return id ? config.participants.find((participant) => participant.id === id) : undefined;
}

export function speakerName(config: RoomConfig, message: Pick<RoomMessage, "speaker">): string {
  if (!message.speaker) return "Orvlet";
  if (message.speaker.kind === "user") return ROOM_USER_NAME;
  return participantById(config, message.speaker.participantId)?.name ?? "Removed participant";
}

/** Speaker turns of models and the person, in order (moderator notes, verdicts and summaries excluded). */
export function speakerTurns(messages: readonly RoomMessage[]): RoomMessage[] {
  return messages.filter((message) => message.kind === "turn" && message.status !== "error");
}

/** The transcript a participant's model sees: finished turns, moderator notes and the verdict. */
export function transcriptForModels(messages: readonly RoomMessage[]): RoomTranscriptEntry[] {
  const entries: RoomTranscriptEntry[] = [];
  for (const message of messages) {
    if (!message.speaker || message.status === "streaming" || message.status === "error") continue;
    if (message.kind !== "turn" && message.kind !== "moderator" && message.kind !== "verdict") continue;
    if (!message.text.trim()) continue;
    entries.push({
      seq: message.seq,
      speakerId: message.speaker.kind === "user" ? "user" : message.speaker.participantId,
      kind: message.kind,
      text: message.text,
    });
  }
  return entries;
}

export function latestSummary(messages: readonly RoomMessage[]): { text: string; throughSeq: number } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.kind === "summary" && message.status === "done" && message.summaryThroughSeq !== undefined) {
      return { text: message.text, throughSeq: message.summaryThroughSeq };
    }
  }
  return undefined;
}

/** The summariser: the judge or moderator when present, else the first speaker. */
export function summariserOf(config: RoomConfig): RoomParticipant {
  return (
    config.participants.find((participant) => participant.role === "judge") ??
    config.participants.find((participant) => participant.role === "moderator") ??
    speakersOf(config)[0] ??
    config.participants[0]!
  );
}

export function emptyStats(participant: Pick<RoomParticipant, "id">): RoomParticipantStats {
  return { participantId: participant.id, turns: 0, inputTokens: 0, outputTokens: 0, costUsd: null, status: "waiting" };
}

/** Stats aligned with the configuration's participants (kept for existing ids, added for new ones). */
export function alignStats(config: RoomConfig, stats: readonly RoomParticipantStats[]): RoomParticipantStats[] {
  return config.participants.map((participant) => stats.find((entry) => entry.participantId === participant.id) ?? emptyStats(participant));
}

export function totalTokens(stats: readonly RoomParticipantStats[]): number {
  return stats.reduce((sum, entry) => sum + entry.inputTokens + entry.outputTokens, 0);
}

export function totalCost(stats: readonly RoomParticipantStats[]): number | null {
  const priced = stats.filter((entry) => entry.costUsd !== null);
  return priced.length ? priced.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0) : null;
}

export function workspaceKeyOfScope(config: Pick<RoomConfig, "scope">): string | null {
  if (config.scope.kind !== "project") return null;
  return config.scope.workspaceIdentity?.trim() || config.scope.workspacePath;
}

export function toListItem(room: RoomSnapshot): RoomListItem {
  return {
    roomId: room.roomId,
    title: room.config.title,
    turnMode: room.config.turnMode,
    scope: room.config.scope,
    participantNames: room.config.participants.map((participant) => participant.name),
    status: room.run.status,
    ...(room.run.stopReason ? { stopReason: room.run.stopReason } : {}),
    messageCount: room.messages.length,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  };
}

/** Case-insensitive match over the title, topic, participant names and transcript text. */
export function roomMatches(room: RoomSnapshot, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (room.config.title.toLowerCase().includes(needle) || room.config.topic.toLowerCase().includes(needle)) return true;
  if (room.config.participants.some((participant) => participant.name.toLowerCase().includes(needle))) return true;
  return room.messages.some((message) => message.text.toLowerCase().includes(needle));
}

const MODE_LABELS: Record<RoomConfig["turnMode"], string> = {
  "round-robin": "Round robin",
  moderated: "Moderated",
  "free-form": "Free-form",
  debate: "Debate with a judge",
  live: "Live",
};

export function turnModeLabel(mode: RoomConfig["turnMode"]): string {
  return MODE_LABELS[mode];
}

/** The room as Markdown: title, participants and models, mode, then every message with its speaker. */
export function roomToMarkdown(room: RoomSnapshot): string {
  const lines = [`# ${room.config.title}`, "", `Mode: ${turnModeLabel(room.config.turnMode)}`, "", "## Participants", ""];
  for (const participant of room.config.participants) {
    const role = participant.role === "speaker" ? "" : ` (${participant.role})`;
    lines.push(`- **${participant.name}**${role}: ${participant.selection.providerId}/${participant.selection.modelId}`);
  }
  if (room.config.userParticipates) lines.push(`- **${ROOM_USER_NAME}**`);
  lines.push("", "## Topic", "", room.config.topic, "");
  if (room.verdict) lines.push("## Verdict", "", room.verdict, "");
  lines.push("## Transcript", "");
  for (const message of room.messages) {
    if (message.kind === "notice") {
      lines.push(`> ${message.text}`, "");
      continue;
    }
    const label = message.kind === "summary" ? `Summary (by ${speakerName(room.config, message)})` : speakerName(room.config, message);
    const suffix = message.status === "stopped" ? " (stopped)" : "";
    lines.push(`### ${label}${suffix}`, "", message.text || "(no reply)", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
