import { z } from "zod";
import {
  orvletEngineMtpTuneReceiptSchema, orvletEngineMtpTuningBindingSchema, orvletEnginePresetSchema,
  type OrvletEngineMtpTuningBinding, type OrvletEnginePreset,
} from "./orvlet-engine-runtime.js";

/** The MTP depth field is defined by specs/orvlet-engine-mtp-speculation.md. */
export type MtpTunablePreset = OrvletEnginePreset & { mtpDepth?: number };

export interface MtpDepthPresetUpdate {
  readonly presets: MtpTunablePreset[];
  readonly changed: boolean;
}

/**
 * Returns a copy with only the tuned model's exact alias/default preset changed. A plain-decoding
 * winner removes a previous MTP depth; it never creates an empty preset or touches another model.
 * A measured `tuning` binding (row 505) is written together with the depth, so the Engine can ignore
 * the choice on another Mac or after the model's files changed.
 */
export function saveMtpDepthWinner(
  presets: readonly MtpTunablePreset[],
  model: string,
  alias: string | undefined,
  bestDepth: number | null | undefined,
  tuning?: OrvletEngineMtpTuningBinding,
): MtpDepthPresetUpdate {
  if (!model.trim()) throw new Error("The tuned model id is empty.");
  if (bestDepth != null && (!Number.isInteger(bestDepth) || bestDepth < 1 || bestDepth > 3)) {
    throw new Error("The tuned MTP depth is outside the supported range.");
  }
  if (tuning && tuning.depth !== (bestDepth ?? null)) throw new Error("The tuning binding names a different depth.");

  const matching = presets.flatMap((preset, index) =>
    preset.model === model && preset.alias === alias ? [index] : [],
  );
  if (matching.length > 1) throw new Error("The model has more than one matching Orvlet Engine preset.");
  const index = matching[0];
  if (index === undefined) {
    if (bestDepth == null) return { presets: [...presets], changed: false };
    return {
      presets: [...presets, { model, ...(alias ? { alias } : {}), mtpDepth: bestDepth, ...(tuning ? { mtpTuning: tuning } : {}) }],
      changed: true,
    };
  }

  const current = presets[index]!;
  const sameDepth = current.mtpDepth === bestDepth || (bestDepth == null && current.mtpDepth === undefined);
  const { mtpDepth: _previousDepth, mtpTuning: previousTuning, ...preserved } = current;
  // A new binding replaces the old one. Without one, a changed depth drops the old binding (it names
  // another depth); an unchanged depth keeps it.
  const nextTuning = tuning ?? (sameDepth ? previousTuning : undefined);
  if (sameDepth && JSON.stringify(previousTuning ?? null) === JSON.stringify(nextTuning ?? null))
    return { presets: [...presets], changed: false };
  const updated: MtpTunablePreset = {
    ...preserved,
    ...(bestDepth == null ? {} : { mtpDepth: bestDepth }),
    ...(nextTuning ? { mtpTuning: nextTuning } : {}),
  };
  return { presets: presets.map((preset, at) => (at === index ? updated : preset)), changed: true };
}


/** Canonical target-only snapshot; unrelated presets never enter the comparison. */
export function captureMtpTargetPreset(
  presets: readonly OrvletEnginePreset[], model: string, alias?: string,
): OrvletEnginePreset | null {
  const matches = presets.filter((preset) => preset.model === model && preset.alias === alias);
  if (matches.length > 1) throw new Error("The model has more than one matching Orvlet Engine preset.");
  return matches[0] ?? null;
}

export const orvletEngineMtpPresetWinnerRequestSchema = z.object({
  operationId: z.string().uuid(),
  model: z.string().min(1).max(2048),
  alias: orvletEnginePresetSchema.shape.alias,
  bestDepth: z.number().int().min(1).max(3).nullable(),
  expectedPreset: orvletEnginePresetSchema.nullable(),
  /** The measured device and model content identity (row 505); written with the depth. */
  tuning: orvletEngineMtpTuningBindingSchema.optional(),
  /**
   * The Engine's measured receipt (row 1115). The schema recomputes its winner and conditions summary
   * from the samples; the settings owner refuses a receipt whose recommendation was withheld.
   */
  receipt: orvletEngineMtpTuneReceiptSchema,
}).strict().superRefine((value, ctx) => {
  if (value.tuning && value.tuning.depth !== value.bestDepth)
    ctx.addIssue({ code: "custom", path: ["tuning"], message: "The tuning binding names a different depth." });
  const { receipt } = value;
  if (receipt.model !== value.model || (receipt.alias || undefined) !== (value.alias || undefined))
    ctx.addIssue({ code: "custom", path: ["receipt"], message: "The MTP receipt measured another model or alias." });
  if (receipt.bestDepth !== value.bestDepth)
    ctx.addIssue({ code: "custom", path: ["bestDepth"], message: "The depth is not the receipt's measured winner." });
  if (value.tuning && (value.tuning.device !== receipt.device || value.tuning.modelIdentity !== receipt.modelIdentity ||
      value.tuning.measuredAt !== receipt.createdAt))
    ctx.addIssue({ code: "custom", path: ["tuning"], message: "The tuning binding does not match the MTP receipt." });
});
export type OrvletEngineMtpPresetWinnerRequest = z.infer<typeof orvletEngineMtpPresetWinnerRequestSchema>;
export const orvletEngineMtpPresetWinnerResultSchema = z.object({
  outcome: z.enum(["applied", "unchanged", "conflict", "managed", "cancelled", "withheld"]),
}).strict();
export type OrvletEngineMtpPresetWinnerResult = z.infer<typeof orvletEngineMtpPresetWinnerResultSchema>;
