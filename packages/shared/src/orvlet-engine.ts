import { orvletEngineCacheActionSchema, orvletEngineCacheResultSchema } from "./orvlet-engine-cache-actions.js";
export * from "./orvlet-engine-cache-actions.js";
import { modelPlanCalibrationTargetSchema, modelPlanCalibrationShapeSchema, modelPlanCalibrationPointSchema } from "./model-plan-calibration.js";
import { orvletEngineMemoryLimitBytesSchema, orvletEngineCacheLimitBytesSchema, orvletEngineWiredLimitBytesSchema } from "./orvlet-engine-memory-controls-v153-row-1186.js";
import { orvletEngineFreeMemoryMarginBytesSchema } from "./orvlet-engine-router-margin-row2544.js";
import { modelSignatureRequestSchema, modelSignatureViewSchema } from "./model-signatures.js";
import { orvletEngineUsageSchema } from "./orvlet-engine-usage.js";
import { orvletChatTemplateEditSchema, orvletChatTemplateViewSchema, orvletChatTemplatePreviewSchema } from "./orvlet-engine-templates.js";
import {
  orvletEngineQuantizationMatrixReceiptSchema,
  orvletEngineQuantizationMatrixRequestSchema,
} from "./orvlet-engine-quantization-matrix.js";
import { orvletEngineApiEpochSchema, orvletEngineApiKeySchema, orvletEngineApiSnapshotSchema, orvletEngineExampleRequestSchema, orvletEngineExampleResultSchema } from "./orvlet-engine-api.js";
/* eslint-disable max-lines -- Wave 8 integration: the Host↔Main engine message schemas are one validated contract; wave 8 added LAN sharing, presets, benchmark and images to it. */
/**
 * The Orvlet Engine: the bundled local inference helper that Electron Main supervises
 * (specs/orvlet-engine.md). This module holds the runtime-validated shapes of
 *
 * - the engine's control channel (newline-delimited JSON on its stdin and stdout), and
 * - the private Host ↔ Main messages through which a window's Host asks Main about the engine.
 *
 * Ordinary renderer-facing state never contains the engine token. Request-scoped model
 * authentication and explicit expected-epoch API key reveal are the only token-bearing replies.
 */
import { z } from "zod";
import { orvletEngineTuningRequestSchema, orvletEngineTuningViewSchema } from "./orvlet-engine-tuning.js";
import { memoryLeaseHostRequestSchema, memoryLeaseHostResultSchema } from "./memory-lease-broker.js";
import { engineImageOptionsSchema } from "./engine-image-options.js";
import { orvletEngineAttentionKernelSchema } from "./orvlet-engine-attention-kernel.js";
import { orvletVisionResidencyPolicySchema, orvletVisionResidencyTelemetrySchema } from "./orvlet-engine-vision-residency.js";
import { modelLibraryFoldersSchema, modelLibraryFolderStatusSchema } from "./model-library-folders.js";
import { orvletEnginePromptCacheEncryptionSchema } from "./orvlet-engine-prompt-cache-key.js";
import {
  orvletEngineLanCertificatePemSchema,
  orvletEngineLanKeySchema,
  orvletEngineLanNamedKeyCreateSchema,
  orvletEngineLanNamedKeyNameSchema,
  orvletEngineLanPasskeyAuthenticationOptionsSchema,
  orvletEngineLanPasskeyCredentialSchema,
  orvletEngineLanPasskeyFinishAuthenticationSchema,
  orvletEngineLanPasskeyFinishRegistrationSchema,
  orvletEngineLanPasskeyRegistrationOptionsSchema,
  orvletEngineLanPasskeySessionResultSchema,
  orvletEngineLanPasskeyStatusSchema,
  orvletEngineLanStartRequestSchema,
  orvletEngineLanViewSchema,
} from "@orvlet/shared/orvlet-engine-lan";
import {
  orvletEngineApiKeyCreateSchema,
  orvletEngineApiKeysPortSchema,
  orvletEngineApiKeysViewSchema,
  orvletEngineNamedKeyIdSchema,
  orvletEngineNamedKeySchema,
} from "@orvlet/shared/orvlet-engine-api-keys";
import { orvletEngineApiToolsEventSchema } from "@orvlet/shared/engine-api-tools";
import { orvletEngineApiVideosEventSchema } from "@orvlet/shared/engine-api-videos";
import { agentLauncherProtocolSchema, agentLauncherTargetIdSchema } from "./agentLauncherCatalog.js";
import { ORVLET_AGENT_KEY_PATTERN } from "./orvlet-engine-agent-keys.js";
import {
  orvletEngineTopologyTuneReceiptSchema,
  orvletEngineTopologyTuneRequestSchema,
} from "./orvlet-engine-topology-tuning.js";
import {
  orvletEngineAdditionalLoadFields,
  orvletEnginePerformanceFields,
  orvletEngineBenchmarkReceiptSchema,
  orvletEngineMtpTuneRequestSchema,
  orvletEngineMtpTuneReceiptSchema,
  orvletEngineDraftTreeCalibrationSchema,
  orvletEngineAdapterIdSchema,
  orvletEngineAdapterStackSchema,
  orvletEngineKvBitsSchema,
  orvletEngineKvKeyBitsSchema,
  orvletEngineKvValueBitsSchema,
  orvletEngineKvValueModeSchema,
  orvletEngineFusedDecodeSchema,
  orvletEngineKvCacheModeSchema,
  orvletEnginePresetsSchema,
  orvletEngineSelfSpeculationSchema,
  orvletEngineWeightBitsSchema,
} from "@orvlet/shared/orvlet-engine-runtime";

/** The provider template whose base URL and credential follow the running engine. */
export const ORVLET_ENGINE_TEMPLATE_ID = "orvlet-engine";
/**
 * The base URL stored for Orvlet Engine providers. Port 0 is never a real endpoint: requests are
 * sent to the running engine's endpoint, which the Host supplies per request. A request that does
 * not get one fails to connect instead of reaching another server.
 */
export const ORVLET_ENGINE_PLACEHOLDER_BASE_URL = "http://127.0.0.1:0/v1";
export const ORVLET_ENGINE_PROTOCOL_VERSION = 1;
/** Owner-only serving-window admission; no prompt text or credentials cross this shape. */
export const orvletContextAdmissionRequestSchema = z.object({
  model: z.string().min(1).max(2048),
  requiredContextTokens: z.number().int().positive().max(1_048_576),
}).strict();
export const orvletContextAdmissionResultSchema = z.object({
  model: z.string().min(1).max(2048),
  outcome: z.enum(["unchanged", "expanded", "refused"]),
  previousContextTokens: z.number().int().positive(),
  contextTokens: z.number().int().positive(),
  trainedContextTokens: z.number().int().positive(),
  reason: z.string().min(1).max(4096).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.contextTokens > value.trainedContextTokens ||
      (value.outcome === "expanded" ? value.contextTokens <= value.previousContextTokens
        : value.contextTokens !== value.previousContextTokens) ||
      (value.outcome === "refused" && !value.reason)) {
    ctx.addIssue({ code: "custom", message: "Invalid context-admission outcome" });
  }
});
export type OrvletContextAdmissionResult = z.infer<typeof orvletContextAdmissionResultSchema>;
/** 256 random bits as lowercase hexadecimal, chosen by Main for each engine process. */
export const orvletEngineTokenSchema = z.string().regex(/^[0-9a-f]{64}$/u);

const byteCount = z.number().int().nonnegative();

export const orvletEngineDraftHeadSelfTrainingStatusSchema = z
  .object({
    enabled: z.boolean(),
    state: z.enum(["disabled", "idle", "training", "paused"]),
    modelId: z.string().max(2048).nullish(),
    checkpointIdentity: z.string().max(4096).nullish(),
    supported: z.boolean(),
    unsupportedReason: z.string().max(1024).nullish(),
    corpusSamples: z.number().int().nonnegative(),
    corpusTokens: z.number().int().nonnegative(),
    corpusDiskBytes: byteCount,
    roundsCompleted: z.number().int().nonnegative(),
    baselineAcceptance: z.number().min(0).max(1).nullish(),
    shippedAcceptance: z.number().min(0).max(1).nullish(),
    acceptanceDelta: z.number().min(-1).max(1).nullish(),
    lastRoundAcceptance: z.number().min(0).max(1).nullish(),
    activeDraftHead: z.boolean(),
    verificationMode: z.enum(["batched", "exact"]).nullish(),
    liveProposed: z.number().int().nonnegative(),
    liveAccepted: z.number().int().nonnegative(),
    storedCheckpoints: z.number().int().nonnegative(),
    storedDiskBytes: byteCount,
  })
  .passthrough();
export type OrvletEngineDraftHeadSelfTrainingStatus = z.infer<typeof orvletEngineDraftHeadSelfTrainingStatusSchema>;

/** Public-API contention-gated hybrid ANE + GPU accelerator preferences (specs/hybrid-ane-gpu-acceleration.md). */
export const orvletHybridAccelerationModeSchema = z.enum(["auto", "off"]);
export type OrvletHybridAccelerationMode = z.infer<typeof orvletHybridAccelerationModeSchema>;

export const orvletHybridAccelerationPreferencesSchema = z
  .object({
    mode: orvletHybridAccelerationModeSchema.default("auto").catch("auto"),
    fp8ValueIsland: z.boolean().default(true).catch(true),
    qkScratchpadCoalescing: z.boolean().default(true).catch(true),
    splitDecodeGpuKeepAlive: z.boolean().default(true).catch(true),
  })
  .strict();
export type OrvletHybridAccelerationPreferences = z.infer<typeof orvletHybridAccelerationPreferencesSchema>;

export const orvletHybridAccelerationPatchSchema = z
  .object({
    mode: orvletHybridAccelerationModeSchema.optional(),
    fp8ValueIsland: z.boolean().optional(),
    qkScratchpadCoalescing: z.boolean().optional(),
    splitDecodeGpuKeepAlive: z.boolean().optional(),
  })
  .strict();
export type OrvletHybridAccelerationPatch = z.infer<typeof orvletHybridAccelerationPatchSchema>;

export const DEFAULT_ORVLET_HYBRID_ACCELERATION_PREFERENCES: OrvletHybridAccelerationPreferences = {
  mode: "auto",
  fp8ValueIsland: true,
  qkScratchpadCoalescing: true,
  splitDecodeGpuKeepAlive: true,
};

/** Normalizes persisted or partial hybrid-acceleration settings without resetting sibling keys. */
export function normalizeOrvletHybridAccelerationPreferences(
  raw: unknown,
): OrvletHybridAccelerationPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_ORVLET_HYBRID_ACCELERATION_PREFERENCES };
  }
  const input = raw as Record<string, unknown>;
  return {
    mode: input.mode === "off" ? "off" : "auto",
    fp8ValueIsland: typeof input.fp8ValueIsland === "boolean" ? input.fp8ValueIsland : true,
    qkScratchpadCoalescing:
      typeof input.qkScratchpadCoalescing === "boolean" ? input.qkScratchpadCoalescing : true,
    splitDecodeGpuKeepAlive:
      typeof input.splitDecodeGpuKeepAlive === "boolean" ? input.splitDecodeGpuKeepAlive : true,
  };
}

export const orvletHybridAccelerationChipFamilySchema = z.enum([
  "m1",
  "m2",
  "m3",
  "m4",
  "m5",
  "m6",
  "a18pro",
  "unknown",
]);
export type OrvletHybridAccelerationChipFamily = z.infer<typeof orvletHybridAccelerationChipFamilySchema>;

/** Live telemetry reported by `orvlet-engine` for the hybrid ANE + GPU accelerator pipeline. */
export const orvletHybridAccelerationStatusSchema = z
  .object({
    chipFamily: orvletHybridAccelerationChipFamilySchema,
    hasNativeFP8TensorOps: z.boolean(),
    aneAvailable: z.boolean(),
    mode: orvletHybridAccelerationModeSchema.optional(),
    fp8ValueIsland: z.boolean().optional(),
    qkScratchpadCoalescing: z.boolean().optional(),
    splitDecodeGpuKeepAlive: z.boolean().optional(),
    active: z.boolean(),
    fp8VBytesSaved: byteCount,
    gqaReadReduction: z.number().finite().nonnegative(),
    keepAliveActive: z.boolean(),
    keepAliveSuppressedReason: z.string().max(128).nullish(),
    pairedSpeedupRatio: z.number().finite().nonnegative().nullish(),
    contentionGateReason: z.string().max(512).nullish(),
  })
  .passthrough();
export type OrvletHybridAccelerationStatus = z.infer<typeof orvletHybridAccelerationStatusSchema>;

const orvletEngineW4a8ReceiptSchema = z.object({
  optedIn: z.boolean(),
  eligibleChip: z.boolean(),
  active: z.boolean(),
  gatePassed: z.boolean(),
  wrappedLayers: z.number().int().min(0),
  probedShapes: z.number().int().min(0),
  maxLogitDiff: z.number().nullish(),
  meanLogitDiff: z.number().nullish(),
  top1Match: z.boolean().nullish(),
  fallbackReason: z.string().max(1024).nullish(),
});

export const orvletEngineStatusSchema = z
  .object({
    state: z.enum(["idle", "loading", "ready", "busy"]),
    model: z
      .object({
        id: z.string().min(1).max(2048),
        name: z.string().max(2048),
        format: z.string().max(32),
        contextTokens: z.number().int().positive(),
        trainedContextTokens: z.number().int().positive().nullish(),
        weightsBytes: byteCount,
        loadedAt: z.number(),
        loadSeconds: z.number().nonnegative(),
        supportsTools: z.boolean(),
        /** Load settings: key/value precision in bits and the context the load asked for. */
        kvBits: z.number().int().positive().max(32).nullish(),
        kvKeyBits: orvletEngineKvKeyBitsSchema.nullish(),
        kvValueBits: orvletEngineKvValueBitsSchema.nullish(),
        kvValueMode: orvletEngineKvValueModeSchema.nullish(),
        ggufBatchSize: byteCount.nullish(),
        ggufMicroBatchSize: byteCount.nullish(),
        maxImageTokens: byteCount.nullish(),
        kvHotCacheMB: byteCount.nullish(),
        kvResidentBytes: byteCount.nullish(),
        kvSpilledBytes: byteCount.nullish(),
        kvSpill: z.object({
          pagesWritten: byteCount, pagesRead: byteCount, bytesWritten: byteCount, bytesRead: byteCount,
          prefetchHits: byteCount, waits: byteCount, waitSeconds: z.number().nonnegative(),
          evictions: byteCount, reloads: byteCount, maskedFallbacks: byteCount,
          readFailures: byteCount, writeFailures: byteCount, peakResidentBytes: byteCount,
        }).nullish(),
        smelt: z.object({ share: byteCount, residentExperts: byteCount, totalExperts: byteCount, droppedBytes: byteCount }).nullish(),
        fusedDecode: z.object({
          tuning: orvletEngineFusedDecodeSchema,
          kernels: z.array(z.object({ name: z.string().max(256), sha256: z.string().regex(/^[a-f0-9]{64}$/u), bytes: byteCount })).max(64),
          fusedForwards: byteCount, baseForwards: byteCount,
        }).nullish(),
        w4a8Prefill: orvletEngineW4a8ReceiptSchema.nullish(),
        /** Actual populated cache metadata from the latest completed serial MLX request. */
        observedKVPrecision: z.object({
          scope: z.literal("completed_serial_mlx_full_attention"),
          outputTokens: z.number().int().positive(),
          layers: z.array(z.object({
            index: z.number().int().nonnegative(),
            keyDType: z.enum(["float16", "bfloat16", "float32"]),
            valueDType: z.enum(["float16", "bfloat16", "float32"]),
            offset: z.number().int().positive(),
          })).min(1).max(4096).refine((layers) => layers.every((layer, index) => layer.index === index),
            "Observed KV layer indexes must be contiguous."),
        }).nullish(),
        /** Selected MLX key/value cache strategy. */
        kvCacheMode: orvletEngineKvCacheModeSchema.nullish(),
        requestedContextTokens: z.number().int().positive().nullish(),
        /** Presets and draft models (specs/orvlet-engine-runtime-parity.md). */
        alias: z.string().max(64).nullish(),
        keepLoaded: z.boolean().nullish(),
        idleUnloadSeconds: z.number().int().nonnegative().nullish(),
        draftModel: z.string().max(2048).nullish(),
        draftTokens: z.number().int().positive().max(64).nullish(),
        mtpDepth: z.number().int().positive().max(3).nullish(),
        mtpAcceptance: z.number().min(0).max(1).nullish(),
        /** The installed Gemma 4 assistant drafting for this target (row 1274). */
        mtpAssistant: z.string().max(2048).nullish(),
        /** A requested MTP depth this load does not use and why (specs/orvlet-engine-mtp-speculation.md). */
        mtpRequestedDepth: z.number().int().positive().max(3).nullish(),
        mtpUnavailable: z.string().max(1024).nullish(),
        /** A tuned depth measured on another Mac or other model files (row 505). */
        mtpTuningStale: z.enum(["device", "model"]).nullish(),
        /** GGUF self-speculation strategy and its accepted share (row 1224). */
        selfSpeculation: orvletEngineSelfSpeculationSchema.nullish(),
        selfSpeculationAcceptance: z.number().min(0).max(1).nullish(),
        draftAcceptance: z.number().min(0).max(1).nullish(),
        /** Rows 2435 / 2988: a text-diffusion model's denoising steps (block or full-canvas) and optional confidence threshold. */
        denoisingSteps: z.number().int().positive().max(4096).nullish(),
        denoisingThreshold: z.number().min(0).max(1).nullish(),
        /** A loaded DSpark draft's cumulative statistics (specs/orvlet-engine-dspark-speculation-row1583.md). */
        dspark: z
          .object({
            requests: z.number().int().nonnegative(),
            rounds: z.number().int().nonnegative(),
            proposedTokens: z.number().int().nonnegative(),
            acceptedTokens: z.number().int().nonnegative(),
            acceptanceRate: z.number().min(0).max(1),
            meanAcceptedLength: z.number().nonnegative(),
            meanScheduledLength: z.number().nonnegative(),
            meanPredictedAccepted: z.number().nonnegative(),
            tokensPerTargetCall: z.number().nonnegative(),
            positionAcceptance: z.array(z.number().min(0).max(1)).max(64),
            blockSize: z.number().int().positive().max(64),
          })
          .nullish(),
        /** Latest speculative decode summary; counts only, with no prompt or token data. */
        speculativeVerification: z
          .object({
            roundCount: z.number().int().nonnegative(),
            draftTokenCount: z.number().int().nonnegative(),
            acceptedDraftTokenCount: z.number().int().nonnegative(),
            rejectedDraftTokenCount: z.number().int().nonnegative(),
            targetModelCallCount: z.number().int().nonnegative(),
            draftModelCallCount: z.number().int().nonnegative(),
            targetVerifiedTokenCount: z.number().int().nonnegative(),
            emittedTokenCount: z.number().int().nonnegative(),
          })
          .nullish(),
        /** The trained adapter applied at load (specs/train-and-export.md). */
        adapter: z.string().max(64).nullish(),
        /** Row 2452: the GPU power cap this model applies while its requests run, in watts. */
        powerLimitWatts: z.number().int().min(2).max(1000).nullish(),
        /** GGUF continuous batching slots (specs/orvlet-engine-serving.md). */
        parallel: z.number().int().positive().max(8).nullish(),
        /** Stacked adapters with weights (specs/train-and-export.md, "Stacked adapters"). */
        adapters: z.array(z.object({ id: z.string().max(64), weight: z.number() }).passthrough()).max(4).nullish(),
        /** Flash attention the load asked for (specs/orvlet-engine-runtime-parity.md). */
        flashAttention: z.enum(["auto", "on", "off"]).nullish(),
        /** The kernel that setting resolved to in an executed graph (GGUF; specs/metal-flash-attention-toggle.md). */
        attentionKernel: orvletEngineAttentionKernelSchema.nullish(),
        /** Prompt tokens per prefill forward, when the load chose it. */
        prefillChunk: z.number().int().positive().max(2048).nullish(),
        /** GGUF context shift is on (specs/orvlet-engine-context-shift.md). */
        contextShift: z.boolean().nullish(),
        /** MLX compiled sampling graphs are on (specs/orvlet-engine-compiled-graph-cache-row-1111.md). */
        compiledGraphs: z.boolean().nullish(),
        /** Batch-invariant results are on for this parallel MLX load (row 1691). */
        batchInvariant: z.boolean().nullish(),
        /**
         * The MLX cache is paged (specs/orvlet-engine-paged-kv-row-1121.md), with the 16-token pages
         * that paged caches hold in the engine now (live requests and kept prompt caches).
         */
        pagedKVCache: z.boolean().nullish(),
        kvLivePages: z.number().int().nonnegative().nullish(),
        /**
         * Index pages the paged cache reserved for the whole serving context at load (row 2401).
         * The reservation costs page-table slots only; key/value blocks are committed as tokens
         * are written, so this stays constant while `kvLivePages` grows.
         */
        kvReservedPages: z.number().int().nonnegative().nullish(),
        /**
         * GGUF performance controls (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md): the
         * requested Metal layers (absent is all), the layers on Metal and in the model, the worker
         * threads, and memory mapping and locking as requested.
         */
        gpuLayers: z.number().int().nonnegative().max(1024).nullish(),
        offloadedLayers: z.number().int().nonnegative().max(1024).nullish(),
        layerCount: z.number().int().nonnegative().max(1024).nullish(),
        cpuThreads: z.number().int().positive().max(1024).nullish(),
        /**
         * Device topology (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md): decoder layers a
         * topology file placed on CPU buffers, and the host/Metal weight buffer bytes llama.cpp allocated.
         */
        cpuLayers: z.number().int().nonnegative().max(512).nullish(),
        hostWeightBytes: byteCount.nullish(),
        metalWeightBytes: byteCount.nullish(),
        /** Where the CPU layers came from (a preset map or the topology file) and why a tuned map was not used. */
        topologySource: z.enum(["preset", "file"]).nullish(),
        topologyTuningStale: z.enum(["device", "model"]).nullish(),
        /**
         * A GGUF cluster load's placement across this Mac and the paired worker Engines
         * (specs/orvlet-engine-distributed-inference-v153-row1197.md, row 502): per node, ggml's device,
         * the weight bytes it holds, the decoder layers llama.cpp assigned (half-open; -1 when none)
         * against the plan's range, and the compute memory the node reported before the load.
         */
        clusterPlacement: z
          .object({
            devices: z
              .array(
                z
                  .object({
                    device: z.string().max(64),
                    nodeID: z.string().max(128),
                    endpoint: z.string().max(64).nullish(),
                    weightBytes: byteCount,
                    firstLayer: z.number().int().min(-1).max(4096),
                    endLayerExclusive: z.number().int().min(-1).max(4096),
                    plannedFirstLayer: z.number().int().nonnegative().max(4096),
                    plannedEndLayerExclusive: z.number().int().nonnegative().max(4096),
                    availableMemoryBytes: byteCount,
                  })
                  .strict(),
              )
              .max(8),
            hostWeightBytes: byteCount,
            assignedLayers: z.number().int().nonnegative().max(8192),
            layerCount: z.number().int().nonnegative().max(4096),
          })
          .strict()
          .nullish(),
        mmap: z.enum(["auto", "on", "off"]).nullish(),
        mlock: z.boolean().nullish(),
        /** Adaptive draft length and the mean draft tokens proposed per round. */
        draftMinContinueProbability: z.number().min(0).max(1).nullish(),
        draftMinTokens: z.number().int().nonnegative().max(8).nullish(),
        draftMeanTokens: z.number().nonnegative().max(64).nullish(),
        /**
         * Qualified paged speculation (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md):
         * the load's page qualification and the last request's count-only receipt.
         */
        pagedSpeculation: z
          .object({
            pageSize: z.number().int().positive().max(4096),
            precision: z.string().max(16),
            fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
            targetLayers: z.number().int().positive().max(4096),
            draftLayers: z.number().int().positive().max(4096),
            requestReservationBytes: byteCount,
            lastRequest: z
              .object({
                outcome: z.enum(["completed", "cancelled", "failed", "refused"]),
                reusedPromptTokens: z.number().int().nonnegative(),
                reusedTargetPages: z.number().int().nonnegative(),
                reusedDraftPages: z.number().int().nonnegative(),
                ownedPages: z.number().int().nonnegative(),
                reservationBytes: byteCount,
                reservationReleased: z.boolean(),
                acceptedDraftTokens: z.number().int().nonnegative(),
                rejectedDraftTokens: z.number().int().nonnegative(),
              })
              .nullish(),
          })
          .nullish(),
        /**
         * MLX weight admission (row 1269, specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md):
         * every weight byte reserved, or dense weights plus a working-set floor of routed experts with
         * the rest paging from the mapped files; the reserved weight bytes and the streamable expert bytes.
         */
        weightResidency: z.enum(["resident", "streaming-routed-experts"]).nullish(),
        reservedWeightBytes: byteCount.nullish(),
        streamableExpertBytes: byteCount.nullish(),
        /** The bounded routed-expert cache of a streaming load (row 1269). */
        expertCache: z
          .object({
            capacityBytes: byteCount,
            residentBytes: byteCount,
            residentExperts: z.number().int().nonnegative(),
            hits: z.number().int().nonnegative(),
            misses: z.number().int().nonnegative(),
            readBytes: byteCount,
            evictions: z.number().int().nonnegative(),
            /** Read-ahead from the next layer's router prediction (row 1547). */
            prefetchedExperts: z.number().int().nonnegative().optional(),
            prefetchHits: z.number().int().nonnegative().optional(),
          })
          .nullish(),
        /**
         * Load-time weight quantization (specs/orvlet-engine-in-situ-quantization-row-1207.md): the
         * applied width and the measured resident parameter bytes; `weightsBytes` is then the
         * quantized size, not the source files.
         */
        isq: z
          .object({
            bits: z.union([z.literal(8), z.literal(4)]),
            groupSize: z.number().int().positive().max(1024),
            quantizedLayers: z.number().int().nonnegative(),
            sourceBytes: byteCount,
            residentBytes: byteCount,
            unquantizedBytes: byteCount,
            seconds: z.number().nonnegative(),
          })
          .nullish(),
        /** Dynamic on-demand vision encoder residency telemetry (`specs/on-demand-vision-residency.md`). */
        visionResidency: orvletVisionResidencyTelemetrySchema.nullish(),
      })
      .nullish(),
    loadingModel: z.string().max(2048).nullish(),
    embeddingModel: z.string().max(2048).nullish(),
    /** The image model loaded now (specs/orvlet-engine-images.md). */
    imageModel: z.string().max(2048).nullish(),
    memory: z.object({
      budgetBytes: byteCount,
      availableBytes: byteCount,
      reservedBytes: byteCount,
      /** Reservations outside Metal's working set (GGUF layers on the CPU). */
      reservedHostBytes: byteCount.nullish(),
      mlxActiveBytes: byteCount,
      mlxCacheBytes: byteCount,
      mlxPeakBytes: byteCount,
      mlxMemoryLimitBytes: byteCount.nullish(),
      mlxCacheLimitBytes: byteCount.nullish(),
      processFootprintBytes: byteCount.nullish(),
      physicalBytes: byteCount,
      /** The loaded model's key/value cache (engine monitor; an estimate). */
      kvCacheBytes: byteCount.nullish(),
      /** Bytes held by the loaded model's tensor buffers, apart from cache and scratch (row 2449). */
      modelTensorBytes: byteCount.nullish(),
      /** MLX memory in use beyond tensor buffers and the KV cache (row 2449). */
      scratchBytes: byteCount.nullish(),
      /** The engine process's cumulative storage reads and page-ins (row 1269). */
      processDiskReadBytes: byteCount.nullish(),
      processPageIns: z.number().int().nonnegative().nullish(),
    }),
    conditions: z.object({
      memoryPressure: z.number().int().min(0).max(2),
      thermalState: z.number().int().min(0).max(3),
      lowPowerMode: z.boolean(),
    }),
    /** Row 3010: the detected chip and the tuned defaults the engine applies (simulated profiles named). */
    chip: z
      .object({
        name: z.string().max(256),
        family: z.string().max(32),
        tier: z.string().max(16),
        isMacBookNeo: z.boolean(),
        simulated: z.boolean(),
        gpuCores: z.number().int().positive().nullish(),
        memoryBytes: byteCount.nullish(),
        perfLevel0Name: z.string().max(64).nullish(),
        perfLevel1Name: z.string().max(64).nullish(),
        hardwareCapabilities: z
          .object({
            perfLevel0Name: z.string().max(64).nullish(),
            perfLevel1Name: z.string().max(64).nullish(),
            superCores: z.number().int().nonnegative(),
            performanceClusterCores: z.number().int().nonnegative(),
            efficiencyClusterCores: z.number().int().nonnegative(),
            sme: z.boolean(),
            sme2: z.boolean(),
            sme2p1: z.boolean(),
            smeB16B16: z.boolean(),
            smeF16F16: z.boolean(),
            smeF64F64: z.boolean(),
            smeI16I64: z.boolean(),
            smeMaxSVLBytes: z.number().int().nonnegative(),
            bf16: z.boolean(),
            fp16: z.boolean(),
            i8mm: z.boolean(),
            dotProd: z.boolean(),
            fhm: z.boolean(),
            lse2: z.boolean(),
            wfxt: z.boolean(),
            mte4: z.boolean(),
            cpuFP8: z.boolean(),
            smeF8F16: z.boolean(),
            smeF8F32: z.boolean(),
            smeLUTv2: z.boolean(),
            gpuArchitecture: z.string().max(64),
            metalDeviceName: z.string().max(256).nullish(),
            supportsApple10: z.boolean(),
            supportsMetal4: z.boolean(),
            metal41TensorFormats: z.array(z.string().max(32)).max(16),
            mlxNAXActive: z.boolean(),
            llamaMetalAvailable: z.boolean(),
            llamaMetalTensorOps: z.boolean(),
            tf32Enabled: z.boolean(),
            maxRecommendedWorkingSetBytes: byteCount,
            maxBufferLengthBytes: byteCount,
          })
          .passthrough()
          .nullish(),
        tuning: z
          .object({
            weightBits: z.number().int().positive().max(16).nullish(),
            kvBits: z.number().int().positive().max(16).nullish(),
            kvGroupSize: z.number().int().positive().max(1024).nullish(),
            contextTokens: z.number().int().positive().nullish(),
            parallel: z.number().int().positive().max(8).nullish(),
            prefillChunk: z.number().int().positive().max(2048).nullish(),
            thermalStartsAtState: z.number().int().min(0).max(3),
            fairDutyCycle: z.number().min(0).max(1),
            seriousDutyCycle: z.number().min(0).max(1),
            criticalDutyCycle: z.number().min(0).max(1),
            reasons: z.array(z.string().max(512)).max(16),
          })
          .passthrough(),
      })
      .strict()
      .nullish(),
    requestsServed: z.number().int().nonnegative(),
    requestsWaiting: z.number().int().nonnegative(),
    /** Background requests among those waiting (specs/orvlet-engine-serving.md). */
    waitingBackground: z.number().int().nonnegative().nullish(),
    /** The GGUF or MLX batcher, when the loaded model serves requests together (`parallel` above one). */
    batching: z
      .object({
        slots: z.number().int().nonnegative(),
        running: z.number().int().nonnegative(),
        waiting: z.number().int().nonnegative(),
        peak: z.number().int().nonnegative(),
        steps: z.number().int().nonnegative(),
        sharedSteps: z.number().int().nonnegative(),
        sharedPromptTokens: z.number().int().nonnegative(),
        sharesPrefixes: z.boolean(),
        decodeRows: byteCount.nullish(), exclusiveForwards: byteCount.nullish(),
        sharedVerifySteps: byteCount.nullish(), peakVerifyRows: byteCount.nullish(), allocatedBytes: byteCount.nullish(),
        kvPool: z.object({ poolTokens: byteCount, usedCells: byteCount, freeCells: byteCount, pagedOut: byteCount, pagedIn: byteCount }).passthrough().nullish(),
      })
      .passthrough()
      .nullish(),
    promptReuse: z.boolean(),
    retainedPromptTokens: z.number().int().nonnegative(),
    lastReusedPromptTokens: z.number().int().nonnegative(),
    idleUnloadSeconds: z.number().int().nonnegative(),
    /** Seconds since the engine started (row 2713); absent from an older engine. */
    uptimeSeconds: z.number().int().nonnegative().optional(),
    /** The router's configured free-memory margin in bytes (row 2544); absent or zero means off. */
    freeMemoryMarginBytes: z.number().int().nonnegative().optional(),
    /** Models the router unloaded before a load to keep the margin free (row 2544). */
    marginEvictions: z.number().int().nonnegative().optional(),
    /** The latest model the router unloaded to keep the margin free (row 2544). */
    lastMarginEviction: z.string().max(2048).nullish(),
    lastError: z.string().max(4096).nullish(),
    /** Orvlet's models folder (Model library). */
    modelsDirectory: z.string().max(4096).nullish(),
    libraryFolders: modelLibraryFoldersSchema.optional(),
    libraryFolderStatus: z.array(modelLibraryFolderStatusSchema).max(32).optional(),
    /** Presets the engine could not use, and why. */
    presetErrors: z.array(z.string().max(4096)).max(256).nullish(),
    /** Sealed cold snapshots: required, and the id of the key the engine holds (never the key). */
    promptCacheEncryption: orvletEnginePromptCacheEncryptionSchema.nullish(),
    /** The on-disk prompt cache: size cap, bytes used and snapshot count; absent while the tier is off (row 2606). */
    promptCacheDisk: z.object({ maxBytes: z.number().int().min(0), usedBytes: z.number().int().min(0), files: z.number().int().min(0) }).strict().nullish(),
    /** Row 2539: RAM prefix cache released on macOS memory-pressure warnings. */
    promptCachePressure: z
      .object({
        releases: z.number().int().min(0),
        lastReleasedBytes: z.number().min(0),
        totalReleasedBytes: z.number().min(0),
        lastLevel: z.number().int().min(0).max(2),
        lastAt: z.number().nullish(),
      })
      .nullish(),
    /** Row 2765: local idle draft-head self-training status, corpus counts, acceptance delta, and active head. */
    draftHeadSelfTraining: orvletEngineDraftHeadSelfTrainingStatusSchema.nullish(),
    /** Hybrid ANE + GPU accelerator pipeline status and live telemetry (specs/hybrid-ane-gpu-acceleration.md). */
    hybridAcceleration: orvletHybridAccelerationStatusSchema.nullish(),
    /** Opt-in W4A8 prefill status and logit-difference safety gate receipt (specs/orvlet-engine-w4a8-prefill-row2152.md). */
    w4a8Prefill: orvletEngineW4a8ReceiptSchema.nullish(),
    /** Resident chat slots currently held by the router (specs/orvlet-engine-runtime-parity.md). */
    residentSlots: z
      .array(
        z
          .object({
            id: z.string().min(1).max(2048),
            name: z.string().min(1).max(2048),
            format: z.enum(["mlx", "gguf", "coreml"]),
            alias: z.string().max(1024).nullish(),
            sizeBytes: z.number().int().nonnegative(),
            contextTokens: z.number().int().positive().nullish(),
            selected: z.boolean(),
            keepLoaded: z.boolean(),
            idleUnloadSeconds: z.number().int().nonnegative(),
            expiresAt: z.number().nullish(),
            busy: z.boolean(),
          })
          .passthrough(),
      )
      .max(64)
      .optional(),
  })
  .passthrough();
export type OrvletEngineStatus = z.infer<typeof orvletEngineStatusSchema>;

/** A model license as its card states it (specs/orvlet-engine.md, "Model library, Browse and Downloads"). */
export const orvletEngineLicenseSchema = z
  .object({
    id: z.string().max(256).nullish(),
    name: z.string().max(256).nullish(),
    link: z.string().max(2048).nullish(),
    category: z.enum(["permissive", "copyleft", "non-commercial", "restrictive", "unknown"]),
    requiresAcceptance: z.boolean(),
    summary: z.string().max(1024),
  })
  .passthrough();
export type OrvletEngineLicense = z.infer<typeof orvletEngineLicenseSchema>;

/** The identifier `startDownload.acceptLicense` must repeat for a license that needs acceptance. */
export function orvletEngineLicenseAcceptanceKey(license: OrvletEngineLicense): string {
  return license.id ?? "none";
}

const capabilitySchema = z.string().max(32);

/** Row 2666: one kept previous revision (unlinked, so only a rollback uses it). */
export const orvletEngineModelBackupSchema = z
  .object({
    revision: z.string().regex(/^[0-9a-f]{64}$/u),
    bytes: z.number().int().nonnegative(),
    /** Installed model folders whose previous revision this is. */
    folders: z.array(z.string().min(1).max(255)).max(16),
  })
  .strict();
export type OrvletEngineModelBackup = z.infer<typeof orvletEngineModelBackupSchema>;

export const orvletEngineModelBackupsSchema = z
  .object({ totalBytes: z.number().int().nonnegative(), items: z.array(orvletEngineModelBackupSchema).max(1_000) })
  .strict();
export type OrvletEngineModelBackups = z.infer<typeof orvletEngineModelBackupsSchema>;

/** Row 2666: one installed model's check against its Hub repository. */
export const orvletEngineModelUpgradeCheckSchema = z
  .object({
    folder: z.string().min(1).max(255),
    repository: z.string().min(1).max(512),
    installedRevision: z.string().min(1).max(64),
    latestRevision: z.string().max(64).nullish(),
    upgradeAvailable: z.boolean(),
    error: z.string().max(2_048).nullish(),
  })
  .strict();
export type OrvletEngineModelUpgradeCheck = z.infer<typeof orvletEngineModelUpgradeCheckSchema>;

export const orvletEngineModelUpgradeResultSchema = z
  .object({
    folder: z.string().min(1).max(255),
    fromRevision: z.string().max(64),
    toRevision: z.string().max(64),
    note: z.string().max(2_048).nullish(),
    error: z.string().max(4_096).nullish(),
  })
  .strict();
export type OrvletEngineModelUpgradeResult = z.infer<typeof orvletEngineModelUpgradeResultSchema>;

/** Row 2666: the background check's state (persisted so every window and a restart see it). */
export const orvletEngineModelUpgradesSchema = z
  .object({
    runtimeVersion: z.string().min(1).max(128),
    checkedAt: z.number().int().nonnegative(),
    running: z.boolean(),
    items: z.array(orvletEngineModelUpgradeCheckSchema).max(1_000),
    upgraded: z.array(orvletEngineModelUpgradeResultSchema).max(1_000),
  })
  .strict();
export type OrvletEngineModelUpgrades = z.infer<typeof orvletEngineModelUpgradesSchema>;

/** Installed declarations only; these are never pair admission or benchmark evidence (row3250). */
export const orvletEngineAccelerationComponentSchema = z.object({
  kind: z.enum(["dspark", "dflash2", "eagle3", "native-mtp"]),
  storage: z.enum(["standalone", "companion", "embedded"]),
  selectionField: z.enum(["draftModel", "mtpAssistant", "mtpDepth"]),
  revision: z.string().regex(/^[0-9a-f]{40}$/u).optional(),
  license: orvletEngineLicenseSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const expected = value.kind === "native-mtp" ? "mtpDepth"
    : value.kind === "eagle3" ? "mtpAssistant" : "draftModel";
  if (value.selectionField !== expected ||
      (value.kind === "native-mtp") !== (value.storage === "embedded")) {
    ctx.addIssue({ code: "custom", message: "Component storage or selection route does not match its kind." });
  }
});
export type OrvletEngineAccelerationComponent = z.infer<typeof orvletEngineAccelerationComponentSchema>;

export const orvletEngineModelSchema = z
  .object({
    id: z.string().min(1).max(2048),
    name: z.string().max(2048),
    source: z.string().max(32),
    libraryFolderId: z.string().max(64).nullish(),
    format: z.string().max(32),
    path: z.string().max(4096),
    sizeBytes: z.number().int().nonnegative(),
    quantization: z.string().max(64).nullish(),
    /**
     * `image`: a diffusers text-to-image pipeline (specs/orvlet-engine-images.md); `image-control`:
     * a local ControlNet for it (specs/orvlet-engine-controlnet-row1282-v153.md).
     */
    kind: z.enum(["chat", "embedding", "image", "image-control", "unsupported"]),
    readiness: z.string().max(4096),
    contextTokens: z.number().int().positive().nullish(),
    /** Native-policy extension; contextTokens remains the trained window. Explicit acknowledgement is still required. */
    extendedContextTokens: z.number().int().min(512).max(1_048_576).nullish(),
    accelerationComponents: z.array(orvletEngineAccelerationComponentSchema).max(8).optional(),
    // Model library (all optional; older engines leave them out).
    repository: z.string().max(512).nullish(),
    license: orvletEngineLicenseSchema.nullish(),
    capabilities: z.array(capabilitySchema).max(16).nullish(),
    layers: z.number().int().positive().nullish(),
    kvHeads: z.number().int().positive().nullish(),
    headSize: z.number().int().positive().nullish(),
    // Hybrid full/linear-attention checkpoints only: bytes per token of the growing layers.
    kvBytesPerToken: z.number().int().positive().nullish(),
    /**
     * The checkpoint declares a built-in multi-token prediction head (MLX `config.json` names one, a
     * GGUF carries nextn layers), so the Engine can draft with it (row 2454).
     */
    mtp: z.boolean().nullish(),
    deletable: z.boolean().nullish(),
    /** Image models: sizes, count, edits and settings the model accepts (engine-image-options.ts). */
    imageOptions: engineImageOptionsSchema.nullish(),
    /**
     * The build requantized its routed experts below the projection width (rows 2124/2220), so the
     * model library labels it a reduced-quality variant.
     */
    reducedQuality: z.boolean().nullish(),
  })
  .passthrough();
export type OrvletEngineModel = z.infer<typeof orvletEngineModelSchema>;

export const orvletEngineHubFileSchema = z
  .object({
    path: z.string().max(1024),
    size: z.number().int(),
    sha256: z.string().max(64).nullish(),
    gitOid: z.string().max(40).nullish(),
  })
  .passthrough();

export const orvletEngineGgufVariantSchema = z
  .object({
    name: z.string().max(1024),
    quantization: z.string().max(32).nullish(),
    files: z.array(orvletEngineHubFileSchema).max(512),
    totalBytes: z.number().int().nonnegative(),
    unavailableReason: z.string().max(1024).nullish(),
    /** The repository's vision projector (`mmproj*.gguf`) beside this variant (row 2457). */
    projector: orvletEngineHubFileSchema.nullish(),
  })
  .passthrough();
export type OrvletEngineGgufVariant = z.infer<typeof orvletEngineGgufVariantSchema>;

export const orvletEngineModelFormatSchema = z.enum(["mlx", "gguf"]);
export type OrvletEngineModelFormat = z.infer<typeof orvletEngineModelFormatSchema>;

/** Exact companion terms retained by the native model download transaction. */
export const orvletEngineCompanionLicenseSchema = z.object({
  source: z.enum(["huggingface", "modelscope"]), repository: z.string().min(3).max(512),
  revision: z.string().regex(/^[a-f0-9]{40}$/u), scope: z.enum(["repository", "companion-card", "companion-files"]),
  license: orvletEngineLicenseSchema, evidenceFiles: z.array(orvletEngineHubFileSchema).max(32),
  acceptanceKey: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

export type OrvletEngineCompanionLicense = z.infer<typeof orvletEngineCompanionLicenseSchema>;

/** A companion drafter that ships in the model repository (`draft/`); row 2290. */
export const orvletEngineCompanionDrafterSchema = z
  .object({
    licenseEvidence: orvletEngineCompanionLicenseSchema.nullish(),
    kind: z.string().max(32),
    files: z.array(orvletEngineHubFileSchema).max(512),
    totalBytes: z.number().int().nonnegative(),
  })
  .passthrough();
export type OrvletEngineCompanionDrafter = z.infer<typeof orvletEngineCompanionDrafterSchema>;

/** The hub that owns a repository id; model names are source scoped. */
export const orvletEngineModelHubSourceSchema = z.enum(["huggingface", "modelscope"]);
export type OrvletEngineModelHubSource = z.infer<typeof orvletEngineModelHubSourceSchema>;

export const orvletEngineSearchResultSchema = z
  .object({
    source: orvletEngineModelHubSourceSchema.optional(),
    id: z.string().max(512),
    author: z.string().max(256),
    format: orvletEngineModelFormatSchema,
    downloads: z.number().int().nonnegative(),
    likes: z.number().int().nonnegative(),
    lastModified: z.string().max(64).nullish(),
    pipelineTag: z.string().max(128).nullish(),
    gated: z.string().max(16),
    license: orvletEngineLicenseSchema,
    weightBytes: z.number().int().nonnegative().nullish(),
    parameterCount: z.number().int().nonnegative().nullish(),
    contextTokens: z.number().int().positive().nullish(),
    quantization: z.string().max(64).nullish(),
    tags: z.array(z.string().max(64)).max(16),
    description: z.string().max(600).nullish(),
    architecture: z.string().max(128).nullish(),
    capabilities: z.array(z.string().max(32)).max(16).optional(),
  })
  .passthrough();
export type OrvletEngineSearchResult = z.infer<typeof orvletEngineSearchResultSchema>;

export const orvletEngineDownloadPlanSchema = z.object({
  revision: z.string().regex(/^[a-f0-9]{40}$/u), variant: z.string().min(1).max(1024).nullish(),
  contextTokens: z.number().int().min(512).max(1_048_576),
  budgetBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  expectedResidency: z.enum(["resident", "streaming-routed-experts"]),
}).strict();
export type OrvletEngineDownloadPlan = z.infer<typeof orvletEngineDownloadPlanSchema>;

export const orvletEngineModelDetailsSchema = z
  .object({
    source: orvletEngineModelHubSourceSchema.optional(),
    id: z.string().max(512),
    revision: z.string().max(64),
    format: orvletEngineModelFormatSchema,
    gated: z.string().max(16),
    license: orvletEngineLicenseSchema,
    pipelineTag: z.string().max(128).nullish(),
    files: z.array(orvletEngineHubFileSchema).max(50_000),
    totalBytes: z.number().int().nonnegative(),
    variants: z.array(orvletEngineGgufVariantSchema).max(5_000),
    weightBytes: z.number().int().nonnegative().nullish(),
    contextTokens: z.number().int().positive().nullish(),
    quantization: z.string().max(64).nullish(),
    shape: z
      .object({
        layers: z.number().int().positive().nullish(),
        kvHeads: z.number().int().positive().nullish(),
        headSize: z.number().int().positive().nullish(),
      })
      .passthrough()
      .nullish(),
    capabilities: z.array(capabilitySchema).max(16),
    downloads: z.number().int().nonnegative().optional(),
    likes: z.number().int().nonnegative().optional(),
    lastModified: z.string().max(64).nullish(),
    parameterCount: z.number().int().nonnegative().nullish(),
    architecture: z.string().max(128).nullish(),
    description: z.string().max(1000).nullish(),
    card: z.string().max(600_000).nullish(),
    cardTruncated: z.boolean().optional(),
    measuredPlanGeneration: z.number().int().nonnegative().optional(),
    planCalibrationShape: modelPlanCalibrationShapeSchema.nullish(),
    calibratedPlanSpeeds: z.array(modelPlanCalibrationPointSchema).max(32).nullish(),
    /** Native benchmark-owner projections, already matched to the exact upstream details identity. */
    measuredPlanSpeeds: z.array(z.object({
      source: orvletEngineModelHubSourceSchema,
      repository: z.string().min(1).max(512), revision: z.string().regex(/^[a-f0-9]{40}$/u),
      variant: z.string().max(2048).nullish(), contextTokens: z.number().int().positive().max(1_048_576),
      kvBits: z.union([z.literal(4), z.literal(8), z.literal(16)]),
      budgetBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      residency: z.enum(["resident", "streaming-routed-experts"]),
      tokensPerSecond: z.number().finite().positive(), promptTokens: z.number().int().positive(),
      outputTokens: z.number().int().positive(), visibleOutputCharacters: z.number().int().nonnegative(), cachePolicy: z.enum(["fresh_kv", "reused_kv"]),
      requestResidency: z.enum(["cold", "resident"]),
      measuredAt: z.string().max(64), machine: z.string().min(1).max(256),
    }).strict()).max(32).nullish(),
    /** A drafter shipped in the same repository (`draft/`), row 2290. */
    drafter: orvletEngineCompanionDrafterSchema.nullish(),
    unavailableReason: z.string().max(1024).nullish(),
  })
  .passthrough();
export type OrvletEngineModelDetails = z.infer<typeof orvletEngineModelDetailsSchema>;

export const orvletEngineUpgradeReviewSchema = z.object({
  installed: z.object({
    folder: z.string().min(1).max(255), repository: z.string().min(3).max(256),
    revision: z.string().regex(/^[0-9a-f]{40}$/u), format: orvletEngineModelFormatSchema,
    source: orvletEngineModelHubSourceSchema,
    modelId: z.string().min(1).max(2048),
    variant: z.string().max(1024).nullish(), withProjector: z.boolean(),
  }).strict(),
  details: orvletEngineModelDetailsSchema,
  unavailableReason: z.string().max(4096).optional(),
}).strict();
export type OrvletEngineUpgradeReview = z.infer<typeof orvletEngineUpgradeReviewSchema>;

export const orvletEngineDownloadPhaseSchema = z.enum([
  "queued",
  "downloading",
  "verifying",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);
export type OrvletEngineDownloadPhase = z.infer<typeof orvletEngineDownloadPhaseSchema>;

export const orvletEngineDownloadSchema = z
  .object({
    /** Legacy persisted records default to Hugging Face. */
    source: orvletEngineModelHubSourceSchema.optional(),
    runPlan: orvletEngineDownloadPlanSchema.nullish(),
    id: z.string().min(1).max(64),
    repository: z.string().max(512),
    revision: z.string().max(64),
    format: orvletEngineModelFormatSchema,
    variant: z.string().max(1024).nullish(),
    displayName: z.string().max(1024),
    license: orvletEngineLicenseSchema,
    /** Target files only; the companion drafter is listed separately. */
    drafterFiles: z.array(orvletEngineHubFileSchema).max(512).nullish(),
    drafterBytes: z.number().int().nonnegative().nullish(),
    drafterLicenseEvidence: orvletEngineCompanionLicenseSchema.nullish(),
    drafterLicenseAcceptance: z.string().regex(/^[a-f0-9]{64}$/u).nullish(),
    drafterFailed: z.boolean().nullish(),
    totalBytes: z.number().int().nonnegative(),
    destinationPath: z.string().max(4096),
    phase: orvletEngineDownloadPhaseSchema,
    receivedBytes: z.number().int().nonnegative(),
    reusedBytes: z.number().int().nonnegative(),
    currentFile: z.string().max(1024).nullish(),
    error: z.string().max(8192).nullish(),
    note: z.string().max(1024).nullish(),
    bytesPerSecond: z.number().nonnegative().nullish(),
    createdAt: z.number(),
    updatedAt: z.number(),
    installedModelId: z.string().max(2048).nullish(),
  })
  .passthrough();
export type OrvletEngineDownload = z.infer<typeof orvletEngineDownloadSchema>;

/** Whether a download is still moving (it counts toward the menu bar extra and Pause All). */
export function isOrvletEngineDownloadActive(download: Pick<OrvletEngineDownload, "phase">): boolean {
  return download.phase === "queued" || download.phase === "downloading" || download.phase === "verifying";
}

// ── Engine monitor (specs/orvlet-engine.md, "Engine monitor"); metadata only, never request text ──

/** What a chat request is doing now (`activity` events; the menu bar extra). */
export const orvletEngineActivitySchema = z
  .object({
    generating: z.boolean(),
    model: z.string().max(2048).nullish(),
    tokensPerSecond: z.number().nonnegative().nullish(),
    outputTokens: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletEngineActivity = z.infer<typeof orvletEngineActivitySchema>;

/**
 * One event of a chat-model load (specs/orvlet-engine-load-progress.md): started, an eviction to make
 * room, a 0–1 progress value (`estimated` for MLX), and exactly one terminal event per `loadId`.
 */
export const orvletEngineLoadPhaseSchema = z.enum(["started", "evicting", "progress", "succeeded", "failed", "cancelled"]);
export type OrvletEngineLoadPhase = z.infer<typeof orvletEngineLoadPhaseSchema>;
export const orvletEngineLoadProgressSchema = z
  .object({
    loadId: z.string().min(1).max(64),
    model: z.string().min(1).max(2048),
    phase: orvletEngineLoadPhaseSchema,
    at: z.number().nonnegative(),
    format: z.string().max(16).optional(),
    weightsBytes: z.number().int().nonnegative().optional(),
    evictedModel: z.string().min(1).max(2048).optional(),
    fraction: z.number().min(0).max(1).optional(),
    estimated: z.boolean().optional(),
    seconds: z.number().nonnegative().optional(),
    error: z.object({ code: z.string().max(128), message: z.string().max(4096) }).strict().optional(),
  })
  .strict()
  .superRefine((event, context) => {
    if (event.phase === "progress" && event.fraction === undefined) {
      context.addIssue({ code: "custom", message: "A progress event carries a fraction." });
    }
    if (event.phase === "evicting" && event.evictedModel === undefined) {
      context.addIssue({ code: "custom", message: "An evicting event names the evicted model." });
    }
    if ((event.phase === "failed" || event.phase === "cancelled") && event.error === undefined) {
      context.addIssue({ code: "custom", message: "A failed or cancelled load carries its error." });
    }
  });
export type OrvletEngineLoadProgress = z.infer<typeof orvletEngineLoadProgressSchema>;

/** Whether a load event leaves the load running (the UI shows progress and Cancel load). */
export function isOrvletEngineLoadActive(event: Pick<OrvletEngineLoadProgress, "phase"> | undefined): boolean {
  return event !== undefined && (event.phase === "started" || event.phase === "evicting" || event.phase === "progress");
}

/** The native engine owns power observations and the resolved decode policy. */
export const orvletEnginePowerSchema = z.object({
  mode: z.enum(["performance", "balanced", "quiet"]),
  dutyCycle: z.number().positive().max(1),
  backgroundPaused: z.boolean(),
  /** Most decode slots batched work may use now (row 1217); absent means no limit. */
  decodeSlotLimit: z.number().int().min(1).max(64).optional(),
  reasons: z.array(z.enum(["thermal-fair", "thermal-serious", "thermal-critical", "low-power-mode", "battery", "battery-drain", "quiet"])).max(6),
  conditions: z.object({
    thermalState: z.number().int().min(0).max(3),
    lowPowerMode: z.boolean(),
    powerSource: z.enum(["ac", "battery", "unknown"]),
    /** Battery discharge in watts, in 5 W steps; absent when not discharging or not reported. */
    batteryDischargeWatts: z.number().int().min(0).max(1000).optional(),
  }).strict(),
}).strict();
export type OrvletEnginePower = z.infer<typeof orvletEnginePowerSchema>;

export const orvletEnginePowerEventSchema = z.object({
  type: z.literal("event"), event: z.literal("power"), power: orvletEnginePowerSchema,
}).strict();

/**
 * Row 1110's controlled reference read: what a Metal kernel reading a buffer of known size achieved
 * (specs/orvlet-engine-effective-bandwidth-v153-row-1110.md). A workload measurement, never a
 * hardware counter.
 */
export const orvletEngineBandwidthReferenceSchema = z
  .object({
    measuredAt: z.number().finite().nonnegative(),
    method: z.literal("metal-read-kernel"),
    bufferBytes: z.number().int().positive(),
    runs: z.number().int().min(1).max(100),
    medianGBps: z.number().finite().positive(),
    bestGBps: z.number().finite().positive(),
    medianGpuSeconds: z.number().finite().positive(),
    device: z.string().min(1).max(256),
  })
  .passthrough()
  .refine((value) => value.bestGBps >= value.medianGBps, { message: "The best run cannot be slower than the median." });
export type OrvletEngineBandwidthReference = z.infer<typeof orvletEngineBandwidthReferenceSchema>;

/**
 * Row 2473: one prebuilt Neural Engine artifact's import outcome (specs/coreml-artifact-import.md).
 * `ok` is true only after compile, the parity replay and the compute-plan placement probe passed at
 * the final folder and the manifest was published with one atomic rename.
 */
export const orvletEngineCoreMLArtifactImportSchema = z
  .object({
    ok: z.boolean(),
    name: z.string().min(1).max(64),
    directory: z.string().min(1).max(4096).optional(),
    compiledByCommand: z.boolean().optional(),
    parity: z.object({
      status: z.string().min(1).max(32),
      cosine: z.number().finite().optional(),
      minimumCosine: z.number().finite().optional(),
      maximumAbsoluteError: z.number().finite().nonnegative().optional(),
      outputs: z.number().int().nonnegative(),
      reason: z.string().max(2048).optional(),
    }).strict().optional(),
    placement: z.object({
      status: z.string().min(1).max(32),
      computeUnits: z.string().min(1).max(32),
      operations: z.number().int().nonnegative(),
      neuralEngineOperations: z.number().int().nonnegative(),
      reason: z.string().max(2048).optional(),
    }).strict().optional(),
    reason: z.string().min(1).max(2048).optional(),
  })
  .strict();
export type OrvletEngineCoreMLArtifactImport = z.infer<typeof orvletEngineCoreMLArtifactImportSchema>;

const engineRequestIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);

/**
 * Row 1346: one Metal GPU capture's outcome, a trace path or an error, tied to the captured
 * request's id (specs/orvlet-engine-power-and-diagnostics.md, "Metal GPU trace capture").
 */
export const orvletEngineGpuCaptureOutcomeSchema = z
  .object({
    path: z.string().min(1).max(4096).nullish(),
    error: z.string().min(1).max(2048).nullish(),
    requestId: engineRequestIdSchema.nullish(),
    startedAt: z.number().finite().nonnegative().nullish(),
    finishedAt: z.number().finite().nonnegative().nullish(),
    bytes: z.number().int().nonnegative().nullish(),
  })
  .passthrough()
  .refine((value) => Boolean(value.path) !== Boolean(value.error), {
    message: "A GPU capture outcome names either its trace or its error.",
  });
export type OrvletEngineGpuCaptureOutcome = z.infer<typeof orvletEngineGpuCaptureOutcomeSchema>;

export const orvletEngineGpuCaptureEventSchema = z
  .object({ type: z.literal("event"), event: z.literal("gpuCapture"), gpuCapture: orvletEngineGpuCaptureOutcomeSchema })
  .strict();

/** The monitor's view of GPU capture: availability, armed/capturing state and the last outcome. */
export const orvletEngineGpuCaptureStatusSchema = z
  .object({
    available: z.boolean(),
    armed: z.boolean(),
    capturingRequestId: engineRequestIdSchema.nullish(),
    /** False while a GGUF model is loaded; absent or null without a loaded model. */
    modelSupported: z.boolean().nullish(),
    last: orvletEngineGpuCaptureOutcomeSchema.nullish(),
    /** A capture already started in this engine run; the next one needs an engine restart. */
    restartRequired: z.boolean().nullish(),
  })
  .passthrough();
export type OrvletEngineGpuCaptureStatus = z.infer<typeof orvletEngineGpuCaptureStatusSchema>;

// ── Control channel (engine stdout) ──

export const orvletEngineReadyMessageSchema = z
  .object({
    type: z.literal("ready"),
    protocol: z.literal(ORVLET_ENGINE_PROTOCOL_VERSION),
    pid: z.number().int().positive(),
    port: z.number().int().min(1).max(65_535),
    version: z.string().max(64),
    servingProfile: z.enum(["exact", "fast"]).optional(),
    mlxEnableTF32: z.string().max(32).optional(),
    capabilities: z.array(z.string().max(64)).max(64),
  })
  .strict();

export const orvletEngineResponseMessageSchema = z.union([
  z.object({ type: z.literal("response"), id: z.string().min(1).max(128), ok: z.literal(true), result: z.unknown() }).strict(),
  z
    .object({
      type: z.literal("response"),
      id: z.string().min(1).max(128),
      ok: z.literal(false),
      error: z.object({ code: z.string().max(128), message: z.string().max(8192) }).strict(),
    })
    .strict(),
]);

export const orvletEngineStatusEventSchema = z
  .object({ type: z.literal("event"), event: z.literal("status"), status: orvletEngineStatusSchema })
  .strict();

export const orvletEngineDownloadsEventSchema = z
  .object({
    type: z.literal("event"),
    event: z.literal("downloads"),
    downloads: z.array(orvletEngineDownloadSchema).max(500),
  })
  .strict();

export const orvletEngineActivityEventSchema = z
  .object({ type: z.literal("event"), event: z.literal("activity"), activity: orvletEngineActivitySchema })
  .strict();

export const orvletEngineLoadProgressEventSchema = z
  .object({ type: z.literal("event"), event: z.literal("loadProgress"), loadProgress: orvletEngineLoadProgressSchema })
  .strict();

/** An API key was used (at most once a minute per key; specs/orvlet-engine-api-keys.md). Ids only. */
export const orvletEngineKeyUsedEventSchema = z
  .object({
    type: z.literal("event"),
    event: z.literal("keyUsed"),
    keyUsed: z.object({ id: z.string().regex(/^(uk|ak)_[0-9a-f]{16}$/u) }).strict(),
  })
  .strict();

export const orvletEngineProtocolErrorSchema = z
  .object({
    type: z.literal("error"),
    error: z.object({ code: z.string().max(128), message: z.string().max(8192) }).strict(),
  })
  .strict();

export const orvletEngineOutputMessageSchema = z.union([
  orvletEngineApiToolsEventSchema,
  orvletEngineApiVideosEventSchema,
  orvletEnginePowerEventSchema,
  orvletEngineGpuCaptureEventSchema,
  orvletEngineReadyMessageSchema,
  orvletEngineResponseMessageSchema,
  orvletEngineStatusEventSchema,
  orvletEngineDownloadsEventSchema,
  orvletEngineActivityEventSchema,
  orvletEngineLoadProgressEventSchema,
  orvletEngineKeyUsedEventSchema,
  orvletEngineProtocolErrorSchema,
]);
export type OrvletEngineOutputMessage = z.infer<typeof orvletEngineOutputMessageSchema>;

/** Actual native reusable-buffer disposition and refreshed status; never a prompt-cache reply. */
export const orvletEngineBufferCacheClearSchema = z.object({
  status: orvletEngineStatusSchema,
  deferred: z.boolean(),
}).strict();
export type OrvletEngineBufferCacheClear = z.infer<typeof orvletEngineBufferCacheClearSchema>;

/** Row 2765: outcome of clearing the learned draft-head corpus and artifacts without touching base model weights. */
export const orvletEngineDraftHeadResetSchema = z.object({
  removedArtifacts: z.number().int().nonnegative(),
  clearedSamples: z.number().int().nonnegative(),
  status: orvletEngineStatusSchema.optional(),
}).strict();
export type OrvletEngineDraftHeadReset = z.infer<typeof orvletEngineDraftHeadResetSchema>;

/** The engine accepts 256 × 256 pixels up to 4 megapixels as the per-image ceiling (row 2637). */
export const ORVLET_ENGINE_IMAGE_MAX_PIXELS_MIN = 65_536;
export const ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX = 4_194_304;
/** The ceiling in force when none is chosen: 1 megapixel. */
export const ORVLET_ENGINE_IMAGE_MAX_PIXELS_DEFAULT = 1_048_576;

export const orvletEngineOptionsSchema = z
  .object({
    memoryLimitBytes: orvletEngineMemoryLimitBytesSchema.optional(),
    cacheLimitBytes: orvletEngineCacheLimitBytesSchema.optional(),
    wiredLimitBytes: orvletEngineWiredLimitBytesSchema.optional(),
    /** Free-memory margin the model router keeps before a new load (row 2544); absent or zero is off. */
    freeMemoryMarginBytes: orvletEngineFreeMemoryMarginBytesSchema.optional(),
    powerMode: z.enum(["performance", "balanced", "quiet"]).optional(),
    idleUnloadSeconds: z.number().int().min(0).max(86_400),
    promptReuse: z.boolean(),
    /** Whether automatic prompt-cache tiers may persist across cold engine turns. */
    automaticPromptCachePersistence: z.boolean().optional(),
    /** Size cap of the on-disk prompt cache in bytes (row 2606). */
    automaticPromptCacheMaxBytes: z.number().int().min(2 ** 30).max(2 ** 34).optional(),
    /** Whether cold-tier snapshots must be sealed with the key Main hands over (never plaintext). */
    automaticPromptCacheEncryption: z.boolean().optional(),
    /** Keep float32 recurrent-state checkpoints of hybrid models as bfloat16 (row 2531). */
    recurrentStateBF16: z.boolean().optional(),
    /** Row 2533: MiB of the bounded row cache of a streamed n-gram table; 0 loads the whole table (off). Absent keeps the default. */
    pleRowCacheMiB: z.number().int().min(0).max(1_048_576).optional(),
    /** Absolute file the engine appends one metrics JSON line per request to; absent writes nothing (row 2268). */
    metricsFile: z.string().max(4096).optional(),
    modelsDirectory: z.string().max(4096).optional(),
    libraryFolders: modelLibraryFoldersSchema.optional(),
    home: z.string().max(4096).optional(),
    /** Where the engine keeps its download list (`{dataRoot}/engine`). */
    stateDirectory: z.string().max(4096).optional(),
    /** Orvlet's proxy and certificate settings, for Model library requests. */
    network: z
      .object({
        httpProxy: z.string().max(2048).optional(),
        noProxy: z.string().max(8192).optional(),
        caCertificatePath: z.string().max(4096).optional(),
        huggingFaceMirror: z.string().max(2048).optional(),
      })
      .strict()
      .optional(),
    /** The sentence encoder `/v1/embeddings` serves (Settings → Model library → Use for embeddings). */
    embeddingModel: z.string().min(1).max(2048).optional(),
    /** Aliases and per-model defaults (Settings → Local models → Presets). */
    presets: orvletEnginePresetsSchema.optional(),
    /** The image model `/v1/images/generations` serves (Settings → Model library → Use for images). */
    imageModel: z.string().min(1).max(2048).optional(),
    /** Seconds background responses are kept (default 24 hours). */
    backgroundResponseTTLSeconds: z.number().int().min(60).max(604_800).optional(),
    /** Orvlet's adapters folder; a load's `adapter` names a folder in it (specs/train-and-export.md). */
    adaptersDirectory: z.string().min(1).max(4096).optional(),
    /**
     * The most pixels one image is given to a vision model with; applies to the next request while
     * the engine runs (specs/orvlet-engine-vision.md, "Live image resolution", row 2637).
     */
    imageMaxPixels: z.number().int().min(ORVLET_ENGINE_IMAGE_MAX_PIXELS_MIN).max(ORVLET_ENGINE_IMAGE_MAX_PIXELS_MAX).optional(),
    /** Compact the conversation and retry when a chat request exceeds the context (row 2638); off by default. */
    apiCompaction: z.boolean().optional(),
    /** Server-run web research for API chat requests (specs/orvlet-engine.md, row 2021); off by default. */
    apiResearch: z.boolean().optional(),
    /** The search provider named in settings: SearXNG only today. */
    researchProvider: z.string().min(1).max(64).optional(),
    /** The SearXNG base URL. */
    researchEndpoint: z.string().min(1).max(2048).optional(),
    /** Browser origins allowed to call the local API with the key (row 2375); empty means none. */
    trustedOrigins: z.array(z.string().min(1).max(256)).max(20).optional(),
    /** Engine-wide default cap on model-origin thinking tokens for thinking requests that state no budget (row 3085). */
    defaultThinkingBudget: z.number().int().min(1).max(1_048_576).optional(),
    /** Row 2765: local-only idle draft-head self-training; default on (opt-out with false). */
    draftHeadSelfTraining: z.boolean().optional(),
    /** Contention-gated hybrid ANE + GPU accelerator preferences (specs/hybrid-ane-gpu-acceleration.md). */
    hybridAcceleration: orvletHybridAccelerationPreferencesSchema.optional(),
    /** Opt-in W4A8 INT8-activation prefill on Apple M5+ matrix units (specs/orvlet-engine-w4a8-prefill-row2152.md). Off by default. */
    w4a8Prefill: z.boolean().optional(),
    visionResidencyPolicy: orvletVisionResidencyPolicySchema.optional(),
    /** Opt-in Apple Personal Voice inclusion for Read aloud (specs/neural-voice-synthesis.md). Off by default. */
    allowPersonalVoice: z.boolean().optional(),
  })
  .strict();
export type OrvletEngineOptions = z.infer<typeof orvletEngineOptionsSchema>;

// ── Voice and embeddings on the loopback API (specs/orvlet-engine.md, "Embeddings" and "Voice") ──

/** The model id `/v1/audio/transcriptions` accepts (Apple on-device recognition). */
export const ORVLET_ENGINE_TRANSCRIPTION_MODEL = "apple-speech-recognition";
/** The model id `/v1/audio/speech` accepts (Apple system voices). */
export const ORVLET_ENGINE_SPEECH_MODEL = "apple-speech";
/** The engine's upload limit for one transcription. */
export const ORVLET_ENGINE_TRANSCRIPTION_MAX_BYTES = 25 * 1024 * 1024;
/** The engine's input limit for one speech request (characters). */
export const ORVLET_ENGINE_SPEECH_MAX_CHARS = 4096;

export const orvletEngineVoiceSchema = z
  .object({
    id: z.string().min(1).max(256),
    name: z.string().max(256),
    language: z.string().max(64),
    quality: z.number().int(),
    isPersonalVoice: z.boolean().optional(),
  })
  .passthrough();
export type OrvletEngineVoice = z.infer<typeof orvletEngineVoiceSchema>;

/**
 * A readable label for a saved engine voice id while the engine's voice list is not loaded
 * (Settings shows the saved choice without starting the engine). Apple voice ids such as
 * `com.apple.voice.compact.en-GB.Daniel` read as "Daniel (en-GB)"; any other id is shown as is.
 */
export function describeEngineVoiceId(id: string): string {
  const match = /^com\.apple\.[a-z.-]*?\.([a-z]{2,3}(?:-[A-Za-z0-9]{2,4})+)\.([^.]+)$/u.exec(id);
  return match ? `${match[2]} (${match[1]})` : id;
}

// ── Neural speech (specs/neural-voice-synthesis.md) ──

/** The model id `/v1/audio/speech` accepts for the downloaded neural voice (Qwen3-TTS 1.7B through TTSKit). */
export const ORVLET_ENGINE_NEURAL_SPEECH_MODEL = "qwen3-tts-1.7b";
/** The Qwen3-TTS 1.7B speakers, in the engine's order. */
export const NEURAL_SPEECH_VOICE_IDS = [
  "ryan",
  "aiden",
  "ono-anna",
  "sohee",
  "eric",
  "dylan",
  "serena",
  "vivian",
  "uncle-fu",
] as const;
export type NeuralSpeechVoiceId = (typeof NEURAL_SPEECH_VOICE_IDS)[number];
export const neuralSpeechVoiceIdSchema = z.enum(NEURAL_SPEECH_VOICE_IDS);
/** Explicit style choices; each maps to one fixed TTSKit instruction in the engine. */
export const NEURAL_SPEECH_EMOTIONS = ["neutral", "calm", "friendly", "excited", "serious"] as const;
export type NeuralSpeechEmotion = (typeof NEURAL_SPEECH_EMOTIONS)[number];
export const neuralSpeechEmotionSchema = z.enum(NEURAL_SPEECH_EMOTIONS);

const neuralSpeechVoiceSchema = z
  .object({
    id: neuralSpeechVoiceIdSchema,
    name: z.string().max(256),
    language: z.string().max(64),
    description: z.string().max(512),
  })
  .passthrough();
export type NeuralSpeechVoice = z.infer<typeof neuralSpeechVoiceSchema>;

/** `GET /v1/audio/neural-speech`, as the engine answers it. */
export const neuralSpeechStatusSchema = z
  .object({
    model: z.literal(ORVLET_ENGINE_NEURAL_SPEECH_MODEL),
    name: z.string().max(256),
    expected_bytes: z.number().int().nonnegative(),
    state: z.enum(["not_installed", "downloading", "installed", "failed", "unavailable"]),
    received_bytes: z.number().int().nonnegative().optional(),
    total_bytes: z.number().int().nonnegative().optional(),
    files_done: z.number().int().nonnegative().optional(),
    files_total: z.number().int().nonnegative().optional(),
    error: z.string().max(4096).optional(),
    license: z.string().max(256).optional(),
    /** The conversion repository's full stated licence (specs/neural-voice-synthesis.md). */
    license_details: orvletEngineLicenseSchema.optional(),
    upstream_repository: z.string().max(256).optional(),
    upstream_license: z.string().max(256).optional(),
    installed: z
      .object({
        revision: z.string().max(64),
        tokenizer_revision: z.string().max(64),
        bytes: z.number().int().nonnegative(),
        installed_at: z.number().nonnegative(),
      })
      .passthrough()
      .optional(),
    voices: z.array(neuralSpeechVoiceSchema).max(64),
    emotions: z.array(neuralSpeechEmotionSchema).max(16),
  })
  .passthrough();
export type NeuralSpeechStatusWire = z.infer<typeof neuralSpeechStatusSchema>;

/**
 * Renderer → Main: start the neural speech model download. `acceptLicense` is the acceptance the
 * user's Download action carries (specs/neural-voice-synthesis.md, "Model licences and acceptance");
 * it is sent only from that action.
 */
export const neuralSpeechInstallRequestSchema = z.object({ acceptLicense: z.string().min(1).max(256).optional() }).strict();
export type NeuralSpeechInstallRequest = z.infer<typeof neuralSpeechInstallRequestSchema>;

/** The renderer's view of the neural speech model. */
export interface NeuralSpeechStatus {
  readonly model: string;
  readonly name: string;
  readonly expectedBytes: number;
  readonly state: NeuralSpeechStatusWire["state"];
  readonly receivedBytes?: number;
  readonly totalBytes?: number;
  readonly filesDone?: number;
  readonly filesTotal?: number;
  readonly error?: string;
  readonly license?: string;
  /** The conversion repository's licence as its card states it; Download's acceptance keys off it. */
  readonly licenseDetails?: OrvletEngineLicense;
  readonly upstreamRepository?: string;
  readonly upstreamLicense?: string;
  readonly installedBytes?: number;
  readonly voices: readonly NeuralSpeechVoice[];
}

export function toNeuralSpeechStatus(wire: NeuralSpeechStatusWire): NeuralSpeechStatus {
  return {
    model: wire.model,
    name: wire.name,
    expectedBytes: wire.expected_bytes,
    state: wire.state,
    ...(wire.received_bytes !== undefined ? { receivedBytes: wire.received_bytes } : {}),
    ...(wire.total_bytes !== undefined ? { totalBytes: wire.total_bytes } : {}),
    ...(wire.files_done !== undefined ? { filesDone: wire.files_done } : {}),
    ...(wire.files_total !== undefined ? { filesTotal: wire.files_total } : {}),
    ...(wire.error !== undefined ? { error: wire.error } : {}),
    ...(wire.license !== undefined ? { license: wire.license } : {}),
    ...(wire.license_details !== undefined ? { licenseDetails: wire.license_details } : {}),
    ...(wire.upstream_repository !== undefined ? { upstreamRepository: wire.upstream_repository } : {}),
    ...(wire.upstream_license !== undefined ? { upstreamLicense: wire.upstream_license } : {}),
    ...(wire.installed ? { installedBytes: wire.installed.bytes } : {}),
    voices: wire.voices,
  };
}

// ── What Main reports about the engine ──

/** Main's view of its engine process, shown on Local models and in the menu bar extra. */
export const orvletEngineSupervisorStateSchema = z
  .object({
    /** `unavailable` when this build or Mac has no engine. */
    process: z.enum(["unavailable", "stopped", "starting", "running", "failed"]),
    /** Why the engine is unavailable or failed, in plain English. */
    detail: z.string().max(4096).optional(),
    pid: z.number().int().positive().optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    version: z.string().max(64).optional(),
    /** Increases with every engine process this Main started. */
    generation: z.number().int().nonnegative(),
    startedAt: z.number().optional(),
    status: orvletEngineStatusSchema.optional(),
    /** The engine's latest download list (Model library), kept by Main from `downloads` events. */
    downloads: z.array(orvletEngineDownloadSchema).max(500).optional(),
    /** What a chat request is doing now, from the engine's `activity` events. */
    activity: orvletEngineActivitySchema.optional(),
    /** The latest chat-model load event of this engine process (specs/orvlet-engine-load-progress.md). */
    loadProgress: orvletEngineLoadProgressSchema.optional(),
  })
  .strict();
export type OrvletEngineSupervisorState = z.infer<typeof orvletEngineSupervisorStateSchema>;

/** Where a model request reaches the running engine. Only for request-scoped authentication. */
export const orvletEngineEndpointSchema = z
  .object({
    baseUrl: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/u),
    token: orvletEngineTokenSchema,
    generation: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletEngineEndpoint = z.infer<typeof orvletEngineEndpointSchema>;

// ── Private Host ↔ Main messages ──

/** A kept-cache partition id (specs/orvlet-engine-cache-and-reasoning.md): never a key or salt. */
export const orvletEnginePartitionIdSchema = z.string().regex(/^(default|pc-[0-9a-f]{16})$/u);

export const orvletEngineWarmRequestSchema = z.object({
  model: z.string().min(1).max(2048),
  prompt: z.string().min(1).max(262144).refine((text) => new TextEncoder().encode(text).length <= 262144),
  cacheKey: z.string().min(1).max(256).refine((text) => new TextEncoder().encode(text).length <= 256),
}).strict();
export type OrvletEngineWarmRequest = z.infer<typeof orvletEngineWarmRequestSchema>;
export const orvletEngineWarmReceiptSchema = z.object({
  object: z.literal("orvlet.cache_warm"), model: z.string().min(1).max(2048),
  partition: z.string().regex(/^(default|pc-[a-f0-9]{16})$/u),
  prompt_tokens: z.number().int().nonnegative(), cached_tokens: z.number().int().nonnegative(),
  kept_tokens: z.number().int().nonnegative(), output_tokens: z.literal(0),
}).strict();
export type OrvletEngineWarmReceipt = z.infer<typeof orvletEngineWarmReceiptSchema>;

// ── Composer draft read-ahead (row 2142, specs/orvlet-engine-draft-read-ahead-row-2142.md) ──

/** The conversation before the message being typed; only the roles a chat turn carries. */
export const orvletEngineDraftMessageSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.string().min(1).max(262144),
  })
  .strict();
export type OrvletEngineDraftMessage = z.infer<typeof orvletEngineDraftMessageSchema>;

export const orvletEngineDraftRequestSchema = z
  .object({
    model: z.string().min(1).max(2048),
    messages: z.array(orvletEngineDraftMessageSchema).max(2_000),
    /** The text the user is typing; the engine cuts it at its last whitespace. */
    draft: z.string().min(1).max(262144).refine((text) => new TextEncoder().encode(text).length <= 262144),
    /** The task, used only to derive the conversation's prompt-cache partition (never sent as-is). */
    sessionId: z.string().min(1).max(256),
  })
  .strict();
export type OrvletEngineDraftRequest = z.infer<typeof orvletEngineDraftRequestSchema>;

export const orvletEngineDraftReceiptSchema = z
  .object({
    object: z.literal("orvlet.draft"),
    model: z.string().min(1).max(2048),
    partition: z.string().regex(/^(default|pc-[a-f0-9]{16})$/u),
    prefilled: z.boolean(),
    draft_characters: z.number().int().nonnegative(),
    prompt_tokens: z.number().int().nonnegative(),
    cached_tokens: z.number().int().nonnegative(),
    kept_tokens: z.number().int().nonnegative(),
    output_tokens: z.literal(0),
  })
  .strict();
export type OrvletEngineDraftReceipt = z.infer<typeof orvletEngineDraftReceiptSchema>;

export const orvletEngineOperationSchema = z.enum([
  "state",
  /** A unified-memory lease before a model request (specs/unified-memory-lease-broker.md). */
  "memoryLease",
  "monitor",
  "apiSnapshot",
  "apiKey",
  "endpoint",
  "start",
  "stop",
  "listModels",
  "modelSignature",
  "chatTemplate",
  "previewChatTemplate",
  "saveChatTemplate",
  "resetChatTemplate",
  "reloadChatTemplate",
  "load",
  "unload",
  // specs/orvlet-engine-load-progress.md.
  "cancelLoad",
  // specs/orvlet-engine-runtime-parity.md, "Benchmark".
  "benchmark",
  // specs/quantization-matrix-v153-row-1097.md. Never starts the engine.
  "quantizationMatrix",
  "tuneMTPDepth",
  "cancelMTPDepth",
  // Per-model tuning and model-card sampling defaults (rows 2303, 2304, specs/engine-model-tuning.md).
  "tuning",
  // EAGLE-3 draft-tree Calibrate (specs/orvlet-engine-dynamic-draft-trees.md). Never starts the engine.
  "calibrateDraftTree",
  // GGUF layer map tuning (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md).
  "tuneGGUFTopology",
  "cancelGGUFTopology",
  // Model library (specs/orvlet-engine.md, "Model library, Browse and Downloads").
  "searchModels",
  "modelDetails",
  "listDownloads",
  "startDownload",
  "pauseDownload",
  "pauseAllDownloads",
  "resumeDownload",
  "cancelDownload",
  "removeDownload",
  "deleteModel",
  /** Row 2666: download a newer pinned revision of an installed model and swap to it after it verifies; the old revision is kept. */
  "upgradeModel",
  "reviewModelUpgrade",
  /** Row 2666: point an upgraded model back at its previous revision. */
  "rollbackModel",
  /** Row 2666: the disk kept by previous revisions, and clearing it. */
  "modelBackups",
  "clearModelBackups",
  /** Row 2666: the first-run background check and its results. */
  "modelUpgrades",
  "checkModelUpgrades",
  // Engine page: Clear cache (specs/orvlet-engine-cache-and-reasoning.md). Never starts the engine.
  "clearCache",
  /** Row 2284: the engine gets a new bearer token; the old one stops working at once. */
  "rotateAccessToken",
  "cacheAction",
  "apiExample",
  "clearMLXBufferCache",
  /** Row 2765: clear learned draft-head corpus and trained draft-head artifacts without touching base model weights. */
  "resetDraftHeadSelfTraining",
  "warmCache",
  // Row 2142: while the composer types, prefill the draft's finished words. Never starts the engine.
  "draftReadAhead",
  // Engine page: Measure reference read (row 1110) and Metal GPU capture (row 1346). Never start the engine.
  "bandwidthReference",
  /** Row 2473: import one prebuilt Neural Engine artifact after its compile, parity and placement gates. */
  "importCoreMLArtifact",
  "gpuCaptureArm",
  "gpuCaptureCancel",
  // Engine page: measured request flow (specs/orvlet-engine-request-flow-row-1591.md). Never start the engine.
  "requestFlow",
  "requestFlowArm",
  "requestFlowCancel",
  // LAN model sharing (specs/orvlet-engine-lan-sharing.md).
  "lanSharing",
  "lanSharingStart",
  "lanSharingStop",
  "lanSharingRegenerateKey",
  "lanSharingKey",
  // Further named LAN keys (specs/orvlet-engine-lan-sharing.md, "Several named LAN keys", row 2369).
  "lanSharingAddNamedKey",
  "lanSharingRevokeNamedKey",
  // HTTPS for LAN sharing (specs/orvlet-engine-lan-sharing.md, "HTTPS").
  "lanSharingCertificate",
  "lanSharingRegenerateCertificate",
  // Passkey gating for LAN sharing (specs/passkey-shared-access-row1515.md, wave 4).
  "lanPasskeyStatus",
  "lanPasskeySetEnabled",
  "lanPasskeyBeginRegistration",
  "lanPasskeyFinishRegistration",
  "lanPasskeyBeginAuthentication",
  "lanPasskeyFinishAuthentication",
  "lanPasskeyRevokeCredential",
  "lanPasskeyRevokeSession",
  "lanPasskeyGenerateRecoveryCode",
  "lanPasskeyRedeemRecoveryCode",
  // Named API keys (specs/orvlet-engine-api-keys.md).
  "apiKeys",
  "apiKeysCreate",
  "apiKeysRevoke",
  "apiKeysSetPort",
  "apiKeysResetTools",
  // Built-in agent launchers: keys are target scoped, and are copied only on explicit request.
  "agentLauncherKeys",
  "agentLauncherKeyForLaunch",
  "agentLauncherKeyForSetup",
  "agentLauncherKeyCopy",
  "agentLauncherKeyRevoke",
]);
export type OrvletEngineOperation = z.infer<typeof orvletEngineOperationSchema>;

export const hostOrvletEngineAgentLauncherKeySummarySchema = z.object({
  id: z.string().regex(/^ak_[0-9a-f]{16}$/u),
  targetId: z.string().min(1).max(40),
  label: z.string().trim().min(1).max(80),
  createdAt: z.number().int().nonnegative(),
}).strict();
export type HostOrvletEngineAgentLauncherKeySummary = z.infer<typeof hostOrvletEngineAgentLauncherKeySummarySchema>;

export const hostOrvletEngineAgentLauncherCredentialSchema = z.object({
  baseUrl: orvletEngineEndpointSchema.shape.baseUrl,
  key: z.string().regex(ORVLET_AGENT_KEY_PATTERN),
}).strict();
export type HostOrvletEngineAgentLauncherCredential = z.infer<typeof hostOrvletEngineAgentLauncherCredentialSchema>;

export const hostOrvletEngineRequestSchema = z
  .object({
    type: z.literal("orvlet-engine-request"),
    requestId: z.string().uuid(),
    operation: orvletEngineOperationSchema,
    apiEpoch: orvletEngineApiEpochSchema.optional(),
    cacheAction: orvletEngineCacheActionSchema.optional(),
    apiExample: orvletEngineExampleRequestSchema.optional(),
    templateEdit: orvletChatTemplateEditSchema.optional(),
    signature: modelSignatureRequestSchema.optional(),
    warmCache: orvletEngineWarmRequestSchema.optional(),
    draftReadAhead: orvletEngineDraftRequestSchema.optional(),
    mtpTune: orvletEngineMtpTuneRequestSchema.optional(),
    topologyTune: orvletEngineTopologyTuneRequestSchema.optional(),
    tuningId: z.string().uuid().optional(),
    tuning: orvletEngineTuningRequestSchema.optional(),
    quantizationMatrix: orvletEngineQuantizationMatrixRequestSchema.optional(),
    mtpDepth: z.number().int().min(1).max(3).optional(),
    mtpAssistant: z.string().min(1).max(2048).optional(),
    /** Row 523: a recorded MTP-head adapter, only with `mtpDepth` and without `mtpAssistant`. */
    mtpAdapter: orvletEngineAdapterIdSchema.optional(),
    kvCacheMode: orvletEngineKvCacheModeSchema.optional(),
    model: z.string().min(1).max(2048).optional(),
    contextTokens: z.number().int().min(512).max(1_048_576).optional(),
    /** Row 2200: a load above Flint's recommended 262,144 tokens after the user's confirmation. */
    acknowledgeBeyondRecommendedContext: z.boolean().optional(),
    planCalibration: modelPlanCalibrationTargetSchema.optional(),
    // Load options and benchmark settings (specs/orvlet-engine-runtime-parity.md).
    kvBits: orvletEngineKvBitsSchema.optional(),
    weightBits: orvletEngineWeightBitsSchema.optional(),
    draftModel: z.string().min(1).max(2048).optional(),
    draftTokens: z.number().int().min(1).max(8).optional(),
    adapter: orvletEngineAdapterIdSchema.optional(),
    adapters: orvletEngineAdapterStackSchema.optional(),
    parallel: z.number().int().min(1).max(8).optional(),
    flashAttention: z.enum(["auto", "on", "off"]).optional(),
    prefillChunk: z.number().int().min(32).max(2048).multipleOf(32).optional(),
    contextShift: z.boolean().optional(),
    compiledGraphs: z.boolean().optional(),
    /** Batch-invariant results for a parallel MLX load (row 1691). */
    batchInvariant: z.boolean().optional(),
    /** Paged MLX key/value cache (specs/orvlet-engine-paged-kv-row-1121.md). */
    pagedKVCache: z.boolean().optional(),
    // GGUF performance controls and adaptive draft length
    // (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
    ...orvletEngineAdditionalLoadFields,
    ...orvletEnginePerformanceFields,
    selfSpeculation: orvletEngineSelfSpeculationSchema.optional(),
    promptTokens: z.number().int().min(16).max(32_768).optional(),
    maxTokens: z.number().int().min(1).max(4096).optional(),
    runs: z.number().int().min(1).max(20).optional(),
    followUp: z.boolean().optional(),
    refresh: z.boolean().optional(),
    query: z.string().max(200).optional(),
    source: orvletEngineModelHubSourceSchema.optional(),
    format: orvletEngineModelFormatSchema.optional(),
    author: z.string().max(96).optional(),
    task: z.string().max(96).optional(),
    sort: z.enum(["downloads", "likes", "lastModified", "trendingScore"]).optional(),
    repository: z.string().min(3).max(256).optional(),
    variant: z.string().min(1).max(1024).optional(),
    /** `startDownload` of a GGUF variant: also download its vision projector (row 2457). */
    withProjector: z.boolean().optional(),
    /** `startDownload`: the exact Hub file paths the user picked (row 2457); required files stay. */
    files: z.array(z.string().min(1).max(2048)).max(2_048).optional(),
    acceptLicense: z.string().min(1).max(256).optional(),
    acceptCompanionLicense: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    expectedRevision: z.string().regex(/^[a-f0-9]{40}$/u).optional(),
    installedRevision: z.string().regex(/^[0-9a-f]{40}$/u).optional(),
    reviewedModelId: z.string().min(1).max(2048).optional(),
    runPlan: orvletEngineDownloadPlanSchema.optional(),
    /** `startDownload`: one pinned 40-hex Hub commit (row 2131); the engine fails when it cannot serve exactly it. */
    revision: z.string().regex(/^[0-9a-f]{40}$/u).optional(),
    downloadId: z.string().min(1).max(64).optional(),
    logLimit: z.number().int().min(0).max(500).optional(),
    /** `clearCache`: one kept-cache partition (`default` or `pc-` + 16 hex); absent clears all. */
    partition: orvletEnginePartitionIdSchema.optional(),
    lanSharing: orvletEngineLanStartRequestSchema.optional(),
    /** `lanSharingAddNamedKey`: the named key to make; its text comes back once. */
    lanNamedKeyCreate: orvletEngineLanNamedKeyCreateSchema.optional(),
    /** `lanSharingRevokeNamedKey`: the named key to revoke. */
    lanNamedKeyName: orvletEngineLanNamedKeyNameSchema.optional(),
    /** Passkey gating (row 1515): only the matching `lanPasskey*` operation reads each field. */
    lanPasskeyEnabled: z.boolean().optional(),
    lanPasskeyLabel: z.string().trim().min(1).max(128).optional(),
    lanPasskeyFinishRegistration: orvletEngineLanPasskeyFinishRegistrationSchema.optional(),
    lanPasskeyFinishAuthentication: orvletEngineLanPasskeyFinishAuthenticationSchema.optional(),
    lanPasskeyCredentialId: z.string().min(1).max(1024).optional(),
    lanPasskeySessionId: z.string().min(1).max(128).optional(),
    lanPasskeyRecoveryCode: z.string().trim().min(1).max(256).optional(),
    /** `lanSharingKey` while gating is on: the caller's passkey session token. */
    lanPasskeySessionToken: z.string().min(1).max(512).optional(),
    apiKeyCreate: orvletEngineApiKeyCreateSchema.optional(),
    apiKeyId: orvletEngineNamedKeyIdSchema.optional(),
    apiKeysPort: orvletEngineApiKeysPortSchema.optional(),
    agentLauncherTargetId: agentLauncherTargetIdSchema.optional(),
    agentLauncherProtocol: agentLauncherProtocolSchema.optional(),
    agentLauncherKeyId: z.string().regex(/^ak_[0-9a-f]{16}$/u).optional(),
    /** `gpuCaptureArm`: the existing absolute folder the trace is written to. */
    gpuCaptureDirectory: z.string().min(2).max(4096).startsWith("/").optional(),
    /** `importCoreMLArtifact`: the absolute artifact folder the user chose (row 2473). */
    artifactSource: z.string().min(2).max(4096).startsWith("/").optional(),
    /** `requestFlow`: the engine request record's id (row 1591). */
    flowRequestId: z.string().uuid().optional(),
    /** `memoryLease`: the engine (this Orvlet Engine or an endpoint), model and priority. */
    memoryLease: memoryLeaseHostRequestSchema.optional(),
  })
  .strict().superRefine((value, ctx) => {
    if ((value.operation === "memoryLease") !== (value.memoryLease !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["memoryLease"], message: "Only memoryLease takes a lease request, and it needs one." });
    }
    if ((value.operation === "requestFlow") !== (value.flowRequestId !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["flowRequestId"], message: "Only requestFlow takes a request id, and it needs one." });
    }
    if (value.operation === "gpuCaptureArm" && !value.gpuCaptureDirectory) {
      ctx.addIssue({ code: "custom", path: ["gpuCaptureDirectory"], message: "Choose a folder for the GPU trace." });
    }
    if (value.mtpAdapter !== undefined && (value.mtpDepth === undefined || value.mtpAssistant !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["mtpAdapter"], message: "An MTP adapter loads only with an MTP depth and without an MTP assistant." });
    }
    if (value.gpuCaptureDirectory !== undefined && value.operation !== "gpuCaptureArm") {
      ctx.addIssue({ code: "custom", path: ["gpuCaptureDirectory"], message: "Only gpuCaptureArm takes a trace folder." });
    }
    if ((value.operation === "importCoreMLArtifact") !== (value.artifactSource !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["artifactSource"], message: "Only importCoreMLArtifact takes an artifact folder, and it needs one." });
    }
    if (value.planCalibration !== undefined) for (const key of ["promptTokens", "maxTokens", "runs", "followUp"] as const) {
      if (value[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: "Plan calibration uses the standard benchmark workload only." });
    }
    if (value.planCalibration !== undefined && value.operation !== "benchmark") {
      ctx.addIssue({ code: "custom", path: ["planCalibration"], message: "Only Benchmark accepts a calibration target." });
    }
    const noArguments = ["clearMLXBufferCache", "bandwidthReference", "gpuCaptureCancel", "requestFlowArm", "requestFlowCancel"];
    if (!noArguments.includes(value.operation)) return;
    const message = value.operation === "clearMLXBufferCache"
      ? "Buffer-cache clear accepts no arguments."
      : `${value.operation} accepts no arguments.`;
    for (const [key, field] of Object.entries(value)) {
      if (!["type", "requestId", "operation"].includes(key) && field !== undefined)
        ctx.addIssue({ code: "custom", path: [key], message });
    }
  });
export type HostOrvletEngineRequest = z.infer<typeof hostOrvletEngineRequestSchema>;

export const hostOrvletEngineResultSchema = z
  .object({
    type: z.literal("orvlet-engine-result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    state: orvletEngineSupervisorStateSchema.optional(),
    endpoint: orvletEngineEndpointSchema.optional(),
    apiSnapshot: orvletEngineApiSnapshotSchema.optional(),
    cacheResult: orvletEngineCacheResultSchema.optional(),
    upgradeReview: orvletEngineUpgradeReviewSchema.optional(),
    apiExampleResult: orvletEngineExampleResultSchema.optional(),
    apiKey: orvletEngineApiKeySchema.optional(),
    models: z.array(orvletEngineModelSchema).max(10_000).optional(),
    /** Row 2666: previous revisions kept on disk, and the background check's state. */
    modelBackups: orvletEngineModelBackupsSchema.optional(),
    modelUpgrades: orvletEngineModelUpgradesSchema.optional(),
    searchResults: z.array(orvletEngineSearchResultSchema).max(1_000).optional(),
    details: orvletEngineModelDetailsSchema.optional(),
    download: orvletEngineDownloadSchema.optional(),
    downloads: z.array(orvletEngineDownloadSchema).max(500).optional(),
    /**
     * `monitor` of a running engine (absent when it is not running). Validated with
     * `orvletEngineMonitorSnapshotSchema` (`./orvlet-engine-monitor`) by Main and again by the Host.
     */
    monitor: z.unknown().optional(),
    modelSignature: modelSignatureViewSchema.optional(),
    warmed: orvletEngineWarmReceiptSchema.optional(),
    /** `draftReadAhead`: the read-ahead receipt the running engine answered (row 2142). */
    drafted: orvletEngineDraftReceiptSchema.optional(),
    bufferCacheClear: orvletEngineBufferCacheClearSchema.optional(),
    /** `resetDraftHeadSelfTraining` (row 2765): removed draft-head artifacts and cleared corpus sample count. */
    draftHeadReset: orvletEngineDraftHeadResetSchema.optional(),
    /** `bandwidthReference`: the controlled reference read the running engine just measured. */
    bandwidthReference: orvletEngineBandwidthReferenceSchema.optional(),
    /** `importCoreMLArtifact`: the import's compile, parity and placement outcome (row 2473). */
    coreMLArtifact: orvletEngineCoreMLArtifactImportSchema.optional(),
    /** `gpuCaptureArm` / `gpuCaptureCancel`: whether a capture was armed or cancelled. */
    gpuCapture: z.object({ armed: z.boolean().optional(), cancelled: z.boolean().optional() }).strict().optional(),
    /**
     * `requestFlow`: the engine's measured flow of one request, validated with
     * `orvletEngineRequestFlowSchema` (`./orvlet-engine-monitor`) by Main and again by the Host.
     */
    requestFlow: z.unknown().optional(),
    /** `requestFlowArm` / `requestFlowCancel`: the measurement state, or whether one was cancelled. */
    /** `memoryLease`: the broker's answer (granted, not enrolled, unprotected or refused). */
    memoryLease: memoryLeaseHostResultSchema.optional(),
    requestFlowControl: z
      .object({ armed: z.boolean().optional(), measuring: z.boolean().optional(), cancelled: z.boolean().optional() })
      .strict()
      .optional(),
    /** `monitor`: requests per hour from the engine log, also while the engine is stopped. */
    usage: orvletEngineUsageSchema.optional(),
    /** `clearCache`: how many kept caches and tokens were dropped. */
    cleared: z.object({ cleared: z.number().int().nonnegative(), tokens: z.number().int().nonnegative() }).strict().optional(),
    /** LAN sharing settings and status (specs/orvlet-engine-lan-sharing.md). */
    lanSharing: orvletEngineLanViewSchema.optional(),
    /** The LAN key, only in the answer to `lanSharingKey` (Copy key). */
    lanKey: orvletEngineLanKeySchema.optional(),
    /** A new named LAN key's text, only in the answer to `lanSharingAddNamedKey` (shown once). */
    createdLanNamedKey: orvletEngineLanKeySchema.optional(),
    /** The share's certificate (PEM, public), only in the answer to `lanSharingCertificate`. */
    lanCertificate: orvletEngineLanCertificatePemSchema.optional(),
    /** Passkey gating (row 1515): status with history; null when no passkey store is configured. */
    lanPasskeyStatus: orvletEngineLanPasskeyStatusSchema.nullable().optional(),
    lanPasskeyRegistration: orvletEngineLanPasskeyRegistrationOptionsSchema.optional(),
    lanPasskeyAuthentication: orvletEngineLanPasskeyAuthenticationOptionsSchema.optional(),
    lanPasskeyCredential: orvletEngineLanPasskeyCredentialSchema.optional(),
    /** A minted session (token included), only in the direct sign-in/recovery answer. */
    lanPasskeySession: orvletEngineLanPasskeySessionResultSchema.optional(),
    /** A one-time recovery code, only in the answer to generating it (shown once). */
    lanPasskeyRecoveryCode: z.string().min(1).max(256).optional(),
    /** Named API keys (specs/orvlet-engine-api-keys.md). */
    apiKeys: orvletEngineApiKeysViewSchema.optional(),
    /** The new key's text, only in the answer to `apiKeysCreate` (shown once). */
    createdApiKey: orvletEngineNamedKeySchema.optional(),
    /** Built-in launcher key summaries never contain key text. */
    agentLauncherKeys: z.array(hostOrvletEngineAgentLauncherKeySummarySchema).max(32).optional(),
    /** Private Host launch/Setup response; only these explicit operations return an inference key. */
    agentLauncherCredential: hostOrvletEngineAgentLauncherCredentialSchema.optional(),
    /** Explicit Settings → Coding agents → Copy key response. */
    copiedAgentLauncherKey: z.string().regex(ORVLET_AGENT_KEY_PATTERN).optional(),
    benchmark: orvletEngineBenchmarkReceiptSchema.optional(),
    quantizationMatrix: orvletEngineQuantizationMatrixReceiptSchema.optional(),
    mtpTuning: orvletEngineMtpTuneReceiptSchema.optional(),
    mtpTuningCancelled: z.boolean().optional(),
    tuning: orvletEngineTuningViewSchema.optional(),
    draftTreeCalibration: orvletEngineDraftTreeCalibrationSchema.optional(),
    topologyTuning: orvletEngineTopologyTuneReceiptSchema.optional(),
    topologyTuningCancelled: z.boolean().optional(),
    chatTemplate: orvletChatTemplateViewSchema.optional(),
    templatePreview: orvletChatTemplatePreviewSchema.optional(),
    error: z.string().max(8192).optional(),
  })
  .strict();
export type HostOrvletEngineResult = z.infer<typeof hostOrvletEngineResultSchema>;

/** A base URL the Host may hand to a request for the Orvlet Engine: this Mac's loopback only. */
export function isOrvletEngineBaseUrl(value: string | undefined): boolean {
  return value !== undefined && orvletEngineEndpointSchema.shape.baseUrl.safeParse(value).success;
}

// ── Stop thinking (specs/orvlet-engine-cache-and-reasoning.md, "Reasoning control") ──

/** Renderer → Main: end the reasoning of a task's running Orvlet Engine request. */
export const engineReasoningEndRequestSchema = z.object({ sessionId: z.string().min(1).max(512) }).strict();
export type EngineReasoningEndRequest = z.infer<typeof engineReasoningEndRequestSchema>;
export type EngineReasoningEndResult =
  | { ok: true }
  | { ok: false; reason: "not-running" | "no-request" | "not-thinking" | "failed"; message: string };

export * from "./orvlet-engine-mtp-preset.js";
export * from "./orvlet-engine-quantization-matrix.js";
export * from "./orvlet-engine-topology-tuning.js";
