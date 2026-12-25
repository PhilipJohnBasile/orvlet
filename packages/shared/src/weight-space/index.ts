// Public contract of the Weight-Space Programming workspace (ledger row 3016). Three modes share
// one file view and one edit grammar: READ inspects weights and keeps a reasoning trace, FIX applies
// a described repair, IMPROVE runs a bounded Python kernel. Every write makes a signed local receipt.
import { z } from "zod";
import {
  canonicalJson,
  formatChangedFraction,
  weightEditSchema,
  weightSpaceBudgetSchema,
  weightSpaceModeSchema,
  type NormalizedWeightEdit,
  type WeightDiff,
  type WeightEdit,
  type WeightSpaceMode,
} from "./edits.js";
import type { TensorSample, WeightDtype } from "./safetensors.js";
import { wspKldCalibrationSetSchema, type WspKldQuantizeResult } from "../wsp-kld-quantization.js";

export * from "./safetensors.js";
export * from "./edits.js";
export * from "../wsp-kld-quantization.js";

export type WeightFileFormat = "safetensors" | "npz";

export interface WeightModelConfig {
  architecture?: string;
  hiddenSize?: number;
  layers?: number;
  vocabSize?: number;
  contextLength?: number;
  tieWordEmbeddings?: boolean;
}

export interface WeightTensorSummary extends TensorSample {
  name: string;
  dtype: WeightDtype;
  shape: number[];
  elements: number;
  bytes: number;
}

export interface WeightFileView {
  path: string;
  fileName: string;
  directory: string;
  format: WeightFileFormat;
  bytes: number;
  updatedAt: string;
  sha256: string;
  tensorCount: number;
  parameterCount: number;
  dtypes: Array<{ dtype: WeightDtype; tensors: number; elements: number }>;
  /** Up to 400 tensors are summarized; `omittedTensors` counts the rest. */
  tensors: WeightTensorSummary[];
  omittedTensors: number;
  metadata: Record<string, string>;
  model: WeightModelConfig;
  /** True when the file declares a Hugging Face Llama causal-LM layout the kernel can forward. */
  forwardable: boolean;
}

export interface WeightEditPreview {
  edits: NormalizedWeightEdit[];
  tensors: Array<{ name: string; changed: number; total: number }>;
  changedParameters: number;
  totalParameters: number;
  changedFraction: number;
  /** Before/after at the first rung of each edited range, for a visible diff. */
  samples: Array<{ tensor: string; row: number; column: number; before: number; after: number }>;
}

export interface WeightNextTokenProbe {
  prompt: string;
  tokens: number;
  base: Array<{ token: string; id: number; probability: number }>;
  edited: Array<{ token: string; id: number; probability: number }>;
  baseTop1: string;
  editedTop1: string;
  changed: boolean;
  forwardPasses: number;
  interpreter: string;
}

export interface WeightApplyResult {
  editedPath: string;
  receiptPath: string;
  receipt: WeightSpaceReceipt;
  diff: WeightDiff;
  changedFractionLabel: string;
  probe?: WeightNextTokenProbe;
  /** Why no next-token probe ran, when the file is not a forwardable causal LM. */
  probeSkipped?: string;
}

export interface WeightSpaceReceiptSource {
  path: string;
  sha256: string;
  bytes: number;
  format: WeightFileFormat;
  tensorCount: number;
  parameterCount: number;
}

export interface WeightSpaceReceipt {
  version: 1;
  kind: "weight-space-edit" | "weight-space-trace";
  createdAt: string;
  mode: WeightSpaceMode;
  source: WeightSpaceReceiptSource;
  edited?: { path: string; sha256: string; bytes: number };
  edits: WeightEdit[];
  diff?: WeightDiff;
  budget?: { maxForwardPasses: number; usedForwardPasses: number };
  failure?: string;
  note?: string;
  trace?: string;
  kernel?: { interpreter: string; forwardPasses: number; output: string };
  probe?: WeightNextTokenProbe;
  /** Base vs edited success over one episode set (row 3013). */
  evaluation?: WeightPolicyEvaluationRecord;
  receiptHash: string;
  signature?: { algorithm: "ed25519"; publicKey: string; value: string; keyId: string };
}

/** What a policy episode evaluation records (row 3013): the scene hash, the episode count and both success counts. */
export interface WeightPolicyEvaluationRecord {
  sceneSha256: string;
  episodes: number;
  baseSuccesses: number;
  editedSuccesses: number;
}

export interface WeightPolicyEvaluationView {
  sceneSha256: string;
  episodes: number;
  successes: number;
  firstFailure?: { start: number; outcome: string; steps: number; actions: string[]; positions: number[] };
}

export interface WeightKernelResult {
  ok: boolean;
  output: string;
  forwardPasses: number;
  maxForwardPasses: number;
  edits: WeightEdit[];
  interpreter: string;
  durationMs: number;
  error?: string;
}

export interface WeightReceiptVerification {
  ok: boolean;
  keyId?: string;
  receiptHash?: string;
  error?: string;
}

export const weightSpaceRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("inspect"), path: z.string().min(1).max(4096) }).strict(),
  z.object({ op: z.literal("preview"), path: z.string().min(1).max(4096), edits: z.array(weightEditSchema).min(1).max(64) }).strict(),
  z.object({
    op: z.literal("apply"),
    path: z.string().min(1).max(4096),
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().min(1).max(4096).optional(),
    mode: weightSpaceModeSchema,
    edits: z.array(weightEditSchema).min(1).max(64),
    note: z.string().max(4000).optional(),
    failure: z.string().max(4000).optional(),
    budget: weightSpaceBudgetSchema.optional(),
    scenePath: z.string().min(1).max(4096).optional(),
    kernel: z.object({
      interpreter: z.string().min(1).max(4096),
      forwardPasses: z.number().int().min(0).max(100),
      output: z.string().max(20_000),
    }).strict().optional(),
  }).strict(),
  z.object({
    op: z.literal("kernel"),
    path: z.string().min(1).max(4096),
    code: z.string().min(1).max(120_000),
    maxForwardPasses: z.number().int().min(1).max(100),
  }).strict(),
  z.object({
    op: z.literal("trace"),
    path: z.string().min(1).max(4096),
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().min(1).max(4096).optional(),
    trace: z.string().min(1).max(40_000),
    mode: weightSpaceModeSchema.default("read"),
  }).strict(),
  z.object({ op: z.literal("evaluate"), path: z.string().min(1).max(4096), scenePath: z.string().min(1).max(4096) }).strict(),
  z.object({ op: z.literal("verify"), receiptPath: z.string().min(1).max(4096) }).strict(),
  z.object({
    op: z.literal("quantizeKld"),
    path: z.string().min(1).max(4096),
    workspacePath: z.string().min(1).max(4096).optional(),
    workspaceIdentity: z.string().min(1).max(4096).optional(),
    targetBpw: z.number().finite().min(2).max(8.5),
    stepCap: z.number().int().min(1).max(64),
    calibrationSet: wspKldCalibrationSetSchema.default("text-code-mixed"),
    rebalanceEnabled: z.boolean().default(true),
  }).strict(),
]);
export type WeightSpaceRequest = z.infer<typeof weightSpaceRequestSchema>;

export interface WeightSpaceResponse {
  ok: boolean;
  error?: string;
  inspection?: WeightFileView;
  preview?: WeightEditPreview;
  applied?: WeightApplyResult;
  kernel?: WeightKernelResult;
  tracePath?: string;
  verification?: WeightReceiptVerification;
  evaluation?: WeightPolicyEvaluationView;
  quantizeKld?: WspKldQuantizeResult;
}

export function emptyDiff(totalParameters = 0): WeightDiff {
  return { changedParameters: 0, totalParameters, changedFraction: 0, maxAbsDelta: 0, l2Delta: 0, tensors: [] };
}

export function canonicalReceiptJson(receipt: Omit<WeightSpaceReceipt, "receiptHash" | "signature">): string {
  return canonicalJson(receipt);
}

export function changedFractionText(diff: WeightDiff): string {
  return `${formatChangedFraction(diff.changedFraction)} (${diff.changedParameters.toLocaleString("en-US")} of ${diff.totalParameters.toLocaleString("en-US")} parameters)`;
}
