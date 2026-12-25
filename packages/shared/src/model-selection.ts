import { z } from "zod";

/** The full choice of the user to perform the following model; not to express the already created Active Model. */
export const modelSelectionSchema = z
  .object({
    providerId: z.string().trim().min(1),
    modelId: z.string().trim().min(1),
    options: z
      .object({
        reasoningLevel: z.string().trim().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ModelSelection = z.infer<typeof modelSelectionSchema>;

/** Background roles that may run on a model other than the session's chat model. */
export const MODEL_ROLES = [
  "subagent",
  "compaction",
  "title",
  "workflowActor",
  "approvalReviewer",
  "sourceControlWriter",
] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

/** Optional per-role default models; an absent role keeps the session model behavior. */
export const modelRoleDefaultsSchema = z
  .object({
    subagent: modelSelectionSchema.optional(),
    compaction: modelSelectionSchema.optional(),
    title: modelSelectionSchema.optional(),
    workflowActor: modelSelectionSchema.optional(),
    approvalReviewer: modelSelectionSchema.optional(),
    sourceControlWriter: modelSelectionSchema.optional(),
  })
  .strict();
export type ModelRoleDefaults = z.infer<typeof modelRoleDefaultsSchema>;

/** The page can show incomplete options, the execution entrance must be checked simultaneously selectionIssue. */
export interface EffectiveModelSelectionResult {
  readonly effectiveSelection: ModelSelection | null;
  readonly selectionIssue?:
    | "selection-missing"
    | "account-connection-unavailable"
    | "provider-not-found"
    | "model-not-found"
    | "reasoning-level-missing"
    | "reasoning-level-not-supported";
}

export const ORVLET_MODEL_REASONING_SEPARATOR = "$";

/** UI Picker/legacy CLI The value of display; not reversible ModelSelection The form of sequence. */
export function formatModelPickerValue(selection: ModelSelection | undefined): string {
  // Only in the display of the boundary is not linked to display as empty; actual execution is still completed ModelSelection.
  if (!selection) return "";
  const base = `${selection.providerId}/${selection.modelId}`;
  const reasoningLevel = selection.options?.reasoningLevel;
  return reasoningLevel ? `${base}${ORVLET_MODEL_REASONING_SEPARATOR}${reasoningLevel}` : base;
}

/** Only analyzed Picker/legacy The string boundaries; the field status and protocol must be kept directly ModelSelection. */
export function parseModelPickerValue(value: string): ModelSelection {
  const normalized = value.trim();
  const providerSeparatorIndex = normalized.indexOf("/");
  if (providerSeparatorIndex <= 0) {
    throw new Error(`Model choice is missing Provider: ${normalized}`);
  }
  const providerId = normalized.slice(0, providerSeparatorIndex);
  const rawModelId = normalized.slice(providerSeparatorIndex + 1);
  const reasoningSeparatorIndex = rawModelId.indexOf(ORVLET_MODEL_REASONING_SEPARATOR);
  if (reasoningSeparatorIndex <= 0 || reasoningSeparatorIndex >= rawModelId.length - 1) {
    return modelSelectionSchema.parse({ providerId, modelId: rawModelId });
  }
  return modelSelectionSchema.parse({
    providerId,
    modelId: rawModelId.slice(0, reasoningSeparatorIndex),
    options: { reasoningLevel: rawModelId.slice(reasoningSeparatorIndex + 1) },
  });
}
