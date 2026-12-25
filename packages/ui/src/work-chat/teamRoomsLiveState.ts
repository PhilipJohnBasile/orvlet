// Pure live projection helpers for Work Chat (specs/bot-rooms.md, "Live push and streaming
// transcript updates"): message deduplication by id, canonical workspace identity keying, and
// monotonic per-bot stream delta/step accumulation. Local Host owns all room state; these helpers
// only fold Host-pushed snapshots and transient streaming deltas for the renderer.
import type { TeamRoomMessageView, TeamRoomsSnapshot, TeamRoomStreamEvent } from "@orvlet/services";

/** Upper bound on transient streaming text retained per bot live row. */
export const TEAM_ROOM_STREAM_TEXT_MAX = 16_000;

export interface TeamRoomLiveStream {
  roomId: string;
  profileId: string;
  taskId: string;
  thread?: string;
  text: string;
  step?: string;
  seq: number;
  updatedAt: number;
}

export type TeamRoomStreamsByRoom = ReadonlyMap<string, ReadonlyMap<string, TeamRoomLiveStream>>;

export const EMPTY_ROOM_STREAMS: ReadonlyMap<string, TeamRoomLiveStream> = new Map();

/** Canonical workspace key matching the Host's team board identity rule. */
export function teamRoomsWorkspaceKey(project: { workspacePath: string; workspaceIdentity?: string }): string {
  return project.workspaceIdentity?.trim() || project.workspacePath;
}

/** Deduplicate messages by `id` while preserving log order (latest payload wins for the same id). */
export function dedupeTeamRoomMessages(messages: readonly TeamRoomMessageView[]): TeamRoomMessageView[] {
  if (messages.length <= 1) return [...messages];
  const indexById = new Map<string, number>();
  const result: TeamRoomMessageView[] = [];
  for (const message of messages) {
    const existingIndex = indexById.get(message.id);
    if (existingIndex !== undefined) {
      result[existingIndex] = message;
      continue;
    }
    indexById.set(message.id, result.length);
    result.push(message);
  }
  return result;
}

/** Normalize a rooms snapshot so every room carries deduplicated messages by id. */
export function normalizeTeamRoomsSnapshot(snapshot: TeamRoomsSnapshot): TeamRoomsSnapshot {
  let changed = false;
  const rooms = snapshot.rooms.map((room) => {
    const deduped = dedupeTeamRoomMessages(room.messages);
    if (deduped.length === room.messages.length && deduped.every((message, index) => message === room.messages[index])) {
      return room;
    }
    changed = true;
    return { ...room, messages: deduped };
  });
  return changed ? { rooms } : snapshot;
}

function clampStreamText(text: string): string {
  return text.length > TEAM_ROOM_STREAM_TEXT_MAX ? text.slice(text.length - TEAM_ROOM_STREAM_TEXT_MAX) : text;
}

/**
 * Fold one Host-pushed `TeamRoomStreamEvent` into the transient per-room/per-bot stream map.
 * Ignores stale or duplicate sequence numbers for the same `taskId`, keeps independent buffers
 * per bot in multi-bot threads, and clears entries cleanly when turns complete or post.
 */
export function applyTeamRoomStreamEvent(
  current: TeamRoomStreamsByRoom,
  event: TeamRoomStreamEvent,
  now: () => number = Date.now,
): TeamRoomStreamsByRoom {
  const roomMap = current.get(event.roomId);
  const existing = roomMap?.get(event.profileId);

  if (existing && existing.taskId === event.taskId && event.seq <= existing.seq) {
    return current;
  }

  if (event.kind === "clear") {
    if (!existing) return current;
    if (existing.taskId !== event.taskId) return current;
    const nextRoom = new Map(roomMap);
    nextRoom.delete(event.profileId);
    const next = new Map(current);
    if (nextRoom.size === 0) next.delete(event.roomId);
    else next.set(event.roomId, nextRoom);
    return next;
  }

  const sameTask = existing?.taskId === event.taskId;
  const baseText = sameTask ? existing.text : "";
  const nextText =
    event.kind === "delta"
      ? clampStreamText(baseText + (event.text ?? ""))
      : event.kind === "snapshot"
        ? clampStreamText(event.text ?? "")
        : baseText;
  const nextStep = event.step ?? (sameTask ? existing.step : undefined);
  const nextThread = event.thread ?? (sameTask ? existing.thread : undefined);

  const entry: TeamRoomLiveStream = {
    roomId: event.roomId,
    profileId: event.profileId,
    taskId: event.taskId,
    ...(nextThread ? { thread: nextThread } : {}),
    text: nextText,
    ...(nextStep ? { step: nextStep } : {}),
    seq: event.seq,
    updatedAt: now(),
  };

  const nextRoom = new Map(roomMap);
  nextRoom.set(event.profileId, entry);
  const next = new Map(current);
  next.set(event.roomId, nextRoom);
  return next;
}

/** Drop live streams for rooms that were removed/archived or members that left a room. */
export function pruneStreamsForSnapshot(
  current: TeamRoomStreamsByRoom,
  snapshot: TeamRoomsSnapshot,
): TeamRoomStreamsByRoom {
  if (current.size === 0) return current;
  const roomsById = new Map(snapshot.rooms.map((room) => [room.id, room]));
  let changed = false;
  const next = new Map<string, ReadonlyMap<string, TeamRoomLiveStream>>();
  for (const [roomId, roomStreams] of current) {
    const room = roomsById.get(roomId);
    if (!room || room.archived) {
      changed = true;
      continue;
    }
    const members = new Set(room.members.map((member) => member.profileId));
    let roomChanged = false;
    const kept = new Map<string, TeamRoomLiveStream>();
    for (const [profileId, stream] of roomStreams) {
      if (!members.has(profileId)) {
        roomChanged = true;
        continue;
      }
      kept.set(profileId, stream);
    }
    if (roomChanged) changed = true;
    if (kept.size > 0) next.set(roomId, roomChanged ? kept : roomStreams);
    else if (roomStreams.size > 0) changed = true;
  }
  return changed ? next : current;
}

export function roomStreamsOf(streams: TeamRoomStreamsByRoom | undefined, roomId: string): ReadonlyMap<string, TeamRoomLiveStream> {
  return streams?.get(roomId) ?? EMPTY_ROOM_STREAMS;
}
