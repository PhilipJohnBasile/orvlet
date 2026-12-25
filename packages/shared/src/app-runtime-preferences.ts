import { z } from "zod";
import {
  attachmentTokenBudgetSchema,
  contextHandoffMaxCharsSchema,
  autoCompactStrategySchema,
  autoCompactThresholdPercentSchema,
} from "./auto-compact-preferences.js";
import { idleCacheCompactionPreferenceSchema } from "./prompt-cache-idle.js";

export const APP_RUNTIME_PREFERENCES_CHANGED_BROADCAST_CHANNEL = "settings:app-runtime-preferences";
export const ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV = "ORVLET_E2E_ASK_USER_QUESTION_CLOCK_SCALE";

export const appRuntimePreferencesChangedBroadcastPayloadSchema = z
  .object({
    askUserQuestionAutoResolutionEnabled: z.boolean(),
    modelIoFullRetentionEnabled: z.boolean().default(false),
    autoCompactThresholdPercent: autoCompactThresholdPercentSchema.optional(),
    autoCompactStrategy: autoCompactStrategySchema.optional(),
    attachmentTokenBudget: attachmentTokenBudgetSchema.nullable().optional(),
    contextHandoffMaxChars: contextHandoffMaxCharsSchema.nullable().optional(),
    idleCacheCompaction: idleCacheCompactionPreferenceSchema.optional(),
  })
  .strict();

export type AppRuntimePreferencesChangedBroadcastPayload = z.infer<
  typeof appRuntimePreferencesChangedBroadcastPayloadSchema
>;

/**
 * The effective "Continue without my answer after 5 minutes" value: on unless the user explicitly
 * turned it off (owner decision 2026-10-20, row 1622; specs/non-blocking-questions.md).
 */
export function resolveAskUserQuestionAutoResolutionEnabled(value: boolean | null | undefined): boolean {
  return value !== false;
}

/**
 * What the model receives when an AskUserQuestion resolves with no answers (it continued on its own
 * judgment). The persisted tool part keeps only this text, so the transcript recognises it to mark
 * the step "No answer; continued automatically" after reload (specs/non-blocking-questions.md).
 */
export const ASK_USER_QUESTION_NO_ANSWER_MODEL_CONTENT =
  "The user did not provide answers to these questions. Continue using your best judgment; do not treat this as a rejection or invent a user preference.";
