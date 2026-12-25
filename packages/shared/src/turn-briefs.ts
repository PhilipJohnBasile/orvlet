import { z } from "zod";

export const TURN_BRIEF_QUERY_SOURCE = "turn_brief";
export const TURN_BRIEF_ENTRY = "runtime/turn_brief";
export const TURN_BRIEF_PREFERENCES_ENTRY = "runtime/turn_brief_preferences";
export const TURN_BRIEF_INPUT_LIMIT = 12_000;
export const TURN_BRIEF_TEXT_LIMIT = 240;
export const TURN_BRIEF_TIMEOUT_MS = 30_000;

const id = z.string().min(1).max(300);
const count = z.number().finite().nonnegative();
export const turnBriefUsageSchema = z.object({
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  totalTokens: count.optional(),
  costUsd: count.optional(),
}).strict();

export const turnBriefSchema = z.object({
  version: z.literal(1),
  attemptId: id,
  startMessageId: id,
  endMessageId: id,
  turnId: id,
  branchGeneration: z.number().int().nonnegative(),
  status: z.enum(["pending", "ready", "failed", "cancelled", "interrupted"]),
  providerId: id,
  modelId: id,
  modelSource: z.enum(["recorded", "task"]),
  startedAt: count,
  updatedAt: count,
  text: z.string().trim().min(1).max(TURN_BRIEF_TEXT_LIMIT).regex(/^[^\r\n]+$/u).optional(),
  inputTruncated: z.boolean(),
  usage: turnBriefUsageSchema.optional(),
  error: z.string().min(1).max(300).optional(),
}).strict().superRefine((value, context) => {
  if (value.status === "ready" && !value.text) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "A ready turn brief needs text." });
  }
});
export type TurnBrief = z.infer<typeof turnBriefSchema>;
export type TurnBriefUsage = z.infer<typeof turnBriefUsageSchema>;
export const turnBriefPreferencesSchema = z.object({ enabled: z.boolean() }).strict();
export type TurnBriefPreferences = z.infer<typeof turnBriefPreferencesSchema>;
export const turnBriefChangedSchema = z.object({
  preferences: turnBriefPreferencesSchema.optional(),
  brief: turnBriefSchema.optional(),
}).strict();
export type TurnBriefChanged = z.infer<typeof turnBriefChangedSchema>;
