/**
 * MTP-head adapter training in Train and export (row 523, specs/train-mtp-adapters.md, "Train and
 * export product path"): the request's hyperparameters, the worker manifest Main validates, and the
 * distinct library entry Main records. Pure schemas; no IO.
 */
import { z } from "zod";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
/** The protocol's adapter id rule (folder names Orvlet creates). */
const adapterId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);

/** The worker's own fields (`orvlet_train.py mtp-train`); nothing else is accepted or silently ignored. */
export const mtpHyperparametersSchema = z
  .object({
    iterations: z.number().int().min(1).max(10_000),
    saveEvery: z.number().int().min(1).max(10_000),
    rank: z.number().int().min(1).max(64),
    scale: z.number().finite().min(0.01).max(64),
    dropout: z.number().finite().min(0).max(0.5),
    learningRate: z.number().finite().min(1e-7).max(1e-2),
    batchSize: z.number().int().min(1).max(64),
    maxSequenceLength: z.number().int().min(32).max(8192),
    seed: z.number().int().min(0).max(0xffffffff).optional(),
    maskPrompt: z.boolean().optional(),
    stepsPerEval: z.number().int().min(1).max(10_000).optional(),
    validationBatches: z.number().int().min(-1).max(1000).optional(),
  })
  .strict();
export type MtpHyperparameters = z.infer<typeof mtpHyperparametersSchema>;

export const MTP_DEFAULT_HYPERPARAMETERS: MtpHyperparameters = {
  iterations: 100,
  saveEvery: 50,
  rank: 8,
  scale: 2,
  dropout: 0,
  learningRate: 3e-5,
  batchSize: 4,
  maxSequenceLength: 512,
  seed: 0,
  maskPrompt: true,
  stepsPerEval: 25,
  validationBatches: 4,
};

/** The MTP-head linears an adapter may target (matches the engine's `EngineResolvedMTPAdapter`). */
export const MTP_ADAPTER_TARGETS = [
  "mtp.fc",
  "mtp.layers.0.self_attn.q_proj",
  "mtp.layers.0.self_attn.k_proj",
  "mtp.layers.0.self_attn.v_proj",
  "mtp.layers.0.self_attn.o_proj",
  "mtp.layers.0.mlp.gate_proj",
  "mtp.layers.0.mlp.up_proj",
  "mtp.layers.0.mlp.down_proj",
] as const;

export const MTP_ADAPTER_MANIFEST_NAME = "orvlet-mtp-adapter.json";
export const MTP_ADAPTER_WEIGHTS_NAME = "mtp-adapters.safetensors";
export const MTP_ADAPTER_RECORD_NAME = ".orvlet-mtp-adapter-record.json";

/** The worker's `orvlet-mtp-adapter.json` fields Main relies on (other fields are kept as written). */
export const mtpAdapterManifestSchema = z
  .object({
    format: z.literal("orvlet.mtp-adapter"),
    version: z.literal(1),
    baseModel: z.string().min(1).max(2048),
    modelType: z.string().min(1).max(64),
    mtpDepth: z.number().int().min(1).max(8),
    baseCheckpointSHA256: sha256,
    tokenizerSHA256: sha256,
    datasetSHA256: sha256,
    weightsFile: z.literal(MTP_ADAPTER_WEIGHTS_NAME),
    weightsSHA256: sha256,
    weightsBytes: z.number().int().positive(),
    checkpointFile: z.string().regex(/^\d{7}_mtp-adapters\.safetensors$/u).nullable(),
    checkpointIteration: z.number().int().nonnegative(),
    fineTuneType: z.literal("mtp-lora"),
    rank: z.number().int().positive(),
    scale: z.number().finite(),
    targets: z.array(z.enum(MTP_ADAPTER_TARGETS)).min(1).max(MTP_ADAPTER_TARGETS.length),
  })
  .passthrough();
export type MtpAdapterManifest = z.infer<typeof mtpAdapterManifestSchema>;

/** Main's record: a completed MTP job validated and admitted to the library. */
export const mtpAdapterRecordSchema = z
  .object({
    format: z.literal("orvlet.mtp-adapter-record"),
    version: z.literal(1),
    id: adapterId,
    name: z.string().min(1).max(120),
    baseModel: z.string().min(1).max(2048),
    datasetName: z.string().max(512),
    preparedManifestSHA256: sha256,
    weightsSHA256: sha256,
    baseCheckpointSHA256: sha256,
    tokenizerSHA256: sha256,
    targets: z.array(z.enum(MTP_ADAPTER_TARGETS)).min(1),
    rank: z.number().int().positive(),
    iterations: z.number().int().positive(),
    trainableParameters: z.number().int().positive().nullable(),
    finalTrainLoss: z.number().finite().nullable(),
    finalValidLoss: z.number().finite().nullable(),
    createdAt: z.number(),
  })
  .strict();
export type MtpAdapterRecord = z.infer<typeof mtpAdapterRecordSchema>;

export interface MtpAdapterView {
  readonly record: MtpAdapterRecord;
  readonly path: string;
  readonly sizeBytes: number;
}

/**
 * `trainAndExport` requests (spread into the protocol's request union): start a job on the selected
 * checkpoint's own MTP head from a reviewed prepared dataset, or delete one recorded MTP adapter.
 * The id and name rules repeat the protocol's adapter id and output name rules.
 */
export const mtpAdapterRequestSchemas = [
  z
    .object({
      op: z.literal("startMtpAdapterTraining"),
      model: z.string().min(1).max(2048),
      preparedDatasetId: z.string().uuid(),
      name: z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u, "Use letters, digits, spaces, '.', '_' and '-'."),
      hyperparameters: mtpHyperparametersSchema,
    })
    .strict(),
  z.object({ op: z.literal("deleteMtpAdapter"), adapterId }).strict(),
] as const;

/** Progress the worker reports beyond the shared job fields (kept on the job). */
export const mtpJobSummarySchema = z
  .object({
    trainableParameters: z.number().int().positive().optional(),
    loraTargets: z.array(z.string().max(128)).max(16).optional(),
    frozenQuantizedLinears: z.array(z.string().max(128)).max(16).optional(),
    trainExamples: z.number().int().nonnegative().optional(),
    validExamples: z.number().int().nonnegative().optional(),
    preparedManifestSHA256: sha256.optional(),
  })
  .strict();
export type MtpJobSummary = z.infer<typeof mtpJobSummarySchema>;

/** Why a manifest cannot be admitted for this job, or null when it can (weights digest checked by Main). */
export function mtpManifestProblem(manifest: MtpAdapterManifest, expected: { baseModel: string; weightsSHA256: string }): string | null {
  if (manifest.baseModel !== expected.baseModel) return `The MTP adapter was trained for ${manifest.baseModel}, not ${expected.baseModel}.`;
  if (manifest.weightsSHA256 !== expected.weightsSHA256) return "The MTP adapter weights do not match their manifest checksum.";
  return null;
}
