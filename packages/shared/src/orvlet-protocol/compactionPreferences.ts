import { z } from "zod";
import {
  attachmentTokenBudgetSchema,
  contextHandoffMaxCharsSchema,
  autoCompactStrategySchema,
  autoCompactThresholdPercentSchema,
} from "../auto-compact-preferences.js";
import { idleCacheCompactionPreferenceSchema } from "../prompt-cache-idle.js";
import { orvletWorkspaceRefSchema } from "../orvlet-protocol-legacy-types.js";

// specs/model-context-compaction.md: the threshold and the strategy are sent together or alone; at
// least one is present. An older CLI that only knows the threshold rejects `strategy` as unknown.
export const orvletWorkspaceUpdateCompactionPreferencesParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    preferences: z
      .object({
        thresholdPercent: autoCompactThresholdPercentSchema.optional(),
        strategy: autoCompactStrategySchema.optional(),
        /** `null` turns the attached-file budget off. */
        attachmentTokenBudget: attachmentTokenBudgetSchema.nullable().optional(),
        /** Characters of history handed to a newly selected AI; `null` restores the default. */
        contextHandoffMaxChars: contextHandoffMaxCharsSchema.nullable().optional(),
        /** Idle compaction before the prompt cache expires (specs/prompt-cache-idle.md). */
        idleCacheCompaction: idleCacheCompactionPreferenceSchema.optional(),
      })
      .strict()
      .refine(
        (value) =>
          value.thresholdPercent !== undefined ||
          value.strategy !== undefined ||
          value.attachmentTokenBudget !== undefined ||
          value.contextHandoffMaxChars !== undefined ||
          value.idleCacheCompaction !== undefined,
        { message: "Send thresholdPercent, strategy, attachmentTokenBudget, idleCacheCompaction or a combination." },
      ),
  })
  .strict();

export const orvletWorkspaceUpdateCompactionPreferencesResultSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    thresholdPercent: autoCompactThresholdPercentSchema.optional(),
    strategy: autoCompactStrategySchema.optional(),
    attachmentTokenBudget: attachmentTokenBudgetSchema.nullable().optional(),
    contextHandoffMaxChars: contextHandoffMaxCharsSchema.nullable().optional(),
    idleCacheCompaction: idleCacheCompactionPreferenceSchema.optional(),
    updatedSessionCount: z.number().int().nonnegative(),
  })
  .strict();
