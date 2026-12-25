import { z } from "zod";

/**
 * Standard benchmark harness (row 2818, specs/model-studio-benchmark-row2818.md). Pure: request schemas and the
 * saved result. The worker scores HellaSwag, MMLU and GSM8K rows in their published schemas for the model and for
 * its parent, offline and greedy; the result is saved beside the model card and shown against the parent.
 */
export const BENCHMARK_IDS = ["hellaswag", "mmlu", "gsm8k"] as const;
export const benchmarkIdSchema = z.enum(BENCHMARK_IDS);
export type BenchmarkId = z.infer<typeof benchmarkIdSchema>;
export const BENCHMARK_LABEL: Record<BenchmarkId, string> = { hellaswag: "HellaSwag (continuation likelihood)", mmlu: "MMLU (multiple choice)", gsm8k: "GSM8K (exact final number)" };
export const BENCHMARK_MAX_ROWS = 200;

export const benchmarkRequestSchemas = [
  z.strictObject({
    op: z.literal("runBenchmark"),
    adapterId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
    benchmark: benchmarkIdSchema,
    /** A JSONL file of rows in the benchmark's published schema. */
    rowsPath: z.string().min(1).max(4096).startsWith("/"),
    limit: z.number().int().min(1).max(BENCHMARK_MAX_ROWS).default(40),
  }),
  /** Downloads the first rows of a benchmark's published split from its Hub dataset page (only when the user asks). */
  z.strictObject({ op: z.literal("fetchBenchmarkSample"), benchmark: benchmarkIdSchema, rows: z.number().int().min(1).max(100).default(40) }),
  z.strictObject({ op: z.literal("listBenchmarks"), adapterId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u) }),
] as const;

/** Where each benchmark's rows come from: the Hub dataset, its configuration and split. */
export const BENCHMARK_SOURCES: Record<BenchmarkId, { dataset: string; config: string; split: string }> = {
  hellaswag: { dataset: "Rowan/hellaswag", config: "default", split: "validation" },
  mmlu: { dataset: "cais/mmlu", config: "abstract_algebra", split: "test" },
  gsm8k: { dataset: "openai/gsm8k", config: "main", split: "test" },
};

export const benchmarkResultRowSchema = z.object({ label: z.string().max(200), correct: z.number().int(), total: z.number().int(), accuracy: z.number(), seconds: z.number() });
export const benchmarkRecordSchema = z.object({
  id: z.string().uuid(),
  at: z.number(),
  benchmark: benchmarkIdSchema,
  rowsSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  rows: z.number().int(),
  parent: benchmarkResultRowSchema,
  model: benchmarkResultRowSchema,
  /** model accuracy minus parent accuracy, in points. */
  deltaPoints: z.number(),
  /** Binomial standard error of the difference in points; a delta inside about twice this is noise. */
  noisePoints: z.number(),
});
export type BenchmarkRecord = z.infer<typeof benchmarkRecordSchema>;
export const benchmarkFileSchema = z.object({ version: z.literal(1), records: z.array(benchmarkRecordSchema).max(200) });

/** Difference of two accuracies on the same rows, with a rough standard error (independent binomials, an upper estimate). */
export function compareBenchmark(parent: { correct: number; total: number }, model: { correct: number; total: number }): { deltaPoints: number; noisePoints: number } {
  const p = parent.correct / Math.max(1, parent.total);
  const m = model.correct / Math.max(1, model.total);
  const se = Math.sqrt((p * (1 - p)) / Math.max(1, parent.total) + (m * (1 - m)) / Math.max(1, model.total));
  return { deltaPoints: Math.round((m - p) * 1000) / 10, noisePoints: Math.round(se * 1000) / 10 };
}

export function describeBenchmark(record: BenchmarkRecord): string {
  const verdict = Math.abs(record.deltaPoints) <= 2 * record.noisePoints ? "within noise" : record.deltaPoints > 0 ? "better" : "worse";
  return `${BENCHMARK_LABEL[record.benchmark]}: model ${(record.model.accuracy * 100).toFixed(1)}% vs parent ${(record.parent.accuracy * 100).toFixed(1)}% on ${record.rows} rows (${record.deltaPoints >= 0 ? "+" : ""}${record.deltaPoints.toFixed(1)} points, ±${record.noisePoints.toFixed(1)}; ${verdict})`;
}
