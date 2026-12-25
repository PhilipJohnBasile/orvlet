/**
 * Rooms (specs/model-rooms.md, "Participants"): honest notices for large rooms. There is no
 * participant cap; these notices never block saving. They name what a big roster costs — turns
 * per round, a turn budget shorter than the rounds, and framing that grows with the roster —
 * so the user can decide. Pure: no model, memory or network probing.
 */
import { estimateRoomFramingTokens } from "./context.js";
import type { RoomTurnRoom } from "./protocol.js";
import { ROOM_LIVE_DEFAULTS, ROOM_MAX_TURNS, type RoomConfig } from "./types.js";

/** From this many model participants the setup sheet treats a room as large. */
export const ROOM_LARGE_ROOM_PARTICIPANTS = 12;
/** Framing above this many tokens gets a notice: a large share of a small (4K-8K) local window. */
export const ROOM_FRAMING_NOTICE_TOKENS = 2_048;

export type RoomScaleNoticeId = "large-room" | "turn-budget" | "framing";

export interface RoomScaleNotice {
  id: RoomScaleNoticeId;
  text: string;
}

/** The room as the agent process sees it for one turn (the framing input). */
export function roomTurnRoomOf(config: RoomConfig): RoomTurnRoom {
  return {
    title: config.title,
    topic: config.topic,
    turnMode: config.turnMode,
    userParticipates: config.userParticipates,
    stopOnConsensus: config.limits.stopOnConsensus,
    debateRounds: config.debateRounds,
    participants: config.participants.map((participant) => ({
      id: participant.id,
      name: participant.name,
      role: participant.role,
      persona: participant.persona,
    })),
  };
}

/**
 * Largest framing estimate over the roster. Framings differ only by role and persona, so it is
 * enough to build the framing of the longest-persona seat of each role (at most three builds,
 * cheap enough to run on every render of a very large setup sheet).
 */
export function largestRoomFramingTokens(config: RoomConfig): number {
  const room = roomTurnRoomOf(config);
  const longestByRole = new Map<string, RoomConfig["participants"][number]>();
  for (const participant of config.participants) {
    const current = longestByRole.get(participant.role);
    if (!current || participant.persona.length > current.persona.length) longestByRole.set(participant.role, participant);
  }
  let largest = 0;
  for (const participant of longestByRole.values()) {
    const purpose = participant.role === "judge" ? "judge" : participant.role === "moderator" ? "moderate" : "turn";
    largest = Math.max(largest, estimateRoomFramingTokens(room, participant.id, purpose));
  }
  return largest;
}

/** Non-blocking notices for this roster; empty for small rooms. */
export function roomScaleNotices(config: RoomConfig): RoomScaleNotice[] {
  const notices: RoomScaleNotice[] = [];
  const models = config.participants.length;
  const speakers = config.participants.filter((participant) => participant.role === "speaker").length;
  const maxTurns = config.limits.maxTurns;
  if (models >= ROOM_LARGE_ROOM_PARTICIPANTS) {
    notices.push({
      id: "large-room",
      text:
        config.turnMode === "live"
          ? `${models} models in this room. Live mode prompts at most ${(config.live ?? ROOM_LIVE_DEFAULTS).maxConcurrent} at a time; models that share a local server still answer one at a time.`
          : `${models} models in this room: one full round is ${speakers} turns. Models that share a local server answer one at a time and must each fit in that server's memory when their turn comes, so a large room is slower and uses more tokens per round.`,
    });
  }
  if (config.turnMode === "debate") {
    const needed = speakers * config.debateRounds;
    if (needed > maxTurns) {
      notices.push({
        id: "turn-budget",
        text: `This debate needs ${needed} speaker turns (${speakers} speakers × ${config.debateRounds} round${config.debateRounds === 1 ? "" : "s"}); max turns ${maxTurns} ends it early and the judge decides on what was said.${needed > ROOM_MAX_TURNS ? ` A room allows at most ${ROOM_MAX_TURNS} turns, so not every speaker can speak in every round.` : ""}`,
      });
    }
  } else if (config.turnMode === "round-robin" && speakers > maxTurns) {
    notices.push({
      id: "turn-budget",
      text: `Max turns ${maxTurns} is shorter than one round of ${speakers} speakers, so some models will not speak.${speakers > ROOM_MAX_TURNS ? ` A room allows at most ${ROOM_MAX_TURNS} turns.` : ""}`,
    });
  }
  if (models >= ROOM_LARGE_ROOM_PARTICIPANTS) {
    const framing = largestRoomFramingTokens(config);
    if (framing > ROOM_FRAMING_NOTICE_TOKENS) {
      notices.push({
        id: "framing",
        text: `Each turn's instructions name all ${models} participants (about ${framing.toLocaleString("en-US")} tokens), which leaves less of each model's context for the conversation. A model whose context window cannot hold them fails its turn with that reason and the room pauses.`,
      });
    }
  }
  return notices;
}
