import { z } from "zod";

/**
 * Bounded small-model and tokenizer pretraining experiments (parity row 1564,
 * specs/small-model-pretraining-row1564.md). One experiment trains a byte-level BPE tokenizer and a
 * tiny decoder-only transformer from scratch on a licensed corpus, with frozen splits, hash-bound
 * checkpoints and a held-out report. These schemas are the runtime-validated contract between the
 * worker's `report.json`, Main's attestation and the Train tab.
 */
export const PRETRAINING_ALLOWED_LICENSES = [
  "CC0-1.0",
  "CC-BY-4.0",
  "CC-BY-SA-4.0",
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Unlicense",
  "LicenseRef-PublicDomain",
] as const;
export const pretrainingLicenseIdSchema = z.enum(PRETRAINING_ALLOWED_LICENSES);
export type PretrainingLicenseId = z.infer<typeof pretrainingLicenseIdSchema>;

export const PRETRAINING_REJECTION_CODES = [
  "license_missing",
  "license_not_allowed",
  "corpus_invalid",
  "split_leakage",
  "insufficient_data",
  "tokenizer_drift",
  "architecture_invalid",
  "training_invalid",
  "domain_invalid",
  "checkpoint_mismatch",
  "reload_mismatch",
] as const;
export const pretrainingRejectionCodeSchema = z.enum(PRETRAINING_REJECTION_CODES);
export type PretrainingRejectionCode = z.infer<typeof pretrainingRejectionCodeSchema>;

const absolutePath = z.string().min(1).max(4096).startsWith("/");
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const experimentIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const pretrainingExperimentIdSchema = z.string().regex(experimentIdPattern);

/**
 * Where the experiment runs. `local` is the default and never leaves this Mac. `external` is never
 * inferred: it needs a provider the user named, the exact upload scope (SHA-256 of every file that
 * would leave the Mac) and a spending ceiling with explicit acknowledgement. Main refuses anything
 * less before a file is read for upload (specs/small-model-pretraining-row1564.md, External route).
 */
export const pretrainingRouteSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local") }).strict(),
  z
    .object({
      kind: z.literal("external"),
      providerId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u),
      uploadScope: z.object({ approvedFileSha256: z.array(digest).min(1).max(8) }).strict(),
      budget: z.object({ maxCents: z.number().int().min(1).max(1_000_000), acknowledged: z.literal(true) }).strict(),
    })
    .strict(),
  /**
   * A runner environment the user configured (row 1564 re-scope, specs/small-model-pretraining-row1564.md,
   * "Runner route"): the approved upload scope, the runner identity the user saw, a wall-clock limit
   * (and optional CPU-time limit) instead of money, and what happens to the runner's copy.
   */
  z
    .object({
      kind: z.literal("runner"),
      environment: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/u),
      expectedIdentity: z.string().min(1).max(1024),
      uploadScope: z.object({ approvedFileSha256: z.array(digest).min(1).max(8) }).strict(),
      budget: z
        .object({
          maxMinutes: z.number().int().min(1).max(24 * 60),
          maxCpuMinutes: z.number().int().min(1).max(100_000).optional(),
          acknowledged: z.literal(true),
        })
        .strict(),
      retention: z.enum(["keep-on-runner", "delete-after-import"]),
    })
    .strict(),
]);
export type PretrainingRoute = z.infer<typeof pretrainingRouteSchema>;

/** Written by Main next to an externally run experiment; records what left the Mac and what it cost. */
export const pretrainingRouteRecordSchema = z
  .object({
    format: z.literal("orvlet.pretraining-route"),
    version: z.literal(1),
    kind: z.enum(["external", "runner"]),
    providerId: z.string().max(80),
    uploaded: z.array(z.object({ role: z.string().max(40), sha256: digest, bytes: z.number().int().nonnegative() }).strict()).max(8),
    /** 0 for a runner: a user-owned machine has no charge; its budget is `runner.maxMinutes`. */
    budgetMaxCents: z.number().int().nonnegative(),
    quotedCents: z.number().int().nonnegative(),
    recordedAt: z.number().int().nonnegative(),
    runner: z
      .object({
        environment: z.string().max(63),
        identity: z.string().max(1024),
        remoteId: z.string().regex(/^t-[0-9a-f]{12}$/u),
        maxMinutes: z.number().int().positive(),
        maxCpuMinutes: z.number().int().positive().optional(),
        retention: z.enum(["keep-on-runner", "delete-after-import"]),
        state: z.string().max(32).optional(),
        wallSeconds: z.number().nonnegative().optional(),
        cpuSeconds: z.number().nonnegative().optional(),
        manifestSHA256: digest.optional(),
        remoteRemoved: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PretrainingRouteRecord = z.infer<typeof pretrainingRouteRecordSchema>;

/** What Train sends to start an experiment. Everything has a bounded range; defaults live in the worker. */
export const pretrainingExperimentDraftSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u, "Use letters, digits, spaces, '.', '_' and '-'."),
    license: z
      .object({
        spdxId: pretrainingLicenseIdSchema,
        attribution: z.string().max(500).default(""),
        source: z.string().max(500).default(""),
      })
      .strict(),
    corpus: z.discriminatedUnion("mode", [
      z
        .object({
          mode: z.literal("auto"),
          path: absolutePath,
          validationFraction: z.number().gt(0).lt(0.5).optional(),
          testFraction: z.number().min(0).lt(0.5).optional(),
        })
        .strict(),
      z
        .object({
          mode: z.literal("presplit"),
          trainPath: absolutePath,
          validationPath: absolutePath,
          testPath: absolutePath.optional(),
        })
        .strict(),
    ]),
    route: pretrainingRouteSchema.default({ kind: "local" }),
    seed: z.number().int().min(0).max(2_147_483_647).default(1564),
    /** A tokenizer from an earlier experiment; it must have been trained on this exact training split. */
    tokenizer: z
      .object({
        vocabSize: z.number().int().min(260).max(4096).default(384),
        tokenizerPath: absolutePath.optional(),
      })
      .strict()
      .default({ vocabSize: 384 }),
    model: z
      .object({
        contextLength: z.number().int().min(16).max(1024).default(128),
        dModel: z.number().int().min(16).max(512).default(64),
        layers: z.number().int().min(1).max(8).default(2),
        heads: z.number().int().min(1).max(16).default(4),
        feedForward: z.number().int().min(16).max(2048).default(256),
      })
      .strict()
      .default({ contextLength: 128, dModel: 64, layers: 2, heads: 4, feedForward: 256 }),
    training: z
      .object({
        steps: z.number().int().min(1).max(20_000).default(1200),
        batchSize: z.number().int().min(1).max(64).default(16),
        learningRate: z.number().gt(0).max(0.1).default(0.003),
        warmupSteps: z.number().int().min(0).max(5000).default(30),
        weightDecay: z.number().min(0).max(1).default(0.01),
        gradientClip: z.number().gt(0).max(100).default(1),
        evalEvery: z.number().int().min(1).max(5000).default(100),
        checkpointEvery: z.number().int().min(1).max(20_000).default(400),
        device: z.enum(["cpu", "gpu"]).default("gpu"),
      })
      .strict()
      .default({ steps: 1200, batchSize: 16, learningRate: 0.003, warmupSteps: 30, weightDecay: 0.01, gradientClip: 1, evalEvery: 100, checkpointEvery: 400, device: "gpu" }),
    domain: z
      .object({
        kind: z.enum(["abc", "none"]),
        samples: z.number().int().min(1).max(256).default(32),
        temperature: z.number().min(0).max(2).default(0.8),
        maxNewTokens: z.number().int().min(1).max(1024).default(320),
      })
      .strict()
      .default({ kind: "abc", samples: 32, temperature: 0.8, maxNewTokens: 320 }),
  })
  .strict()
  .superRefine((draft, context) => {
    if (draft.model.dModel % draft.model.heads !== 0) {
      context.addIssue({ code: "custom", path: ["model", "heads"], message: "dModel must divide evenly by the head count." });
    }
  });
export type PretrainingExperimentDraft = z.input<typeof pretrainingExperimentDraftSchema>;
export type PretrainingExperimentRequest = z.output<typeof pretrainingExperimentDraftSchema>;

const curvePoint = z.object({ step: z.number().int().positive(), loss: z.number().finite() }).strict();
const splitSummary = z.object({ documents: z.number().int().nonnegative(), sha256: digest, file: z.string().max(200) }).strict();
const rejection = z
  .object({ code: z.string().min(1).max(64), message: z.string().max(4000), details: z.record(z.string(), z.unknown()).default({}) })
  .strict();

const domainScores = z
  .object({
    samples: z.number().int().nonnegative(),
    syntaxValid: z.number().int().nonnegative(),
    barsComplete: z.number().int().nonnegative(),
    playable: z.number().int().nonnegative(),
    syntaxValidRate: z.number().min(0).max(1).nullable(),
    playableRate: z.number().min(0).max(1).nullable(),
    playableInterval95: z.tuple([z.number(), z.number()]).nullable(),
    memorizedFromTrain: z.number().int().nonnegative(),
    novelPlayable: z.number().int().nonnegative(),
    samplesSha256: digest.optional(),
    playback: z
      .array(
        z
          .object({
            index: z.number().int().nonnegative(),
            midi: z.string().max(100),
            midiSha256: digest,
            wav: z.string().max(100),
            wavSha256: digest,
            seconds: z.number().nonnegative(),
            check: z
              .object({ ok: z.boolean(), problems: z.array(z.string().max(500)).max(20), frames: z.number().int().nonnegative(), expectedFrames: z.number().int().nonnegative(), rms: z.number().nonnegative() })
              .strict(),
          })
          .strict(),
      )
      .max(16)
      .optional(),
  })
  .strict();

/** The worker's `report.json` (orvlet.pretraining-report v1). Completed and rejected runs share it. */
export const pretrainingReportSchema = z
  .object({
    format: z.literal("orvlet.pretraining-report"),
    version: z.literal(1),
    name: z.string().max(120),
    status: z.enum(["completed", "rejected"]),
    createdAt: z.string().max(40),
    seed: z.number().int().optional(),
    license: z.object({ spdxId: z.string().max(80), attribution: z.string().max(500), source: z.string().max(500) }).strict().optional(),
    corpus: z.record(z.string(), z.unknown()).optional(),
    splits: z.record(z.string(), splitSummary).optional(),
    splitInfo: z.object({ duplicatesRemoved: z.number().int().nonnegative(), nearDuplicateDocumentsGrouped: z.number().int().nonnegative() }).strict().optional(),
    tokenizer: z
      .object({
        file: z.string(),
        sha256: digest,
        vocabSize: z.number().int().positive(),
        merges: z.number().int().nonnegative(),
        trainedOnSplitSha256: digest,
        trainBytesPerToken: z.number().positive(),
        validationBytesPerToken: z.number().positive(),
        validationToTrainCompressionRatio: z.number().nonnegative(),
      })
      .strict()
      .optional(),
    tokens: z.record(z.string(), z.number().int().nonnegative()).optional(),
    architecture: z
      .object({
        contextLength: z.number().int().positive(),
        dModel: z.number().int().positive(),
        layers: z.number().int().positive(),
        heads: z.number().int().positive(),
        feedForward: z.number().int().positive(),
        vocabSize: z.number().int().positive(),
        parameters: z.number().int().positive(),
        type: z.literal("decoder-only-transformer"),
      })
      .strict()
      .optional(),
    manifest: z.object({ file: z.string(), sha256: digest }).strict().optional(),
    training: z
      .object({
        steps: z.number().int().positive(),
        batchSize: z.number().int().positive(),
        learningRate: z.number().positive(),
        warmupSteps: z.number().int().nonnegative(),
        weightDecay: z.number().nonnegative(),
        gradientClip: z.number().positive(),
        evalEvery: z.number().int().positive(),
        checkpointEvery: z.number().int().positive(),
        device: z.enum(["cpu", "gpu"]),
        startedFromStep: z.number().int().nonnegative(),
        resumedFromCheckpoint: z.string().nullable(),
        trainCurve: z.array(curvePoint).max(5000),
        validationCurve: z.array(curvePoint).max(5000),
        checkpoints: z.array(z.object({ step: z.number().int().positive(), directory: z.string(), modelSha256: digest }).strict()).max(500),
        bestValidationPoint: curvePoint.optional(),
        elapsedSeconds: z.number().nonnegative(),
      })
      .strict()
      .optional(),
    heldOut: z
      .object({
        validationLoss: z.number().finite(),
        validationTokens: z.number().int().nonnegative(),
        validationPerplexity: z.number().finite(),
        validationBitsPerToken: z.number().finite(),
        validationBitsPerByte: z.number().finite(),
        testLoss: z.number().finite().nullable(),
        testTokens: z.number().int().nonnegative(),
        baselines: z.object({ uniformLoss: z.number().finite(), unigramLoss: z.number().finite(), untrainedModelLoss: z.number().finite() }).strict(),
        improvementOverUniform: z.number().finite(),
        improvementOverUnigram: z.number().finite(),
        improvementOverUntrained: z.number().finite(),
      })
      .strict()
      .optional(),
    reload: z
      .object({
        modelSha256: digest,
        tokenizerSha256: digest,
        inMemoryValidationLoss: z.number().finite(),
        reloadedValidationLoss: z.number().finite(),
        lossDelta: z.number().finite().nonnegative(),
        greedyOutputsMatch: z.boolean(),
        ok: z.boolean(),
      })
      .strict()
      .optional(),
    domain: z
      .union([
        z.object({ kind: z.literal("none") }).strict(),
        z
          .object({
            kind: z.literal("abc"),
            temperature: z.number(),
            maxNewTokens: z.number().int().positive(),
            trained: domainScores,
            untrained: domainScores.nullable(),
            validationDocumentsPlayableRate: z.number().min(0).max(1).nullable(),
            claim: z.string().max(500),
          })
          .strict(),
      ])
      .optional(),
    artifacts: z.record(z.string().max(300), digest).optional(),
    environment: z.object({ python: z.string().max(40), mlx: z.string().max(40).nullable() }).strict().optional(),
    rejections: z.array(rejection).max(20),
    warnings: z.array(z.string().max(1000)).max(20),
    notEstablished: z.array(z.string().max(500)).max(10),
  })
  .strict();
export type PretrainingReport = z.infer<typeof pretrainingReportSchema>;

/** The worker's `verification.json` from `verify-pretrain`. */
export const pretrainingVerificationSchema = z
  .object({
    ok: z.boolean(),
    findings: z.array(z.object({ code: z.string().max(64), message: z.string().max(1000) }).strict()).max(50),
    measurements: z.record(z.string(), z.number().finite()).default({}),
    verifiedAt: z.string().max(40),
  })
  .strict();
export type PretrainingVerification = z.infer<typeof pretrainingVerificationSchema>;

/** Main's own re-hash of every artifact the report names (the worker never writes this file). */
export const pretrainingAttestationSchema = z
  .object({
    format: z.literal("orvlet.pretraining-attestation"),
    version: z.literal(1),
    reportSha256: digest,
    artifacts: z.record(z.string().max(300), digest),
    attestedAt: z.number().int().nonnegative(),
  })
  .strict();
export type PretrainingAttestation = z.infer<typeof pretrainingAttestationSchema>;

export interface PretrainingExperimentView {
  readonly id: string;
  readonly path: string;
  readonly report: PretrainingReport;
  /** True when Main re-hashed every named artifact and every digest matched the report. */
  readonly attested: boolean;
  /** Why attestation is absent or no longer holds. */
  readonly attestationProblem?: string;
  readonly verification?: PretrainingVerification;
  /** Present only for an experiment that ran on an explicitly selected external provider. */
  readonly route?: PretrainingRouteRecord;
}

/** What a finished or rejected report means in one sentence, for the Train tab. */
export function describePretrainingReport(report: PretrainingReport): string {
  if (report.status === "rejected") {
    const first = report.rejections[0];
    return first ? `Rejected (${first.code}): ${first.message}` : "Rejected.";
  }
  const held = report.heldOut;
  if (!held) return "Completed without held-out measurements.";
  const domain = report.domain?.kind === "abc" ? ` ${report.domain.trained.playable}/${report.domain.trained.samples} generated tunes are playable notation.` : "";
  return `Held-out loss ${held.validationLoss.toFixed(3)} (untrained ${held.baselines.untrainedModelLoss.toFixed(3)}, unigram ${held.baselines.unigramLoss.toFixed(3)}).${domain}`;
}
