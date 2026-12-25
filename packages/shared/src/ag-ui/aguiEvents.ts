/**
 * Clean-room schema of the AG-UI 1.0 event union (specs/ag-ui-agents.md, "Runtime validation").
 *
 * Written from the published 1.0 specification (https://docs.ag-ui.com/spec/1.0/schema): every event
 * type of the 1.0 discriminator with its required fields, on closed objects. No third-party AG-UI
 * code is copied or adapted. Pure: no I/O.
 */
import { z } from "zod";
import {
  aguiMessageSchema,
  aguiRunAgentInputSchema,
  contentPartSchema,
  jsonPatchSchema,
  jsonSafeInt,
  runFinishedOutcomeSchema,
  subagentFinishedOutcomeSchema,
  tokenUsageSchema,
} from "./aguiValues.js";

/** Every discriminator value of the 1.0 event union, in specification order. */
export const AGUI_EVENT_TYPES = [
  "TEXT_MESSAGE_START",
  "TEXT_MESSAGE_CONTENT",
  "TEXT_MESSAGE_END",
  "TEXT_MESSAGE_CHUNK",
  "TOOL_CALL_START",
  "TOOL_CALL_ARGS",
  "TOOL_CALL_END",
  "TOOL_CALL_CHUNK",
  "TOOL_CALL_RESULT",
  "STATE_SNAPSHOT",
  "STATE_DELTA",
  "MESSAGES_SNAPSHOT",
  "ACTIVITY_SNAPSHOT",
  "ACTIVITY_DELTA",
  "RAW",
  "CUSTOM",
  "RUN_STARTED",
  "RUN_FINISHED",
  "RUN_ERROR",
  "STEP_STARTED",
  "STEP_FINISHED",
  "REASONING_START",
  "REASONING_MESSAGE_START",
  "REASONING_MESSAGE_CONTENT",
  "REASONING_MESSAGE_END",
  "REASONING_MESSAGE_CHUNK",
  "REASONING_END",
  "REASONING_ENCRYPTED_VALUE",
  "SUBAGENT_STARTED",
  "SUBAGENT_FINISHED",
  "SUBAGENT_ERROR",
] as const;

export type AguiEventType = (typeof AGUI_EVENT_TYPES)[number];

/**
 * Builds one closed event object: the 1.0 base fields (`type`, bounded integer `timestamp`,
 * `rawEvent` that must not be null, open `metadata`) plus the event's own fields. Run-scoped events
 * (RUN_STARTED, RUN_FINISHED, RUN_ERROR, MESSAGES_SNAPSHOT) carry no subagent attribution; the
 * SUBAGENT_* events declare their own required `subagentRunId`.
 */
function aguiEvent<T extends AguiEventType, S extends z.ZodRawShape>(
  type: T,
  shape: S,
  options: { attributable?: boolean } = {},
) {
  const base = {
    type: z.literal(type),
    timestamp: jsonSafeInt.optional(),
    // Optional, but never null when present (1.0 `rawEvent`).
    rawEvent: z.unknown().refine((value) => value !== null, { message: "rawEvent must not be null." }).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  };
  const fields = options.attributable === false
    ? { ...base, ...shape }
    : { ...base, ...shape, subagentRunId: z.string().optional() };
  return z.object(fields).strict();
}

const textRoles = z.enum(["developer", "system", "assistant", "user"]);
const textContent = z.string().or(z.array(contentPartSchema));
const anyRequired = z.unknown().refine((value) => value !== undefined, { message: "Required." });
const nonNullOptional = z
  .unknown()
  .refine((value) => value !== null && value !== undefined, { message: "Must not be null." })
  .optional();

export const aguiEventSchema = z.discriminatedUnion("type", [
  aguiEvent("TEXT_MESSAGE_START", {
    messageId: z.string(),
    role: textRoles.optional(),
    name: z.string().optional(),
  }),
  aguiEvent("TEXT_MESSAGE_CONTENT", { messageId: z.string(), delta: z.string() }),
  aguiEvent("TEXT_MESSAGE_END", { messageId: z.string() }),
  aguiEvent("TEXT_MESSAGE_CHUNK", {
    messageId: z.string().optional(),
    role: textRoles.optional(),
    delta: z.string().optional(),
    name: z.string().optional(),
  }),
  aguiEvent("TOOL_CALL_START", {
    toolCallId: z.string(),
    toolCallName: z.string(),
    parentMessageId: z.string().optional(),
  }),
  aguiEvent("TOOL_CALL_ARGS", { toolCallId: z.string(), delta: z.string() }),
  aguiEvent("TOOL_CALL_END", { toolCallId: z.string() }),
  aguiEvent("TOOL_CALL_CHUNK", {
    toolCallId: z.string().optional(),
    toolCallName: z.string().optional(),
    parentMessageId: z.string().optional(),
    delta: z.string().optional(),
  }),
  aguiEvent("TOOL_CALL_RESULT", {
    messageId: z.string(),
    toolCallId: z.string(),
    content: textContent,
    role: z.literal("tool").optional(),
  }),
  aguiEvent("STATE_SNAPSHOT", { snapshot: anyRequired }),
  aguiEvent("STATE_DELTA", { delta: jsonPatchSchema }),
  aguiEvent("MESSAGES_SNAPSHOT", { messages: z.array(aguiMessageSchema) }, { attributable: false }),
  aguiEvent("ACTIVITY_SNAPSHOT", {
    messageId: z.string(),
    activityType: z.string(),
    content: z.record(z.string(), z.unknown()),
    replace: z.boolean().optional(),
  }),
  aguiEvent("ACTIVITY_DELTA", {
    messageId: z.string(),
    activityType: z.string(),
    patch: jsonPatchSchema,
  }),
  aguiEvent("RAW", { event: anyRequired, source: z.string().optional() }),
  aguiEvent("CUSTOM", { name: z.string(), value: anyRequired }),
  aguiEvent("RUN_STARTED", {
    threadId: z.string(),
    runId: z.string(),
    protocolVersion: z.string().optional(),
    parentRunId: z.string().optional(),
    input: aguiRunAgentInputSchema.optional(),
  }, { attributable: false }),
  aguiEvent("RUN_FINISHED", {
    threadId: z.string(),
    runId: z.string(),
    result: nonNullOptional,
    outcome: runFinishedOutcomeSchema.optional(),
    usage: z.array(tokenUsageSchema).optional(),
  }, { attributable: false }),
  aguiEvent("RUN_ERROR", {
    message: z.string(),
    code: z.string().optional(),
    usage: z.array(tokenUsageSchema).optional(),
  }, { attributable: false }),
  aguiEvent("STEP_STARTED", { stepName: z.string() }),
  aguiEvent("STEP_FINISHED", { stepName: z.string() }),
  aguiEvent("REASONING_START", { messageId: z.string() }),
  aguiEvent("REASONING_MESSAGE_START", { messageId: z.string(), role: z.literal("reasoning") }),
  aguiEvent("REASONING_MESSAGE_CONTENT", { messageId: z.string(), delta: z.string() }),
  aguiEvent("REASONING_MESSAGE_END", { messageId: z.string() }),
  aguiEvent("REASONING_MESSAGE_CHUNK", {
    messageId: z.string().optional(),
    delta: z.string().optional(),
  }),
  aguiEvent("REASONING_END", { messageId: z.string() }),
  aguiEvent("REASONING_ENCRYPTED_VALUE", {
    subtype: z.enum(["tool-call", "message"]),
    entityId: z.string(),
    encryptedValue: z.string(),
  }),
  aguiEvent("SUBAGENT_STARTED", {
    subagentRunId: z.string(),
    name: z.string(),
    description: z.string().optional(),
    parentSubagentRunId: z.string().optional(),
    parentToolCallId: z.string().optional(),
    parentMessageId: z.string().optional(),
  }, { attributable: false }),
  aguiEvent("SUBAGENT_FINISHED", {
    subagentRunId: z.string(),
    result: nonNullOptional,
    outcome: subagentFinishedOutcomeSchema.optional(),
  }, { attributable: false }),
  aguiEvent("SUBAGENT_ERROR", {
    subagentRunId: z.string(),
    message: z.string(),
    code: z.string().optional(),
  }, { attributable: false }),
]);

export type AguiEvent = z.infer<typeof aguiEventSchema>;
export type AguiEventOfType<T extends AguiEventType> = Extract<AguiEvent, { type: T }>;

export interface AguiEventParse {
  readonly ok: boolean;
  readonly event?: AguiEvent;
  /** English problem description for a notice; never echoes payload content. */
  readonly problem?: string;
}

function describeIssue(issue: { path: PropertyKey[]; message: string }): string {
  const at = issue.path.length > 0 ? issue.path.map(String).join(".") : "the event";
  return `${at}: ${issue.message}`;
}

/**
 * Validates one decoded SSE payload against the 1.0 schema. Anything that is not JSON, not an
 * object, an unknown discriminator or a closed-object violation is refused with a short English
 * problem; the payload itself is never echoed back into a message or a log.
 */
export function parseAguiEvent(raw: unknown): AguiEventParse {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, problem: "the event is not a JSON object" };
  }
  const type = (raw as { type?: unknown }).type;
  if (typeof type !== "string" || !(AGUI_EVENT_TYPES as readonly string[]).includes(type)) {
    // Short by design: the problem reaches a user-facing notice, so no producer value is echoed.
    return { ok: false, problem: "unknown event type" };
  }
  const parsed = aguiEventSchema.safeParse(raw);
  if (parsed.success) return { ok: true, event: parsed.data };
  const issue = parsed.error.issues[0];
  return { ok: false, problem: issue ? describeIssue(issue) : "the event does not match the AG-UI 1.0 schema" };
}
