/**
 * The reconcile file and bounds (specs/qualitative-research-coding.md, "Reconciliation"):
 * datasets, dedupe rules and joins, runtime-validated.
 */
import { z } from "zod";

const idSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/u, "Use letters, digits, space, '.', '_' or '-'.");

export const RESEARCH_RECONCILE_REVIEW_FORMAT = "orvlet.research-reconcile";
/** Per-file and per-dataset bounds of the review (bytes are checked by the CLI before reading). */
export const RESEARCH_RECONCILE_MAX_BYTES = 16 * 1024 * 1024;
export const RESEARCH_RECONCILE_MAX_ROWS = 50_000;
/** Pairwise near-duplicate comparisons are budgeted; the review records when the budget is hit. */
export const RESEARCH_RECONCILE_PAIR_BUDGET = 5_000_000;

export const reconcileFormatSchema = z.enum(["csv", "tsv", "json", "jsonl"]);
export type ReconcileFormat = z.infer<typeof reconcileFormatSchema>;

export const normalizeRuleSchema = z.enum([
  "trim",
  "lowercase",
  "collapseWhitespace",
  "digitsOnly",
  "stripPunctuation",
]);
export type NormalizeRule = z.infer<typeof normalizeRuleSchema>;

export const researchReconcileSchema = z
  .object({
    name: idSchema,
    datasets: z
      .array(z.object({ id: idSchema, file: z.string().min(1).max(500) }).strict())
      .min(1)
      .max(8),
    dedupe: z
      .array(
        z
          .object({
            dataset: idSchema,
            keys: z.array(z.string().min(1).max(200)).min(1).max(8),
            normalize: z.array(normalizeRuleSchema).max(5).optional(),
            near: z
              .object({ column: z.string().min(1).max(200), minSimilarity: z.number().min(0.5).max(1) })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(8)
      .default([]),
    joins: z
      .array(
        z
          .object({
            id: idSchema,
            left: z.object({ dataset: idSchema, column: z.string().min(1).max(200) }).strict(),
            right: z.object({ dataset: idSchema, column: z.string().min(1).max(200) }).strict(),
            normalize: z.array(normalizeRuleSchema).max(5).optional(),
          })
          .strict(),
      )
      .max(8)
      .default([]),
  })
  .strict()
  .refine((input) => new Set(input.datasets.map((entry) => entry.id)).size === input.datasets.length, {
    message: "Dataset ids must be unique.",
  })
  .refine((input) => new Set(input.joins.map((entry) => entry.id)).size === input.joins.length, {
    message: "Join ids must be unique.",
  });
export type ResearchReconcile = z.infer<typeof researchReconcileSchema>;
