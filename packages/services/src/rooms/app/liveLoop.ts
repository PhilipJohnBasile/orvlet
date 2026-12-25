// Rooms (specs/model-rooms.md, "Live mode"): no turns. Every speaker listens; a speaker that has
// something new to hear (or, with the unprompted pace, a quiet room) is asked once — reply or
// [pass] — within the pace limits: max speakers at once, min gap, cool-down, messages per minute.
// Requests run in parallel, stream into typing bubbles and are appended as they complete.
import { ROOM_LIVE_DEFAULTS, type RoomLive, type RoomParticipant, type RoomSnapshot, type RoomStopReason } from "@orvlet/shared/model-rooms";
import { speakersOf } from "../domain/roomModel.js";
import { budgetStop, consensusReached, isRepetition, REPETITION_STRIKES_TO_STOP } from "../domain/stopConditions.js";
import type { RoomLoopHost } from "./roomLoop.js";
import { finishRoom } from "./roomLoop.js";
import { runRoomRequest } from "./roomRequest.js";

export interface LiveHost extends RoomLoopHost {
  /** Ends the run and cancels every request in flight (their partial text is kept). */
  stopLive(roomId: string, reason: RoomStopReason, detail: string): void;
}

const MINUTE_MS = 60_000;
const TYPING_HOLD_MS = 6_000;
const MIN_WAKE_MS = 50;

type Reason = "mention" | "new" | "quiet";

export class LiveRoomRunner {
  readonly #lastSeen = new Map<string, number>();
  readonly #lastStart = new Map<string, number>();
  readonly #lastSpoke = new Map<string, number>();
  readonly #inFlight = new Set<string>();
  #starts: number[] = [];
  #timer: ReturnType<typeof setTimeout> | null = null;
  #typingUntil = 0;
  #lastActivity: number;
  #disposed = false;

  constructor(
    private readonly host: LiveHost,
    private readonly roomId: string,
    private readonly token: number,
  ) {
    this.#lastActivity = host.deps.now();
  }

  get inFlightCount(): number {
    return this.#inFlight.size;
  }

  /** Someone wrote (the user); counts as activity for the unprompted pace. */
  noteActivity(): void {
    this.#lastActivity = this.host.deps.now();
    this.tick();
  }

  noteTyping(): void {
    this.#typingUntil = this.host.deps.now() + TYPING_HOLD_MS;
    this.tick();
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #live(room: RoomSnapshot): RoomLive {
    return room.config.live ?? ROOM_LIVE_DEFAULTS;
  }

  #wake(delayMs: number): void {
    if (this.#disposed) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.tick();
    }, Math.max(MIN_WAKE_MS, delayMs));
    this.#timer.unref?.();
  }

  /** Decides who may speak now and starts them; schedules the next check. */
  tick(): void {
    const room = this.host.get(this.roomId);
    if (this.#disposed || !room || !this.host.isCurrent(this.roomId, this.token)) return this.dispose();
    if (room.run.status !== "running" && room.run.status !== "waiting-for-approval") return;
    if (room.run.pauseRequested) {
      if (this.#inFlight.size === 0) {
        room.run.status = "paused";
        room.run.pauseRequested = false;
        room.run.detail = "Paused.";
        this.host.commit(room);
        this.dispose();
      }
      return;
    }
    const budget = budgetStop(room.config, room.stats);
    if (budget) return this.host.stopLive(this.roomId, budget.reason, budget.detail);
    if (room.run.turnCount >= room.run.turnBudget) {
      if (this.#inFlight.size === 0) {
        finishRoom(room, "max-turns", `The room reached its limit of ${room.run.turnBudget} messages.`);
        this.host.commit(room);
        this.dispose();
      }
      return;
    }
    const live = this.#live(room);
    const now = this.host.deps.now();
    if (live.pauseWhileTyping && now < this.#typingUntil) {
      this.#setDetail(room, "Holding while you type.");
      return this.#wake(this.#typingUntil - now);
    }
    this.#starts = this.#starts.filter((at) => now - at < MINUTE_MS);
    let slots = Math.min(
      live.maxConcurrent - this.#inFlight.size,
      room.run.turnBudget - room.run.turnCount - this.#inFlight.size,
      live.maxMessagesPerMinute - this.#starts.length,
    );
    const maxSeq = room.messages.reduce((max, message) => Math.max(max, message.seq), 0);
    const muted = new Set(room.run.muted ?? []);
    const ready: Array<{ participant: RoomParticipant; reason: Reason }> = [];
    let nextWake = Number.POSITIVE_INFINITY;
    for (const participant of speakersOf(room.config)) {
      if (muted.has(participant.id) || this.#inFlight.has(participant.id)) continue;
      const reason = this.#reasonFor(room, participant.id, live, now);
      if (!reason) continue;
      const waitUntil =
        reason === "mention"
          ? now
          : Math.max((this.#lastStart.get(participant.id) ?? -Infinity) + live.minGapSeconds * 1000, (this.#lastSpoke.get(participant.id) ?? -Infinity) + live.cooldownSeconds * 1000);
      if (waitUntil > now) nextWake = Math.min(nextWake, waitUntil);
      else ready.push({ participant, reason });
    }
    ready.sort((left, right) => {
      if ((left.reason === "mention") !== (right.reason === "mention")) return left.reason === "mention" ? -1 : 1;
      return (this.#lastSpoke.get(left.participant.id) ?? -1) - (this.#lastSpoke.get(right.participant.id) ?? -1);
    });
    for (const entry of ready) {
      if (slots <= 0) break;
      slots -= 1;
      this.#start(room, entry.participant, entry.reason, maxSeq, now);
    }
    if (ready.length > 0 && live.maxMessagesPerMinute - this.#starts.length <= 0 && this.#starts.length) {
      nextWake = Math.min(nextWake, this.#starts[0]! + MINUTE_MS);
    }
    if (live.unpromptedSeconds > 0) nextWake = Math.min(nextWake, this.#lastActivity + live.unpromptedSeconds * 1000);
    const rateLimited = live.maxMessagesPerMinute - this.#starts.length <= 0;
    this.#setDetail(
      room,
      this.#inFlight.size > 0
        ? undefined
        : ready.length || rateLimited
          ? "Waiting for the pace limit."
          : Number.isFinite(nextWake)
            ? "Pausing between messages."
            : "Listening.",
    );
    if (Number.isFinite(nextWake)) this.#wake(nextWake - now);
  }

  #reasonFor(room: RoomSnapshot, participantId: string, live: RoomLive, now: number): Reason | null {
    if (room.run.pendingMentionId === participantId) return "mention";
    const seen = this.#lastSeen.get(participantId);
    // Never asked yet: the topic itself is new.
    if (seen === undefined) return "new";
    const fresh = room.messages.some(
      (message) =>
        message.seq > seen &&
        message.status !== "streaming" &&
        (message.kind === "turn" || message.kind === "moderator" || message.kind === "verdict") &&
        !(message.speaker?.kind === "model" && message.speaker.participantId === participantId),
    );
    if (fresh) return "new";
    if (live.unpromptedSeconds > 0 && now - this.#lastActivity >= live.unpromptedSeconds * 1000) return "quiet";
    return null;
  }

  #setDetail(room: RoomSnapshot, detail: string | undefined): void {
    if (room.run.detail === detail) return;
    room.run.detail = detail;
    this.host.commit(room, { persist: false });
  }

  #start(room: RoomSnapshot, participant: RoomParticipant, reason: Reason, maxSeq: number, now: number): void {
    this.#inFlight.add(participant.id);
    this.#lastStart.set(participant.id, now);
    // The speaker sees the transcript as of now; later messages reach it on its next decision.
    this.#lastSeen.set(participant.id, maxSeq);
    this.#starts.push(now);
    if (reason === "mention") room.run.pendingMentionId = undefined;
    if (reason === "quiet") this.#lastActivity = now;
    void runRoomRequest(this.host, room, this.token, participant, "live", "turn", { onError: "note", live: { reason } })
      .then((outcome) => {
        this.#inFlight.delete(participant.id);
        if (this.#disposed || !this.host.isCurrent(this.roomId, this.token)) return;
        if (outcome && !outcome.passed) {
          const done = this.host.deps.now();
          this.#lastSpoke.set(participant.id, done);
          this.#lastActivity = done;
          room.run.turnCount += 1;
          const stats = room.stats.find((entry) => entry.participantId === participant.id);
          if (stats) stats.turns += 1;
          room.run.repetitionStrikes =
            room.config.limits.loopDetection && isRepetition(room.messages, outcome.message) ? room.run.repetitionStrikes + 1 : 0;
          if (room.run.repetitionStrikes >= REPETITION_STRIKES_TO_STOP) {
            return this.host.stopLive(this.roomId, "loop", "The conversation started repeating itself.");
          }
          if (consensusReached(room.config, room.messages)) {
            return this.host.stopLive(this.roomId, "consensus", "Every speaker agreed (CONSENSUS).");
          }
          this.host.commit(room);
        }
        this.tick();
      })
      .catch((error: unknown) => {
        this.#inFlight.delete(participant.id);
        this.host.deps.logger?.warn("Live request failed", { roomId: this.roomId, error: String(error) });
        this.tick();
      });
  }
}
