import { z } from "zod";
export const PREFERENCE_CURATION_MAX_BYTES = 1024 * 1024;
export const PREFERENCE_CURATION_MAX_PAIRS = 128;
const text = z.string().max(32768).refine((value) => value.trim().length > 0, "Text must not be empty.");
export const preferencePairSchema = z.strictObject({ prompt: text, chosen: text, rejected: text }).refine(
  (pair) => pair.chosen.normalize("NFC").trim() !== pair.rejected.normalize("NFC").trim(),
  "Chosen and rejected answers must differ.",
);
export const preferenceRightsSchema = z.strictObject({
  authority: z.enum(["owned", "licensed"]),
  reference: z.string().trim().min(1).max(2048),
  reviewer: z.string().trim().min(1).max(256),
  license: z.string().trim().max(2048).optional(),
}).refine((rights) => rights.authority !== "licensed" || Boolean(rights.license?.trim()), "Licensed sources require an explicit license.");
export const preferenceDraftSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  rights: preferenceRightsSchema,
  pairs: z.array(preferencePairSchema).min(1).max(PREFERENCE_CURATION_MAX_PAIRS),
  reviewed: z.literal(true),
}).refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= PREFERENCE_CURATION_MAX_BYTES, "Curation exceeds 1 MiB.");
export const preferenceDigestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const preferenceSnapshotSchema = z.strictObject({
  version: z.literal(1), id: z.string().uuid(), createdAt: z.number().int().positive(),
  draft: preferenceDraftSchema, sourceSHA256: preferenceDigestSchema, manifestSHA256: preferenceDigestSchema,
});
export type PreferenceDraft = z.infer<typeof preferenceDraftSchema>;
export type PreferencePair = z.infer<typeof preferencePairSchema>;
export type PreferenceSnapshot = z.infer<typeof preferenceSnapshotSchema>;
export interface PreferenceSummary { id: string; name: string; createdAt: number; pairs: number; sourceSHA256: string }
/** Metadata is retained in the source; the existing preference mapping consumes only the three text fields. */
export function preferenceSourceJSONL(draft: PreferenceDraft): string {
  return draft.pairs.map((pair) => JSON.stringify({ ...pair, _orvlet_curation: { rights: draft.rights, reviewed: true } })).join("\n") + "\n";
}

const importedPreferenceRowSchema = z.strictObject({
  prompt: text, chosen: text, rejected: text,
  _orvlet_curation: z.strictObject({ rights: preferenceRightsSchema, reviewed: z.literal(true) }).optional(),
});
/** Import text only. Retained export metadata never supplies the user's rights or review acknowledgement. */
export function importPreferenceJSONL(input: string): PreferencePair[] {
  if (new TextEncoder().encode(input).length > PREFERENCE_CURATION_MAX_BYTES) throw new Error("Preference import exceeds 1 MiB.");
  const lines = input.trim().split(/\r?\n/u);
  if (!input.trim() || lines.length > PREFERENCE_CURATION_MAX_PAIRS) throw new Error("Import between 1 and 128 JSONL pairs.");
  return lines.map((line, index) => {
    try {
      const value = importedPreferenceRowSchema.parse(JSON.parse(line));
      return preferencePairSchema.parse({ prompt: value.prompt, chosen: value.chosen, rejected: value.rejected });
    } catch { throw new Error(`Import row ${index + 1} must contain distinct, nonempty prompt/chosen/rejected text and only supported fields.`); }
  });
}
