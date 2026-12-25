/**
 * Rooms (specs/model-rooms.md): the wire contract between the Local Host and the agent process for
 * one participant turn. The Host owns the room; the agent process only runs the turn it is given.
 */
import { z } from "zod";
import { modelSelectionSchema } from "../model-selection.js";
import { orvletWorkspaceRefSchema } from "../orvlet-protocol-legacy-types.js";
import { ROOM_PARTICIPANT_ROLES, ROOM_TURN_MODES } from "./types.js";

/** Agent protocol request that runs one turn. Cancelled with `workspace/cancelGenerateText`. */
export const ROOM_TURN_METHOD = "workspace/roomTurn";
/** Agent → Host notification: streaming text, tool activity and approval requests of one turn. */
export const ROOM_TURN_PROGRESS_NOTIFICATION = "workspace/roomTurnProgress";
/** Host → agent request answering one approval of a turn in flight. */
export const ROOM_TURN_APPROVAL_METHOD = "workspace/roomTurnApproval";
/** Query source of room requests; never a conversation row. */
export const ROOM_QUERY_SOURCE = "model_room";

/** The only tools a room with read-only tools may be offered. All are read-only. */
export const ROOM_READ_ONLY_TOOL_NAMES = ["Read", "Grep", "Glob", "KnowledgeSearch", "WebSearch", "WebFetch"] as const;
/** Tool input fields that name a file or directory inside the project. */
export const ROOM_FILE_TOOL_NAMES = ["Read", "Grep", "Glob"] as const;
/** Model requests per turn when tools are on; the last one is sent without tools. */
export const ROOM_MAX_REQUESTS_PER_TURN = 6;
/** The permission mode a room's tools run in; never more than "Ask before changes". */
export const ROOM_TOOL_PERMISSION_MODE = "build" as const;

export const ROOM_TURN_PURPOSES = ["turn", "moderate", "judge", "summary", "live"] as const;
export type RoomTurnPurpose = (typeof ROOM_TURN_PURPOSES)[number];

const roomTurnParticipantSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    role: z.enum(ROOM_PARTICIPANT_ROLES),
    persona: z.string(),
  })
  .strict();

export const roomTranscriptEntrySchema = z
  .object({
    seq: z.number().int().nonnegative(),
    /** Participant id, or "user" for the person. */
    speakerId: z.string().min(1),
    kind: z.enum(["turn", "moderator", "verdict"]),
    text: z.string(),
  })
  .strict();
export type RoomTranscriptEntry = z.infer<typeof roomTranscriptEntrySchema>;

export const roomTurnRoomSchema = z
  .object({
    title: z.string(),
    topic: z.string(),
    turnMode: z.enum(ROOM_TURN_MODES),
    userParticipates: z.boolean(),
    stopOnConsensus: z.boolean(),
    debateRounds: z.number().int().positive(),
    participants: z.array(roomTurnParticipantSchema).min(1),
  })
  .strict();
export type RoomTurnRoom = z.infer<typeof roomTurnRoomSchema>;

export const roomTurnParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    operationId: z.string().min(1),
    selection: modelSelectionSchema,
    purpose: z.enum(ROOM_TURN_PURPOSES),
    participantId: z.string().min(1),
    room: roomTurnRoomSchema,
    transcript: z.array(roomTranscriptEntrySchema),
    summary: z.object({ text: z.string(), throughSeq: z.number().int().nonnegative() }).strict().optional(),
    /** Live mode: why this speaker is asked ("new" messages, or the room was "quiet"). */
    liveReason: z.enum(["new", "quiet", "mention"]).optional(),
    tools: z.object({ mode: z.enum(["off", "read-only"]), askEveryUse: z.boolean() }).strict(),
  })
  .strict();
export type RoomTurnParams = z.infer<typeof roomTurnParamsSchema>;

export const roomTurnResultSchema = z
  .object({
    text: z.string(),
    finishReason: z.string(),
    usage: z
      .object({
        inputTokens: z.number().nonnegative(),
        outputTokens: z.number().nonnegative(),
        totalTokens: z.number().nonnegative(),
      })
      .strict(),
    usageKnown: z.boolean().optional(),
    costUsd: z.number().nonnegative().optional(),
    context: z
      .object({
        shownMessages: z.number().int().nonnegative(),
        omittedMessages: z.number().int().nonnegative(),
        promptProfile: z.string(),
        contextWindow: z.number().int().positive().optional(),
      })
      .strict(),
    requestCount: z.number().int().nonnegative(),
    toolCallCount: z.number().int().nonnegative(),
  })
  .strict();
export type RoomTurnResult = z.infer<typeof roomTurnResultSchema>;

export const roomTurnProgressSchema = z.discriminatedUnion("kind", [
  z.object({ operationId: z.string().min(1), kind: z.literal("delta"), text: z.string() }).strict(),
  z
    .object({
      operationId: z.string().min(1),
      kind: z.literal("tool"),
      toolName: z.string().min(1),
      subject: z.string(),
      outcome: z.enum(["ran", "denied", "refused"]),
    })
    .strict(),
  z
    .object({
      operationId: z.string().min(1),
      kind: z.literal("approval"),
      requestId: z.string().min(1),
      toolName: z.string().min(1),
      title: z.string(),
      subject: z.string().optional(),
    })
    .strict(),
]);
export type RoomTurnProgress = z.infer<typeof roomTurnProgressSchema>;

export const roomTurnApprovalParamsSchema = z
  .object({
    operationId: z.string().min(1),
    requestId: z.string().min(1),
    decision: z.enum(["allow", "deny"]),
  })
  .strict();
export type RoomTurnApprovalParams = z.infer<typeof roomTurnApprovalParamsSchema>;
export const roomTurnApprovalResultSchema = z.object({ accepted: z.boolean() }).strict();

/** Plain-English prompt of one room tool call (specs/tool-approvals.md wording). */
export function describeRoomToolCall(
  speakerName: string,
  toolName: string,
  input: unknown,
): { title: string; subject?: string } {
  const record = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string).slice(0, 300) : undefined);
  switch (toolName) {
    case "Read":
      return { title: `Allow ${speakerName} to read a file?`, subject: text("file_path") ?? text("path") };
    case "Grep":
      return { title: `Allow ${speakerName} to search files?`, subject: text("pattern") };
    case "Glob":
      return { title: `Allow ${speakerName} to list files?`, subject: text("pattern") };
    case "KnowledgeSearch":
      return { title: `Allow ${speakerName} to search your knowledge collections?`, subject: text("query") };
    case "WebSearch":
      return { title: `Allow ${speakerName} to search the web?`, subject: text("query") };
    case "WebFetch":
      return { title: `Allow ${speakerName} to fetch a web page?`, subject: stripUrlCredentials(text("url")) };
    default:
      return { title: `Allow ${speakerName} to use ${toolName}?` };
  }
}

function stripUrlCredentials(value: string | undefined): string | undefined {
  if (!value) return value;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return value;
  }
}
