/**
 * Rooms (specs/model-rooms.md): the room configuration, transcript and snapshot shapes shared by
 * the Local Host, the renderer and the agent process. Pure: no file system or process access.
 */
import { z } from "zod";
import { modelSelectionSchema, type ModelSelection } from "../model-selection.js";

export const ROOM_MIN_SPEAKERS = 2;
// No fixed participant cap (specs/model-rooms.md, "Participants"; owner decision 2026-10-20):
// a room seats as many model participants as the user adds. Resource safety lives in the
// bounds on work below (turns, messages, token/cost budgets, live pace, local lanes) and in
// runtime admission per turn, never in a head-count limit.
export const ROOM_COLOR_COUNT = 9;
export const ROOM_USER_NAME = "You";
export const ROOM_MAX_TURNS = 200;
export const ROOM_DEFAULT_MAX_TURNS = 12;
export const ROOM_MAX_DEBATE_ROUNDS = 10;
export const ROOM_MAX_PERSONA_CHARS = 4_000;
export const ROOM_MAX_TOPIC_CHARS = 20_000;
export const ROOM_MAX_MESSAGES = 2_000;
export const ROOM_MAX_MESSAGE_CHARS = 200_000;

export const ROOM_TURN_MODES = ["round-robin", "moderated", "free-form", "debate", "live"] as const;
export type RoomTurnMode = (typeof ROOM_TURN_MODES)[number];
export const ROOM_PARTICIPANT_ROLES = ["speaker", "moderator", "judge"] as const;
export type RoomParticipantRole = (typeof ROOM_PARTICIPANT_ROLES)[number];

const PARTICIPANT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u;

export const roomParticipantSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,40}$/u),
    name: z.string().trim().min(1).max(24).regex(PARTICIPANT_NAME),
    colorIndex: z.number().int().min(0).max(ROOM_COLOR_COUNT - 1),
    selection: modelSelectionSchema,
    persona: z.string().max(ROOM_MAX_PERSONA_CHARS),
    role: z.enum(ROOM_PARTICIPANT_ROLES),
  })
  .strict();
export type RoomParticipant = z.infer<typeof roomParticipantSchema>;

export const roomLimitsSchema = z
  .object({
    maxTurns: z.number().int().min(1).max(ROOM_MAX_TURNS),
    maxTotalTokens: z.number().int().positive().optional(),
    maxCostUsd: z.number().positive().optional(),
    stopOnConsensus: z.boolean(),
    loopDetection: z.boolean(),
  })
  .strict();
export type RoomLimits = z.infer<typeof roomLimitsSchema>;

export const roomToolsSchema = z
  .object({
    mode: z.enum(["off", "read-only"]),
    /** Every allowed call waits for the user's Allow once / Deny (default). */
    askEveryUse: z.boolean(),
  })
  .strict();
export type RoomTools = z.infer<typeof roomToolsSchema>;

/** Live mode pace (specs/model-rooms.md, "Live mode"); seconds may be fractional. */
export const roomLiveSchema = z
  .object({
    maxConcurrent: z.number().int().min(1).max(4),
    minGapSeconds: z.number().min(0).max(600),
    cooldownSeconds: z.number().min(0).max(600),
    maxMessagesPerMinute: z.number().int().min(1).max(60),
    /** Seconds of room silence after which a speaker may speak unprompted; 0 is off. */
    unpromptedSeconds: z.number().min(0).max(3_600),
    pauseWhileTyping: z.boolean(),
  })
  .strict();
export type RoomLive = z.infer<typeof roomLiveSchema>;

export const ROOM_LIVE_DEFAULTS: RoomLive = {
  maxConcurrent: 2,
  minGapSeconds: 4,
  cooldownSeconds: 6,
  maxMessagesPerMinute: 12,
  unpromptedSeconds: 0,
  pauseWhileTyping: false,
};

export const roomScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("global") }).strict(),
  z
    .object({
      kind: z.literal("project"),
      workspacePath: z.string().min(1),
      workspaceIdentity: z.string().min(1).optional(),
    })
    .strict(),
]);
export type RoomScope = z.infer<typeof roomScopeSchema>;

export const roomConfigSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    topic: z.string().trim().min(1).max(ROOM_MAX_TOPIC_CHARS),
    participants: z.array(roomParticipantSchema).min(ROOM_MIN_SPEAKERS),
    userParticipates: z.boolean(),
    turnMode: z.enum(ROOM_TURN_MODES),
    debateRounds: z.number().int().min(1).max(ROOM_MAX_DEBATE_ROUNDS),
    limits: roomLimitsSchema,
    tools: roomToolsSchema,
    scope: roomScopeSchema,
    /** Live mode pace; defaults apply when absent. */
    live: roomLiveSchema.optional(),
    /** The conversation this room was started from; its result can be brought back there (row 3229). */
    origin: z.object({ sessionId: z.string().min(1).max(200), workspaceKey: z.string().min(1).max(2_000) }).strict().optional(),
  })
  .strict();
export type RoomConfig = z.infer<typeof roomConfigSchema>;

/** English problems of a configuration that the schema cannot express; empty when valid. */
export function roomConfigProblems(config: RoomConfig): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const participant of config.participants) {
    const key = participant.name.trim().toLowerCase();
    if (key === ROOM_USER_NAME.toLowerCase()) problems.push(`"${ROOM_USER_NAME}" is reserved for you.`);
    else if (names.has(key)) problems.push(`Two participants are called "${participant.name}".`);
    names.add(key);
  }
  if (new Set(config.participants.map((participant) => participant.id)).size !== config.participants.length) {
    problems.push("Participant ids must be unique.");
  }
  const speakers = config.participants.filter((participant) => participant.role === "speaker");
  const moderators = config.participants.filter((participant) => participant.role === "moderator");
  const judges = config.participants.filter((participant) => participant.role === "judge");
  if (speakers.length < ROOM_MIN_SPEAKERS) problems.push("A room needs at least two speaking models.");
  if (moderators.length > 0 && config.turnMode !== "moderated") problems.push("Only a moderated room has a moderator.");
  if (moderators.length > 1) problems.push("A room has at most one moderator.");
  if (config.turnMode === "debate" && judges.length !== 1) problems.push("A debate needs exactly one judge.");
  if (judges.length > 0 && config.turnMode !== "debate") problems.push("Only a debate has a judge.");
  if (config.turnMode === "live" && speakers.length !== config.participants.length) {
    problems.push("Everyone in a live room is a speaker.");
  }
  if (config.tools.mode === "read-only" && config.scope.kind !== "project") {
    problems.push("Tools need a project: choose this project as the room's scope.");
  }
  return problems;
}

export type RoomSpeaker = { kind: "model"; participantId: string } | { kind: "user" };

export const ROOM_MESSAGE_KINDS = ["turn", "moderator", "verdict", "summary", "notice"] as const;
export type RoomMessageKind = (typeof ROOM_MESSAGE_KINDS)[number];
export type RoomMessageStatus = "streaming" | "done" | "stopped" | "error";

export interface RoomToolActivity {
  toolName: string;
  subject: string;
  outcome: "ran" | "denied" | "refused";
}

export interface RoomMessage {
  id: string;
  seq: number;
  kind: RoomMessageKind;
  /** Absent for notices. */
  speaker?: RoomSpeaker;
  text: string;
  createdAt: number;
  status: RoomMessageStatus;
  usage?: { inputTokens: number; outputTokens: number };
  costUsd?: number;
  /** Summary notes: the last message seq the summary covers. */
  summaryThroughSeq?: number;
  tools?: RoomToolActivity[];
}

export const ROOM_RUN_STATUSES = [
  "ready",
  "running",
  "paused",
  "waiting-for-user",
  "waiting-for-approval",
  "stopped",
  "finished",
] as const;
export type RoomRunStatus = (typeof ROOM_RUN_STATUSES)[number];
export type RoomStopReason =
  | "stopped-by-user"
  | "max-turns"
  | "token-budget"
  | "cost-budget"
  | "verdict"
  | "consensus"
  | "loop"
  | "app-quit";
export type RoomParticipantStatus = "waiting" | "queued" | "thinking" | "speaking" | "done" | "error" | "muted";

export interface RoomParticipantStats {
  usageUnknown?: boolean;
  participantId: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  /** Null until a priced request of this participant finished. */
  costUsd: number | null;
  /** Live mode: requests this participant answered with [pass]. */
  passes?: number;
  status: RoomParticipantStatus;
  /** How much of the transcript the model saw on its last turn. */
  context?: { shownMessages: number; omittedMessages: number; promptProfile?: string };
}

export interface RoomPendingApproval {
  /** The request in flight that asks (several can ask at once in live mode). */
  operationId: string;
  requestId: string;
  participantId: string;
  toolName: string;
  title: string;
  subject?: string;
}

export interface RoomRunState {
  status: RoomRunStatus;
  stopReason?: RoomStopReason;
  /** One English sentence shown with the status. */
  detail?: string;
  /** Speaker turns taken so far (moderator picks, verdicts and summaries do not count). */
  turnCount: number;
  /** Turns allowed before `max-turns`; grows by `maxTurns` when a finished room runs again. */
  turnBudget: number;
  /** A user `@mention` that picks the next speaker once. */
  pendingMentionId?: string;
  /** The moderator's (or the user's) pick for the next speaker, used once. */
  nextSpeakerId?: string;
  /** Pause after the turn in flight. */
  pauseRequested?: boolean;
  /** Round robin: the index of the seat whose turn is next (speakers, then the user). */
  rotation?: number;
  /** Why the room waits for the user. */
  waitingFor?: "user-turn" | "user-pick";
  /** Participant whose request is in flight. */
  currentSpeakerId?: string;
  /** Consecutive repetitions seen by the loop detector. */
  repetitionStrikes: number;
  /** Tool calls waiting for Allow once / Deny, oldest first. */
  pendingApprovals?: RoomPendingApproval[];
  /** Live mode: speakers the user muted. */
  muted?: string[];
  /** Live mode: requests in flight, shown as typing bubbles (text arrives as stream events). */
  typing?: Array<{ participantId: string; messageId: string; startedAt: number }>;
  /** Participants whose models run on this Mac or the local network (the local lane). */
  localParticipantIds?: string[];
}

export interface RoomSnapshot {
  version: 1;
  roomId: string;
  createdAt: number;
  updatedAt: number;
  config: RoomConfig;
  messages: RoomMessage[];
  run: RoomRunState;
  stats: RoomParticipantStats[];
  verdict?: string;
}

/** A row of the Rooms list; no transcript. */
export interface RoomListItem {
  roomId: string;
  title: string;
  turnMode: RoomTurnMode;
  scope: RoomScope;
  participantNames: string[];
  status: RoomRunStatus;
  stopReason?: RoomStopReason;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

/** Streaming text of the turn in flight; a projection, replaced by the next snapshot. */
export interface RoomStreamEvent {
  roomId: string;
  messageId: string;
  text: string;
}

export type { ModelSelection };
