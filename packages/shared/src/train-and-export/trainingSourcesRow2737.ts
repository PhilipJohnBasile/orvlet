/**
 * Training-data source ledger on a finished adapter (row 2737, specs/training-source-ledger.md): every source the
 * adapter was trained on is recorded with its licence, a lane (ship, research-only, held) and where it came from.
 * An adapter with any source outside the ship lane, or with no sources recorded, is research-only, and exporting it
 * as a shippable bundle is refused until the sources are replaced (or the export is explicitly marked research-only).
 */
import { z } from "zod";
import { checkExportAsShippable, labelModel, validateSource, type TrainingSource } from "../training-source-ledger.js";

export const TRAINING_SOURCES_MAX = 200;

export const trainingSourceSchema = z
  .object({
    id: z.string().trim().min(1).max(120),
    license: z.string().trim().min(1).max(200),
    lane: z.enum(["ship", "research-only", "held"]),
    provenance: z.string().trim().min(1).max(1_000),
  })
  .strict();

/** Train-channel request: replace the source ledger of one finished adapter. */
export const trainingSourceRequestSchemas = [
  z
    .object({
      op: z.literal("setAdapterSources"),
      adapterId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
      sources: z.array(trainingSourceSchema).max(TRAINING_SOURCES_MAX),
    })
    .strict()
    .superRefine((request, context) => {
      const seen = new Set<string>();
      request.sources.forEach((source, index) => {
        if (seen.has(source.id)) context.addIssue({ code: "custom", path: ["sources", index, "id"], message: `Source ${source.id} is listed twice.` });
        seen.add(source.id);
        const problem = validateSource(source);
        if (problem) context.addIssue({ code: "custom", path: ["sources", index], message: problem });
      });
    }),
] as const;

export interface AdapterSourceLabel {
  readonly label: "shippable" | "research-only";
  /** Why the adapter is research-only: the sources outside the ship lane, or that none are recorded. */
  readonly reason: string;
  readonly blockers: readonly string[];
}

/** The label an adapter carries, from the sources recorded on it (none recorded = research-only). */
export function adapterSourceLabel(sources: readonly TrainingSource[] | undefined): AdapterSourceLabel {
  if (!sources || sources.length === 0) {
    return { label: "research-only", reason: "No training sources are recorded for this adapter.", blockers: [] };
  }
  const labelled = labelModel(sources);
  const gate = checkExportAsShippable(sources);
  return { label: labelled.label, reason: gate.reason, blockers: labelled.blockers };
}

/** Whether a bundle may be exported as a shippable artifact. */
export function exportAsShippableCheck(sources: readonly TrainingSource[] | undefined): { allowed: boolean; reason: string } {
  const label = adapterSourceLabel(sources);
  if (label.label === "shippable") return { allowed: true, reason: "Every training source is in the ship lane." };
  return {
    allowed: false,
    reason:
      !sources || sources.length === 0
        ? "Export as a shippable artifact refused: no training sources are recorded for this adapter. Record them first."
        : label.reason,
  };
}
