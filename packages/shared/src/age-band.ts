// Optional self-declared age band (specs/age-band-row1530.md). Pure: the file format, the
// declare/correct/delete transitions, the one view model every surface renders, and the named
// age-sensitive gate. Reading and writing the file is `age-band-node.ts`. No network, no
// document capture, no biometric or behavioral estimation anywhere in this module.
import { z } from "zod";

export const AGE_BAND_FILE_NAME = "age-band.json";
export const AGE_BAND_VERSION = 1;
/** Shown verbatim wherever the band appears; a surface must never drop it. */
export const AGE_BAND_STATUS_COPY = "self-declared, not verified";
export const AGE_BAND_UNCERTAINTY_COPY =
  "An age band is a coarse estimate that only you set. Orvlet does not check it, infer it, or send it anywhere.";

export const AGE_BANDS = ["under-13", "13-15", "16-17", "18-or-over"] as const;
export type AgeBand = (typeof AGE_BANDS)[number];

export const AGE_BAND_LABELS: Readonly<Record<AgeBand, string>> = {
  "under-13": "Under 13",
  "13-15": "13 to 15",
  "16-17": "16 or 17",
  "18-or-over": "18 or over",
};

const AGE_BAND_RANK: Readonly<Record<AgeBand, number>> = {
  "under-13": 0,
  "13-15": 1,
  "16-17": 2,
  "18-or-over": 3,
};

export const ageBandDeclarationSchema = z
  .object({
    band: z.enum(AGE_BANDS),
    declaredAt: z.string().datetime({ offset: true }),
    /** Fixed: the only way a band can exist is the user declaring it. */
    source: z.literal("self-declared"),
  })
  .strict();
export type AgeBandDeclaration = z.infer<typeof ageBandDeclarationSchema>;

export const ageBandFileSchema = z
  .object({
    version: z.literal(AGE_BAND_VERSION),
    declaration: ageBandDeclarationSchema.optional(),
  })
  .strict();
export type AgeBandFile = z.infer<typeof ageBandFileSchema>;

/** Off by default: no declaration, the named `unset` state. */
export const EMPTY_AGE_BAND_FILE: AgeBandFile = { version: AGE_BAND_VERSION };

export function parseAgeBandText(text: string): { ok: true; file: AgeBandFile } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The age band file is not valid JSON." };
  }
  const parsed = ageBandFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: `The age band file is invalid at ${issue?.path.join(".") || "the top level"}: ${issue?.message ?? "not accepted"}.`,
    };
  }
  return { ok: true, file: parsed.data };
}

export function serializeAgeBand(file: AgeBandFile): string {
  return `${JSON.stringify(ageBandFileSchema.parse(file), null, 2)}\n`;
}

/** Declare or correct the band. Correction is the same act: the new declaration replaces the old. */
export function declareAgeBand(_file: AgeBandFile, band: AgeBand, declaredAt: string): AgeBandFile {
  return ageBandFileSchema.parse({
    version: AGE_BAND_VERSION,
    declaration: { band, declaredAt, source: "self-declared" },
  });
}

/** Remove the declaration and with it every derived gating effect. */
export function deleteAgeBand(_file: AgeBandFile): AgeBandFile {
  return { version: AGE_BAND_VERSION };
}

export interface AgeBandView {
  state: "unset" | "declared";
  /** "Not set" when unset; the band label when declared. */
  bandLabel: string;
  band?: AgeBand;
  declaredAt?: string;
  statusCopy: string;
  uncertaintyCopy: string;
  canCorrect: boolean;
  canDelete: boolean;
  options: readonly { band: AgeBand; label: string }[];
}

/** The one view model every surface renders; it always carries the status and uncertainty copy. */
export function ageBandView(file: AgeBandFile): AgeBandView {
  const options = AGE_BANDS.map((band) => ({ band, label: AGE_BAND_LABELS[band] }));
  const declaration = file.declaration;
  if (!declaration) {
    return {
      state: "unset",
      bandLabel: "Not set",
      statusCopy: AGE_BAND_STATUS_COPY,
      uncertaintyCopy: AGE_BAND_UNCERTAINTY_COPY,
      canCorrect: true,
      canDelete: false,
      options,
    };
  }
  return {
    state: "declared",
    bandLabel: AGE_BAND_LABELS[declaration.band],
    band: declaration.band,
    declaredAt: declaration.declaredAt,
    statusCopy: AGE_BAND_STATUS_COPY,
    uncertaintyCopy: AGE_BAND_UNCERTAINTY_COPY,
    canCorrect: true,
    canDelete: true,
    options,
  };
}

export type AgeGateDecision = "allowed" | "blocked" | "unset";

export interface AgeGateResult {
  decision: AgeGateDecision;
  minimumBand: AgeBand;
  declaredBand?: AgeBand;
  /** Human-readable reason; always carries the status copy. */
  reason: string;
}

/**
 * The named age-sensitive gate consumer. With no declaration the decision is `unset` — a state of
 * its own, never an inferred band. Callers decide what `unset` means for their feature.
 */
export function evaluateAgeSensitiveGate(file: AgeBandFile, minimumBand: AgeBand): AgeGateResult {
  const declaration = file.declaration;
  if (!declaration) {
    return {
      decision: "unset",
      minimumBand,
      reason: `No age band is set (${AGE_BAND_STATUS_COPY}); this feature needs ${AGE_BAND_LABELS[minimumBand]} or over.`,
    };
  }
  const allowed = AGE_BAND_RANK[declaration.band] >= AGE_BAND_RANK[minimumBand];
  return {
    decision: allowed ? "allowed" : "blocked",
    minimumBand,
    declaredBand: declaration.band,
    reason: allowed
      ? `Age band ${AGE_BAND_LABELS[declaration.band]} (${AGE_BAND_STATUS_COPY}) meets ${AGE_BAND_LABELS[minimumBand]} or over.`
      : `Age band ${AGE_BAND_LABELS[declaration.band]} (${AGE_BAND_STATUS_COPY}) is below ${AGE_BAND_LABELS[minimumBand]} or over.`,
  };
}
