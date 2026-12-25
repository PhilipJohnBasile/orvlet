// Rooms (specs/model-rooms.md): the person's controls that do not start or stop a run — Pause,
// Skip my turn, pick the next speaker, mute / unmute (live), "I am typing" (live) — and the
// person's message. The engine owns the room and passes the effects in.
import type { RoomSnapshot } from "@orvlet/shared/model-rooms";
import type { RoomControlRequest } from "../contract.js";
import { checkUserMessage, mentionedSpeaker } from "../domain/roomLifecycle.js";
import { speakersOf } from "../domain/roomModel.js";
import { advanceRotation, roundRobinOrder } from "../domain/scheduler.js";
import { addNotice, nextSeq } from "./roomRequest.js";

export interface RoomControlEffects {
  now(): number;
  newId(): string;
  commit(room: RoomSnapshot): void;
  /** Continues a room that waited for the person. */
  resume(room: RoomSnapshot): void;
  /** The live runner of the room, when one runs. */
  live(roomId: string): { tick(): void; noteActivity(): void; noteTyping(): void } | undefined;
}

const BUSY = new Set(["running", "waiting-for-approval"]);

/** Round robin: the person's message (or skip) is their seat when their seat is due; an interjection is not. */
function takeUserSeat(room: RoomSnapshot): void {
  if (room.config.turnMode !== "round-robin" || room.run.rotation === undefined) return;
  const order = roundRobinOrder(room.config);
  if (order[room.run.rotation % order.length] === "user") room.run.rotation = advanceRotation(room.config, room.run);
}

function requireSpeaker(room: RoomSnapshot, participantId: string | undefined): string {
  if (!participantId || !speakersOf(room.config).some((speaker) => speaker.id === participantId)) throw new Error("Choose one of the speakers.");
  return participantId;
}

export function applyControl(room: RoomSnapshot, params: RoomControlRequest, effects: RoomControlEffects): void {
  switch (params.action) {
    case "pause":
      if (BUSY.has(room.run.status)) {
        room.run.pauseRequested = true;
        room.run.detail = room.config.turnMode === "live" ? "Pausing when the messages in flight finish…" : "Pausing after this turn…";
        effects.commit(room);
        effects.live(room.roomId)?.tick();
      } else if (room.run.status === "waiting-for-user") {
        room.run.status = "paused";
        room.run.waitingFor = undefined;
        room.run.detail = "Paused.";
        effects.commit(room);
      }
      return;
    case "skip-turn":
      if (room.run.status !== "waiting-for-user" || room.run.waitingFor !== "user-turn") throw new Error("It is not your turn.");
      addNotice(room, "You skipped your turn.", effects.now(), effects.newId(), true);
      takeUserSeat(room);
      effects.resume(room);
      return;
    case "pick":
      room.run.nextSpeakerId = requireSpeaker(room, params.participantId);
      if (room.run.status === "waiting-for-user") effects.resume(room);
      else effects.commit(room);
      return;
    case "mute":
    case "unmute": {
      const id = requireSpeaker(room, params.participantId);
      const muted = new Set(room.run.muted ?? []);
      if (params.action === "mute") muted.add(id);
      else muted.delete(id);
      room.run.muted = muted.size ? [...muted] : undefined;
      effects.commit(room);
      effects.live(room.roomId)?.tick();
      return;
    }
    case "typing":
      effects.live(room.roomId)?.noteTyping();
      return;
    default:
      return;
  }
}

/** Appends the person's message; `@Name` puts that speaker first. */
export function applyUserMessage(room: RoomSnapshot, rawText: string, effects: RoomControlEffects): void {
  const text = checkUserMessage(room, rawText);
  room.messages.push({
    id: effects.newId(),
    seq: nextSeq(room),
    kind: "turn",
    speaker: { kind: "user" },
    text,
    createdAt: effects.now(),
    status: "done",
  });
  const mention = mentionedSpeaker(room.config, text);
  if (mention) room.run.pendingMentionId = mention;
  takeUserSeat(room);
  if (room.run.status === "waiting-for-user") {
    effects.resume(room);
    return;
  }
  effects.commit(room);
  effects.live(room.roomId)?.noteActivity();
}
