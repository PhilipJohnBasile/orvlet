// Rooms (specs/model-rooms.md): creating, validating, recovering and addressing rooms. Pure.
import {
  ROOM_MAX_MESSAGE_CHARS,
  ROOM_MAX_MESSAGES,
  findMentions,
  roomConfigProblems,
  roomConfigSchema,
  type RoomConfig,
  type RoomSnapshot,
} from "@orvlet/shared/model-rooms";
import { alignStats, speakersOf } from "./roomModel.js";

/** Parses and checks a configuration; throws one English error listing every problem. */
export function validateRoomConfig(input: unknown, isRemoteIdentity: (identity: string) => boolean): RoomConfig {
  const parsed = roomConfigSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    throw new Error(`The room settings are not valid${path ? ` (${path})` : ""}: ${issue?.message ?? "unknown problem"}.`);
  }
  const config = parsed.data;
  const problems = roomConfigProblems(config);
  if (config.scope.kind === "project") {
    const identity = config.scope.workspaceIdentity?.trim();
    if (identity && (identity.startsWith("remote:") || isRemoteIdentity(identity))) problems.push("Rooms need a local project.");
    if (!config.scope.workspacePath.startsWith("/")) problems.push("The project folder must be an absolute path.");
  }
  if (problems.length) throw new Error(problems.join(" "));
  return config;
}

/** A changed configuration keeps every participant that has spoken. */
export function checkConfigUpdate(room: RoomSnapshot, next: RoomConfig): void {
  const spoken = new Set(
    room.messages.flatMap((message) => (message.speaker?.kind === "model" ? [message.speaker.participantId] : [])),
  );
  for (const id of spoken) {
    if (!next.participants.some((participant) => participant.id === id)) {
      const name = room.config.participants.find((participant) => participant.id === id)?.name ?? id;
      throw new Error(`${name} has spoken in this room and cannot be removed; rename it or change its model instead.`);
    }
  }
}

export function createRoomSnapshot(config: RoomConfig, roomId: string, now: number): RoomSnapshot {
  return {
    version: 1,
    roomId,
    createdAt: now,
    updatedAt: now,
    config,
    messages: [],
    run: { status: "ready", turnCount: 0, turnBudget: config.limits.maxTurns, repetitionStrikes: 0, rotation: 0 },
    stats: alignStats(config, []),
  };
}

/** A room found running when the Host starts (a crash) is stopped; nothing resumes by itself. */
export function recoverRoom(room: RoomSnapshot): { room: RoomSnapshot; changed: boolean } {
  let changed = false;
  if (room.run.status === "running" || room.run.status === "waiting-for-approval") {
    room.run.status = "stopped";
    room.run.stopReason = "app-quit";
    room.run.detail = "Orvlet closed while this room was running.";
    changed = true;
  }
  if (room.run.pendingApprovals || room.run.currentSpeakerId || room.run.pauseRequested || room.run.typing) {
    room.run.pendingApprovals = undefined;
    room.run.typing = undefined;
    room.run.currentSpeakerId = undefined;
    room.run.pauseRequested = false;
    changed = true;
  }
  for (const message of room.messages) {
    if (message.status === "streaming") {
      message.status = "stopped";
      changed = true;
    }
  }
  for (const stats of room.stats) {
    if (stats.status === "thinking" || stats.status === "speaking" || stats.status === "queued") {
      stats.status = "waiting";
      changed = true;
    }
  }
  return { room, changed };
}

/** Checks the person's message against the transcript limits. */
export function checkUserMessage(room: RoomSnapshot, text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Write a message first.");
  if (trimmed.length > ROOM_MAX_MESSAGE_CHARS) throw new Error("The message is too long.");
  if (room.messages.length >= ROOM_MAX_MESSAGES) throw new Error("This room is full. Start a new room to continue.");
  return trimmed;
}

/** The speaker the person's message addresses first (`@Name`), if any. */
export function mentionedSpeaker(config: RoomConfig, text: string): string | undefined {
  const targets = speakersOf(config).map((speaker) => ({ id: speaker.id, name: speaker.name }));
  return findMentions(text, targets)[0];
}

/** Markdown file name of an export. */
export function exportFileName(room: RoomSnapshot): string {
  const base = room.config.title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().replace(/\s+/gu, "-").slice(0, 60) || "room";
  return `${base}.md`;
}
