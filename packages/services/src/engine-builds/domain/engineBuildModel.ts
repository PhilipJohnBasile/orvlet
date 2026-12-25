// Engine builds (specs/agent-built-inference-engines.md): the frozen run, candidate, attempt and seal
// records. Every record is validated at the file boundary; unknown fields are refused so an adapter
// never silently drops configuration.
import { z } from "zod";

export const ENGINE_BUILD_SCHEMA_VERSION = 1;

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const isoTime = z.string().min(20).max(40);

/** Threadgroup tuning of the fused one-token decode (row 1582); `{}` is the engine's default tuning. */
export const fusedDecodeSchema = z.object({
  headSimdgroups: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16)]).optional(),
  projectionSimdgroups: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8), z.literal(16)]).optional(),
  projectionRows: z.number().int().min(1).max(8).optional(),
  ffnSimdgroups: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8), z.literal(16)]).optional(),
  ffnRows: z.number().int().min(1).max(8).optional(),
}).strict();
export type FusedDecodeTuning = z.infer<typeof fusedDecodeSchema>;

/** The engine knobs a candidate may change. `.strict()`: an unknown knob is refused, never dropped. */
export const engineProfileSchema = z.object({
  contextTokens: z.number().int().min(512).max(131_072).optional(),
  kvBits: z.union([z.literal(16), z.literal(8), z.literal(4)]).optional(),
  kvCacheMode: z.literal("turbo-quant-balanced").optional(),
  prefillChunk: z.number().int().min(32).max(2048).multipleOf(32).optional(),
  compiledGraphs: z.boolean().optional(),
  flashAttention: z.enum(["auto", "on", "off"]).optional(),
  contextShift: z.boolean().optional(),
  fusedDecode: fusedDecodeSchema.optional(),
}).strict();
export type EngineProfile = z.infer<typeof engineProfileSchema>;

export const workloadSchema = z.object({
  id,
  /** One user message; the chat template is the checkpoint's own. */
  prompt: z.string().min(1).max(32_000),
  maxTokens: z.number().int().min(1).max(2048),
  repetitions: z.number().int().min(2).max(20),
  warmups: z.number().int().min(0).max(5),
  concurrency: z.literal(1),
  mode: z.literal("resident"),
}).strict();
export type EngineBuildWorkload = z.infer<typeof workloadSchema>;

export const criteriaSchema = z.object({
  /** `exact`: every output equals the baseline reference. `drift`: at most `maxDriftFraction` differs. */
  exactness: z.enum(["exact", "drift"]),
  maxDriftFraction: z.number().min(0).max(1),
  requireRepeatable: z.boolean(),
  maxPeakMemoryBytes: z.number().int().positive(),
  /** A candidate whose median decode rate falls below this fraction of the baseline's is not eligible. */
  minDecodeFractionOfBaseline: z.number().min(0).max(10),
}).strict();
export type EngineBuildCriteria = z.infer<typeof criteriaSchema>;

export const budgetsSchema = z.object({
  maxCandidates: z.number().int().min(1).max(32),
  maxAttempts: z.number().int().min(1).max(256),
  attemptDeadlineSeconds: z.number().int().min(10).max(3600),
  allowDownloads: z.literal(false),
  allowPaidModels: z.literal(false),
}).strict();
export type EngineBuildBudgets = z.infer<typeof budgetsSchema>;

export const runRequestSchema = z.object({
  workspacePath: z.string().min(1).max(4096),
  workspaceIdentity: z.string().max(4096).optional(),
  modelPath: z.string().min(1).max(4096),
  engineBinary: z.string().min(1).max(4096),
  workloads: z.array(workloadSchema).min(1).max(16),
  criteria: criteriaSchema,
  budgets: budgetsSchema,
  baselineProfile: engineProfileSchema,
  /** Runs start only from an explicit user command. */
  requestedBy: z.literal("user"),
}).strict();
export type EngineBuildRunRequest = z.infer<typeof runRequestSchema>;

export const checkpointIdentitySchema = z.object({
  path: z.string(),
  files: z.array(z.object({ name: z.string(), bytes: z.number().int().nonnegative(), sha256 }).strict()).min(1),
  digest: sha256,
  config: z.object({
    modelType: z.string(),
    layers: z.number().int().nonnegative(),
    hiddenSize: z.number().int().nonnegative(),
    vocabSize: z.number().int().nonnegative(),
    quantization: z.string().nullable(),
  }).strict(),
  tokenizer: z.object({ tokenizerSha256: sha256.nullable(), chatTemplateSha256: sha256.nullable(), eosTokens: z.array(z.string()) }).strict(),
  samplingDefaults: z.record(z.string(), z.unknown()).nullable(),
  license: z.object({ file: z.string().nullable(), sha256: sha256.nullable(), declared: z.string().nullable() }).strict(),
  weightBytes: z.number().int().nonnegative(),
}).strict();
export type CheckpointIdentity = z.infer<typeof checkpointIdentitySchema>;

export const targetIdentitySchema = z.object({
  chip: z.string(),
  osVersion: z.string(),
  physicalMemoryBytes: z.number().int().positive(),
  engine: z.object({ path: z.string(), sha256, version: z.string() }).strict(),
  toolchain: z.string(),
}).strict();
export type TargetIdentity = z.infer<typeof targetIdentitySchema>;

export const physicalLimitsSchema = z.object({
  memoryBandwidthBytesPerSecond: z.number().positive(),
  bandwidthSource: z.string(),
  weightBytes: z.number().int().positive(),
  /** Each decoded token reads every weight once: bandwidth / weight bytes. */
  decodeCeilingTokensPerSecond: z.number().positive(),
}).strict();
export type PhysicalLimits = z.infer<typeof physicalLimitsSchema>;

export const frozenRunSchema = z.object({
  schemaVersion: z.literal(ENGINE_BUILD_SCHEMA_VERSION),
  runId: id,
  createdAt: isoTime,
  workspaceKey: z.string().min(1),
  workspacePath: z.string(),
  workspaceIdentity: z.string().optional(),
  checkpoint: checkpointIdentitySchema,
  target: targetIdentitySchema,
  workloads: z.array(workloadSchema),
  criteria: criteriaSchema,
  budgets: budgetsSchema,
  baselineProfile: engineProfileSchema,
  physicalLimits: physicalLimitsSchema,
  frozenDigest: sha256,
}).strict();
export type FrozenRun = z.infer<typeof frozenRunSchema>;

export const candidateProposalSchema = z.object({
  /** Who wrote the candidate, e.g. `agent:claude` or `user`. */
  author: z.string().regex(/^(agent:[A-Za-z0-9._-]{1,64}|user)$/),
  parentCandidateId: id.optional(),
  rationale: z.string().min(1).max(4000),
  profile: engineProfileSchema,
  techniques: z.array(z.string().min(1).max(200)).max(32),
  rejectedAlternatives: z.array(z.string().min(1).max(500)).max(32),
}).strict();
export type CandidateProposal = z.infer<typeof candidateProposalSchema>;

export const candidateRecordSchema = candidateProposalSchema.extend({
  candidateId: id,
  runId: id,
  segment: z.number().int().nonnegative(),
  kind: z.enum(["baseline", "candidate"]),
  engineSha256: sha256,
  createdAt: isoTime,
  sourceDigest: sha256,
}).strict();
export type CandidateRecord = z.infer<typeof candidateRecordSchema>;

export const sampleSchema = z.object({
  text: z.string(),
  outputTokens: z.number().int().nonnegative(),
  promptTokens: z.number().int().nonnegative(),
  ttftMs: z.number().nonnegative(),
  totalMs: z.number().nonnegative(),
  serverPrefillTokensPerSecond: z.number().nonnegative().nullable(),
  serverDecodeTokensPerSecond: z.number().nonnegative().nullable(),
  finishReason: z.string(),
}).strict();
export type EngineBuildSample = z.infer<typeof sampleSchema>;

export const MAX_KERNELS = 8;
export const MAX_KERNEL_SOURCE_BYTES = 256 * 1024;
const kernelName = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);

/** A generated kernel as the engine reports it in status. */
export const kernelDigestSchema = z.object({ name: kernelName, sha256, bytes: z.number().int().nonnegative() }).strict();
export type EngineBuildKernelDigest = z.infer<typeof kernelDigestSchema>;

/** A generated kernel's full Metal source, kept in the evaluation record. */
export const kernelSourceSchema = z.object({
  name: kernelName,
  sha256,
  source: z.string().max(MAX_KERNEL_SOURCE_BYTES),
}).strict().refine((item) => Buffer.byteLength(item.source) <= MAX_KERNEL_SOURCE_BYTES, "Kernel source exceeds 256 KiB.");
export type EngineBuildKernelSource = z.infer<typeof kernelSourceSchema>;

export const measurementSchema = z.object({
  loadSeconds: z.number().nonnegative(),
  peakMemoryBytes: z.number().int().nonnegative(),
  footprintBytes: z.number().int().nonnegative().nullable(),
  workloads: z.array(z.object({ workloadId: id, warmups: z.number().int(), samples: z.array(sampleSchema) }).strict()),
  /** Present for `fusedDecode` candidates: the generated kernels and the fused steps served. */
  kernels: z.array(kernelDigestSchema).max(MAX_KERNELS).optional(),
  fusedForwards: z.number().int().nonnegative().optional(),
  kernelSources: z.array(kernelSourceSchema).max(MAX_KERNELS).optional(),
}).strict();
export type EngineBuildMeasurement = z.infer<typeof measurementSchema>;

export const attemptStatusSchema = z.enum(["reserved", "passed", "failed", "cancelled", "timed_out"]);
export const attemptRecordSchema = z.object({
  attemptId: id,
  runId: id,
  candidateId: id,
  segment: z.number().int().nonnegative(),
  purpose: z.enum(["evaluate", "serve"]),
  reservedAt: isoTime,
  deadlineAt: isoTime,
  status: attemptStatusSchema,
  settledAt: isoTime.optional(),
  error: z.string().max(4000).optional(),
  processTreeEnded: z.boolean().optional(),
  measurement: measurementSchema.optional(),
}).strict();
export type AttemptRecord = z.infer<typeof attemptRecordSchema>;

export const gateSchema = z.object({ passed: z.boolean(), detail: z.string() }).strict();
export const evaluationSchema = z.object({
  candidateId: id,
  attemptId: id,
  eligible: z.boolean(),
  gates: z.object({ correctness: gateSchema, repeatability: gateSchema, quality: gateSchema, resource: gateSchema, performance: gateSchema }).strict(),
  performance: z.object({
    medianDecodeTokensPerSecond: z.number().nonnegative(),
    medianTtftMs: z.number().nonnegative(),
    medianPrefillTokensPerSecond: z.number().nonnegative(),
    decodeVersusBaseline: z.number().nonnegative(),
    fractionOfDecodeCeiling: z.number().nonnegative(),
  }).strict(),
}).strict();
export type EngineBuildEvaluation = z.infer<typeof evaluationSchema>;

export const sealManifestSchema = z.object({
  schemaVersion: z.literal(ENGINE_BUILD_SCHEMA_VERSION),
  runId: id,
  candidateId: id,
  frozenDigest: sha256,
  checkpointDigest: sha256,
  engineSha256: sha256,
  candidate: candidateRecordSchema,
  evaluation: evaluationSchema,
  evidenceAttemptIds: z.array(id),
  limits: z.array(z.string()),
  notices: z.array(z.string()),
  files: z.array(z.object({ path: z.string(), bytes: z.number().int().nonnegative(), sha256 }).strict()),
  packageDigest: sha256,
  sealedAt: isoTime,
}).strict();
export type SealManifest = z.infer<typeof sealManifestSchema>;

export const runStateSchema = z.object({
  runId: id,
  status: z.enum(["active", "stopped"]),
  segments: z.array(z.object({
    index: z.number().int().nonnegative(),
    startedAt: isoTime,
    reason: z.string().max(1000),
    stoppedAt: isoTime.optional(),
    stopReason: z.string().max(1000).optional(),
  }).strict()).min(1),
  selection: z.object({ candidateId: id, packageDigest: sha256, selectedAt: isoTime, by: z.literal("user") }).strict().optional(),
}).strict();
export type EngineBuildRunState = z.infer<typeof runStateSchema>;

/** Workspace identity rule shared across Orvlet (AGENTS.md). */
export function engineBuildWorkspaceKey(workspace: { workspacePath: string; workspaceIdentity?: string }): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

/** Stable JSON: object keys sorted at every depth, so digests do not depend on insertion order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
