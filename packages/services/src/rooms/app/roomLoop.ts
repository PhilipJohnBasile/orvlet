// Rooms (specs/model-rooms.md): the run loop of one room. It asks the scheduler for the next step,
// runs the request, applies moderator picks, verdicts, the loop detector and the stop conditions, and
// ends by pausing, waiting for the user or finishing. A newer run token makes an older loop stale.
import {
  parseModeratorAnswer,
  parseVerdict,
  type RoomSnapshot,
  type RoomStopReason,
} from "@orvlet/shared/model-rooms";
import { participantById, speakersOf, summariserOf } from "../domain/roomModel.js";
import { advanceRotation, decideNextStep, roundRobinFallback } from "../domain/scheduler.js";
import { budgetStop, isRepetition, stopAfterTurn } from "../domain/stopConditions.js";
import { addNotice, runRoomRequest, type RoomRequestHost, type RoomRequestOutcome } from "./roomRequest.js";

export interface RoomLoopHost extends RoomRequestHost {
  get(roomId: string): RoomSnapshot | undefined;
}

/** New messages since the last summary before an automatic summary is worth a request. */
const AUTO_SUMMARY_MIN_NEW_MESSAGES = 4;

export function finishRoom(room: RoomSnapshot, reason: RoomStopReason, detail: string): void {
  room.run.status = reason === "stopped-by-user" || reason === "app-quit" ? "stopped" : "finished";
  room.run.stopReason = reason;
  room.run.detail = detail;
  room.run.pauseRequested = false;
  room.run.waitingFor = undefined;
  for (const stats of room.stats) if (stats.status !== "error") stats.status = "waiting";
}

function pauseRoom(room: RoomSnapshot, detail: string): void {
  room.run.status = "paused";
  room.run.pauseRequested = false;
  room.run.detail = detail;
}

export async function runRoomLoop(host: RoomLoopHost, roomId: string, token: number, stepOnly: boolean): Promise<void> {
  let speakerTurns = 0;
  for (;;) {
    const room = host.get(roomId);
    if (!room || !host.isCurrent(roomId, token)) return;
    if (room.run.status !== "running") return;
    if (room.run.pauseRequested) {
      pauseRoom(room, "Paused.");
      host.commit(room);
      return;
    }
    if (stepOnly && speakerTurns >= 1) {
      pauseRoom(room, "Paused after one turn.");
      host.commit(room);
      return;
    }
    const budget = budgetStop(room.config, room.stats);
    if (budget) {
      finishRoom(room, budget.reason, budget.detail);
      host.commit(room);
      return;
    }
    const step = decideNextStep(room.config, room.messages, room.run);
    if (step.kind === "finish") {
      finishRoom(room, step.reason, step.detail);
      host.commit(room);
      return;
    }
    if (step.kind === "wait-user") {
      room.run.status = "waiting-for-user";
      room.run.waitingFor = step.reason;
      room.run.detail = step.reason === "user-turn" ? "Your turn." : "Choose who speaks next.";
      host.commit(room);
      return;
    }
    if (step.kind === "moderate") {
      const moderator = participantById(room.config, step.moderatorId)!;
      const outcome = await runRoomRequest(host, room, token, moderator, "moderate", "moderator");
      if (!outcome) return;
      const decision = parseModeratorAnswer(
        outcome.message.text,
        speakersOf(room.config).map((speaker) => ({ id: speaker.id, name: speaker.name })),
      );
      if (decision.kind === "done") {
        finishRoom(room, "consensus", `The moderator ended the discussion: ${decision.reason}`);
      } else if (decision.kind === "next") {
        room.run.nextSpeakerId = decision.participantId;
      } else {
        const fallback = roundRobinFallback(room.config, room.messages);
        room.run.nextSpeakerId = fallback;
        addNotice(room, `The moderator named nobody; ${participantById(room.config, fallback)?.name ?? "the next speaker"} goes next in order.`, host.deps.now(), host.deps.newId());
      }
      host.commit(room);
      if (decision.kind === "done") return;
      continue;
    }
    if (step.kind === "judge") {
      const judge = participantById(room.config, step.judgeId)!;
      const outcome = await runRoomRequest(host, room, token, judge, "judge", "verdict");
      if (!outcome) return;
      const verdict = parseVerdict(outcome.message.text);
      room.verdict = verdict ?? outcome.message.text.trim().split(/\r?\n/u).filter(Boolean).pop()?.slice(0, 500) ?? "";
      finishRoom(room, "verdict", "The judge has decided.");
      host.commit(room);
      return;
    }
    const speaker = participantById(room.config, step.participantId)!;
    const outcome = await runRoomRequest(host, room, token, speaker, "turn", "turn");
    if (!outcome) return;
    if (!host.isCurrent(roomId, token)) return;
    afterSpeakerTurn(room, outcome, step.via);
    speakerTurns += 1;
    const stop = stopAfterTurn({
      config: room.config,
      messages: room.messages,
      stats: room.stats,
      turnCount: room.run.turnCount,
      turnBudget: room.run.turnBudget,
      repetitionStrikes: room.run.repetitionStrikes,
    });
    if (stop) {
      finishRoom(room, stop.reason, stop.detail);
      host.commit(room);
      return;
    }
    host.commit(room);
    if (needsAutoSummary(room, outcome)) {
      await summarizeRoomNow(host, room, token, "pause-free").catch(() => undefined);
    }
  }
}

function afterSpeakerTurn(room: RoomSnapshot, outcome: RoomRequestOutcome, via: string): void {
  room.run.turnCount += 1;
  if (via === "order" && room.config.turnMode === "round-robin") room.run.rotation = advanceRotation(room.config, room.run);
  if (via === "mention") room.run.pendingMentionId = undefined;
  room.run.nextSpeakerId = undefined;
  const participantId = outcome.message.speaker?.kind === "model" ? outcome.message.speaker.participantId : undefined;
  const entry = room.stats.find((candidate) => candidate.participantId === participantId);
  if (entry) entry.turns += 1;
  if (room.config.limits.loopDetection && isRepetition(room.messages, outcome.message)) {
    room.run.repetitionStrikes += 1;
  } else {
    room.run.repetitionStrikes = 0;
  }
}

function needsAutoSummary(room: RoomSnapshot, outcome: RoomRequestOutcome): boolean {
  const omitted = outcome.result.context.omittedMessages;
  if (omitted <= 0) return false;
  const lastOmittedSeq = outcome.transcriptSeqs[omitted - 1];
  if (lastOmittedSeq === undefined) return false;
  const summaries = room.messages.filter((message) => message.kind === "summary" && message.status === "done");
  const through = summaries.length ? (summaries[summaries.length - 1]!.summaryThroughSeq ?? -1) : -1;
  if (through >= lastOmittedSeq) return false;
  const newMessages = room.messages.filter((message) => message.kind === "turn" && message.seq > through).length;
  return newMessages >= AUTO_SUMMARY_MIN_NEW_MESSAGES;
}

/**
 * Adds a summary of the whole transcript by the room's summariser. "pause-free" is the automatic
 * summary inside a run (a failure is only noted); "throw" is the user's Summarise.
 */
export async function summarizeRoomNow(
  host: RoomLoopHost,
  room: RoomSnapshot,
  token: number,
  mode: "pause-free" | "throw",
): Promise<void> {
  const summariser = summariserOf(room.config);
  const through = room.messages.reduce((max, message) => (message.kind === "turn" || message.kind === "verdict" ? Math.max(max, message.seq) : max), 0);
  try {
    const outcome = await runRoomRequest(host, room, token, summariser, "summary", "summary", { onError: "throw" });
    if (!outcome) return;
    outcome.message.summaryThroughSeq = through;
    host.commit(room);
  } catch (error) {
    if (mode === "throw") throw error;
    addNotice(room, `The automatic summary failed: ${error instanceof Error ? error.message : String(error)}`, host.deps.now(), host.deps.newId());
    host.commit(room);
  }
}
