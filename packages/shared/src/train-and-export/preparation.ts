/** Dataset preparation contract; Main owns receipts/files, this module has no I/O. */
import { z } from "zod";

export const DATASET_SOURCE_LIMIT = 16;
export const DATASET_ROW_BYTES = 1024 * 1024;
export const DATASET_COLUMN_LIMIT = 256;
export const DATASET_ISSUE_LIMIT = 1000;
const column = z.string().min(1).max(256);
export const datasetMappingSchema = z.discriminatedUnion("format", [
  z.object({ format: z.literal("text"), text: column }),
  z.object({ format: z.literal("chat"), messages: column, tools: column.optional(), context: column.optional() }),
  z.object({ format: z.literal("completions"), prompt: column, completion: column, context: column.optional() }),
  z.object({ format: z.literal("preference"), prompt: column, chosen: column, rejected: column, context: column.optional() }),
]);
export type DatasetMapping = z.infer<typeof datasetMappingSchema>;
export const datasetSplitSchema = z.enum(["train", "valid", "test"]);
export type PreparedSplit = z.infer<typeof datasetSplitSchema>;
export const datasetAssemblyPlanSchema = z.object({
  sources: z.array(z.object({ path: z.string().startsWith("/").max(4096), mapping: datasetMappingSchema, split: datasetSplitSchema })).min(1).max(DATASET_SOURCE_LIMIT),
  mode: z.enum(["automatic", "assigned"]),
  seed: z.number().int().min(0).max(0xffffffff),
  validPercent: z.number().int().min(1).max(40),
  testPercent: z.number().int().min(1).max(40),
  createMissingHoldouts: z.boolean(),
  /** Row 2799: flag exact (and, with `near`, near-duplicate) rows; they are listed as issues and only removed by an explicit exclusion. */
  duplicateCheck: z.object({ near: z.number().min(0.5).max(1).optional() }).optional(),
  /** Row 2799: benchmark or held-out files whose text must not appear in the training rows (mapped like sources). */
  contaminationSources: z.array(z.object({ path: z.string().startsWith("/").max(4096), mapping: datasetMappingSchema })).max(8).optional(),
  excludedRows: z.array(z.string().regex(/^\d+:\d+$/u)).max(100_000),
});
export type DatasetAssemblyPlan = z.infer<typeof datasetAssemblyPlanSchema>;
export interface DecodedDatasetRow { row: number; value?: Record<string, unknown>; error?: string }
export interface DatasetSourceInspection { path: string; format: string; sha256: string; bytes: number; rows: number; columns: string[]; preview: Array<{ row: number; text: string }>; errors: Array<{ row: number; message: string }> }
export interface DatasetPreparationIssue { rowId: string; source: number; row: number; message: string; excluded: boolean }
export interface DatasetAssemblyReview {
  /** Row 2799: sha256 of each contamination reference file, bound into the review. */
  checkSources?: Array<{ path: string; sha256: string; rows: number }>;
  id: string; ok: boolean; sources: DatasetSourceInspection[]; issues: DatasetPreparationIssue[];
  counts: Record<PreparedSplit, number>; excluded: number; format: DatasetMapping["format"];
  preview: Array<{ rowId: string; split: PreparedSplit; text: string }>;
  problems: string[];
}
export const preparedDatasetIdSchema = z.string().uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const preparedDatasetManifestSchema = z.object({
  version: z.literal(1), id: preparedDatasetIdSchema, createdAt: z.number().finite(),
  plan: datasetAssemblyPlanSchema,
  sources: z.array(z.object({ path: z.string(), sha256: digest, bytes: z.number().int().nonnegative(), rows: z.number().int().nonnegative() })),
  format: z.enum(["text", "chat", "completions", "preference"]),
  splits: z.object({ train: z.object({ sha256: digest, rows: z.number().int().positive() }), valid: z.object({ sha256: digest, rows: z.number().int().positive() }), test: z.object({ sha256: digest, rows: z.number().int().positive() }) }),
  manifestSHA256: digest,
});
export type PreparedDatasetManifest = z.infer<typeof preparedDatasetManifestSchema>;
export interface PreparedDatasetView { id: string; manifestSHA256: string; format: DatasetMapping["format"]; counts: Record<PreparedSplit, number> }
export { previewTokensRequestSchema } from "./tokenPreviewRow2800.js";
