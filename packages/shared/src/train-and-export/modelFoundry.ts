import { z } from "zod";

/**
 * Orvlet Sovereign Model Foundry (specs/model-foundry.md): runtime-validated shared contracts
 * across all nine Foundry pillars for Model Studio UI, Desktop Main IPC, Services, and CLI.
 */
export const FOUNDRY_OS_FAMILIES = ["macos", "windows", "linux"] as const;
export type FoundryOsFamily = (typeof FOUNDRY_OS_FAMILIES)[number];

export const FOUNDRY_BACKENDS = ["mlx_metal", "cuda", "rocm", "vulkan", "directml", "cpu"] as const;
export type FoundryBackend = (typeof FOUNDRY_BACKENDS)[number];

export const FOUNDRY_DENSE_VAL_BUCKETS = [
  "code",
  "math",
  "textbook",
  "swift6_metal4",
  "fim",
  "json",
] as const;
export type FoundryDenseValBucket = (typeof FOUNDRY_DENSE_VAL_BUCKETS)[number];

export const FOUNDRY_NONCE_LANGUAGES = [
  "python",
  "sqlite",
  "c",
  "cpp",
  "rust",
  "swift6",
  "metal4",
] as const;
export type FoundryNonceLanguage = (typeof FOUNDRY_NONCE_LANGUAGES)[number];

export const FOUNDRY_KD_LOSSES = ["skew_jsd", "reverse_kl", "forward_kl", "uld_wasserstein"] as const;
export type FoundryKdLoss = (typeof FOUNDRY_KD_LOSSES)[number];

export const FOUNDRY_CUDA_SM_ARCHES = ["sm_80", "sm_86", "sm_89", "sm_90", "sm_100"] as const;
export type FoundryCudaSmArch = (typeof FOUNDRY_CUDA_SM_ARCHES)[number];

export const FOUNDRY_EXPORT_RUNTIMES = ["macos_metal4_cli", "cross_os_sse_server", "bare_metal_cpp20_simd"] as const;
export type FoundryExportRuntime = (typeof FOUNDRY_EXPORT_RUNTIMES)[number];

export const FOUNDRY_GGUF_DTYPES = ["F32", "F16", "BF16"] as const;
export type FoundryGgufDtype = (typeof FOUNDRY_GGUF_DTYPES)[number];

export const FOUNDRY_PILLAR_IDS = [
  "doctor",
  "decon",
  "pretrain",
  "diloco",
  "distill",
  "posttrain",
  "upcycle",
  "export",
  "evaluate",
] as const;
export type FoundryPillarId = (typeof FOUNDRY_PILLAR_IDS)[number];

const hostProfileInputSchema = z
  .object({
    archetypeId: z.string().min(1).max(120).optional(),
    osFamily: z.enum(FOUNDRY_OS_FAMILIES).optional(),
    backend: z.enum(FOUNDRY_BACKENDS).optional(),
    chipLabel: z.string().min(1).max(120).optional(),
    memoryGib: z.number().positive().max(2048).optional(),
    vramGib: z.number().nonnegative().max(1024).optional(),
    cpuCores: z.number().int().min(1).max(512).optional(),
    nvmeFreeGib: z.number().nonnegative().max(65536).optional(),
    isLaptop: z.boolean().optional(),
    thunderboltPresent: z.boolean().optional(),
    thunderboltMtu: z.number().int().min(576).max(9000).optional(),
    ompThreads: z.number().int().min(1).max(512).optional(),
    cudaSmArch: z.enum(FOUNDRY_CUDA_SM_ARCHES).optional(),
  })
  .strict();

const upcycleShapeSchema = z
  .object({
    dModel: z.number().int().min(64).max(32768),
    nLayers: z.number().int().min(1).max(256),
    nHeads: z.number().int().min(1).max(256),
    nKvHeads: z.number().int().min(1).max(256),
    headDim: z.number().int().min(16).max(512),
    dFf: z.number().int().min(64).max(131072),
    vocabSize: z.number().int().min(256).max(524288),
    mtpHeads: z.number().int().min(0).max(16).default(4),
    shortConvK: z.number().int().min(1).max(16).default(4),
    gqaOutputGate: z.boolean().default(true),
    nExperts: z.number().int().min(0).max(256).default(0),
    dFfShared: z.number().int().min(0).max(131072).default(0),
    dFfExpert: z.number().int().min(0).max(131072).default(0),
  })
  .strict();

const mixqKlInputSchema = z
  .object({
    modelId: z.string().min(1).max(200).optional(),
    samples: z
      .array(
        z
          .object({
            bf16Logits: z.array(z.number().finite()).min(1).max(4096),
            quantLogits: z.array(z.number().finite()).min(1).max(4096),
          })
          .strict(),
      )
      .min(1)
      .max(1024),
    residentGib: z.number().nonnegative().max(4096),
    pleTableGib: z.number().nonnegative().max(4096),
  })
  .strict();

const fourWayShardPlanInputSchema = z
  .object({
    modelId: z.string().min(1).max(200),
    languageShards: z.number().int().min(1).max(64),
    backboneGib: z.number().nonnegative().max(4096),
    pleTableGib: z.number().nonnegative().max(4096),
    visionShardsMib: z.number().nonnegative().max(262_144),
    mtpQuantProfile: z.enum(["4bit-g32-speed", "8bit-g64-quality", "bf16-raw"]),
    mtpSourceSha: z.string().min(4).max(64).optional(),
  })
  .strict();

const fm54CompressionGateSchema = z
  .object({
    requestedMode: z.enum(["w8-ptq", "w8-qat", "w4-ptq", "w4-qat"]),
    denseParentScore: z.number().finite(),
    candidateScore: z.number().finite(),
    w8PtqControlScore: z.number().finite().optional(),
    postHocAbsoluteFloor: z.number().finite().optional(),
    maxAllowedParentDrop: z.number().nonnegative().optional(),
    redundantW8QatTolerance: z.number().nonnegative().optional(),
    parameterBillions: z.number().positive().optional(),
    mlpBits: z.number().int().min(1).max(16).optional(),
    terminalEosRefLogits: z.array(z.number().finite()).min(1).max(4096).optional(),
    terminalEosCandLogits: z.array(z.number().finite()).min(1).max(4096).optional(),
    maxTerminalEosKl: z.number().nonnegative().optional(),
    devCandidatesEvaluated: z.number().int().min(0),
    preRegisteredDevBudget: z.number().int().min(0),
    disclosedCandidateHistoryCount: z.number().int().min(0),
    disposition: z.enum(["RELEASE_CANDIDATE", "CARRIER_ONLY"]).optional(),
    attemptRelease: z.boolean().optional(),
  })
  .strict();

const spdxArtifactSchema = z
  .object({
    artifactName: z.string().min(1).max(256),
    spdxId: z.string().min(1).max(128),
    verbatimLicenseText: z.string().min(1).max(65_536),
    sourceRepository: z.string().max(512).optional(),
  })
  .strict();

const packagerSelfTestSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            path: z.string().min(1).max(512),
            content: z.string().max(120_000),
            syntaxValid: z.boolean().optional(),
          })
          .strict(),
      )
      .max(128),
    negativeControlSlaRejected: z.boolean(),
  })
  .strict();

const posttrainFactoryGatesSchema = z
  .object({
    massiveActivationOptimizer: z
      .object({
        rmsNormLrScale: z.number().finite(),
        embedTokensLrScale: z.number().finite(),
        qkvBiasLrScale: z.number().finite(),
        forwardSelfKlActive: z.boolean(),
        weightDecay: z.number().finite(),
        adamwBiasCorrection: z.boolean(),
      })
      .strict()
      .optional(),
    rawFimProvenance: z
      .object({
        modelId: z.string().min(1).max(256),
        baseModel: z.string().max(256).optional(),
        chatTemplateJinja: z.string().max(65_536).nullable().optional(),
      })
      .strict()
      .optional(),
    hybridMoeQlora: z
      .object({
        allParameters: z.array(z.string().min(1).max(256)).min(1).max(4096),
        requestedTrainableOverrides: z.array(z.string().min(1).max(256)).max(1024).optional(),
        unloadNonTrainingResidentSeats: z.boolean().optional(),
      })
      .strict()
      .optional(),
    postTrainingPipeline: z
      .object({
        stages: z
          .array(
            z
              .object({
                kind: z.enum(["sft-lora", "merge-sft-lora", "ld-alpha-dpo", "specopd-refit"]),
                ldAlpha: z.number().finite().optional(),
              })
              .strict(),
          )
          .min(1)
          .max(16),
        baselineAcceptancePct: z.number().finite(),
        postTrainAcceptancePct: z.number().finite(),
        tokPerCycle: z.number().finite(),
        kflashToolBoundaryParityOk: z.boolean().optional(),
        attemptPromotionWithoutRefit: z.boolean().optional(),
      })
      .strict()
      .optional(),
    crossConverterMerge: z
      .object({
        baseRmsNorm: z.array(z.number().finite()).min(1).max(4096),
        donorRmsNorm: z.array(z.number().finite()).min(1).max(4096),
        donorConvention: z.enum(["mlx_direct", "hf_zero_centered"]).optional(),
        normalizeDonorZeroCentered: z.boolean().optional(),
        skipRmsNormMerge: z.boolean().optional(),
        maxRmsNormRelL2: z.number().nonnegative().optional(),
        preQuantTop8Experts: z.array(z.array(z.number().int().min(0)).length(8)).min(1).max(512),
        postQuantTop8Experts: z.array(z.array(z.number().int().min(0)).length(8)).min(1).max(512),
        minTop8Overlap: z.number().min(0).max(1).optional(),
        singlePassFp32ToQ4: z.boolean().optional(),
        routersNormsEmbeddingsFrozen: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const modelFoundryActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("overview") }).strict(),
  z
    .object({
      kind: z.literal("doctor"),
      host: hostProfileInputSchema.optional(),
      peerCount: z.number().int().min(1).max(8).default(2),
    })
    .strict(),
  z
    .object({
      kind: z.literal("decon"),
      documents: z.array(z.string().max(120_000)).min(1).max(256),
      benchmarks: z
        .array(
          z
            .object({
              suite: z.string().min(1).max(64),
              id: z.string().min(1).max(128),
              text: z.string().min(1).max(120_000),
            })
            .strict(),
        )
        .max(256)
        .default([]),
      maxDocTokens: z.number().int().min(256).max(32768).default(8192),
      fimRate: z.number().min(0).max(1).default(0.35),
      seed: z.number().int().min(0).max(2_147_483_647).default(20261209),
    })
    .strict(),
  z
    .object({
      kind: z.literal("pretrain"),
      targetBackend: z.enum(FOUNDRY_BACKENDS).default("mlx_metal"),
      cudaSmArch: z.enum(FOUNDRY_CUDA_SM_ARCHES).optional(),
      layers: z.number().int().min(4).max(128).default(24),
      embedScale: z.number().positive().max(128).default(1.0),
      initStd: z.number().positive().max(2.0).default(0.02),
      softMtpEveryN: z.number().int().min(1).max(8).default(2),
      sampleDocLengths: z.array(z.number().int().min(2).max(128)).min(2).max(8).default([6, 5, 7]),
      laptopPowerSoftW: z.number().int().min(25).max(350).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("diloco"),
      nodes: z
        .array(
          z
            .object({
              nodeId: z.string().min(1).max(64),
              osFamily: z.enum(FOUNDRY_OS_FAMILIES),
              backend: z.enum(FOUNDRY_BACKENDS),
              stepSeconds: z.number().positive().max(120),
              linkGbps: z.number().positive().max(400).default(20),
              online: z.boolean().default(true),
              normRatio: z.number().nonnegative().max(10_000).default(1.0),
              hasNonFinite: z.boolean().default(false),
            })
            .strict(),
        )
        .min(2)
        .max(8),
      roundIndex: z.number().int().min(1).max(10_000).default(1),
      targetRoundSeconds: z.number().positive().max(3600).default(540),
      compression: z.enum(["none", "zlib"]).default("none"),
      prevValCe: z.number().positive().max(100).default(5.8),
      candidateValCe: z.number().positive().max(100).default(5.74),
    })
    .strict(),
  z
    .object({
      kind: z.literal("distill"),
      loss: z.enum(FOUNDRY_KD_LOSSES).default("skew_jsd"),
      beta: z.number().min(0.05).max(0.95).default(0.1),
      temperature: z.number().positive().max(10).default(1.5),
      alphaKd: z.number().min(0).max(1).default(0.5),
      topK: z.number().int().min(4).max(128).default(32),
      vocabSize: z.number().int().min(64).max(131072).default(65536),
      maxThinkTokens: z.number().int().min(32).max(2048).default(384),
      sampleTrace: z.string().max(16_000).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("posttrain"),
      language: z.enum(FOUNDRY_NONCE_LANGUAGES).default("python"),
      candidateOutput: z.string().max(16_000).optional(),
      simulateEarlyExitForgery: z.boolean().default(false),
      batchSize: z.number().int().min(4).max(512).default(64),
      soupAlpha: z.number().min(0).max(1).default(0.5),
      factoryGates: posttrainFactoryGatesSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("upcycle"),
      source: upcycleShapeSchema,
      target: upcycleShapeSchema,
      mode: z.enum(["hyperclone", "llama_pro", "sparse_moe"]).default("hyperclone"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("export"),
      runtime: z.enum(FOUNDRY_EXPORT_RUNTIMES).default("macos_metal4_cli"),
      targetContext: z.enum(["4k", "16k", "32k", "128k"]).default("32k"),
      useQuarotHadamard: z.boolean().default(true),
      packageAShield: z.boolean().default(true),
      kvQuant: z.enum(["fp16", "q8_0"]).default("q8_0"),
      autoK: z.boolean().default(true),
      jsonMode: z.boolean().default(false),
      mixqKl: mixqKlInputSchema.optional(),
      fourWayShards: fourWayShardPlanInputSchema.optional(),
      compressionGate: fm54CompressionGateSchema.optional(),
      spdxProvenance: z.array(spdxArtifactSchema).max(64).optional(),
      packagerSelfTest: packagerSelfTestSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("evaluate"),
      prompt: z.string().min(1).max(8000),
      filePaths: z.array(z.string().max(512)).max(64).default([]),
      ggufDtype: z.enum(FOUNDRY_GGUF_DTYPES).default("F32"),
      baselinePasses: z.array(z.boolean()).max(500).default([]),
      candidatePasses: z.array(z.boolean()).max(500).default([]),
      sampleSource: z.string().max(16_000).optional(),
    })
    .strict(),
]);

export type ModelFoundryAction = z.infer<typeof modelFoundryActionSchema>;

export const modelFoundryRequestSchemas = [
  z
    .object({
      op: z.literal("modelFoundry"),
      action: modelFoundryActionSchema,
    })
    .strict(),
] as const;

export type ModelFoundryRequest = z.infer<(typeof modelFoundryRequestSchemas)[number]>;

export interface FoundryPillarSummary {
  readonly id: FoundryPillarId;
  readonly title: string;
  readonly subtitle: string;
  readonly pureCpuReady: boolean;
  readonly highlights: readonly string[];
}

export interface ModelFoundryResponse {
  readonly schema: "orvlet.model_foundry.v1";
  readonly action: ModelFoundryAction["kind"];
  readonly pureCpuOnly: true;
  readonly gpuTouched: false;
  readonly computedAt: string;
  readonly summary: string;
  readonly passed: boolean;
  readonly pillars?: readonly FoundryPillarSummary[];
  readonly payload: Readonly<Record<string, unknown>>;
}
