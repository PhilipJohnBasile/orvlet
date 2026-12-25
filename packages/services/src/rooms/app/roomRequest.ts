// Rooms (specs/model-rooms.md, "Ownership and event order"): one model request of a participant —
// the streaming placeholder, the local lane, progress (deltas, tools, approvals) and the result.
// In live mode the placeholder is a typing bubble outside the transcript, a finished reply is
// appended when it completes, and `[pass]` adds nothing.
import {
  cleanParticipantReply,
  isPass,
  type RoomMessage,
  type RoomMessageKind,
  type RoomParticipant,
  type RoomSnapshot,
  type RoomStreamEvent,
  type RoomTurnParams,
  type RoomTurnPurpose,
  type RoomTurnResult,
} from "@orvlet/shared/model-rooms";
import type { RoomWorkspaceRef } from "../contract.js";
import { latestSummary, transcriptForModels } from "../domain/roomModel.js";
import type { RoomLocalLane } from "./localLane.js";
import type { RoomEngineDeps } from "./ports.js";

/** What the request needs from the engine that owns the room. */
export interface RoomRequestHost {
  readonly deps: Required<Pick<RoomEngineDeps, "agent" | "now" | "newId">> & Pick<RoomEngineDeps, "logger">;
  /** The sequential lane of one local model server. */
  laneFor(key: string): RoomLocalLane;
  isCurrent(roomId: string, token: number): boolean;
  setInFlight(roomId: string, token: number, controller: AbortController, operationId: string): void;
  clearInFlight(roomId: string, controller: AbortController): void;
  commit(room: RoomSnapshot, options?: { persist?: boolean }): void;
  stream(event: RoomStreamEvent): void;
  workspaceOf(room: RoomSnapshot): RoomWorkspaceRef;
}

export interface RoomRequestOutcome {
  message: RoomMessage;
  result: RoomTurnResult;
  transcriptSeqs: number[];
  /** Live mode: the speaker answered [pass]; nothing was appended. */
  passed?: boolean;
}

export interface RoomRequestOptions {
  /** "pause" pauses the room, "throw" rethrows, "note" only adds a notice (live mode). */
  onError?: "pause" | "throw" | "note";
  /** Live mode: typing bubble, append on completion, [pass]. */
  live?: { reason: NonNullable<RoomTurnParams["liveReason"]> };
}

export function nextSeq(room: RoomSnapshot): number {
  return room.messages.reduce((max, message) => Math.max(max, message.seq), 0) + 1;
}

export function addNotice(room: RoomSnapshot, text: string, now: number, id: string, fromUser = false): RoomMessage {
  const notice: RoomMessage = {
    id,
    seq: nextSeq(room),
    kind: "notice",
    ...(fromUser ? { speaker: { kind: "user" as const } } : {}),
    text,
    createdAt: now,
    status: "done",
  };
  room.messages.push(notice);
  return notice;
}

export function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "").slice(0, 500);
}

function statsOf(room: RoomSnapshot, participantId: string) {
  return room.stats.find((entry) => entry.participantId === participantId);
}

function turnRoom(room: RoomSnapshot) {
  const config = room.config;
  return {
    title: config.title,
    topic: config.topic,
    turnMode: config.turnMode,
    userParticipates: config.userParticipates,
    stopOnConsensus: config.limits.stopOnConsensus,
    debateRounds: config.debateRounds,
    participants: config.participants.map((entry) => ({ id: entry.id, name: entry.name, role: entry.role, persona: entry.persona })),
  };
}

/**
 * Runs one request. Resolves with the outcome, or null when the request was stopped or failed (the
 * room is already updated).
 */
export async function runRoomRequest(
  host: RoomRequestHost,
  room: RoomSnapshot,
  token: number,
  participant: RoomParticipant,
  purpose: RoomTurnPurpose,
  kind: Exclude<RoomMessageKind, "notice">,
  options: RoomRequestOptions = {},
): Promise<RoomRequestOutcome | null> {
  const { agent, now, newId } = host.deps;
  const onError = options.onError ?? "pause";
  const live = options.live;
  const operationId = `room:${room.roomId}:${newId()}`;
  const controller = new AbortController();
  host.setInFlight(room.roomId, token, controller, operationId);
  const transcript = transcriptForModels(room.messages);
  const summary = latestSummary(room.messages);
  const message: RoomMessage = {
    id: newId(),
    seq: live ? 0 : nextSeq(room),
    kind,
    speaker: { kind: "model", participantId: participant.id },
    text: "",
    createdAt: now(),
    status: "streaming",
  };
  if (live) room.run.typing = [...(room.run.typing ?? []), { participantId: participant.id, messageId: message.id, startedAt: message.createdAt }];
  else {
    room.messages.push(message);
    room.run.currentSpeakerId = participant.id;
  }
  const stats = statsOf(room, participant.id);
  if (stats) stats.status = "thinking";
  host.commit(room, { persist: false });
  let release: (() => void) | undefined;
  let streamed = false;
  // Live replies are appended when they complete; others are already in the transcript.
  const place = (status: RoomMessage["status"]) => {
    message.status = status;
    if (!live) return;
    room.run.typing = (room.run.typing ?? []).filter((entry) => entry.messageId !== message.id);
    if (message.text.trim()) {
      message.seq = nextSeq(room);
      room.messages.push(message);
    }
  };
  try {
    const laneKey = await agent.localLaneKey(participant.selection);
    if (laneKey) {
      const lane = host.laneFor(laneKey);
      if (lane.busy && stats) {
        stats.status = "queued";
        if (!live) room.run.detail = `Waiting for the local model (${participant.name}).`;
        host.commit(room, { persist: false });
      }
      release = await lane.acquire(controller.signal);
      if (stats) stats.status = "thinking";
      if (!live) room.run.detail = undefined;
      host.commit(room, { persist: false });
    }
    const toolsAllowed = purpose === "turn" || purpose === "live";
    const result = await agent.runTurn(
      {
        workspace: host.workspaceOf(room),
        operationId,
        ...(room.config.origin ? { parentTaskId: room.config.origin.sessionId } : {}),
        params: {
          selection: participant.selection,
          purpose,
          participantId: participant.id,
          room: turnRoom(room),
          transcript,
          ...(summary ? { summary } : {}),
          ...(live ? { liveReason: live.reason } : {}),
          tools: toolsAllowed ? room.config.tools : { mode: "off", askEveryUse: true },
        },
      },
      {
        signal: controller.signal,
        onProgress: (progress) => {
          if (!host.isCurrent(room.roomId, token) || controller.signal.aborted) return;
          if (progress.operationId !== operationId) return;
          if (progress.kind === "delta") {
            message.text += progress.text;
            if (!streamed && stats) {
              streamed = true;              stats.status = "speaking";
              host.commit(room, { persist: false });
            }
            host.stream({ roomId: room.roomId, messageId: message.id, text: message.text });
          } else if (progress.kind === "tool") {
            message.tools = [...(message.tools ?? []), { toolName: progress.toolName, subject: progress.subject, outcome: progress.outcome }];
            host.commit(room, { persist: false });
          } else {
            room.run.pendingApprovals = [
              ...(room.run.pendingApprovals ?? []),
              {
                operationId,
                requestId: progress.requestId,
                participantId: participant.id,
                toolName: progress.toolName,
                title: progress.title,
                ...(progress.subject ? { subject: progress.subject } : {}),
              },
            ];
            room.run.status = "waiting-for-approval";
            host.commit(room);
          }
        },
      },
    );
    if (!host.isCurrent(room.roomId, token)) return null;
    message.text = cleanParticipantReply(result.text, participant.name);
    if (result.usageKnown !== false) message.usage = { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens };
    if (result.costUsd !== undefined) message.costUsd = result.costUsd;
    const passed = Boolean(live) && isPass(message.text);
    if (passed) message.text = "";
    if (stats) {
      if (result.usageKnown === false) stats.usageUnknown = true;
      stats.inputTokens += result.usage.inputTokens;
      stats.outputTokens += result.usage.outputTokens;
      if (result.costUsd !== undefined) stats.costUsd = (stats.costUsd ?? 0) + result.costUsd;
      if (passed) stats.passes = (stats.passes ?? 0) + 1;
      stats.status = "done";
      stats.context = {
        shownMessages: result.context.shownMessages,
        omittedMessages: result.context.omittedMessages,
        promptProfile: result.context.promptProfile,
      };
    }
    place("done");
    finishRequest(room, operationId);
    host.commit(room);
    return { message, result, transcriptSeqs: transcript.map((entry) => entry.seq), ...(passed ? { passed } : {}) };
  } catch (error) {
    if (controller.signal.aborted || !host.isCurrent(room.roomId, token)) {
      if (live) place("stopped");
      else {
        if (message.status === "streaming") message.status = "stopped";
        if (!message.text) removeMessage(room, message);
      }
      if (stats && stats.status !== "error") stats.status = "waiting";
      finishRequest(room, operationId);
      host.commit(room);
      return null;
    }
    host.deps.logger?.warn("Room request failed", { roomId: room.roomId, purpose, error: errorText(error) });
    if (live) place("stopped");
    else if (message.text) message.status = "stopped";
    else removeMessage(room, message);
    if (stats) stats.status = "error";
    finishRequest(room, operationId);
    if (onError === "throw") {
      host.commit(room);
      throw error instanceof Error ? error : new Error(errorText(error));
    }
    addNotice(room, `${participant.name}'s ${live ? "message" : "turn"} failed: ${errorText(error)}`, now(), newId());
    if (onError === "pause") {
      room.run.status = "paused";
      room.run.detail = "Paused after an error. Run retries.";
    }
    host.commit(room);
    return null;
  } finally {
    release?.();
    host.clearInFlight(room.roomId, controller);
  }
}

function removeMessage(room: RoomSnapshot, message: RoomMessage): void {
  const index = room.messages.indexOf(message);
  if (index >= 0) room.messages.splice(index, 1);
}

function finishRequest(room: RoomSnapshot, operationId: string): void {
  if (room.run.currentSpeakerId && !room.run.typing?.length) room.run.currentSpeakerId = undefined;
  const remaining = (room.run.pendingApprovals ?? []).filter((approval) => approval.operationId !== operationId);
  room.run.pendingApprovals = remaining.length ? remaining : undefined;
  if (room.run.status === "waiting-for-approval" && !remaining.length) room.run.status = "running";
}
