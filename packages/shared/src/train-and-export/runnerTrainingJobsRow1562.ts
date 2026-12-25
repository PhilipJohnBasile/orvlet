import { z } from "zod";
import { trainingHyperparametersSchema } from "./hyperparameters.js";

/**
 * Training jobs on a user-owned SSH runner (row 1562, specs/runner-training-jobs-row-1562.md): pure
 * schemas and rules shared by Main and the UI. The runner is an environment the user configured
 * (`orvlet env add`, Settings → Environments); nothing here selects one, holds a secret or performs I/O.
 */
export const RUNNER_TRAINING_MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024;
export const RUNNER_TRAINING_MAX_IMPORT_BYTES = 4 * 1024 * 1024 * 1024;
export const RUNNER_TRAINING_MAX_EVENTS = 200;
export const RUNNER_TRAINING_POLL_INTERVAL_MS = 10_000;
/** Main cancels a job still running this long after its wall-clock limit (the runner enforces the limit itself). */
export const RUNNER_TRAINING_DEADLINE_GRACE_MS = 3 * 60_000;

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const uuid = z.string().uuid();
const timestamp = z.number().int().nonnegative();
const plain = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine((value) => !Array.from(value).some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f;
    }), "Control characters are not allowed.");
const environmentName = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/u, "Use a runner environment name.");
const absolutePath = z.string().min(1).max(4096).startsWith("/");
const adapterId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);

/**
 * What the runner trains. `sft-lora` runs Orvlet's own train worker (`orvlet_train.py train`) with the
 * runner's Python and mlx-lm. `diffusion-lora` (row 1559) runs the portable FLUX.2 Klein caption-LoRA
 * trainer (`orvlet_diffusion_lora_torch.py`, PyTorch and Diffusers) against the runner's own copy of the
 * base model, which must have the same fingerprint as the folder on this Mac.
 */
export const runnerTrainingWorkloadSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("sft-lora"),
      /** Model library catalog id; its folder is uploaded after review. */
      model: z.string().min(1).max(2048),
      datasetPath: absolutePath,
      hyperparameters: trainingHyperparametersSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("diffusion-lora"),
      /** The FLUX.2 Klein folder on this Mac: the fingerprint reference and the base the imported adapter is evaluated on. */
      modelPath: absolutePath,
      /** The same base on the runner (it is not uploaded). */
      runnerModelPath: z.string().min(2).max(4096).regex(/^\/[A-Za-z0-9._/+@-]+$/u).refine((value) => !value.split("/").includes(".."), "No '..' segments."),
      /** A dataset folder with `dataset.json` (caption mode) and its images; every file is uploaded after review. */
      datasetPath: absolutePath,
      rank: z.number().int().min(1).max(64).default(8),
      alpha: z.number().min(0.25).max(128).default(8),
      steps: z.number().int().min(1).max(20_000).default(60),
      learningRate: z.number().positive().max(0.01).default(0.0001),
      resolution: z.number().int().min(64).max(512).multipleOf(64).default(256),
      seed: z.number().int().min(0).max(4_294_967_295).default(0),
      device: z.enum(["cpu", "cuda", "mps"]).default("cpu"),
      dtype: z.enum(["float32", "bfloat16"]).default("float32"),
      gradientCheckpointing: z.boolean().default(false),
    })
    .strict(),
]);
export type RunnerTrainingWorkload = z.infer<typeof runnerTrainingWorkloadSchema>;

/** The runner enforces both; Main also cancels a job that outlives its wall-clock limit. */
export const runnerTrainingBudgetSchema = z
  .object({
    /** Wall-clock limit of the training process on the runner. */
    maxMinutes: z.number().int().min(1).max(24 * 60),
    /** CPU-time limit of the training process (RLIMIT_CPU); absent means only the wall-clock limit. */
    maxCpuMinutes: z.number().int().min(1).max(100_000).optional(),
  })
  .strict();
export type RunnerTrainingBudget = z.infer<typeof runnerTrainingBudgetSchema>;

export const RUNNER_TRAINING_RETENTIONS = ["keep-on-runner", "delete-after-import"] as const;
export const runnerTrainingRetentionSchema = z.enum(RUNNER_TRAINING_RETENTIONS);
export type RunnerTrainingRetention = z.infer<typeof runnerTrainingRetentionSchema>;
export const RUNNER_TRAINING_RETENTION_LABELS: Readonly<Record<RunnerTrainingRetention, string>> = {
  "keep-on-runner": "Keep the uploaded files and outputs on the runner until I remove them",
  "delete-after-import": "Delete the runner's copy after the outputs are imported and verified",
};

export const runnerTrainingUploadFileSchema = z
  .object({
    role: z.enum(["model", "data", "job", "program", "dataset"]),
    /** Path inside the runner's job folder (`inputs/...` or `program/...`). */
    name: plain(512).regex(/^(?:inputs|program)\/[A-Za-z0-9._+@-]+(?:\/[A-Za-z0-9._+@-]+)*$/u),
    bytes: z.number().int().nonnegative(),
    sha256: digest,
  })
  .strict();
export type RunnerTrainingUploadFile = z.infer<typeof runnerTrainingUploadFileSchema>;

export const runnerTrainingReviewSchema = z
  .object({
    id: uuid,
    environment: environmentName,
    /** `ssh://user@host:port/folder` as configured when the review was made. */
    identity: plain(1024),
    workload: runnerTrainingWorkloadSchema,
    modelId: plain(2048),
    datasetName: plain(255),
    datasetSHA256: digest,
    trainExamples: z.number().int().nonnegative(),
    validExamples: z.number().int().nonnegative(),
    files: z.array(runnerTrainingUploadFileSchema).min(1).max(4096),
    totalBytes: z.number().int().positive().max(RUNNER_TRAINING_MAX_UPLOAD_BYTES),
    /** SHA-256 over the sorted `name sha256 bytes` lines: the one value the user approves. */
    uploadSHA256: digest,
    createdAt: timestamp,
    consumedByJobId: uuid.optional(),
  })
  .strict();
export type RunnerTrainingReview = z.infer<typeof runnerTrainingReviewSchema>;

/** `missing`/`prepared`/`starting`/`lost` are runner observations; the rest are the supervisor's own states. */
export const RUNNER_TRAINING_REMOTE_STATES = ["missing", "prepared", "starting", "running", "lost", "succeeded", "failed", "cancelled", "timed-out", "cpu-limit"] as const;
export const runnerTrainingRemoteStatusSchema = z
  .object({
    state: z.enum(RUNNER_TRAINING_REMOTE_STATES),
    startedAt: timestamp.optional(),
    deadlineAt: timestamp.optional(),
    endedAt: timestamp.optional(),
    exitCode: z.number().int().nullable().optional(),
    signal: z.number().int().nullable().optional(),
    wallSeconds: z.number().nonnegative().optional(),
    cpuSeconds: z.number().nonnegative().optional(),
    maxCpuSeconds: z.number().int().positive().nullable().optional(),
    manifestSHA256: digest.optional(),
    progressTail: z.array(z.string().max(70_000)).max(50).optional(),
    stderrTail: z.string().max(70_000).optional(),
    cancelRequested: z.boolean().optional(),
    reason: z.string().max(1000).optional(),
  })
  .passthrough();
export type RunnerTrainingRemoteStatus = z.infer<typeof runnerTrainingRemoteStatusSchema>;

export const RUNNER_TRAINING_STATES = [
  "submitting",
  "submission-unconfirmed",
  "running",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
  "timed-out",
  "cpu-limit",
  "lost",
] as const;
export const runnerTrainingStateSchema = z.enum(RUNNER_TRAINING_STATES);
export type RunnerTrainingState = z.infer<typeof runnerTrainingStateSchema>;
export const RUNNER_TRAINING_TERMINAL_STATES: readonly RunnerTrainingState[] = ["succeeded", "failed", "cancelled", "timed-out", "cpu-limit", "lost"];
export function isRunnerTrainingTerminal(state: RunnerTrainingState): boolean {
  return RUNNER_TRAINING_TERMINAL_STATES.includes(state);
}
/** States whose runner side may still be running. */
export function isRunnerTrainingFollowed(state: RunnerTrainingState): boolean {
  return state === "running" || state === "cancelling" || state === "submission-unconfirmed";
}

export const runnerTrainingEventSchema = z.object({ at: timestamp, kind: plain(48), message: plain(600) }).strict();

export const runnerTrainingProgressSchema = z
  .object({
    iteration: z.number().int().nonnegative().optional(),
    iterations: z.number().int().positive().optional(),
    trainLoss: z.number().finite().nullable().optional(),
    validLoss: z.number().finite().optional(),
    trainedTokens: z.number().int().nonnegative().optional(),
  })
  .strict();

export const runnerTrainingOutputFileSchema = z.object({ name: plain(512), bytes: z.number().int().nonnegative(), sha256: digest }).strict();

export const runnerTrainingImportSchema = z
  .object({
    directory: plain(4096),
    manifestSHA256: digest,
    files: z.array(runnerTrainingOutputFileSchema).max(4096),
    importedAt: timestamp,
    adapterSHA256: digest.optional(),
    tensorCount: z.number().int().nonnegative().optional(),
  })
  .strict();

export const runnerTrainingJobSchema = z
  .object({
    id: uuid,
    /** The job folder's name on the runner, `t-` and 12 hexadecimal characters. Written before anything is sent. */
    remoteId: z.string().regex(/^t-[0-9a-f]{12}$/u),
    environment: environmentName,
    identity: plain(1024),
    reviewId: uuid,
    workload: runnerTrainingWorkloadSchema,
    modelId: plain(2048),
    datasetName: plain(255),
    datasetSHA256: digest,
    trainExamples: z.number().int().nonnegative(),
    validExamples: z.number().int().nonnegative(),
    uploadSHA256: digest,
    uploadBytes: z.number().int().positive(),
    uploadFiles: z.number().int().positive(),
    budget: runnerTrainingBudgetSchema,
    retention: runnerTrainingRetentionSchema,
    state: runnerTrainingStateSchema,
    /** The runner's last reported state and figures. */
    remote: z
      .object({
        state: z.enum(RUNNER_TRAINING_REMOTE_STATES),
        exitCode: z.number().int().nullable().optional(),
        signal: z.number().int().nullable().optional(),
        wallSeconds: z.number().nonnegative().optional(),
        cpuSeconds: z.number().nonnegative().optional(),
        startedAt: timestamp.optional(),
        deadlineAt: timestamp.optional(),
        endedAt: timestamp.optional(),
        manifestSHA256: digest.optional(),
        stderrTail: z.string().max(4000).optional(),
      })
      .strict()
      .optional(),
    progress: runnerTrainingProgressSchema.optional(),
    error: plain(600).optional(),
    cancelRequestedAt: timestamp.optional(),
    lastPolledAt: timestamp.optional(),
    imported: runnerTrainingImportSchema.optional(),
    admittedAdapterId: adapterId.optional(),
    /** `diffusion-lora`: the engine's reloaded-artifact evaluation on this Mac (the acceptance path). */
    evaluation: z
      .object({
        improved: z.boolean(),
        zeroScaleIdentity: z.boolean(),
        baseLoss: z.number().finite(),
        adapterLoss: z.number().finite(),
        basePixelMSE: z.number().finite(),
        adapterPixelMSE: z.number().finite(),
        directory: plain(4096),
        evaluatedAt: timestamp,
      })
      .strict()
      .optional(),
    remoteRemovedAt: timestamp.optional(),
    events: z.array(runnerTrainingEventSchema).max(RUNNER_TRAINING_MAX_EVENTS),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict();
export type RunnerTrainingJob = z.infer<typeof runnerTrainingJobSchema>;

export interface RunnerTrainingEnvironmentView {
  readonly name: string;
  readonly identity: string;
  /** The runner Python the jobs use (`ORVLET_TRAIN_PYTHON` in the environment, else `python3`). */
  readonly python: string;
  readonly description?: string;
}

export interface RunnerTrainingView {
  readonly environments: readonly RunnerTrainingEnvironmentView[];
  /** Set when the environments file could not be read (it is never rewritten here). */
  readonly environmentsError?: string;
  readonly jobs: readonly RunnerTrainingJob[];
  /** Reviews not yet used by a job; a review is single use. */
  readonly reviews: readonly RunnerTrainingReview[];
}

/** Requests merged into `trainingRequestSchema`. */
export const runnerTrainingRequestSchemas = [
  z.object({ op: z.literal("listRunnerTraining") }).strict(),
  z
    .object({
      op: z.literal("reviewRunnerTrainingUpload"),
      environment: environmentName,
      workload: runnerTrainingWorkloadSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal("submitRunnerTrainingJob"),
      reviewId: uuid,
      /** The approved upload digest the user saw. */
      uploadSHA256: digest,
      /** The runner identity, typed or confirmed by the user. */
      confirmIdentity: plain(1024),
      approveUpload: z.literal(true),
      budget: runnerTrainingBudgetSchema,
      retention: runnerTrainingRetentionSchema,
    })
    .strict(),
  z.object({ op: z.literal("refreshRunnerTrainingJob"), jobId: uuid }).strict(),
  z.object({ op: z.literal("cancelRunnerTrainingJob"), jobId: uuid }).strict(),
  z.object({ op: z.literal("importRunnerTrainingOutputs"), jobId: uuid }).strict(),
  z
    .object({
      op: z.literal("admitRunnerTrainingAdapter"),
      jobId: uuid,
      adapterId,
      name: z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u, "Use letters, digits, spaces, '.', '_' and '-'."),
      approveAdmission: z.literal(true),
    })
    .strict(),
  z.object({ op: z.literal("removeRunnerTrainingRemote"), jobId: uuid }).strict(),
  /** `diffusion-lora`: re-evaluate the imported adapter on this Mac with the engine's shipping loader. */
  z.object({ op: z.literal("evaluateRunnerTrainingAdapter"), jobId: uuid }).strict(),
] as const;

/** The value a user approves: SHA-256 over sorted `name sha256 bytes` lines (computed the same way in Main and in tests). */
export function runnerUploadDigestInput(files: readonly Pick<RunnerTrainingUploadFile, "name" | "sha256" | "bytes">[]): string {
  return [...files]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((file) => `${file.name} ${file.sha256} ${file.bytes}\n`)
    .join("");
}

/** The last training figures from the worker's progress lines (`{"event": "progress" | "validation", ...}`). */
export function runnerProgressFromLines(lines: readonly string[]): z.infer<typeof runnerTrainingProgressSchema> | undefined {
  const progress: Record<string, number | null> = {};
  let seen = false;
  for (const line of lines) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event || typeof event !== "object") continue;
    const record = event as Record<string, unknown>;
    const number = (key: string) => (typeof record[key] === "number" && Number.isFinite(record[key]) ? (record[key] as number) : undefined);
    if (record.event === "progress") {
      for (const key of ["iteration", "iterations", "trainedTokens"] as const) {
        const value = number(key);
        if (value !== undefined && Number.isInteger(value) && value >= 0) progress[key] = value;
      }
      if (record.trainLoss === null || number("trainLoss") !== undefined) progress.trainLoss = (record.trainLoss as number | null) ?? null;
      seen = true;
    } else if (record.event === "validation" && number("validLoss") !== undefined) {
      progress.validLoss = number("validLoss")!;
      seen = true;
    }
  }
  if (!seen) return undefined;
  if (progress.iterations === 0) delete progress.iterations;
  const parsed = runnerTrainingProgressSchema.safeParse(progress);
  return parsed.success ? parsed.data : undefined;
}
