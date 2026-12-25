/**
 * Value schemas of the AG-UI 1.0 protocol (specs/ag-ui-agents.md, "Runtime validation"): the nested
 * shapes events carry — messages, content parts, JSON Patch, run outcomes, interrupts, usage.
 * Clean-room: written from the published 1.0 specification, not from any implementation.
 * Pure: no I/O.
 */
import { z } from "zod";

/** Integer bounded to the JSON-safe range, as the 1.0 schema constrains timestamps and counts. */
export const jsonSafeInt = z
  .number()
  .int()
  .min(-9007199254740991)
  .max(9007199254740991);

const anyJson = z.unknown().refine((value) => value !== undefined, { message: "Required." });
const anyJsonNotNull = z.unknown().refine((value) => value !== null, { message: "Must not be null." });
const metadataField = z.record(z.string(), z.unknown()).optional();
const partMetadata = z.unknown().refine((value) => value !== null, { message: "Must not be null." }).optional();

/** RFC 6901 pointer: empty string (whole document) or slash-prefixed tokens with `~0`/`~1`. */
export const jsonPointerSchema = z
  .string()
  .regex(/^(?:\/(?:[^/~]|~[01])*)*$/u, { message: "Not an RFC 6901 JSON Pointer." });

/** JSON Patch operations are open objects (RFC 6902 §4: extra members are ignored, not rejected). */
export const jsonPatchOperationSchema = z.discriminatedUnion("op", [
  z.looseObject({ op: z.literal("add"), path: jsonPointerSchema, value: anyJson }),
  z.looseObject({ op: z.literal("remove"), path: jsonPointerSchema }),
  z.looseObject({ op: z.literal("replace"), path: jsonPointerSchema, value: anyJson }),
  z.looseObject({ op: z.literal("move"), from: jsonPointerSchema, path: jsonPointerSchema }),
  z.looseObject({ op: z.literal("copy"), from: jsonPointerSchema, path: jsonPointerSchema }),
  z.looseObject({ op: z.literal("test"), path: jsonPointerSchema, value: anyJson }),
]);

export const jsonPatchSchema = z.array(jsonPatchOperationSchema);
export type AguiJsonPatchOperation = z.infer<typeof jsonPatchOperationSchema>;

const dataSourceSchema = z
  .object({ type: z.literal("data"), value: z.string(), mimeType: z.string() })
  .strict();
const urlSourceSchema = z
  .object({ type: z.literal("url"), value: z.string(), mimeType: z.string().optional() })
  .strict();
const fileSourceSchema = z
  .object({
    type: z.literal("file"),
    value: z.string(),
    provider: z.string().optional(),
    mimeType: z.string().optional(),
  })
  .strict();

export const contentPartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), id: z.string().optional(), text: z.string(), metadata: partMetadata }).strict(),
  z.object({ type: z.literal("image"), id: z.string().optional(), source: dataSourceSchema.or(urlSourceSchema).or(fileSourceSchema), metadata: partMetadata }).strict(),
  z.object({ type: z.literal("audio"), id: z.string().optional(), source: dataSourceSchema.or(urlSourceSchema).or(fileSourceSchema), metadata: partMetadata }).strict(),
  z.object({ type: z.literal("video"), id: z.string().optional(), source: dataSourceSchema.or(urlSourceSchema).or(fileSourceSchema), metadata: partMetadata }).strict(),
  z.object({ type: z.literal("document"), id: z.string().optional(), source: dataSourceSchema.or(urlSourceSchema).or(fileSourceSchema), metadata: partMetadata }).strict(),
]);

const toolCallSchema = z
  .object({
    id: z.string(),
    type: z.literal("function"),
    function: z.object({ name: z.string(), arguments: z.string() }),
    encryptedValue: z.string().optional(),
    metadata: metadataField,
  })
  .loose();

const messageBase = {
  id: z.string(),
  name: z.string().optional(),
  encryptedValue: z.string().optional(),
  metadata: metadataField,
  subagentRunId: z.string().optional(),
};

export const aguiMessageSchema = z.discriminatedUnion("role", [
  z.object({ ...messageBase, role: z.literal("developer"), content: z.string() }).strict(),
  z.object({ ...messageBase, role: z.literal("system"), content: z.string() }).strict(),
  z.object({ ...messageBase, role: z.literal("assistant"), content: z.string().optional(), toolCalls: z.array(toolCallSchema).optional() }).strict(),
  z.object({ ...messageBase, role: z.literal("user"), content: z.string().or(z.array(contentPartSchema)) }).strict(),
  z.object({ role: z.literal("tool"), id: z.string(), content: z.string().or(z.array(contentPartSchema)), toolCallId: z.string(), error: z.string().optional(), encryptedValue: z.string().optional(), metadata: metadataField, subagentRunId: z.string().optional() }).strict(),
  z.object({ role: z.literal("activity"), id: z.string(), activityType: z.string(), content: z.record(z.string(), z.unknown()), metadata: metadataField, subagentRunId: z.string().optional() }).strict(),
  z.object({ role: z.literal("reasoning"), id: z.string(), content: z.string(), encryptedValue: z.string().optional(), metadata: metadataField, subagentRunId: z.string().optional() }).strict(),
]);

export const toolSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    parameters: anyJsonNotNull.optional(),
    metadata: metadataField,
  })
  .strict();

export const contextSchema = z.object({ description: z.string(), value: z.string() }).strict();

export const resumeEntrySchema = z
  .object({
    interruptId: z.string(),
    status: z.enum(["resolved", "cancelled"]),
    payload: anyJsonNotNull.optional(),
    metadata: metadataField,
  })
  .strict();

export const aguiRunAgentInputSchema = z
  .object({
    threadId: z.string(),
    runId: z.string(),
    protocolVersion: z.string().optional(),
    parentRunId: z.string().optional(),
    state: anyJsonNotNull.optional(),
    messages: z.array(aguiMessageSchema),
    tools: z.array(toolSchema).optional(),
    context: z.array(contextSchema).optional(),
    forwardedProps: anyJsonNotNull.optional(),
    resume: z.array(resumeEntrySchema).optional(),
  })
  .strict();

export const tokenUsageSchema = z
  .object({
    provider: z.string().optional(),
    model: z.string().optional(),
    inputTokens: jsonSafeInt.min(0).optional(),
    outputTokens: jsonSafeInt.min(0).optional(),
    totalTokens: jsonSafeInt.min(0).optional(),
    reasoningTokens: jsonSafeInt.min(0).optional(),
    cachedInputTokens: jsonSafeInt.min(0).optional(),
    cacheWriteInputTokens: jsonSafeInt.min(0).optional(),
  })
  .strict();

export const aguiInterruptSchema = z
  .object({
    id: z.string(),
    reason: z.string(),
    message: z.string().optional(),
    toolCallId: z.string().optional(),
    responseSchema: z.record(z.string(), z.unknown()).optional(),
    expiresAt: z.string().optional(),
    metadata: metadataField,
    subagentRunId: z.string().optional(),
  })
  .strict();
export type AguiInterrupt = z.infer<typeof aguiInterruptSchema>;

export const runFinishedOutcomeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("success"), pendingToolCallIds: z.array(z.string()).optional() }).strict(),
  z.object({ type: z.literal("interrupt"), interrupts: z.array(aguiInterruptSchema).min(1) }).strict(),
  z.object({ type: z.literal("cancelled") }).strict(),
]);

export const subagentFinishedOutcomeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("success") }).strict(),
  z.object({ type: z.literal("suspended"), interruptIds: z.array(z.string()).optional() }).strict(),
]);
