/** Distributed gradient training plan, rank protocol and receipt schemas (parity row 1563). */
import { z } from "zod";

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);
const identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);

export const distributedRankRouteSchema = z.enum(["local", "ssh"]);

export const distributedTrainingLimitsSchema = z.strictObject({
  /** A rank that has not answered within this time loses its lease. */
  leaseTtlMs: z.number().int().min(50).max(600_000),
  /** One synchronized step must finish (all gradients in, all updates acknowledged) within this. */
  stepTimeoutMs: z.number().int().min(50).max(3_600_000),
  /** Largest accepted base64 gradient payload from one rank. */
  maxGradientBytes: z.number().int().min(64).max(256 * 1024 * 1024),
  /** Recovery rounds before the job fails instead of retrying. */
  maxRecoveries: z.number().int().min(0).max(32),
  maxSteps: z.number().int().min(1).max(10_000_000),
});

/** A host name, user@host or ssh config alias; never starts with "-" (it could be read as an ssh option). */
const sshHostSchema = z.string().min(1).max(255).regex(/^[A-Za-z0-9_@][A-Za-z0-9@._-]*$/u);
const absolutePath = z.string().min(1).max(4096).startsWith("/");

/**
 * What a rank trains. `selfcheck` is the in-repo synthetic MLP; `sft-lora` is a real local MLX model with LoRA
 * adapters on a local JSONL file (specs/train-distributed-orchestration-row-1563.md, "Workloads").
 */
export const distributedWorkloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("selfcheck") }),
  z.strictObject({
    kind: z.literal("sft-lora"),
    modelPath: absolutePath,
    dataPath: absolutePath,
    loraRank: z.number().int().min(1).max(64),
    loraScale: z.number().positive().finite().max(1000),
    numLayers: z.number().int().min(1).max(64),
    maxSequenceLength: z.number().int().min(8).max(4096),
    device: z.enum(["cpu", "gpu"]),
  }),
]);
export type DistributedWorkload = z.infer<typeof distributedWorkloadSchema>;

export const distributedTrainingPlanSchema = z
  .strictObject({
    jobId: identifier,
    topology: z.strictObject({
      worldSize: z.number().int().min(2).max(64),
      ranks: z
        .array(
          z.strictObject({
            rank: z.number().int().min(0).max(63),
            workerId: identifier,
            route: distributedRankRouteSchema,
            /** Required for `ssh`; null for `local`. */
            host: sshHostSchema.nullable(),
          }),
        )
        .min(2)
        .max(64),
    }),
    /** Declared identity of the base weights; every rank must compute exactly this. */
    model: z.strictObject({ id: z.string().min(1).max(256), revision: sha256Schema }),
    /** Declared identity of the full dataset before sharding. */
    data: z.strictObject({ id: z.string().min(1).max(256), revision: sha256Schema }),
    workload: distributedWorkloadSchema.default({ kind: "selfcheck" }),
    seed: z.number().int().min(0).max(2 ** 31 - 1),
    steps: z.number().int().min(1),
    learningRate: z.number().positive().finite(),
    /** A coordinated checkpoint is committed every this many applied steps (0 = initial and final only). */
    checkpointEvery: z.number().int().min(0),
    limits: distributedTrainingLimitsSchema,
  })
  .superRefine((plan, ctx) => {
    const { worldSize, ranks } = plan.topology;
    if (ranks.length !== worldSize) ctx.addIssue({ code: "custom", message: "topology.ranks must list exactly worldSize ranks", path: ["topology", "ranks"] });
    const seen = new Set<number>();
    const workers = new Set<string>();
    ranks.forEach((rank, index) => {
      if (rank.rank >= worldSize || seen.has(rank.rank)) ctx.addIssue({ code: "custom", message: "ranks must be unique and 0..worldSize-1", path: ["topology", "ranks", index, "rank"] });
      seen.add(rank.rank);
      if (workers.has(rank.workerId)) ctx.addIssue({ code: "custom", message: "workerId must be unique per rank", path: ["topology", "ranks", index, "workerId"] });
      workers.add(rank.workerId);
      if (rank.route === "ssh" && !rank.host) ctx.addIssue({ code: "custom", message: "ssh ranks need a host", path: ["topology", "ranks", index, "host"] });
      if (rank.route === "local" && rank.host) ctx.addIssue({ code: "custom", message: "local ranks have no host", path: ["topology", "ranks", index, "host"] });
    });
    if (plan.steps > plan.limits.maxSteps) ctx.addIssue({ code: "custom", message: "steps exceeds limits.maxSteps", path: ["steps"] });
  });
export type DistributedTrainingPlan = z.infer<typeof distributedTrainingPlanSchema>;

/** Messages a rank may send. Everything is validated; unknown shapes are protocol failures. */
const rankBase = { token: z.string().min(8).max(128), rank: z.number().int().min(0).max(63), epoch: z.number().int().min(0) };
export const distributedRankEventSchema = z.discriminatedUnion("event", [
  z.strictObject({
    ...rankBase,
    event: z.literal("ready"),
    protocol: z.literal(1),
    modelRevision: sha256Schema,
    dataRevision: sha256Schema,
    shardSamples: z.number().int().min(1),
    paramsDigest: sha256Schema,
    step: z.number().int().min(0),
  }),
  z.strictObject({ ...rankBase, event: z.literal("pong") }),
  z.strictObject({
    ...rankBase,
    event: z.literal("gradient"),
    step: z.number().int().min(0),
    sampleCount: z.number().int().min(1),
    loss: z.number().finite(),
    gradient: z.string().min(1),
    gradientDigest: sha256Schema,
  }),
  z.strictObject({ ...rankBase, event: z.literal("applied"), step: z.number().int().min(0), paramsDigest: sha256Schema, duplicate: z.boolean() }),
  z.strictObject({
    ...rankBase,
    event: z.literal("checkpoint"),
    step: z.number().int().min(0),
    paramsDigest: sha256Schema,
    fileDigest: sha256Schema,
    path: z.string().min(1).max(4096),
  }),
  z.strictObject({ ...rankBase, event: z.literal("loaded"), step: z.number().int().min(0), paramsDigest: sha256Schema }),
  z.strictObject({ ...rankBase, event: z.literal("final"), step: z.number().int().min(0), params: z.string().min(1), paramsDigest: sha256Schema }),
  z.strictObject({ ...rankBase, event: z.literal("rejected"), op: z.string().max(64), reason: z.string().max(256) }),
]);
export type DistributedRankEvent = z.infer<typeof distributedRankEventSchema>;

export const distributedCheckpointManifestSchema = z.strictObject({
  jobId: identifier,
  step: z.number().int().min(0),
  epoch: z.number().int().min(0),
  paramsDigest: sha256Schema,
  modelRevision: sha256Schema,
  dataRevision: sha256Schema,
  worldSize: z.number().int().min(2),
  /** One entry per rank; the manifest exists only when every rank acknowledged the same digest. */
  ranks: z.array(z.strictObject({ rank: z.number().int().min(0), path: z.string().min(1), fileDigest: sha256Schema })).min(2),
});
export type DistributedCheckpointManifest = z.infer<typeof distributedCheckpointManifestSchema>;

export const distributedJournalEntrySchema = z.strictObject({
  at: z.number().int().min(0),
  epoch: z.number().int().min(0),
  kind: z.enum([
    "lease-granted",
    "lease-expired",
    "rank-failed",
    "revision-rejected",
    "stale-message-rejected",
    "limit-exceeded",
    "step-applied",
    "checkpoint-committed",
    "recovery-started",
    "recovered",
    "completed",
    "failed",
  ]),
  rank: z.number().int().min(0).nullable(),
  step: z.number().int().min(0).nullable(),
  detail: z.string().max(512),
});
export type DistributedJournalEntry = z.infer<typeof distributedJournalEntrySchema>;

const requestRankSchema = z.strictObject({ route: distributedRankRouteSchema, host: sshHostSchema.nullable() });

/** The Train tab's request: Main resolves the Library model, hashes model and data, and builds the declared plan. */
export const distributedRunRequestSchema = z
  .strictObject({
    op: z.literal("runDistributedTraining"),
    requestId: z.string().uuid(),
    workload: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("selfcheck") }),
      z.strictObject({
        kind: z.literal("sft-lora"),
        /** A Library model id (an MLX chat model). */
        model: z.string().min(1).max(2048),
        datasetPath: absolutePath,
        loraRank: z.number().int().min(1).max(64).default(8),
        loraScale: z.number().positive().finite().max(1000).default(20),
        numLayers: z.number().int().min(1).max(64).default(4),
        maxSequenceLength: z.number().int().min(8).max(4096).default(128),
        device: z.enum(["cpu", "gpu"]).default("cpu"),
      }),
    ]),
    ranks: z.array(requestRankSchema).min(2).max(16),
    steps: z.number().int().min(1).max(100_000),
    learningRate: z.number().positive().finite().max(100),
    seed: z.number().int().min(0).max(2 ** 31 - 1).default(7),
    checkpointEvery: z.number().int().min(0).max(100_000).default(0),
    /** Interpreter and rank module on every `ssh` host (absolute paths on that host). */
    remote: z.strictObject({ python: absolutePath, workerScript: absolutePath }).optional(),
    limits: distributedTrainingLimitsSchema.partial().optional(),
  })
  .superRefine((request, ctx) => {
    request.ranks.forEach((rank, index) => {
      if (rank.route === "ssh" && !rank.host) ctx.addIssue({ code: "custom", message: "ssh ranks need a host", path: ["ranks", index, "host"] });
      if (rank.route === "local" && rank.host) ctx.addIssue({ code: "custom", message: "local ranks have no host", path: ["ranks", index, "host"] });
    });
    if (request.ranks.some((rank) => rank.route === "ssh") && !request.remote) {
      ctx.addIssue({ code: "custom", message: "ssh ranks need the remote Python and rank module paths", path: ["remote"] });
    }
  });
export type DistributedRunRequest = z.infer<typeof distributedRunRequestSchema>;

export const distributedRunRequestSchemas = [
  distributedRunRequestSchema,
  z.strictObject({ op: z.literal("cancelDistributedTraining"), requestId: z.string().uuid() }),
  z.strictObject({ op: z.literal("listDistributedRuns") }),
] as const;

export const distributedRunSummarySchema = z.strictObject({
  jobId: identifier,
  status: z.enum(["running", "completed", "failed", "cancelled"]),
  reason: z.string().max(512).nullable(),
  startedAt: z.number().int().min(0),
  finishedAt: z.number().int().min(0).nullable(),
  workload: z.enum(["selfcheck", "sft-lora"]),
  modelId: z.string().max(2048).nullable(),
  datasetName: z.string().max(512).nullable(),
  ranks: z.array(z.strictObject({ rank: z.number().int().min(0), route: distributedRankRouteSchema, host: z.string().max(255).nullable() })).max(64),
  steps: z.number().int().min(1),
  stepsApplied: z.number().int().min(0),
  epochs: z.number().int().min(0),
  recoveries: z.number().int().min(0),
  firstLoss: z.number().finite().nullable(),
  lastLoss: z.number().finite().nullable(),
  modelRevision: sha256Schema,
  dataRevision: sha256Schema,
  finalParamsDigest: sha256Schema.nullable(),
  checkpointDir: z.string().max(4096),
  journal: z.array(distributedJournalEntrySchema).max(60),
});
export type DistributedRunSummary = z.infer<typeof distributedRunSummarySchema>;
