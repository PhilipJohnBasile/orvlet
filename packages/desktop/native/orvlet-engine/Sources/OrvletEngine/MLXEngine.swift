// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: text-only API generation, no Foundation Models session path,
// LoRA adapters or experimental paged cache; Swift memory governor in place of the Rust core;
// partitioned prompt caches, saved slots, thinking and parser diagnostics
// (specs/orvlet-engine-cache-and-reasoning.md); MLX vision models (specs/orvlet-engine-vision.md).

import CLabGGUF
import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

struct NativeMLXStatus: Codable, Sendable {
  let modelIdentity: String?
  let busy: Bool
  let cacheMode: String
  let loads: Int
  let responses: Int
  let activeBytes: Int
  let cachedBytes: Int
  let peakBytes: Int
  /// The context the loaded model was given, and what it was measured against. Nil when no
  /// model is loaded.
  var contextFit: NativeContextFit? = nil
  /// Prompt tokens the last request reused from the previous request's cache.
  var lastReusedPromptTokens: Int = 0
  /// Prompt tokens whose key/value cache is kept for the next request.
  var retainedPromptTokens: Int = 0
  /// The loaded model's key/value cache for the engine monitor: MLX, the kept prompt cache from its
  /// token count and, during a turn, at least the MLX memory above the weights (measured, includes
  /// working buffers); GGUF, the whole context during a turn and nothing between turns.
  var kvCacheBytes: UInt64? = nil
  /// Pages held in this process by paged key/value caches; nil unless the model pages its cache
  /// (specs/orvlet-engine-paged-kv-row-1121.md).
  var kvLivePages: Int? = nil
  /// Index pages the paged cache reserved for the whole serving context at load, before any key or
  /// value block was committed (row 2401); nil unless the model pages its cache.
  var kvReservedPages: Int? = nil
  /// Paged KV hot tier (row 2532): the resident budget in megabytes, the resident and spilled
  /// key/value bytes now, and the tier's counters since load.
  var kvHotCacheMB: Int? = nil
  var kvResidentBytes: Int? = nil
  var kvPeakResidentBytes: Int? = nil
  var kvSpilledBytes: Int? = nil
  var kvSpill: LabPagedKVSpillCounters.Values? = nil
  var observedKVPrecision: NativeKVPrecisionObservation? = nil
  var kvObservationRevision: UUID? = nil
  /// The draft model (catalog id), its tokens per step and the share of proposed tokens accepted.
  var draftModel: String? = nil
  var draftTokens: Int? = nil
  var draftAcceptance: Double? = nil
  /// The DFlash 2 startup microbenchmark's verdict, when a package is loaded (row 1976).
  var dflashGate: NativeDFlashStartupGate? = nil
  /// A loaded DSpark draft's cumulative acceptance statistics (row 1583).
  var dspark: NativeDSparkStatusSummary? = nil
  /// The selected target's native MTP depth and accepted/proposed ratio.
  var mtpDepth: Int? = nil
  var mtpAcceptance: Double? = nil
  /// Latest fixed-size count summary from the active target's most recent speculative decode.
  var speculativeVerification: NativeSpeculativeVerification? = nil
  /// Mean draft tokens proposed per verification round since the draft loaded, and its adaptive
  /// cut-off (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
  var draftMeanTokens: Double? = nil
  var draftCutoff: NativeDraftCutoff? = nil
  /// A loaded GGUF's repeating layers on Metal and in the model, and its worker threads.
  var ggufOffloadedLayers: Int? = nil
  var ggufLayerCount: Int? = nil
  var ggufCPUThreads: Int? = nil
  /// Decoder layers a GGUF topology placed on CPU buffers, and the host/Metal weight buffer bytes
  /// llama.cpp allocated (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md).
  var ggufCPULayers: Int? = nil
  var ggufHostWeightBytes: UInt64? = nil
  var ggufMetalWeightBytes: UInt64? = nil
  /// The attention kernel the GGUF's flash-attention setting resolved to (specs/metal-flash-attention-toggle.md).
  var ggufAttentionKernel: NativeAttentionKernel? = nil
  var ggufTopologySource: String? = nil
  var ggufTopologyTuningStale: String? = nil
  /// Where a GGUF cluster load placed its weights across this Mac and the paired workers
  /// (specs/orvlet-engine-distributed-inference-v153-row1197.md, row 502); nil for a local load.
  var ggufClusterPlacement: NativeClusterPlacement? = nil
  /// The loaded GGUF's self-speculation strategy and the share of its proposals the target accepted.
  var selfSpeculation: String? = nil
  var selfSpeculationAcceptance: Double? = nil
  /// A requested MTP depth this load does not use, and why (specs/orvlet-engine-mtp-speculation.md,
  /// specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md).
  var mtpRequestedDepth: Int? = nil
  var mtpUnavailable: String? = nil
  var mtpTuningStale: String? = nil
  /// The installed Gemma 4 assistant drafting for the loaded target
  /// (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md).
  var mtpAssistant: String? = nil
  /// Qualified paged speculation of this load and its last request
  /// (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md).
  var pagedSpeculation: NativePagedSpeculationStatus? = nil
  /// How the loaded MLX model's weights were admitted (row 1269); nil for GGUF and when idle.
  var weightResidency: NativeWeightResidency? = nil
  /// The routed-expert store of a streaming load (row 1269).
  var expertCache: NativeJANGHExpertStore.Statistics? = nil
  /// In-situ quantization applied at load (specs/orvlet-engine-in-situ-quantization-row-1207.md).
  var isq: NativeInSituQuantization.Report? = nil
  /// Smelt partial-expert loading applied at load (specs/vmlx-model-conversions.md).
  var smelt: NativeSmelt.Report? = nil
  /// Dynamic on-demand vision encoder residency telemetry (specs/on-demand-vision-residency.md).
  var visionResidency: OnDemandVisionResidencyTelemetry? = nil
}

private extension NativeKVCacheMode {
  var mlxConfiguration: KVCacheConfiguration {
    KVCacheConfiguration(strategy: .turboQuant(.balanced), compatibility: .requireAllLayers)
  }

  var cacheIdentity: String { "mlx-\(rawValue)-v1" }
}

/// Outcome of a tiered memory-pressure eviction pass across an engine or model host
/// (`specs/orvlet-engine-context-shift.md`).
struct EngineMemoryPressureEvictionReport: Sendable, Equatable {
  var level: EngineMemoryPressureLevel
  var mlxEntriesEvicted: Int = 0
  var mlxBytesFreed: UInt64 = 0
  var ggufWarmSlotsEvicted: Int = 0
  var ggufWarmSlotBytesFreed: UInt64 = 0
  var ggufKeptEvicted: Bool = false
  var ggufKeptTokensFreed: Int = 0
  var ggufKeptBytesFreed: UInt64 = 0
  var ggufDeferredClear: Bool = false
  var mlxDeferredClear: Bool = false
  var visionEncodersEvicted: Int = 0
  var visionBytesFreed: UInt64 = 0
  var visionDeferredEviction: Bool = false
  /// Row 3360: pinned FIM sidecar evicted ahead of primary agent KV under memory pressure.
  var fimSidecarEvicted: Bool = false
  var fimSidecarBytesFreed: UInt64 = 0

  var totalBytesFreed: UInt64 {
    mlxBytesFreed + ggufWarmSlotBytesFreed + ggufKeptBytesFreed + visionBytesFreed + fimSidecarBytesFreed
  }
  var didEvictOrDefer: Bool {
    mlxEntriesEvicted > 0 || ggufWarmSlotsEvicted > 0 || ggufKeptEvicted
      || ggufDeferredClear || mlxDeferredClear || visionEncodersEvicted > 0 || visionDeferredEviction
      || fimSidecarEvicted
  }

  mutating func merge(_ other: Self) {
    mlxEntriesEvicted += other.mlxEntriesEvicted
    mlxBytesFreed += other.mlxBytesFreed
    ggufWarmSlotsEvicted += other.ggufWarmSlotsEvicted
    ggufWarmSlotBytesFreed += other.ggufWarmSlotBytesFreed
    ggufKeptEvicted = ggufKeptEvicted || other.ggufKeptEvicted
    ggufKeptTokensFreed += other.ggufKeptTokensFreed
    ggufKeptBytesFreed += other.ggufKeptBytesFreed
    ggufDeferredClear = ggufDeferredClear || other.ggufDeferredClear
    mlxDeferredClear = mlxDeferredClear || other.mlxDeferredClear
    visionEncodersEvicted += other.visionEncodersEvicted
    visionBytesFreed += other.visionBytesFreed
    visionDeferredEviction = visionDeferredEviction || other.visionDeferredEviction
    fimSidecarEvicted = fimSidecarEvicted || other.fimSidecarEvicted
    fimSidecarBytesFreed += other.fimSidecarBytesFreed
  }
}

/// Owns the model and every resource reservation. Callers never receive a raw model or
/// container, so unload cannot race an escaped GPU operation.
actor NativeMLXEngine {
  private let core: EngineGovernor
  private let policy: NativeMLXWiredPolicy
  private(set) var container: ModelContainer?
  /// The paired text container of a vision load (row 2978): the same checkpoint through the
  /// language loader, serving media-free chat turns so qualified hybrid prompt reuse applies
  /// to the default load. Its memory lease and wiring ticket are its own.
  private var pairedTextContainer: ModelContainer?
  private var pairedTextLease: NativeMemoryLease?
  private var pairedTextTicket: WiredMemoryTicket?
  /// Whether this load paired its text container with an MTP depth already in the profile, so
  /// a same-model reload keeping that head does not drop the pairing (row 2978).
  private var pairedAllowsMTP = false
  private(set) var ggufModel: NativeGGUFModel?
  private(set) var selection: LocalMLXModel?
  /// The residual-stream direction file installed on the loaded Flint model (row 2164), and whether
  /// its projection probe was on. A load that changes either reloads the weights.
  private var loadedSteeringFile: String?
  private var loadedSteeringProbe = false
  /// Owns this engine's compiled graphs (EngineCompiledGraphCache); released on every unload.
  private let graphLoad = UUID()
  /// The loaded MLX model's tokenizer, to count what each turn holds.
  private(set) var tokenizer: (any MLXLMCommon.Tokenizer)?
  /// The loaded MLX model's token bytes for structured output and log-probabilities, read on the
  /// first request that needs them (nil value: the tokenizer is not supported).
  private var vocabulary: (identity: String, value: StructuredOutputVocabulary?)?

  func structuredVocabulary(_ selection: LocalMLXModel) -> StructuredOutputVocabulary? {
    if let vocabulary, vocabulary.identity == selection.identity { return vocabulary.value }
    let value = try? StructuredOutputVocabulary(tokenizerFile: selection.directory.appendingPathComponent("tokenizer.json"))
    vocabulary = (selection.identity, value)
    return value
  }
  /// How the loaded model's full-attention cache is stored.
  private var kvPrecision: KVCachePrecision = .float16
  /// Explicit asymmetric KV-cache precision (Q8/FP16 keys + affine/TurboQuant values; SnapMLA on absorbed MLA).
  private var asymmetricAllocation: AsymmetricKVAllocation?
  private var asymmetricPrecision: AsymmetricKVPrecision?
  private var kvObservation = NativeKVPrecisionObservationState()
  /// Typed cache policy forwarded to every MLX GenerateParameters value for this load.
  private var kvCacheConfiguration: KVCacheConfiguration?
  /// Layout tags of the loaded model's own caches, checked on every cold restore.
  private var cacheLayoutTags: [String]?
  private var pairedTextCacheLayoutTags: [String]?
  private var promptLookupCacheTrimmable = false
  /// Cold-tier compression for model-owned cache snapshots. Off unless the
  /// operator opts in with ORVLET_ENGINE_COLD_CACHE_COMPRESSION=affine8.
  private let coldCacheCompression: NativeCachePersistenceCodec.Compression =
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_COLD_CACHE_COMPRESSION"] == "affine8"
      ? .affine8 : .none
  /// The context the loaded MLX model was given at load.
  private var contextFit: NativeContextFit?
  private var residentLease: NativeMemoryLease?
  /// How the loaded MLX model's weights were admitted (row 1269).
  private var weightResidency: NativeWeightResidency?
  /// The bounded routed-expert store of a streaming load (row 1269); the model's experts own it too.
  private var expertStore: (any NativeRoutedExpertStoring)?
  /// Row 2767: this load's learned-residency recording (and plan, when adopted).
  private var learnedResidency: NativeLearnedResidency.Session?
  /// Held by the real MLX container; independent of governor/wired reservations.
  private var mlxPoolLease: EngineMLXMemoryPool.Lease?
  private var residentTicket: WiredMemoryTicket?
  private var busy = false
  /// Resident-model keep-warm (row 2151): beats one tiny GPU command while the engine is idle.
  private let residencyHeartbeatConfiguration: EngineResidencyHeartbeatConfiguration?
  private var residencyHeartbeat: EngineResidencyHeartbeat?
  /// Whether the loaded model's weights hold an active (wired) ticket (row 2151).
  private var residentWeightsWired = false
  /// Requests of a loaded parallel profile running together (specs/orvlet-engine-serving.md).
  private var sharedTurns = 0
  private var mlxBatchSlots = 1
  /// The loaded MLX model's `gpuLayers` (row 1194); nil runs every layer on Metal.
  private var mlxGPULayers: Int?
  private var mlxBatchDriver: MLXDecodeBatchDriver?
  /// The batched GGUF context's memory, held while the model is loaded.
  private var batchLeases: [NativeMemoryLease] = []
  /// The loaded model's prefill chunk (nil: the runtime's default).
  private var prefillChunk: Int?
  /// The loaded model's prompt-lookup depth (0 off; nil the built-in default) and whether Flint's resident kernel is decoding for it.
  private var promptLookupTokens: Int?
  private var residentFlintKernel = false
  /// The loaded MLX model runs its sampling chain through compiled graphs (load option `compiledGraphs`).
  private var compiledGraphs = false
  /// Batch-invariant results for the loaded parallel MLX profile (row 1691).
  private var batchInvariant = false
  /// The installed fused-decode decorator and the tuning the load asked for explicitly
  /// (specs/orvlet-engine-megakernel-decode-row-1582.md, "Load option and kernel sources").
  private var fusedDecodeModel: MegakernelDecodeModel?
  private var fusedDecodeTuning: MegakernelDecode.Tuning?
  /// The loaded model's fused decode: tuning, kernel digests and counters; nil when not installed.
  var fusedDecodeStatus: EngineStatus.FusedDecode? {
    guard container != nil, let fused = fusedDecodeModel else { return nil }
    return .init(tuning: fused.tuning,
      kernels: fused.kernelSources.map { .init(name: $0.name, sha256: $0.sha256, bytes: $0.bytes) },
      fusedForwards: fused.fusedSteps, baseForwards: fused.baseForwards)
  }
  /// The installed fused decode's kernel sources (control `fusedDecodeSources`); nil when not installed.
  var fusedDecodeSources: [MegakernelDecode.KernelSource]? {
    guard container != nil, let fused = fusedDecodeModel else { return nil }
    return fused.kernelSources
  }
  /// Opt-in W4A8 prefill status and logit-difference safety gate receipt (row 2152); nil when no model is loaded.
  private(set) var w4a8PrefillStatus: NativeW4A8Prefill.Status?
  var batchInvariantActive: Bool { container != nil && batchInvariant && mlxBatchDriver != nil }
  /// Whether this engine's generations use compiled graphs: the load option, unless the process
  /// override `ORVLET_ENGINE_COMPILED_GRAPHS` forces them (1) or forbids them (0).
  var compiledGraphsActive: Bool { container != nil && EngineCompiledGraphCache.shared.allows(loadOption: compiledGraphs) }
  private var phasePricing: NativeMLXPhasePricing?
  /// The last phase-priced turn's admission receipt, including refusals (diagnostic only; never
  /// persisted or sent). Nil after a fixed-path turn.
  private(set) var lastPhaseAdmission: NativeMLXPhaseAdmissionReceipt?
  /// GGUF context shift for the loaded model (specs/orvlet-engine-context-shift.md).
  private var contextShift = false
  /// The rolling GGUF prompt cache (specs/orvlet-engine-context-shift.md): the kept context's
  /// partition, tokens and reservation, and per-partition statistics.
  private var ggufKept: (partition: String, tokens: Int, lease: NativeMemoryLease)?
  private var ggufCounters: [String: (requests: Int, hits: Int, misses: Int, reused: Int, prompt: Int, lastUsed: Double)] = [:]
  /// Clears that arrived during a solo operation, applied when it ends (`clearGGUFKept`).
  private var ggufDeferredClear: (all: Bool, partitions: Set<String>) = (false, [])
  /// Critical memory pressure arrived while an MLX turn was engaged; clear residual idle entries once idle.
  private var mlxDeferredClearOnCritical = false
  /// The loaded GGUF's self-speculation strategy or its own MTP head and their counters
  /// (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md).
  private var ggufSpeculation: NativeGGUFSelfSpeculation.Mode?
  private var ggufSpeculationTelemetry = NativeGGUFSpeculationTelemetry()
  /// The attached GGUF draft model's inspected files (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md),
  /// which price its request-scoped context. The draft itself is held by the loaded target.
  private var ggufDraftSelection: LocalMLXModel?
  /// A requested MTP depth the load could not use, and why: the GGUF has no MTP layers
  /// (`mtpUnavailable`) or a tuned depth was measured on another Mac or other model files
  /// (`mtpTuningStale`: device | model).
  private var mtpRequestedDepth: Int?
  private var mtpUnavailable: String?
  /// The loaded MLX model's in-situ quantization, nil when it loaded at its checkpoint's precision.
  private var isqReport: NativeInSituQuantization.Report?
  private var smeltReport: NativeSmelt.Report?
  private var mtpTuningStale: String?
  /// Where a loaded GGUF's CPU layers came from (`preset` or `file`), and why a tuned layer map was
  /// not used (`device` or `model`) (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md).
  private var ggufTopologySource: String?
  private var ggufTopologyTuningStale: String?
  /// The cluster placement of the loaded GGUF (row 502), nil for a local load.
  private var ggufClusterPlacement: NativeClusterPlacement?

  /// Execution policy for a GGUF turn on either a solo (`parallel == 1`) or batched (`parallel > 1`)
  /// load (`specs/orvlet-engine-context-shift.md`). Multimodal GGUF turns bypass llama.cpp's
  /// continuous text batcher and allocate a standalone `llama_context` while invoking the
  /// non-thread-safe `mtmd` context, so on batched loads they serialize exclusively
  /// (`runsOnBatcher == false`) and acquire a full governor memory lease (`needsTurnLease == true`),
  /// keeping no rolling context between requests (`rolling == false`).
  struct GGUFTurnExecutionPolicy: Sendable, Equatable {
    let runsOnBatcher: Bool
    let needsTurnLease: Bool
    let rolling: Bool

    static func resolve(
      isBatched: Bool, hasMedia: Bool, promptReuseEnabled: Bool, qualifying: Bool
    ) -> GGUFTurnExecutionPolicy {
      GGUFTurnExecutionPolicy(
        runsOnBatcher: isBatched && !hasMedia,
        needsTurnLease: !isBatched || hasMedia,
        rolling: !isBatched && promptReuseEnabled && !qualifying
      )
    }
  }

  /// Acquires or reuses the governor memory lease for a GGUF turn that allocates its own
  /// `llama_context` (every solo turn and every multimodal turn bypassing a batched load).
  private func reserveGGUFTurnLease(rolling: Bool, selection: LocalMLXModel) throws -> NativeMemoryLease {
    if rolling, let kept = ggufKept {
      // Reuse the active context memory reservation across both same-partition hits and
      // cross-partition warm swaps so lab_gguf_chat can stash/restore warm KV slots in place.
      ggufKept = nil
      return kept.lease
    }
    // Only wipe kept contexts and warm slots when rolling reuse is disabled for this turn;
    // if ggufKept is nil after a single-partition clear, other partitions remain in warm_slots.
    if !rolling { releaseGGUFKept() }
    return try core.reserveModelMemory(ggufTurnEstimate(selection), job: UUID().uuidString)
  }

  /// What one GGUF turn reserves: the whole context (llama.cpp allocates it every turn) plus, on a
  /// speculative load, the rollback snapshots and the MTP head's cells.
  private func ggufTurnEstimate(_ selection: LocalMLXModel) throws -> NativeMemoryEstimate {
    var estimate = try selection.generationEstimate(tokens: selection.contextTokens)
    if let mode = ggufSpeculation, let metadata = selection.gguf {
      let extra = try NativeGGUFSelfSpeculation.turnBytes(mode, metadata: metadata, contextTokens: selection.contextTokens)
      let (sum, overflow) = estimate.cacheBytes.addingReportingOverflow(extra)
      guard !overflow else { throw failure("resource_pressure", "Model memory geometry overflows.") }
      estimate.cacheBytes = sum
    }
    // The draft model's context for this turn (row 653): its cells for the target's loaded context.
    if case .draftModel? = ggufSpeculation, let draft = ggufDraftSelection {
      let extra = try NativeGGUFSpeculativeDraftV153Row653.turnBytes(draftKVBytesPerToken: draft.kvBytesPerToken,
        contextTokens: selection.contextTokens)
      let (sum, overflow) = estimate.cacheBytes.addingReportingOverflow(extra)
      guard !overflow else { throw failure("resource_pressure", "Model memory geometry overflows.") }
      estimate.cacheBytes = sum
    }
    return estimate
  }

  /// Cache warming (specs/orvlet-engine-cache-and-reasoning.md, "Cache warming"): prefills the
  /// request's prompt into its partition's kept cache and generates nothing.
  func warmCache(_ request: LocalInferenceRequest, expectedModelID: String) async throws -> NativeAPIGeneration.WarmReceipt {
    try await warmCache(request, expectedModelID: expectedModelID, idle: false)
  }

  /// Rows 2018 and 2169: the same warming turn for an idle prefill, which must leave the *next*
  /// request's own cache path intact. With a plain draft model resident the conversation is
  /// prefilled into the paired target/draft caches under the draft path's own reuse key; a resident
  /// MTP, DFlash or DSpark drafter serves requests without this cache at all, so there is nothing to
  /// prefill and the attempt is refused instead of leaving a half-usable cache behind.
  func warmIdlePrefillCache(_ request: LocalInferenceRequest, expectedModelID: String) async throws
    -> NativeAPIGeneration.WarmReceipt {
    try await warmCache(request, expectedModelID: expectedModelID, idle: true)
  }

  private func warmCache(_ request: LocalInferenceRequest, expectedModelID: String, idle: Bool) async throws
    -> NativeAPIGeneration.WarmReceipt {
    try Task.checkCancellation()
    guard !engaged else { throw failure("busy_service", "The Orvlet Engine is busy.") }
    guard let selection, selection.identity == expectedModelID else {
      throw failure("provider_changed", "The loaded model changed before warming started.")
    }
    guard promptReuseEnabled else { throw EngineAPIFailure.conflict("Prompt reuse is off in this engine, so nothing can be kept.") }
    guard ggufModel?.isBatched != true, mlxBatchSlots == 1 else {
      throw EngineAPIFailure.conflict("A model loaded with parallel requests keeps no prompt cache to warm.")
    }
    guard !EngineImageInput.hasImages(request) else { throw failure("invalid_input", "Only text prompts can be warmed.") }
    if idle, recurrentPromptReuse || pairedTextContainer != nil {
      throw EngineAPIFailure.conflict("A hybrid model keeps recurrent checkpoints that an idle prefill does not record.")
    }
    if idle, draft == nil, mtp != nil || dflashDraft != nil || dsparkDraft != nil || mtpHeadDraft != nil {
      throw EngineAPIFailure.conflict("A resident speculative drafter serves requests without this engine's prompt cache.")
    }
    if idle, draft != nil {
      // The prefill may only run where the next request will take the paired draft path, under this
      // key, so the cache it leaves is the one that request will look for.
      guard pagedSpeculation == nil, !recurrentPromptReuse, !selection.loadConfiguration.harmony,
        NativeSpeculativeGeneration.accepts(request) || NativeSpeculativeGeneration.acceptsPlainText(request)
      else {
        throw EngineAPIFailure.conflict("This request's drafting route keeps no paired prompt cache to prefill.")
      }
    }
    beginBusy()
    defer { finishOperation() }
    lastPhaseAdmission = nil
    try selection.validate()
    if let ggufModel {
      var lease: NativeMemoryLease
      if let kept = ggufKept, kept.partition == request.cachePartition.id {
        lease = kept.lease
        ggufKept = nil
      } else {
        releaseGGUFKept()
        lease = try core.reserveModelMemory(ggufTurnEstimate(selection), job: UUID().uuidString)
      }
      do {
        let receipt = try await NativeAPIGeneration.warm(model: ggufModel, request: request,
          contextLimit: selection.contextTokens, prefillChunk: prefillChunk)
        adoptGGUFKept(partition: request.cachePartition.id, lease: lease)
        return receipt
      } catch {
        adoptGGUFKept(partition: request.cachePartition.id, lease: lease)
        throw error
      }
    }
    guard let container else { throw failure("unavailable_capability", "Load a model first.") }
    let admission = try turnAdmission(selection, maximumTokens: 1, clampsResponse: true,
      phaseEligible: request.controls.isEmpty && !EngineImageInput.hasAudio(request)
        && request.qualificationInputTokenIDs == nil,
      protectedPartition: request.cachePartition)
    try await admission.begin()
    do {
      try await admission.admit(NativeTurnText(request), imageTokens: 0)
      lastPhaseAdmission = await admission.phaseAdmissionReceipt
    } catch {
      lastPhaseAdmission = await admission.phaseAdmissionReceipt
      throw error
    }
    // A plain draft shares one cache identity with the target (the draft path's own key); warming
    // only the target would make the next turn reject both halves, so neither is dropped here.
    let pairedDraft = idle ? draft : nil
    if pairedDraft == nil { draft?.reuse.clear(request.cachePartition) }
    let reuse = self.reuse
    // Row 2978: an explicit warm stages the cache the next turn takes, so it runs on the
    // container that turn will use, under that route's key.
    let pairedText = pairedDraft == nil && servesPairedText(request)
    let serving = pairedText ? (pairedTextContainer ?? container) : container
    let chunk = await admission.selectedPrefillChunk ?? prefillChunk
      ?? (pairedText && expertStore == nil ? Self.defaultTextPrefillChunk : nil)
    let key = promptReuseKey(selection, chunk: chunk)
      + (pairedDraft.map { "/draft:" + $0.selection.identity } ?? "")
      + (pairedText ? NativePairedTextContainer.keySuffix : "")
    let kvCacheConfiguration = self.kvCacheConfiguration
    let recurrentPromptReuse = self.recurrentPromptReuse || pairedText
    let checkpointCap = Self.recommendedCheckpointCap(selection: selection, budget: core.budget)
    let receipt: NativeAPIGeneration.WarmReceipt
    do {
      receipt = try await serving.perform { context in
        let dorySchedule = (context.model as? NativeDoryModel)?.executionSchedule(forEffort: request.reasoningEffort)
        let doryLoops = dorySchedule?.activePasses
        let raonAlpha = try RaonSteeringSelection.resolveAlpha(for: context.model, request: request)
        let effectiveKey = (dorySchedule.map { key + "/schedule:" + $0.fingerprint.keyComponent } ?? key)
          + RaonSteeringSelection.keySuffix(alpha: raonAlpha)
        var warmRequest = request
        if doryLoops != nil, warmRequest.reasoningEffort != nil { warmRequest.thinking = nil }
        return try await RaonSteeringSelection.$alpha.withValue(raonAlpha) {
        try await NativeDoryLoopSelection.$loops.withValue(doryLoops) {
          try await NativeDoryLoopSelection.$schedule.withValue(dorySchedule) {
            try await EnginePrefillChunk.$current.withValue(chunk) {
              if let pairedDraft {
                return try await NativePairedPromptWarm.warm(context: context, draft: pairedDraft, request: warmRequest,
                  contextLimit: selection.contextTokens, reuse: reuse, reuseKey: effectiveKey,
                  kvCacheConfiguration: kvCacheConfiguration)
              }
              if idle {
                return try await NativeIdlePromptWarm.warm(context: context, request: warmRequest,
                  contextLimit: selection.contextTokens, reuse: reuse, reuseKey: effectiveKey,
                  kvCacheConfiguration: kvCacheConfiguration)
              }
              return try await NativeAPIGeneration.warm(context: context, request: warmRequest, contextLimit: selection.contextTokens,
                reuse: reuse, reuseKey: effectiveKey, kvCacheConfiguration: kvCacheConfiguration,
                recurrentReuse: recurrentPromptReuse, captureHidden: mtp != nil,
                maxCheckpoints: checkpointCap)
            }
          }
        }
        }
      }
    } catch { await admission.end(); throw error }
    await admission.end()
    if pairedDraft != nil {
      // Both halves are committed together; a half-kept pair is dropped whole, as a finished turn does.
      let (mainCommitted, draftCommitted) = commitKeptCaches(selection)
      if let draftCommitted, mainCommitted != draftCommitted {
        _ = reuse.clear(request.cachePartition)
        _ = pairedDraft?.reuse.clear(request.cachePartition)
      }
    } else {
      let cost = activeKVCacheCost(selection)
      let core = self.core
      reuse.commit { tokens, rowBytes in
        try core.reserveModelMemory(NativeMemoryEstimate(cacheBytes: try cost.bytes(tokens: tokens), overheadBytes: rowBytes), job: UUID().uuidString)
      }
    }
    return receipt
  }

  // MARK: Imprint (row 2019)

  /// Row 2019: how much of one chat would resume from the kept RAM prompt state and from the cold
  /// disk tier, without serving the turn (`specs/orvlet-engine-cache-and-reasoning.md`, "Imprint").
  func imprintQuery(_ request: LocalInferenceRequest, expectedModelID: String) async throws -> EngineImprint.Query {
    let reuseStore = reuse
    let sealing = automaticPromptCacheSealing
    return try await imprintTurn(request, expectedModelID: expectedModelID) { container, selection, key, disk in
      try await container.perform { context in
        let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
        guard input.text.mask == nil, input.image == nil, input.video == nil, input.audio == nil else {
          throw CoreFailure(code: "invalid_input", message: "Only ordinary text chats can be imprinted.")
        }
        let prompt = input.text.tokens.asArray(Int.self)
        let current = NativePromptSchedule.forModel(context.model, tokens: prompt.count)
        let partition = request.cachePartition
        var ramStatus = "absent"
        var ramResume = 0
        if let retained = reuseStore.retained(partition), retained.key == key {
          ramResume = EngineImprint.resumeTokens(of: retained.tokens, schedule: retained.boundary?.schedule,
            prompt: prompt, current: current)
          ramStatus = ramResume > 0 ? "resident" : "mismatch"
        }
        var diskStatus = "absent"
        var diskResume = 0
        if let disk {
          switch await NativeAutomaticPromptCache.diskState(context: disk, partition: partition, prompt: prompt,
            current: current) {
          case .resume(let tokens):
            diskStatus = "available"; diskResume = tokens
          case .mismatch:
            diskStatus = "mismatch"
          case .absent:
            diskStatus = sealing.usable ? "absent" : "inactive"
          }
        } else {
          diskStatus = sealing.usable ? "absent" : "inactive"
        }
        return EngineImprint.Query(model: selection.identity, partition: partition.id, promptTokens: prompt.count,
          ramResumeTokens: ramResume, ramStatus: ramStatus, diskResumeTokens: diskResume, diskStatus: diskStatus)
      }
    }
  }

  /// Row 2019: load this chat's cold snapshot into the kept RAM cache before the client sends the
  /// turn, so its prompt is not re-read. Nothing is generated and no token leaves the engine.
  func imprintPreload(_ request: LocalInferenceRequest, expectedModelID: String) async throws -> EngineImprint.Preload {
    let reuseStore = reuse
    return try await imprintTurn(request, expectedModelID: expectedModelID) { container, selection, key, disk in
      guard let disk else {
        throw EngineAPIFailure.conflict("This load keeps no disk prompt state to preload.")
      }
      return try await container.perform { context in
        let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
        guard input.text.mask == nil, input.image == nil, input.video == nil, input.audio == nil else {
          throw CoreFailure(code: "invalid_input", message: "Only ordinary text chats can be imprinted.")
        }
        let prompt = input.text.tokens.asArray(Int.self)
        guard !prompt.isEmpty, prompt.count < selection.contextTokens else {
          throw CoreFailure(code: "invalid_input", message: "The prompt does not fit the loaded model's context.")
        }
        let current = NativePromptSchedule.forModel(context.model, tokens: prompt.count)
        let partition = request.cachePartition
        func report(_ result: String, _ retained: (key: String, tokens: [Int], cache: [KVCache],
          boundary: NativePromptBoundaryRow?, lease: NativeMemoryLease?, media: [String], mediaEnd: Int)?) -> EngineImprint.Preload {
          let tokens = retained?.tokens ?? []
          return EngineImprint.Preload(model: selection.identity, partition: partition.id, promptTokens: prompt.count,
            result: result, keptTokens: tokens.count,
            ramResumeTokens: EngineImprint.resumeTokens(of: tokens, schedule: retained?.boundary?.schedule,
              prompt: prompt, current: current))
        }
        let resident = reuseStore.retained(partition)
        if let resident, resident.key == key,
          EngineImprint.resumeTokens(of: resident.tokens, schedule: resident.boundary?.schedule, prompt: prompt,
            current: current) == prompt.count {
          return report("already_resident", resident)
        }
        let state = await NativeAutomaticPromptCache.diskState(context: disk, partition: partition, prompt: prompt,
          current: current)
        switch state {
        case .absent:
          return report("no_snapshot", resident)
        case .mismatch:
          return report("mismatch", resident)
        case .resume(let resumeTokens):
          if let resident, resident.key == key {
            let keptResume = EngineImprint.resumeTokens(of: resident.tokens, schedule: resident.boundary?.schedule,
              prompt: prompt, current: current)
            guard resumeTokens > keptResume else { return report("unchanged", resident) }
          }
        }
        let epoch = reuseStore.begin(partition: partition)
        let restored = await NativeAutomaticPromptCache.restore(context: disk, role: .main, partition: partition,
          admission: epoch, prompt: prompt, schedule: current, reuse: reuseStore)
        let installed = restored ? reuseStore.retained(partition) : nil
        reuseStore.discardRunning()
        return report(restored ? "loaded" : "mismatch", installed ?? resident)
      }
    }
  }

  /// One imprint turn (row 2019): the guards, admission and reuse identity a cache-warming turn
  /// takes, minus every serving side effect — no token is generated and no client counter moves.
  /// `work` runs inside the model container with the key this chat's next request would look for.
  private func imprintTurn<T: Sendable>(_ request: LocalInferenceRequest, expectedModelID: String,
    _ work: @Sendable (ModelContainer, LocalMLXModel, String, NativeAutomaticPromptCache.Context?) async throws -> T) async throws -> T {
    try Task.checkCancellation()
    guard !engaged else { throw failure("busy_service", "The Orvlet Engine is busy.") }
    guard let selection, selection.identity == expectedModelID else {
      throw failure("provider_changed", "The loaded model changed before the imprint request started.")
    }
    guard promptReuseEnabled else {
      throw EngineAPIFailure.conflict("Prompt reuse is off in this engine, so no prompt state is held to resume from.")
    }
    guard ggufModel?.isBatched != true, mlxBatchSlots == 1 else {
      throw EngineAPIFailure.conflict("A model loaded with parallel requests keeps no per-chat prompt state to imprint.")
    }
    guard automaticPromptCachePersistenceEnabled, automaticPromptCacheStore != nil else { throw EngineImprint.retentionOff() }
    guard !EngineImageInput.hasImages(request), !EngineImageInput.hasAudio(request), request.rawPrompt == nil,
      request.prediction == nil, request.qualificationInputTokenIDs == nil, !request.oneShot else {
      throw failure("invalid_input", "Only ordinary text chats can be imprinted.")
    }
    guard ggufModel == nil, draft == nil, mtp == nil, dflashDraft == nil, dsparkDraft == nil, mtpHeadDraft == nil,
      pagedSpeculation == nil, !recurrentPromptReuse, pairedTextContainer == nil else {
      throw EngineAPIFailure.conflict("This load's draft or paged route keeps no single per-chat prompt state to imprint.")
    }
    beginBusy()
    defer { finishOperation() }
    try selection.validate()
    guard let container else { throw failure("unavailable_capability", "Load a model first.") }
    let admission = try turnAdmission(selection, maximumTokens: 1, clampsResponse: true, phaseEligible: false,
      protectedPartition: request.cachePartition)
    try await admission.begin()
    do {
      try await admission.admit(NativeTurnText(request), imageTokens: 0)
      lastPhaseAdmission = await admission.phaseAdmissionReceipt
    } catch {
      lastPhaseAdmission = await admission.phaseAdmissionReceipt
      throw error
    }
    let chunk = await admission.selectedPrefillChunk ?? prefillChunk
    let key = promptReuseKey(selection, chunk: chunk)
    let disk = automaticPromptCacheContext(for: selection, cacheKey: key)
    do {
      // The chat renders on the same prefill chunk the request itself would render on, so the
      // schedules compared here are the schedules the next turn compares.
      let value = try await EnginePrefillChunk.$current.withValue(chunk) {
        try await work(container, selection, key, disk)
      }
      await admission.end()
      return value
    } catch {
      await admission.end()
      throw error
    }
  }

  /// Frees the kept GGUF context and its reservation. llama.cpp's kept context is freed whether or
  /// not the engine was tracking one; returns the tokens it held.
  @discardableResult
  private func releaseGGUFKept() -> Int {
    let tokens = ggufModel?.releaseKept() ?? 0
    ggufKept = nil
    return tokens
  }

  /// Adopts the context llama.cpp kept after a turn, with the turn's reservation, even when the
  /// Swift side failed afterwards (cancellation, validation): llama.cpp and the engine never disagree
  /// about what is kept (specs/orvlet-engine-context-shift.md).
  private func adoptGGUFKept(partition: String, lease: NativeMemoryLease?) {
    guard let tokens = ggufModel?.keptTokens else { return }
    guard let lease else { releaseGGUFKept(); return }
    ggufKept = (partition, tokens, lease)
  }
  private var chunkKey: String { prefillChunk.map { "/chunk:\($0)" } ?? "" }

  private func promptReuseKey(_ selection: LocalMLXModel, chunk: Int?) -> String {
    selection.identity + "/" + cacheMode + adapterKey
      + (chunk.map { "/chunk:\($0)" } ?? "") + "/" + NativePromptBoundary.policy
  }

  /// Dynamic ladder checkpoint cap sized from Mac usable memory headroom (`NativeMemoryBudget`):
  /// keeps 24 GiB Macs lean (2–3 checkpoints on large models) while letting 64–128 GiB Macs retain
  /// 8–12 structural + geometric anchors.
  nonisolated static func recommendedCheckpointCap(selection: LocalMLXModel, budget: NativeMemoryBudget) -> Int {
    let weights = selection.weightsBytes
    let working: UInt64 = 3 << 30
    let spare = budget.usableBytes > (weights &+ working) ? (budget.usableBytes - weights - working) : 0
    // Conservative ~180 MiB per-checkpoint heuristic when detailed geometry isn't known;
    // MARCONI eviction inside `NativePromptReuse.insert` still enforces exact governor leases.
    let estimatedPerCheckpoint: UInt64 = 180 << 20
    return NativePromptCheckpointPolicy.recommendedMaxCheckpoints(
      perCheckpointBytes: estimatedPerCheckpoint, availableHeadroomBytes: spare)
  }

  /// Row 2978: whether this request is served by the paired text container (a media-free
  /// ordinary chat turn on a paired vision load).
  private func servesPairedText(_ request: LocalInferenceRequest) -> Bool {
    pairedTextContainer != nil && NativePairedTextContainer.serves(
      hasImages: EngineImageInput.hasImages(request), hasVideo: EngineImageInput.hasVideo(request),
      hasAudio: EngineImageInput.hasAudio(request), raw: request.rawPrompt != nil,
      qualification: request.qualificationInputTokenIDs != nil)
  }

  /// Drops the paired text container, its ticket and lease, and the entries it kept (a
  /// same-model load that installs an adapter, draft or MTP head in place, or unload).
  private func dropPairedText() async {
    guard pairedTextContainer != nil else { return }
    pairedTextContainer = nil
    pairedTextCacheLayoutTags = nil
    pairedAllowsMTP = false
    if let pairedTextTicket { _ = await pairedTextTicket.end() }
    pairedTextTicket = nil
    pairedTextLease = nil
    reuse.clear()
  }
  private var engaged: Bool { busy || sharedTurns > 0 }
  private var idleWaiters: [CheckedContinuation<Void, Never>] = []
  private var cacheMode = "upstream"
  /// The loaded model keeps hybrid prompts through recurrent checkpoints (qualified families only:
  /// specs/native-sampling-cache-qualification.md, "Qualified hybrid prompt reuse").
  private var recurrentPromptReuse = false
  /// Qualified paged speculation of this load (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md):
  /// the target's qualified layer count, the qualification with the current draft, and the last request's receipt.
  private var pagedTargetLayers: Int?
  private var pagedSpeculation: NativePagedSpeculationQualification?
  private var pagedReceipt: NativePagedSpeculationReceipt?
  /// The paged cache's hot tier in megabytes (row 2532); nil when the load keeps every page in RAM.
  private var pagedHotCacheMB: Int?
  /// The cache is stored in bounded 16-token pages (`pagedKVCache`): the loaded model alone
  /// (specs/orvlet-engine-paged-kv-row-1121.md) or target and draft for qualified speculation (row 1272).
  /// Both use one cache identity, because the page storage is the same.
  private var pagesKVCache: Bool { cacheMode == NativePagedSpeculationQualification.cacheMode }
  /// The serving context a paged load reserved index space for (row 2401); nil when the load does
  /// not page its cache.
  private var pagedReservedPositions: Int?
  /// Layouts whose kept caches may be saved as slots or automatic snapshots: the upstream contiguous
  /// cache and the single-model paged cache, which holds the same logical keys and values. Paged
  /// speculation keeps its row-1272 boundary (no slots or automatic snapshots).
  private var fullPrecisionUpstream: Bool { cacheMode == "upstream" || (pagesKVCache && pagedSpeculation == nil) }
  private var loads = 0
  private var responses = 0
  /// The key/value cache of the previous request and the tokens it holds, so that a request
  /// that repeats its prefix (every agent turn does) is not prefilled again
  /// (specs/orvlet-engine.md, "Prompt reuse").
  private let reuse = NativePromptReuse()
  /// Dedicated multi-anchor hybrid FIM prefix cache (`specs/orvlet-engine-wisp2-mtp.md`), isolated
  /// from chat `reuse` so consecutive keystroke completions never evict conversation caches.
  private let fimPrefixCache = NativeHybridFIMPrefixCache()
  /// Dedicated Pure-FA arbitrary-offset token-LCP prefix cache for Wisp-2.1
  /// (`specs/orvlet-engine-wisp21-eagle3.md`), isolated from chat `reuse` and hybrid `fimPrefixCache`.
  private let wisp21PrefixCache = NativeWisp21PrefixCache()
  private var promptReuseEnabled: Bool
  private var automaticPromptCacheStore: AutomaticPromptCacheStore?
  private var automaticPromptCachePersistenceEnabled: Bool
  private var automaticPromptCacheClearDepth = 0
  /// Whether cold snapshots are sealed, and with which key (specs/orvlet-engine-cache-and-reasoning.md,
  /// "Encrypted cold snapshots"). Required without a key keeps the cold tier inactive.
  private var automaticPromptCacheSealing = AutomaticPromptCacheSealing.off
  private var mayUseAutomaticPromptCache: Bool {
    automaticPromptCachePersistenceEnabled && promptReuseEnabled
      && automaticPromptCacheClearDepth == 0 && automaticPromptCacheStore != nil
      && automaticPromptCacheSealing.usable
  }
  /// Where a failed cold-tier save is reported (a log line); set by the host that owns the log.
  private var promptCacheSaveFailure: (@Sendable (String) -> Void)?
  func setPromptCacheSaveFailure(_ sink: (@Sendable (String) -> Void)?) { promptCacheSaveFailure = sink }
  /// Why the disk prompt-cache option is inert for the loaded model, or nil (PromptCachePersistenceNotice).
  var promptCachePersistenceInertReason: String? {
    guard let model = selection else { return nil }
    let layout = pairedTextContainer != nil ? pairedTextCacheLayoutTags : cacheLayoutTags
    return PromptCachePersistenceNotice.inertReason(.init(
      promptReuse: promptReuseEnabled, isGGUF: model.loader == .gguf,
      recurrentLayers: recurrentPromptReuse || pairedTextContainer != nil,
      fullPrecisionKV: Self.supportsAutomaticPromptCachePersistence(precision: kvPrecision, cacheConfiguration: kvCacheConfiguration)
        && fullPrecisionUpstream,
      adapterLoaded: adapterIdentity != nil,
      languageLoader: model.loader == .language || pairedTextContainer != nil || !acceptsImages,
      hasVocabulary: model.vocabularySize != nil, hasCacheLayout: layout != nil))
  }
  /// Tests only: whether a request could read or write the cold tier now.
  var automaticPromptCacheUsableForTesting: Bool { mayUseAutomaticPromptCache }
  /// The loaded model's parsers (specs/orvlet-engine-cache-and-reasoning.md, "Parser diagnostics").
  private var parsers: EngineParsers.Loaded?
  /// Whether the loaded model was loaded with the vision loader and accepts images.
  private(set) var acceptsImages = false
  /// The loaded vision model's projected image-feature cache (specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md).
  private var imageFeatures: NativeVLMFeatureCache?
  /// The loaded vision model's processor reads video (specs/orvlet-engine-vision.md, "Video input").
  private(set) var acceptsVideo = false
  /// The loaded vision model's `model_type`, which decides how a video is sampled.
  private(set) var videoModelType: String?
  /// Dynamic on-demand vision encoder residency policy & active controller (`specs/on-demand-vision-residency.md`).
  private var visionResidencyPolicy: OnDemandVisionResidencyPolicy = .defaultPolicy
  private var mlxVisionResidency: EngineOnDemandVisionResidencyController<ModelContainer>?
  private var ggufVisionResidency: EngineOnDemandVisionResidencyController<URL>?
  private var testingVisionResidency: (any OnDemandVisionResidencyManaging)?
  private var onDemandVisionActive = false
  private var activeVisionResidency: (any OnDemandVisionResidencyManaging)? {
    testingVisionResidency ?? mlxVisionResidency ?? ggufVisionResidency
  }
  func setVisionResidencyPolicy(_ policy: OnDemandVisionResidencyPolicy) {
    visionResidencyPolicy = policy
  }
  /// Tests only: attaches a synthetic residency controller to verify `status()` and `handleMemoryPressure(level:)`.
  func setVisionResidencyControllerForTesting(_ controller: (any OnDemandVisionResidencyManaging)?) {
    testingVisionResidency = controller
  }

  typealias DFlashPackageLoader = @Sendable (
    _ draft: LocalMLXModel,
    _ id: String,
    _ main: LocalMLXModel,
    _ core: EngineGovernor,
    _ proposals: Int?
  ) async throws -> NativeDFlashDraftPackage

  private var testingDFlashPackageLoader: DFlashPackageLoader?

  /// Tests only: binds a synthetic resident selection and optional DFlash package loader so
  /// `replaceDraft` activation can be tested on pure CPU without Metal execution.
  func configureDraftTestingState(
    selection: LocalMLXModel?,
    kvPrecision: KVCachePrecision = .float16,
    dflashPackageLoader: DFlashPackageLoader? = nil
  ) {
    self.selection = selection
    self.kvPrecision = kvPrecision
    self.testingDFlashPackageLoader = dflashPackageLoader
  }

  /// Effective draft identifier for `replaceDraft` and `status()` without mutating `profile.draftModel`.
  /// When a compatible nested `<model_dir>/dflash2/` companion is auto-discovered (`profile.draftModel == nil`),
  /// falls back to `draft.identity` so `NativeDFlashDraftPackage.load` activates cleanly.
  nonisolated static func effectiveDraftIdentifier(for draft: LocalMLXModel?, profile: NativeLoadProfile) -> String? {
    guard let draft else { return nil }
    if let explicit = profile.draftModel?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
      return explicit
    }
    return draft.identity
  }

  /// Dense `qwen3_5` vision checkpoints keep the VLM loader when prompt reuse is off; MoE
  /// (`qwen3_5_moe`) and other VLM families with text implementations switch to the `.language`
  /// loader while a DFlash 2 drafter is attached because DFlash 2 vision-target verification is
  /// qualified only for dense `qwen3_5` (`specs/dflash2-speculation.md`,
  /// `specs/orvlet-engine-wisp21-eagle3.md`).
  nonisolated static func preservesDFlashVisionTarget(
    isDFlashDraft: Bool,
    promptReuseEnabled: Bool,
    family: String
  ) -> Bool {
    isDFlashDraft && !promptReuseEnabled && family == "qwen3_5"
  }
  /// The current adapter container, retained so its layers can be unloaded without reloading weights.
  private var appliedAdapter: LoRAContainer?
  /// The applied adapter files' size, for the in-place swap bound.
  private var appliedAdapterBytes: UInt64 = 0
  /// The adapter identity partitions prompt caches from the base model and every other stack.
  private var adapterIdentity: String?
  /// Kept prompt caches of a model with an adapter never serve the model without it, or another one.
  private var adapterKey: String { adapterIdentity.map { "/adapter:" + $0 } ?? "" }
  /// The draft model proposing tokens for the loaded MLX model (NativeDraftModel.swift).
  var draft: NativeDraftModel?
  /// A DFlash 2 draft package proposing blocks for the loaded MLX model (NativeDFlashDraft.swift).
  var dflashDraft: NativeDFlashDraftPackage?
  /// A DSpark draft package (backbone, Markov and confidence heads) for a Qwen3 MLX target (row 1583).
  var dsparkDraft: NativeDSparkPackage?
  /// Warm-cached native Inkling-2-Mini DSpark speculator (`mtp.safetensors` or embedded `mtp.*`,
  /// specs/orvlet-engine-inkling-family.md); loaded once with the target and cleared on unload.
  private var inkling2DSpark: Inkling2DSparkEngine?
  /// Another checkpoint's MTP head drafting for a target without one (NativeMTPHeadDraft.swift).
  var mtpHeadDraft: NativeMTPHeadDraft?
  /// The selected target model's own MTP head. It is loaded and released with the target.
  private var mtp: NativeMTPModel?
  /// Row 2765: session-learned draft head bound to the resident checkpoint identity (nil when absent or detached).
  private var sessionDraftHead: NativeAttachedSessionDraftHead?
  private var sessionDraftHeadSupported = false
  private var sessionDraftHeadUnsupportedReason: String?
  private var sessionDraftHeadGeometry: (hiddenSize: Int, vocabularySize: Int)?
  private var sessionDraftHeadLatestVerification: NativeSpeculativeVerification?
  /// Private MTP KV reservation is sized to the settled target context.
  private var mtpContextTokens: Int?
  /// Saved draft-tree cost tables (specs/orvlet-engine-dynamic-draft-trees.md); nil without a state
  /// directory, in which case a calibration lasts only for the load.
  private let draftTreeCostStore: NativeDraftTreeCostStore?
  /// Row 2766 (specs/orvlet-engine-strategy-bandit.md): per-request exact-strategy bandit, default-on
  /// when a durable `strategyStore` is configured (`ORVLET_STRATEGY_BANDIT=0` disables), with its
  /// learned state kept per model identity under the state directory.
  private var currentStrategySettings: NativeStrategyRouting.Settings {
    NativeStrategyRouting.Settings(hasStore: strategyStore != nil)
  }
  private let strategyStore: NativeStrategyRouting.Store?
  private var strategyBandit: NativeStrategyBandit
  private var strategyBanditIdentity: String?

  func setPromptReuse(_ enabled: Bool) {
    promptReuseEnabled = enabled
    if !enabled {
      reuse.clear(); draft?.reuse.clear(); fimPrefixCache.clear(); wisp21PrefixCache.clear(); releaseGGUFKept()
      if let container {
        Task { await container.perform { ($0.model as? NativeFlintModel)?.checkpoints.clear() } }
      }
    }
  }

  /// Engine-wide default thinking budget (row 3085), from the hello/configure options.
  private var defaultThinkingBudget: Int?
  func setDefaultThinkingBudget(_ budget: Int?) { defaultThinkingBudget = budget }

  private func automaticPromptCacheContext(for model: LocalMLXModel, cacheKey: String,
    contextTokens: Int? = nil, pairedText: Bool = false) -> NativeAutomaticPromptCache.Context? {
    let layout = pairedText ? pairedTextCacheLayoutTags : cacheLayoutTags
    let usesHybridReuse = recurrentPromptReuse || pairedText
    guard mayUseAutomaticPromptCache,
      !usesHybridReuse || Self.supportsHybridColdPromptCache(layout: layout, pagesKVCache: pagesKVCache),
      Self.supportsAutomaticPromptCachePersistence(
        precision: kvPrecision, cacheConfiguration: kvCacheConfiguration),
      fullPrecisionUpstream, adapterIdentity == nil,
      // Row 2530: a vision load keeps the same text-model KV; a Gemma 4 image turn persists it with
      // its image digests (other vision families keep no media prefix and are never cached).
      (model.loader == .language || model.loader == .vision), let vocabularySize = model.vocabularySize,
      let store = automaticPromptCacheStore else { return nil }
    let cost = model.cacheGeometry?.cost(.float16) ?? KVCacheCost(bytesPerToken: model.kvBytesPerToken)
    return .init(store: store, core: core, cacheKey: cacheKey, modelIdentity: model.identity,
      cacheMode: cacheMode, cost: cost, contextTokens: contextTokens ?? model.contextTokens,
      vocabularySize: vocabularySize, sealing: automaticPromptCacheSealing.activeKey,
      owner: EngineCallerScope.current ?? "owner",
      coldCompression: coldCacheCompression, cacheLayout: layout, pagesKVCache: pagesKVCache)
  }

  nonisolated static func supportsHybridColdPromptCache(layout: [String]?, pagesKVCache: Bool) -> Bool {
    guard !pagesKVCache, let layout, !layout.isEmpty else { return false }
    return layout.contains("KVCacheSimple") && layout.contains("MambaCache")
      && layout.allSatisfy { $0 == "KVCacheSimple" || $0 == "MambaCache" }
  }

  nonisolated static func supportsAutomaticPromptCachePersistence(precision: KVCachePrecision,
    cacheConfiguration: KVCacheConfiguration?) -> Bool {
    precision == .float16 && cacheConfiguration == nil
  }

  /// Token counts one response reports.
  struct TurnUsage: Sendable {
    let promptTokens: Int
    let outputTokens: Int
    /// Prompt tokens shared with another running request (GGUF continuous batching).
    var cachedTokens: Int = 0
    /// What context shift did (GGUF).
    var contextShift: LocalContextShift? = nil
    /// What self-speculation or GGUF MTP did, when the request asked for it (GGUF).
    var speculation: NativeGGUFSelfSpeculation.Usage? = nil
  }

  init(core: EngineGovernor, promptReuse: Bool = true, defaultThinkingBudget: Int? = nil,
    automaticPromptCacheStore: AutomaticPromptCacheStore? = nil,
    automaticPromptCachePersistenceEnabled: Bool = false,
    automaticPromptCacheSealing: AutomaticPromptCacheSealing = .off,
    draftTreeCostStore: NativeDraftTreeCostStore? = nil,
    strategyStore: NativeStrategyRouting.Store? = nil,
    residencyHeartbeat: EngineResidencyHeartbeatConfiguration? = nil,
    visionResidencyPolicy: OnDemandVisionResidencyPolicy = .defaultPolicy) {
    self.core = core
    self.visionResidencyPolicy = visionResidencyPolicy
    self.draftTreeCostStore = draftTreeCostStore
    self.strategyStore = strategyStore
    let initialStrategySettings = NativeStrategyRouting.Settings(hasStore: strategyStore != nil)
    strategyBandit = NativeStrategyBandit(explorationWeight: initialStrategySettings.explorationWeight)
    self.residencyHeartbeatConfiguration = residencyHeartbeat
    promptReuseEnabled = promptReuse
    self.defaultThinkingBudget = defaultThinkingBudget
    self.automaticPromptCacheStore = automaticPromptCacheStore
    self.automaticPromptCachePersistenceEnabled = automaticPromptCachePersistenceEnabled
    self.automaticPromptCacheSealing = automaticPromptCacheSealing
    policy = NativeMLXWiredPolicy(governor: core)
    let hot = reuse
    pressureReleaserID = core.addPressureReleaser { level in
      hot.releaseForMemoryPressure(level: level).bytes
    }
  }

  private var pressureReleaserID: UUID?
  deinit { if let id = pressureReleaserID { core.removePressureReleaser(id) } }

  /// Tiered memory-pressure eviction for this engine's warm KV pools (`specs/orvlet-engine-context-shift.md`):
  /// - `.normal`: no-op.
  /// - `.warning`: trims idle stashed GGUF `warm_slots` (keeping active `kept` context intact) and
  ///   trims older idle MLX `reuse` (and `draft.reuse`) entries, keeping at most 1 MRU idle entry.
  /// - `.critical`: evicts all idle GGUF `warm_slots` and all idle MLX `reuse` entries immediately;
  ///   when idle, also releases the active GGUF `kept` context and its lease; when a turn is in-flight,
  ///   defers clearing the turn's kept context/cache until the operation completes so running
  ///   generations never crash or corrupt state.
  @discardableResult
  func handleMemoryPressure(level: EngineMemoryPressureLevel) -> EngineMemoryPressureEvictionReport {
    var report = EngineMemoryPressureEvictionReport(level: level)
    guard level != .normal else { return report }

    if let visionController = activeVisionResidency {
      let outcome = visionController.evictForMemoryPressure(level: level)
      if outcome.evicted {
        report.visionEncodersEvicted += 1
        report.visionBytesFreed &+= outcome.reclaimedBytes
      }
      if outcome.deferred {
        report.visionDeferredEviction = true
      }
    }

    let mainMLX = reuse.releaseForMemoryPressure(level: level)
    let draftMLX: (cleared: Int, bytes: UInt64) = draft?.reuse.releaseForMemoryPressure(level: level) ?? (cleared: 0, bytes: 0)
    let fimMLX = fimPrefixCache.releaseForMemoryPressure(level: level)
    let wisp21MLX = wisp21PrefixCache.releaseForMemoryPressure(level: level)
    report.mlxEntriesEvicted = mainMLX.cleared + draftMLX.cleared + fimMLX.cleared + wisp21MLX.cleared
    report.mlxBytesFreed = mainMLX.bytes + draftMLX.bytes + fimMLX.bytes + wisp21MLX.bytes
    if level == .critical, engaged {
      mlxDeferredClearOnCritical = true
      report.mlxDeferredClear = true
    }

    if let ggufModel {
      switch level {
      case .normal:
        break
      case .warning:
        let trimmed = ggufModel.trimWarmSlots(keeping: 0)
        report.ggufWarmSlotsEvicted = trimmed.evicted
        report.ggufWarmSlotBytesFreed = trimmed.bytes
      case .critical:
        let trimmed = ggufModel.trimWarmSlots(keeping: 0)
        report.ggufWarmSlotsEvicted = trimmed.evicted
        report.ggufWarmSlotBytesFreed = trimmed.bytes
        if busy {
          ggufDeferredClear.all = true
          report.ggufDeferredClear = true
        } else {
          let keptBytes = ggufKept?.lease.bytes ?? 0
          let tokens = releaseGGUFKept()
          if tokens > 0 || keptBytes > 0 {
            report.ggufKeptEvicted = true
            report.ggufKeptTokensFreed = tokens
            report.ggufKeptBytesFreed = keptBytes
          }
        }
      }
    } else if level == .critical, let kept = ggufKept {
      if busy {
        ggufDeferredClear.all = true
        report.ggufDeferredClear = true
      } else {
        report.ggufKeptEvicted = true
        report.ggufKeptTokensFreed = kept.tokens
        report.ggufKeptBytesFreed = kept.lease.bytes
        ggufKept = nil
      }
    }
    return report
  }

  /// Applies the global opt-in and local state directory. Disabling persistence clears its tier;
  /// missing storage always leaves request eligibility memory-only.
  func configureAutomaticPromptCachePersistence(_ enabled: Bool, store: AutomaticPromptCacheStore?,
    sealing: AutomaticPromptCacheSealing = .off) async throws {
    let previous = automaticPromptCacheStore
    let sameStore: Bool
    if let previous, let store { sameStore = previous === store }
    else { sameStore = previous == nil && store == nil }
    // A change of sealing mode or key fences in-flight admissions like a store change: a snapshot
    // serialized under the previous mode or key can no longer be committed.
    let changed = automaticPromptCachePersistenceEnabled != enabled || !sameStore
      || automaticPromptCacheSealing != sealing
    automaticPromptCachePersistenceEnabled = enabled
    automaticPromptCacheStore = store
    automaticPromptCacheSealing = sealing
    if changed {
      reuse.invalidateAdmissions()
      draft?.reuse.invalidateAdmissions()
    }
    if !enabled || !promptReuseEnabled {
      try await clearAutomaticPromptCache(nil, storeOverride: previous ?? store)
    }
  }

  /// Clear cache and setting-off operations fence active admissions before unlinking cold entries.
  func clearAutomaticPromptCache(_ partition: PromptCachePartition?) async throws {
    try await clearAutomaticPromptCache(partition, storeOverride: automaticPromptCacheStore)
  }

  private func clearAutomaticPromptCache(_ partition: PromptCachePartition?, storeOverride: AutomaticPromptCacheStore?) async throws {
    guard let storeOverride else { return }
    automaticPromptCacheClearDepth += 1
    defer { automaticPromptCacheClearDepth -= 1 }
    reuse.invalidateAdmissions()
    draft?.reuse.invalidateAdmissions()
    if let partition {
      try await storeOverride.removePartitionOffActor(partition)
    } else {
      try await storeOverride.clearOffActor()
    }
  }

  /// Clears hot and cold snapshots as one cache-control operation. The request/clear epoch is
  /// advanced before yielding to filesystem work so an active generation cannot install afterward.
  /// The rolling GGUF context is released too: all, its own partition, or one the engine was not
  /// tracking (specs/orvlet-engine-context-shift.md).
  func clearPromptCache(_ partition: PromptCachePartition?) async throws -> (cleared: Int, tokens: Int) {
    automaticPromptCacheClearDepth += 1
    defer { automaticPromptCacheClearDepth -= 1 }
    let gguf = clearGGUFKept(partition)
    let main = partition.map { reuse.clear($0) } ?? reuse.clear()
    let draftResult: (cleared: Int, tokens: Int)
    if let draft {
      draftResult = partition.map { draft.reuse.clear($0) } ?? draft.reuse.clear()
    } else {
      draftResult = (0, 0)
    }
    let fimResult: (cleared: Int, tokens: Int) = partition == nil ? fimPrefixCache.clear() : (0, 0)
    let wisp21Result: (cleared: Int, tokens: Int) = partition == nil ? wisp21PrefixCache.clear() : (0, 0)
    if partition == nil, let container {
      await container.perform { ($0.model as? NativeFlintModel)?.checkpoints.clear() }
    }
    if let store = automaticPromptCacheStore {
      if let partition { try await store.removePartitionOffActor(partition) }
      else { try await store.clearOffActor() }
    }
    return (
      gguf.cleared + main.cleared + draftResult.cleared + fimResult.cleared + wisp21Result.cleared,
      gguf.tokens + main.tokens + draftResult.tokens + fimResult.tokens + wisp21Result.tokens
    )
  }

  /// A solo operation (a turn, warming, a slot save or restore) may be using llama.cpp's kept
  /// context, and Clear never waits for it: the clear is applied when the operation ends, so the
  /// context it leaves behind is released instead of kept.
  private func clearGGUFKept(_ partition: PromptCachePartition?) -> (cleared: Int, tokens: Int) {
    guard let ggufModel else { return (0, 0) }
    if busy {
      if let partition { ggufDeferredClear.partitions.insert(partition.id) } else { ggufDeferredClear.all = true }
      return (partition == nil || ggufKept?.partition == partition?.id) ? (ggufKept.map { (1, $0.tokens) } ?? (0, 0)) : (0, 0)
    }
    if let partition {
      let cleared = ggufModel.releaseKeptPartition(partition.id)
      if ggufKept?.partition == partition.id { ggufKept = nil }
      return cleared.tokens > 0 ? (1, cleared.tokens) : (0, 0)
    }
    let tokens = releaseGGUFKept()
    return tokens > 0 ? (1, tokens) : (0, 0)
  }

  /// Zero-wipe (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe"): takes the kept in-memory
  /// caches out like a clear, overwrites their unshared key/value buffers with zeros before releasing
  /// them, then overwrites, verifies and unlinks the cold-tier snapshots of the same partition.
  func wipePromptCache(_ partition: PromptCachePartition?) async throws -> NativeCacheWipeResult {
    automaticPromptCacheClearDepth += 1
    defer { automaticPromptCacheClearDepth -= 1 }
    var result = NativeCacheWipeResult()
    result.retainedBytesBefore = keptCacheBytes(partition)
    if let ggufModel {
      // The kept llama.cpp context and warm KV slots of this partition (or of all partitions, for a
      // full wipe) are cleared and zeroed before being freed.
      let wiped: (tokens: Int, zeroed: Bool?)
      if let partition {
        wiped = ggufModel.releaseKeptPartition(partition.id)
        if ggufKept?.partition == partition.id { ggufKept = nil }
      } else {
        wiped = ggufModel.wipeKept()
        ggufKept = nil
      }
      if let zeroed = wiped.zeroed {
        result.cleared = 1
        result.tokens = wiped.tokens
        if zeroed { result.ggufZeroed += 1 } else { result.ggufNotZeroed += 1 }
      }
    } else {
      for store in [reuse] + (draft.map { [$0.reuse] } ?? []) {
        let taken = store.takeForWipe(partition)
        result.cleared += store === reuse ? taken.cleared : 0
        result.tokens += store === reuse ? taken.tokens : 0
        if taken.inUse {
          result.skippedInUse += NativeKVZeroizer.arrays(taken.removed).count
          result.removedArrays += NativeKVZeroizer.arrays(taken.removed).count
        } else {
          result.add(NativeKVZeroizer.zero(taken.removed, retained: taken.retained))
        }
        // `taken` goes out of scope here: the zeroed buffers return to MLX's pool.
      }
      if partition == nil {
        let fimTaken = fimPrefixCache.takeForWipe()
        result.cleared += fimTaken.cleared
        result.tokens += fimTaken.tokens
        if fimTaken.inUse {
          result.skippedInUse += NativeKVZeroizer.arrays(fimTaken.removed).count
          result.removedArrays += NativeKVZeroizer.arrays(fimTaken.removed).count
        } else if !fimTaken.removed.isEmpty {
          result.add(NativeKVZeroizer.zero(fimTaken.removed, retained: []))
        }
        let wisp21Taken = wisp21PrefixCache.takeForWipe()
        result.cleared += wisp21Taken.cleared
        result.tokens += wisp21Taken.tokens
        if wisp21Taken.inUse {
          result.skippedInUse += NativeKVZeroizer.arrays(wisp21Taken.removed).count
          result.removedArrays += NativeKVZeroizer.arrays(wisp21Taken.removed).count
        } else if !wisp21Taken.removed.isEmpty {
          result.add(NativeKVZeroizer.zero(wisp21Taken.removed, retained: []))
        }
        if let container {
          let flintWipe = await container.perform { context -> (cleared: Int, zeroed: NativeKVZeroizer.Result)? in
            guard let flint = context.model as? NativeFlintModel else { return nil }
            let taken = flint.checkpoints.takeForWipe()
            guard !taken.removed.isEmpty else { return (taken.cleared, NativeKVZeroizer.Result()) }
            return (taken.cleared, NativeKVZeroizer.zero(taken.removed, retained: []))
          }
          if let flintWipe {
            result.cleared += flintWipe.cleared
            result.add(flintWipe.zeroed)
          }
        }
      }
    }
    if let store = automaticPromptCacheStore {
      result.disk = try await store.wipeOffActor(partition)
    }
    result.retainedBytesAfter = keptCacheBytes(partition)
    return result
  }

  /// The kept in-memory cache bytes of one partition, or of all partitions, by the engine's own accounting.
  private func keptCacheBytes(_ partition: PromptCachePartition?) -> UInt64 {
    let stats = promptCacheStats()
    guard let partition else { return stats.bytes }
    return stats.partitions.first { $0.id == partition.id }?.bytes ?? 0
  }

  func status() -> NativeMLXStatus {
    let currentMTP: NativeMTPModel?
    if let targetIdentity = selection?.identity, let mtp, mtp.selectionIdentity == targetIdentity {
      currentMTP = mtp
    } else {
      currentMTP = nil
    }
    let verification: NativeSpeculativeVerification?
    if let currentMTP {
      verification = currentMTP.latestVerification
    } else if ggufModel != nil, ggufSpeculation != nil {
      verification = ggufSpeculationTelemetry.latestVerification
    } else if mtp == nil, let dflashDraft {
      // The last DFlash 2 request's rounds and accepted tokens (row 2205 acceptance measurement).
      verification = dflashDraft.telemetry.latestVerification
    } else if mtp == nil, selection?.identity != nil {
      verification = draft?.latestVerification ?? dflashDraft?.telemetry.latestVerification
        ?? mtpHeadDraft?.telemetry.latestVerification ?? sessionDraftHeadLatestVerification
    } else {
      verification = nil
    }
    var ggufMTPDepth: Int?
    var ngram: NativeGGUFSelfSpeculation.Strategy?
    var ggufDraft: (id: String, tokens: Int)?
    switch ggufSpeculation {
    case .mtp(let depth)?: ggufMTPDepth = depth
    case .ngram(let strategy)?: ngram = strategy
    case .draftModel(let id, let tokens)?: ggufDraft = (id, tokens)
    case nil: break
    }
    var status = NativeMLXStatus(
      modelIdentity: selection?.identity, busy: busy,
      cacheMode: cacheMode, loads: loads, responses: responses,
      activeBytes: ggufModel.map { Int($0.weightsBytes) } ?? Memory.activeMemory,
      cachedBytes: ggufModel == nil ? Memory.cacheMemory : 0,
      peakBytes: ggufModel.map { Int($0.weightsBytes) } ?? Memory.peakMemory,
      contextFit: contextFit, lastReusedPromptTokens: reuse.lastReusedTokens,
      retainedPromptTokens: reuse.retainedTokens, kvCacheBytes: kvCacheEstimate(),
      observedKVPrecision: kvObservation.observation, kvObservationRevision: kvObservation.revision,
      draftModel: draft?.id ?? dflashDraft?.id ?? dsparkDraft?.id ?? mtpHeadDraft?.id ?? ggufDraft?.id,
      draftTokens: draft?.activeTokens ?? dflashDraft.map { $0.proposals } ?? dsparkDraft.map { $0.proposals }
        ?? mtpHeadDraft.map { $0.proposals } ?? ggufDraft?.tokens,
      draftAcceptance: draft?.acceptance ?? dflashDraft?.telemetry.acceptance ?? dsparkDraft?.draftTelemetry.acceptance
        ?? mtpHeadDraft?.telemetry.acceptance
        ?? (ggufDraft != nil ? ggufSpeculationTelemetry.acceptance : nil),
      mtpDepth: currentMTP?.depth ?? ggufMTPDepth,
      mtpAcceptance: currentMTP?.acceptance ?? (ggufMTPDepth != nil ? ggufSpeculationTelemetry.acceptance : nil),
      speculativeVerification: verification,
      draftMeanTokens: draft?.meanProposedTokens ?? dflashDraft?.telemetry.meanProposedTokens
        ?? mtpHeadDraft?.telemetry.meanProposedTokens, draftCutoff: draft?.cutoff,
      ggufOffloadedLayers: ggufModel?.offload.offloaded, ggufLayerCount: ggufModel?.offload.layers,
      ggufCPUThreads: ggufModel?.cpuThreads)
    if let placement = ggufModel?.placement {
      status.ggufCPULayers = placement.cpuLayers
      status.ggufHostWeightBytes = placement.hostBytes
      status.ggufMetalWeightBytes = placement.metalBytes
      status.ggufTopologySource = ggufTopologySource
      status.ggufTopologyTuningStale = ggufTopologyTuningStale
      status.ggufClusterPlacement = ggufClusterPlacement
    }
    status.dflashGate = dflashDraft?.gate
    status.ggufAttentionKernel = ggufModel?.attentionKernel
    status.selfSpeculation = ngram?.rawValue
    status.selfSpeculationAcceptance = ngram != nil ? ggufSpeculationTelemetry.acceptance : nil
    status.mtpRequestedDepth = mtpRequestedDepth
    status.mtpUnavailable = mtpUnavailable
    status.mtpAssistant = currentMTP?.assistantID
    status.mtpTuningStale = mtpTuningStale
    status.pagedSpeculation = pagedSpeculation.map {
      NativePagedSpeculationStatus(pageSize: $0.pageSize, precision: $0.precision, fingerprint: $0.fingerprint,
        targetLayers: $0.target.layers, draftLayers: $0.draft.layers,
        requestReservationBytes: $0.requestReservationBytes, lastRequest: pagedReceipt)
    }
    status.weightResidency = selection != nil ? weightResidency : nil
    status.expertCache = ggufModel == nil && selection != nil ? expertStore?.statistics() : nil
    status.kvLivePages = pagesKVCache ? LabPagedKVCache.livePages : nil
    status.kvReservedPages = pagesKVCache ? pagedReservedPositions.map { ($0 + LabPagedKVCache.pageSize - 1) / LabPagedKVCache.pageSize } : nil
    if let ggufModel {
      var resident: UInt64 = 0, peak: UInt64 = 0
      lab_gguf_kv_bytes(ggufModel.pointer, &resident, &peak)
      status.kvCacheBytes = resident
      status.kvResidentBytes = Int(clamping: resident)
      status.kvPeakResidentBytes = Int(clamping: peak)
    } else if let asymmetricAllocation {
      let buffers = asymmetricAllocation.snapshot
      status.kvResidentBytes = buffers.resident
      status.kvPeakResidentBytes = buffers.peak
      status.kvCacheBytes = UInt64(buffers.resident)
    }
    if pagesKVCache, let megabytes = pagedHotCacheMB, megabytes > 0 {
      status.kvHotCacheMB = megabytes
      status.kvResidentBytes = LabPagedKVCache.liveResidentBytes
      status.kvSpilledBytes = LabPagedKVCache.liveSpilledBytes
      status.kvSpill = LabPagedKVSpillCounters.shared.snapshot
    }
    status.isq = container != nil ? isqReport : nil
    status.smelt = container != nil ? smeltReport : nil
    status.dspark = dsparkDraft.map { $0.statistics.summary(blockSize: $0.proposals) }
    status.visionResidency = activeVisionResidency?.telemetry
    return status
  }

  private func activeKVCacheCost(_ model: LocalMLXModel) -> KVCacheCost {
    if let asym = asymmetricPrecision, !asym.isFullPrecision, let geometry = model.cacheGeometry {
      return geometry.cost(asym)
    }
    return model.cacheGeometry?.cost(kvPrecision) ?? KVCacheCost(bytesPerToken: model.kvBytesPerToken)
  }

  private func kvCacheEstimate() -> UInt64? {
    guard let selection else { return nil }
    if ggufModel != nil {
      return busy ? ((try? selection.generationEstimate(tokens: max(1, selection.contextTokens)).cacheBytes) ?? 0) : 0
    }
    let cost = activeKVCacheCost(selection)
    let retained = (try? cost.bytes(tokens: reuse.retainedTokens)) ?? 0
    guard engaged else { return retained }
    let active = UInt64(max(0, Memory.activeMemory))
    return max(retained, active > selection.weightsBytes ? active - selection.weightsBytes : 0)
  }

  /// Whether the loaded model accepts images (specs/orvlet-engine-vision.md).
  func acceptsImageInput() -> Bool { acceptsImages }

  /// The loaded vision model's projected image-feature cache counters, or nil when it keeps none.
  func imageFeatureCacheStatistics() -> NativeVLMFeatureCache.Statistics? { imageFeatures?.statistics }

  /// Tests only: releases the loaded vision model's stored features.
  func clearImageFeatureCacheForTesting() -> Bool {
    guard let imageFeatures else { return false }
    imageFeatures.clear()
    return true
  }

  /// Checkpoint metadata only; never an escaped GPU container or model handle.
  func residentModel() -> LocalMLXModel? { selection }
  /// True while Flint's resident decode kernel (row 2040) serves this load's single-token steps.
  func flintKernelActive() -> Bool { residentFlintKernel }

  /// The identity of the loaded model object whose forward passes the stage probe can measure, or
  /// why it cannot (specs/orvlet-engine-request-flow-row-1591.md). Never the model itself.
  func stageProbeTarget() async -> EngineStageProbeTarget {
    if ggufModel != nil || selection?.gguf != nil {
      return .unavailable("GGUF models run on llama.cpp, which reports no per-stage clock")
    }
    guard let container, selection != nil else { return .unavailable("no MLX model is loaded") }
    if draft != nil || dflashDraft != nil || dsparkDraft != nil || mtpHeadDraft != nil || mtp != nil {
      return .unavailable("a draft model or MTP head is attached; draft and target passes interleave")
    }
    if mlxBatchSlots > 1 { return .unavailable("the model is loaded for batched decode of several requests") }
    return await container.perform { context -> EngineStageProbeTarget in
      let fused = context.model is MegakernelDecodeModel
      var model: any LanguageModel = context.model
      if let paged = model as? LabPagedKVModelAdapter { model = paged.base }
      if let quantized = model as? LabQuantizedKVModelAdapter { model = quantized.base }
      model = MegakernelDecodeModel.unwrapped(model)
      let note = fused ? "the fused decode step (row 1582) bypasses the model's stage code; only prompt passes were measured" : nil
      if let qwen3 = model as? Qwen3Model {
        return .model(ObjectIdentifier(qwen3), architecture: "qwen3", layers: qwen3.kvHeads.count, decodeNote: note)
      }
      if let olmoe = model as? OlmoEModel {
        return .model(ObjectIdentifier(olmoe), architecture: "olmoe", layers: olmoe.kvHeads.count, decodeNote: note)
      }
      return .unavailable("this architecture (\(String(describing: type(of: model)))) has no stage probe; measured architectures: qwen3, olmoe")
    }
  }

  /// Row 2767: the streamed slot pools as a learned plan sees them; empty when no expert streams.
  func learnedResidencyGroups() -> [NativeLearnedResidency.Group] {
    expertStore?.learnedGroups ?? []
  }

  /// Row 2767: folds what this load recorded so far into the model's durable profile.
  func foldLearnedResidency() {
    guard let learnedResidency else { return }
    let stats = expertStore?.statistics()
    learnedResidency.fold(readAheadFetched: Int(stats?.prefetchedExperts ?? 0), readAheadUsed: Int(stats?.prefetchHits ?? 0),
      bytesRead: stats?.readBytes ?? 0, capacitySlots: expertStore?.slotCount ?? 0, at: NativeLearnedResidency.timestamp())
  }

  /// Reads the routed-expert cache counters of a streaming load (row 1269), or nil.
  func expertCacheReader() -> (@Sendable () -> NativeJANGHExpertStore.Statistics?)? {
    guard let store = expertStore else { return nil }
    return { store.statistics() }
  }

  /// The Host holds its exclusive gate. Admit full overlap before changing an idle serving ceiling.
  func growContext(to tokens: Int, trainedTokens: Int) async throws {
    try Task.checkCancellation()
    guard !engaged, var selected = selection else { throw failure("busy_service", "The model is not idle.") }
    let ceiling = min(trainedTokens, selected.gguf?.contextTokens ?? trainedTokens)
    guard tokens > selected.contextTokens, tokens <= ceiling else {
      throw failure("invalid_input", "Context growth must remain within the model's trained and admitted runtime window.")
    }
    guard ggufModel?.isBatched != true, mlxBatchSlots == 1, draft == nil, mtp == nil, ggufDraftSelection == nil else {
      throw failure("unavailable_capability", "This configuration needs a prepared replacement to expand context.")
    }
    beginBusy()
    _ = kvObservation.begin()
    defer { finishOperation() }
    try selected.validate()
    // This value copy describes the proposed window; the resident selection is unchanged.
    selected.contextTokens = tokens
    let cost = activeKVCacheCost(selected)
    let estimate = ggufModel != nil ? try selected.generationEstimate(tokens: tokens)
      : NativeMemoryEstimate(cacheBytes: try cost.bytes(tokens: tokens),
        scratchBytes: NativeTurnAdmissionPlan.scratchBytes, overheadBytes: NativeTurnAdmissionPlan.overheadBytes)
    let neededBytes = try estimate.total()
    // Includes any retained old cache: it is not released to make this preflight appear to fit.
    let lease = try core.reserveModelMemory(estimate, job: "context-expansion")
    try Task.checkCancellation()
    let previousFit = contextFit
    reuse.clear()
    releaseGGUFKept()
    selection = selected
    if ggufModel == nil {
      contextFit = NativeContextFit(contextTokens: tokens,
        fittingTokens: max(tokens, previousFit?.fittingTokens ?? tokens), trainedTokens: trainedTokens,
        requested: .automatic, neededBytes: neededBytes,
        availableBytes: lease.bytes + (core.memoryStatus()?.availableBytes ?? 0))
    }
    withExtendedLifetime(lease) {}
  }

  var supportsTools: Bool {
    guard let selection else { return false }
    return ggufModel?.supportsTools ?? selection.loadConfiguration.supportsTools(template: selection.chatTemplate)
  }

  /// The cache mode that names a quantized key/value cache.
  nonisolated static func quantizedCacheMode(_ precision: KVCachePrecision, group: Int?) -> String {
    "lab-kv-" + precision.rawValue + "-g" + String(group ?? 32) + "-v1"
  }

  func load(_ selected: LocalMLXModel, profile requestedProfile: NativeLoadProfile = NativeLoadProfile(),
    draft draftModel: LocalMLXModel? = nil, adapter: EngineAdapterStack? = nil,
    assistant: EngineCatalogEntry? = nil, mtpAdapter: EngineResolvedMTPAdapter? = nil,
    int8KVQualified: Bool = false, int8KVQualificationProbe: Bool = false) async throws {
    guard !engaged else { throw failure("busy_service", "The Orvlet Engine is busy.") }
    beginBusy()
    _ = kvObservation.begin()
    defer { finishOperation() }
    try selected.validate()
    // Recorded SHA-256 of the model's files, checked at load; unchanged files are accepted by their stamp (specs/model-integrity-stamps.md).
    if selected.loader != .gguf { _ = try await ModelIntegrity.verify(selected.directory) }
    // A tuned MTP depth applies only on the Mac and model files it was measured on
    // (specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md, "Per-device, per-model binding").
    var profile = requestedProfile
    // Row 3010: the MacBook Neo's tuned quant choice applies only where load-time quantization is
    // qualified (a full-precision MLX text model without adapters, a draft, native MTP or the
    // paged cache). Everywhere else the checkpoint keeps its own precision, so tuning cannot turn
    // a valid load into a refusal.
    if profile.isq == nil,
      let bits = ChipTuning.tunedQuantizationBits(tuning: profile.chipTuning, loader: selected.loader,
        isQuantized: selected.isQuantized,
        hasAdapter: adapter != nil || profile.adapter != nil || profile.adapters?.isEmpty == false,
        hasDraft: draftModel != nil || profile.draftModel != nil,
        hasMTP: profile.mtpDepth != nil || mtpAdapter != nil, paged: profile.pagedKVCache == true) {
      profile.isq = try NativeInSituQuantization.profile(weightBits: bits)
    }
    var tuningStale: String?
    if let binding = profile.mtpTuning {
      if let problem = binding.problem { throw failure("invalid_input", "The MTP tuning binding is invalid: \(problem)") }
      tuningStale = binding.staleness(device: NativeMTPTuningBinding.currentDevice, modelIdentity: selected.identity)
      if tuningStale != nil { profile.mtpDepth = nil }
    }
    // Wisp-2 native MTP auto-activation (`specs/orvlet-engine-wisp2-mtp.md`): when a compatible
    // default MLX load sees a `wisp_mtp_config_v2` bundle, automatically enable its recommended
    // draft depth (3), failing closed if `mtp_config.json` or `d2t.npy` is corrupt.
    let wisp2AutoEligible = selected.loader != .gguf
      && profile.mtpDepth == nil
      && tuningStale == nil
      && profile.selfSpeculation == nil
      && draftModel == nil && profile.draftModel == nil
      && adapter == nil && profile.adapter == nil && profile.adapters?.isEmpty != false
      && profile.kvCacheMode == nil && profile.kvPrecision == .float16
      && profile.explicitAsymmetricKVPrecision == nil
      && profile.pagedKVCache != true
      && profile.isq == nil
      && profile.gpuLayers == nil
      && profile.fusedDecode == nil
      && profile.expertShare == nil
      && (profile.parallel ?? 1) <= 1
    if wisp2AutoEligible, let recommended = try NativeWisp2MTPContract.recommendedAutoDepth(directory: selected.directory) {
      profile.mtpDepth = recommended
    }
    if let strategy = profile.selfSpeculation {
      guard selected.loader == .gguf else {
        throw failure("unavailable_capability",
          "Self-speculation (\(strategy.rawValue)) runs on GGUF models; MLX models use prompt lookup or native MTP.")
      }
      guard profile.mtpDepth == nil, profile.draftModel == nil, draftModel == nil else {
        throw failure("invalid_input", "Choose one of self-speculation, native MTP or a draft model.")
      }
      guard (profile.parallel ?? 1) <= 1 else {
        throw failure("invalid_input", "Self-speculation needs one request at a time; set parallel to 1.")
      }
    }
    if profile.mtpDepth != nil, selected.loader == .gguf, (profile.parallel ?? 1) > 1 {
      throw failure("invalid_input", "Native MTP needs one request at a time; set parallel to 1.")
    }
    if let mtpDepth = profile.mtpDepth, selected.loader != .gguf {
      guard NativeMTPModel.depthRange.contains(mtpDepth) else {
        throw failure("invalid_input", "mtpDepth must be from 1 to 3.")
      }
      guard draftModel == nil, profile.draftModel == nil else {
        throw failure("invalid_input", "Choose a draft model or native MTP, not both.")
      }
      guard profile.kvCacheMode == nil, profile.kvPrecision == .float16, profile.explicitAsymmetricKVPrecision == nil else {
        throw failure("unavailable_capability", "Native MTP currently requires the default full-precision target cache.")
      }
      guard adapter == nil, profile.adapter == nil, profile.adapters?.isEmpty != false else {
        throw failure("unavailable_capability", "Native MTP is not qualified with trained adapters.")
      }
    }
    // A Gemma 4 assistant drafts only for an MLX vision-language target at an explicit depth
    // (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md); its folder is resolved by the host.
    if let assistantID = profile.mtpAssistant {
      guard profile.mtpDepth != nil else { throw failure("invalid_input", "mtpAssistant needs an mtpDepth.") }
      // An EAGLE-3 head drafts for a Qwen3 MLX text target instead
      // (specs/orvlet-engine-eagle3-speculation-row-603.md); its own loader checks the pair.
      // An Orvlet shortlist drafter (specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md, row 1688)
      // drafts for a Qwen3 MLX text target the same way; third-party EAGLE-4 exports are refused.
      let folder = assistant.map { URL(fileURLWithPath: $0.path, isDirectory: true) }
      if let folder, NativeShortlistHead.declaresForeignExport(folder) {
        throw failure("unavailable_capability", NativeShortlistHead.foreignExportMessage)
      }
      let eagle3 = folder.map { NativeEagle3Head.declaresEagle3($0) || NativeShortlistHead.declaresShortlist($0) } ?? false
      guard selected.loader == .vision || (eagle3 && selected.loader == .language) else {
        throw failure("unavailable_capability", "A Gemma 4 assistant drafts for a local Gemma 4 MLX vision-language target.")
      }
      guard let assistant, assistant.id == assistantID else {
        throw failure("model_not_found", "The MTP assistant '\(assistantID)' was not resolved on this Mac.")
      }
    } else if assistant != nil {
      throw failure("invalid_input", "An assistant was supplied without a profile naming it.")
    }
    // A trained MTP-head adapter fuses into the target's own sidecar head (specs/train-mtp-adapters.md).
    if let mtpAdapterID = profile.mtpAdapter {
      guard profile.mtpDepth != nil, profile.mtpAssistant == nil, selected.loader != .gguf else {
        throw failure("invalid_input", "mtpAdapter needs an mtpDepth on an MLX target's own MTP head.")
      }
      guard let mtpAdapter, mtpAdapter.id == mtpAdapterID else {
        throw failure("model_not_found", "The MTP adapter '\(mtpAdapterID)' was not resolved for this model.")
      }
    } else if mtpAdapter != nil {
      throw failure("invalid_input", "An MTP adapter was supplied without a profile naming it.")
    }
    if let mtpDepth = profile.mtpDepth, selected.loader == .gguf {
      guard NativeMTPModel.depthRange.contains(mtpDepth) else {
        throw failure("invalid_input", "mtpDepth must be from 1 to 3.")
      }
      guard draftModel == nil, profile.draftModel == nil else {
        throw failure("invalid_input", "Choose a draft model or native MTP, not both.")
      }
    }
    if profile.kvCacheMode != nil &&
      (draftModel != nil || profile.draftModel != nil || profile.mtpDepth != nil || profile.kvPrecision != .float16) {
      throw failure("invalid_input", "TurboQuant cannot be combined with draft-model speculation or native MTP.")
    }
    if profile.kvCacheMode != nil, selected.loader != .language {
      throw failure("unavailable_capability", "TurboQuant balanced is available for MLX text models only.")
    }
    if let adapter, let problem = adapter.loaderProblem(selected.loader) {
      throw failure(problem.code, problem.message)
    }
    if adapter != nil || profile.adapter != nil || profile.adapters?.isEmpty == false,
      NativePrismHadamardQwen35Contract.declares(directory: selected.directory) {
      throw failure("unavailable_capability", NativePrismHadamard.adapterRefusal)
    }
    // A DFlash 2 package, or an MTP head borrowed for a Prism Hadamard target, is checked by its own
    // loader in `replaceDraft`, not as an autoregressive draft.
    // A DSpark package (row 1583) likewise is checked by its own loader.
    let isDFlashDraft = draftModel.map { NativeDFlashDraftConfiguration.isPackage($0.directory) } ?? false
    let dflashDraftSelected = isDFlashDraft || (draftModel.map { NativeDSparkDraftConfiguration.isPackage($0.directory) } ?? false)
    let preservesDFlashVisionTarget = Self.preservesDFlashVisionTarget(
      isDFlashDraft: isDFlashDraft,
      promptReuseEnabled: promptReuseEnabled,
      family: selected.loadConfiguration.family
    )
    if let draftModel, selected.loader != .gguf, !dflashDraftSelected,
      !(NativeMTPHeadDraft.isSource(draftModel.directory)
        && NativePrismHadamardQwen35Contract.declares(directory: selected.directory)) {
      try NativeDraftModel.check(draftModel, main: selected, precision: profile.kvPrecision)
    }
    // An explicit fused decode is never dropped: a load it cannot apply to fails
    // (specs/orvlet-engine-megakernel-decode-row-1582.md, "Load option and kernel sources").
    if profile.fusedDecode != nil {
      guard selected.loader == .language else {
        throw failure("unavailable_capability", "fusedDecode is for MLX text models only.")
      }
      guard (profile.parallel ?? 1) <= 1, profile.pagedKVCache != true, adapter == nil, profile.adapter == nil,
        profile.adapters?.isEmpty != false, draftModel == nil, profile.draftModel == nil, profile.mtpDepth == nil,
        profile.gpuLayers == nil, profile.kvCacheMode == nil, profile.kvPrecision == .float16,
        profile.explicitAsymmetricKVPrecision == nil, profile.isq == nil,
        profile.expertShare == nil else {
        throw failure("unavailable_capability",
          "fusedDecode needs a plain single-request MLX load: no batching, paging, adapter, draft or MTP model, layer split, load-time quantization, partial experts or quantized key/value cache.")
      }
    }
    let paged = profile.pagedKVCache == true
    if (profile.kvHotCacheMB ?? 0) > 0 {
      // Row 2532: the hot tier only exists behind the paged cache.
      let hot = NativeKVHotCache(megabytes: profile.kvHotCacheMB ?? 0)
      if let problem = hot.problem { throw failure("invalid_input", problem) }
      guard paged else {
        throw failure("invalid_input", "kvHotCacheMB needs pagedKVCache; the hot tier is a paged cache's resident window.")
      }
      guard draftModel == nil else {
        throw failure("unavailable_capability", "kvHotCacheMB is not qualified with a draft model.")
      }
    }
    if paged {
      if let problem = NativePagedSpeculation.profileProblem(profile) { throw failure("invalid_input", problem) }
      guard selected.loader == .language else {
        throw failure("unavailable_capability", "pagedKVCache is available for MLX text models only.")
      }
      if let draftModel {
        guard draftModel.loader == .language, !NativeDFlashDraftConfiguration.isPackage(draftModel.directory),
          !NativeDSparkDraftConfiguration.isPackage(draftModel.directory) else {
          throw failure("unavailable_capability",
            "pagedKVCache is qualified for an MLX text target with an autoregressive MLX draft model only.")
        }
      }
      guard adapter == nil else { throw failure("unavailable_capability", "pagedKVCache is not qualified with trained adapters.") }
    }
    // In-situ quantization (specs/orvlet-engine-in-situ-quantization-row-1207.md) is checked
    // before the resident model changes, so a refusal leaves it loaded.
    var isqPlan: NativeInSituQuantization.Plan?
    if let isq = profile.isq {
      guard selected.loader != .gguf else {
        throw failure("unavailable_capability",
          "Load-time weight quantization is for full-precision MLX models; GGUF models keep their stored formats.")
      }
      guard adapter == nil, profile.adapter == nil, profile.adapters?.isEmpty != false, draftModel == nil,
        profile.draftModel == nil, profile.mtpDepth == nil else {
        throw failure("unavailable_capability",
          "Load-time weight quantization is not qualified with adapters, draft models or native MTP.")
      }
      guard NativeInSituQuantization.supportedBits.contains(isq.bits) else {
        throw failure("invalid_input", "weightBits must be 16, 8 or 4.")
      }
      isqPlan = try isq.plan(directory: selected.directory)
    }
    if selected.loader == .gguf {
      if let precision = profile.explicitAsymmetricKVPrecision,
        !lab_gguf_supports_kv_value_mode(Int32(precision.valueBits), precision.valueQuantMode == .turboQuant) {
        throw failure("unavailable_capability", "The installed GGUF backend has no TurboQuant value cache kernel. Choose affine value precision.")
      }
      // The same model with the same context, batching slots, flash attention and MTP layers stays;
      // any other setting reloads it. An n-gram strategy needs no reload.
      let requestedContext: Int = {
        if case .tokens(let tokens) = profile.context { return min(max(512, tokens), selected.contextTokens) }
        return min(selected.contextTokens, NativeGGUFModel.defaultContextTokens)
      }()
      var performance = profile.ggufPerformance
      if let problem = NativeGGUFPerformance.problem(gpuLayers: performance.gpuLayers, cpuThreads: performance.cpuThreads) {
        throw failure("invalid_input", problem)
      }
      // Recursive Flint's Q4_1 GGUF is served with the settings its model card documents (row 2173):
      // the engine always renders the GGUF's own Jinja template, flash attention is forced on, the
      // K/V cache is f16 (the pinned llama.cpp default), prefill runs at -b 256, its micro-batch is
      // the default 128, and --swa-full is refused with a typed error.
      if let flint = try FlintGGUFServingProfile.resolve(
        fileName: selected.gguf?.artifactURLs.first?.lastPathComponent ?? selected.directory.lastPathComponent,
        architecture: selected.gguf?.architecture, requestedSwaFull: profile.swaFull == true) {
        flint.apply(to: &profile)
        performance.batchTokens = flint.batchTokens
        try? FileHandle.standardError.write(contentsOf: Data(
          ("orvlet-engine: Flint GGUF serving profile: jinja on, flash attention \(flint.flashAttention ? "on" : "off"), "
            + "KV \(flint.keyValueCacheType), -b \(flint.batchTokens) -ub \(flint.microBatchTokens), --swa-full unset\n").utf8))
      }
      // CPU/Metal layer placement (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md): a preset's
      // layer map (an empty map is the default placement) takes precedence over a sidecar file beside
      // the GGUF, which is reread on every load. A tuned map measured on another Mac or other model
      // files is not used: the model loads with the default placement and reports why.
      let topologyLayers = (try? GGUFDeviceTopologyV153Row1275.layerCount(for: selected)) ?? 0
      var topologyStale: String?
      var mapped = profile.cpuLayerRanges
      if let binding = profile.topologyTuning {
        if let problem = binding.problem { throw failure("invalid_input", "The layer map tuning binding is invalid: \(problem)") }
        topologyStale = binding.staleness(device: NativeMTPTuningBinding.currentDevice, modelIdentity: selected.identity)
        if topologyStale != nil { mapped = [] }
      }
      var topologySource: String?
      if let mapped {
        if !mapped.isEmpty {
          performance.cpuLayers = try GGUFDeviceTopologyV153Row1275.indices(mapped, layerCount: topologyLayers)
          topologySource = "preset"
        }
      } else if let topology = try await GGUFDeviceTopologyV153Row1275.loadIfPresent(nextTo: selected.directory,
        layerCount: topologyLayers) {
        performance.cpuLayers = topology.cpuLayerIndices
        topologySource = "file"
      }
      if performance.cpuLayers != nil {
        guard performance.gpuLayers == nil else {
          throw failure("unavailable_capability",
            "A GGUF device topology places its own CPU layers; remove gpuLayers or the topology file.")
        }
        // Mapped weights make llama.cpp's buffers span file ranges; a placed load reads its weights
        // into exact per-device buffers unless the load asked for mapping explicitly.
        if performance.mmap == nil { performance.mmap = .off }
      }
      // A GGUF draft model (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md) is checked
      // before the resident model changes; llama.cpp checks the vocabularies once both are loaded.
      var draftPlan: GGUFDraftPlan?
      if let id = profile.draftModel {
        guard let draftModel else {
          throw failure("model_not_found", "The draft model '\(id)' was not found on this Mac.")
        }
        guard profile.draftMinContinueProbability == nil, profile.draftMinTokens == nil else {
          throw failure("unavailable_capability",
            "Adaptive draft length applies to MLX draft models; a GGUF draft proposes a fixed draftTokens.")
        }
        let configuration = try NativeGGUFSpeculativeDraftV153Row653.configuration(targetIsGGUF: true,
          draftIsGGUF: draftModel.loader == .gguf, targetIdentity: selected.identity, draftIdentity: draftModel.identity,
          targetContextTokens: requestedContext, draftContextTokens: draftModel.gguf?.contextTokens ?? draftModel.contextTokens,
          requestedTokens: profile.draftTokens, parallel: profile.parallel ?? 1, contextShift: profile.contextShift == true)
        guard (draftModel.gguf?.recurrentLayers ?? 0) == 0 else {
          throw failure("unavailable_capability",
            "Recurrent and hybrid GGUF models cannot be draft models: their memory cannot remove rejected proposals. Choose a transformer GGUF from the target's family.")
        }
        try draftModel.validate()
        draftPlan = GGUFDraftPlan(selection: draftModel, id: id, tokens: configuration.tokens)
      }
      // GGUF target-native MTP (specs/orvlet-engine-mtp-speculation.md): only a checkpoint that declares
      // its own MTP layers runs it; any other GGUF keeps ordinary decoding and says why.
      let declaredMTP = selected.gguf?.draftLayers ?? 0
      let wantsMTP = profile.mtpDepth != nil
      let loadMTP = wantsMTP && declaredMTP > 0
      var unavailable: String? = wantsMTP && declaredMTP == 0
        ? "This GGUF declares no MTP (nextn) layers, so it loads with ordinary decoding." : nil
      func settle(_ model: NativeGGUFModel) {
        var mode = profile.selfSpeculation.map { NativeGGUFSelfSpeculation.Mode.ngram($0) }
        if let depth = profile.mtpDepth, loadMTP {
          if model.loadedMTPLayers > 0 { mode = .mtp(depth: depth) }
          else { unavailable = "The pinned llama.cpp runtime did not load this GGUF's MTP layers, so it loads with ordinary decoding." }
        }
        if let draftPlan, model.draft != nil { mode = .draftModel(id: draftPlan.id, tokens: draftPlan.tokens) }
        ggufDraftSelection = model.draft != nil ? draftPlan?.selection : nil
        if mode != ggufSpeculation { ggufSpeculationTelemetry = NativeGGUFSpeculationTelemetry() }
        ggufSpeculation = mode
        mtpUnavailable = unavailable
        mtpTuningStale = tuningStale
        mtpRequestedDepth = unavailable != nil || tuningStale != nil ? requestedProfile.mtpDepth : nil
        ggufTopologySource = topologySource
        ggufTopologyTuningStale = topologyStale
      }
      if profile.cluster == nil, selection?.identity == selected.identity, let ggufModel, ggufModel.slots == max(1, profile.parallel ?? 1),
        ggufModel.kvPoolTokens == profile.kvPoolTokens,
        selection?.contextTokens == requestedContext, ggufModel.flashAttention == (profile.flashAttention ?? .auto),
        (ggufModel.loadedMTPLayers > 0) == loadMTP, ggufModel.performance == performance {
        if adapterIdentity != adapter?.identity {
          try replaceGGUFAdapterOwned(adapter, on: ggufModel)
        }
        do {
          try await replaceGGUFDraft(on: ggufModel, plan: draftPlan)
        } catch { await unloadOwned(); throw error }
        settle(ggufModel)
        return
      }
      await unloadOwned()
      // A cluster load (specs/orvlet-engine-distributed-inference-v153-row1197.md, row 502): every
      // paired worker must answer the TLS PSK handshake and report its compute memory before any
      // tensor is placed; the plan then gives llama.cpp one contiguous layer share per node.
      var clusterTunnel: ClusterLeaderTunnel?
      var clusterPlan: (plan: DistributedInferenceLayerPlan, nodes: [DistributedInferenceNode])?
      if let cluster = profile.cluster {
        guard performance.gpuLayers == nil, performance.cpuLayers == nil, draftPlan == nil, !loadMTP,
          profile.selfSpeculation == nil, (profile.parallel ?? 1) <= 1 else {
          throw failure("unavailable_capability",
            "A cluster load serves one request at a time with every layer placed by the plan: remove gpuLayers, CPU layer maps, parallel and speculation.")
        }
        guard (selected.gguf?.recurrentLayers ?? 0) == 0, (selected.gguf?.draftLayers ?? 0) == 0 else {
          throw failure("unavailable_capability", "The first cluster implementation serves plain transformer GGUF chat models only.")
        }
        guard let credential = ClusterCredentialStore.shared.credential(for: cluster.pskIdentity) else {
          throw failure("invalid_input", "The cluster pairing key for this load is not present; send it with the load.")
        }
        try cluster.validate()
        let tunnel = try await ClusterLeaderTunnel.start(peers: cluster.peers, credential: credential)
        do {
          let nodes = try ClusterLayerPlanner.nodes(peers: cluster.peers, endpoints: tunnel.endpoints)
          let plan = try DistributedInferenceLayerPlan.make(nodes: nodes, layerCount: selected.gguf?.blockCount ?? 0,
            modelWeightBytes: selected.weightsBytes)
          clusterPlan = (plan, nodes)
        } catch {
          tunnel.stop()
          throw error
        }
        clusterTunnel = tunnel
        performance.cluster = cluster
        performance.clusterEndpoints = tunnel.endpoints
        performance.tensorSplit = clusterPlan?.plan.memoryShares
      }
      // Partial offload (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md): only the layers on
      // Metal count against its working set; the rest are priced as host memory. A cluster load prices
      // this Mac's planned share of the weights only; the workers hold the rest.
      let split: (gpu: UInt64, host: UInt64) = clusterPlan.map { planned in
        let share = planned.plan.allocations.first.map { Double($0.layerCount) / Double(max(1, planned.plan.layerCount)) } ?? 1
        return (UInt64((Double(selected.weightsBytes) * share).rounded(.up)), 0)
      } ?? NativeGGUFPerformance.split(weightsBytes: selected.weightsBytes,
        blockCount: selected.gguf?.blockCount ?? 0,
        gpuLayers: performance.cpuLayers.map { max(0, (selected.gguf?.blockCount ?? 0) - $0.count) } ?? performance.gpuLayers)
      let advice = "Load the model with fewer GPU layers, a shorter context, or close other apps."
      // A mixture of experts larger than the budget streams its routed experts from SSD (row 1974,
      // specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "GGUF mixture-of-experts beyond
      // the resident budget"): the dense weights and a device cache stay resident, the other experts
      // are read from the mapped file, and a budget that cannot hold the dense weights, one whole
      // layer of experts and the context is refused before anything is mapped.
      let streamingContext: Int = {
        if case .tokens(let tokens) = profile.context { return min(max(512, tokens), selected.contextTokens) }
        return min(selected.contextTokens, NativeGGUFModel.defaultContextTokens)
      }()
      var streamPlan: NativeGGUFExpertStreaming.Plan?
      let lease: NativeMemoryLease
      if let requestedCache = performance.moeCacheBytes {
        // Row 2484: the user sized the expert device cache. The load always streams: the plan rounds the request
        // to whole layers and the dense weights, that cache, the context and the turn margin must fit.
        guard performance.gpuLayers == nil, performance.cpuLayers == nil, clusterPlan == nil,
          let geometry = selected.ggufMoE, geometry.isMoE, let status = core.memoryStatus() else {
          throw failure("invalid_input",
            "moeCacheBytes needs a mixture-of-experts GGUF loaded on this Mac without gpuLayers, CPU layer maps or a cluster.")
        }
        let kv = try selected.generationEstimate(tokens: streamingContext).cacheBytes
        let plan = try NativeGGUFExpertStreaming.plan(
          geometry: geometry, requestedCacheBytes: requestedCache, budgetBytes: status.availableBytes, kvReserveBytes: kv)
        performance.moeCacheBytes = plan.deviceCacheBytes
        streamPlan = plan
        lease = try core.reserveModelMemory(
          NativeMemoryEstimate(weightsBytes: plan.reservedWeightBytes, overheadBytes: 512 << 20),
          job: UUID().uuidString)
        try? FileHandle.standardError.write(contentsOf: Data(
          NativeGGUFExpertStreaming.logLine(plan: plan, geometry: geometry).utf8))
      } else {
      do {
        lease = try core.reserveModelMemory(
          NativeMemoryEstimate(weightsBytes: split.gpu, overheadBytes: 512 << 20, hostBytes: split.host),
          job: UUID().uuidString, advice: performance.gpuLayers == nil ? nil : advice)
      } catch let failure as CoreFailure where failure.code == "resource_pressure" {
        guard performance.gpuLayers == nil, performance.cpuLayers == nil, clusterPlan == nil,
          let geometry = selected.ggufMoE, geometry.isMoE, let status = core.memoryStatus() else { throw failure }
        let kv = try selected.generationEstimate(tokens: streamingContext).cacheBytes
        let plan = try NativeGGUFExpertStreaming.plan(
          geometry: geometry, budgetBytes: status.availableBytes, kvReserveBytes: kv)
        performance.moeCacheBytes = plan.deviceCacheBytes
        streamPlan = plan
        lease = try core.reserveModelMemory(
          NativeMemoryEstimate(weightsBytes: plan.reservedWeightBytes, overheadBytes: 512 << 20),
          job: UUID().uuidString)
        try? FileHandle.standardError.write(contentsOf: Data(
          NativeGGUFExpertStreaming.logLine(plan: plan, geometry: geometry).utf8))
      }
      }
      // A streamed load maps the dense weights; they are already in `lease`. Reserving them again as
      // scratch made every MoE larger than RAM unsatisfiable (dense + cache + dense > budget). The
      // mapped file needs only the bounded load overhead below.
      // Step's default Metal mapping is already owned by the resident weight lease.
      let sharesStepMapping = performance.sharesStepLoadMapping(
        architecture: selected.gguf?.architecture, hostWeightBytes: split.host, clustered: clusterPlan != nil)
      let transient = try core.reserveModelMemory(
        NativeMemoryEstimate(scratchBytes: streamPlan == nil && !sharesStepMapping ? split.gpu : 0, overheadBytes: 512 << 20,
          hostBytes: streamPlan == nil ? split.host : 0),
        job: UUID().uuidString, advice: performance.gpuLayers == nil ? nil : advice)
      let ggufProjector = selected.ggufVisionProjector ?? GGUFVisionSupport.discoverProjector(for: selected.directory)
      let ggufProjectorBytes = ggufProjector.map(EngineOnDemandVisionResidency.projectorFileBytes(at:)) ?? 0
      let ggufVisionBudget = core.memoryStatus()?.budgetBytes ?? core.wiredBudgetBytes
      let useOnDemandGGUFVision = ggufProjector != nil && visionResidencyPolicy.shouldUseOnDemand(
        totalModelBytes: selected.weightsBytes &+ ggufProjectorBytes,
        visionWeightsBytes: ggufProjectorBytes,
        budgetBytes: ggufVisionBudget,
        availableBytes: core.memoryStatus()?.availableBytes
      )
      let candidate: NativeGGUFModel
      do {
        candidate = try await NativeGGUFModel.load(selected, lease: lease, performance: performance,
          loadMTP: loadMTP, attachVisionOnDemand: useOnDemandGGUFVision)
      } catch {
        clusterTunnel?.stop()
        throw error
      }
      candidate.clusterTunnel = clusterTunnel
      var clusterPlacement: NativeClusterPlacement?
      if let clusterPlan, let tunnel = clusterTunnel {
        guard let json = candidate.clusterPlacementJSON else {
          throw failure("provider_failure", "llama.cpp reported no cluster placement for this load.")
        }
        let placement = try NativeClusterPlacement.decode(json, plan: clusterPlan.plan, nodes: clusterPlan.nodes,
          endpoints: tunnel.endpoints)
        // Every worker must hold weights: a plan that llama.cpp collapsed onto this Mac is not a cluster.
        guard placement.devices.dropFirst().allSatisfy({ $0.weightBytes > 0 && $0.firstLayer >= 0 }) else {
          throw failure("provider_failure", "llama.cpp placed no layers on a cluster worker; the load is refused.")
        }
        clusterPlacement = placement
      }
      try Task.checkCancellation()
      try selected.validate()
      var loaded = selected
      if case .tokens(let tokens) = profile.context { loaded.contextTokens = min(max(512, tokens), selected.contextTokens) }
      else { loaded.contextTokens = min(selected.contextTokens, NativeGGUFModel.defaultContextTokens) }
      candidate.setFlashAttention(profile.flashAttention ?? .auto)
      candidate.probeAttentionKernel()
      if profile.compiledGraphs == true {
        throw failure("unavailable_capability", "Compiled graphs apply to MLX models; load this GGUF model without them.")
      }
      if profile.batchInvariant == true {
        throw failure("unavailable_capability", "Batch-invariant results apply to parallel MLX loads; load this GGUF model without them.")
      }
      if profile.expertShare != nil {
        throw failure("unavailable_capability", "Partial-expert loading applies to MLX mixture-of-experts models; load this GGUF model without it.")
      }
      if profile.contextShift == true, !candidate.canContextShift {
        throw failure("unavailable_capability",
          "This GGUF model's llama.cpp memory cannot shift positions, so context shift is not available for it. Load it without context shift.")
      }
      if let problem = NativeLoadProfile.kvPoolProblem(profile.kvPoolTokens, parallel: profile.parallel) {
        throw failure("invalid_input", problem)
      }
      if let adapter {
        let specs = adapter.members.map { ($0.adapter.weightsURL.path, $0.weight) }
        try candidate.setLoraAdapters(specs)
      }
      if let parallel = profile.parallel, parallel > 1 {
        // One context for all slots, reserved while the model is loaded (not per turn).
        let one = try loaded.generationEstimate(tokens: loaded.contextTokens)
        // A page pool (specs/orvlet-engine-gguf-kv-pages-row-1206.md) reserves its own cells instead of
        // `parallel` full contexts; it must hold one full request.
        let full = loaded.contextTokens * parallel
        if let pool = profile.kvPoolTokens, pool != full, pool < loaded.contextTokens || pool > full {
          throw failure("invalid_input",
            "kvPoolTokens must hold one full request (\(loaded.contextTokens) tokens) and at most parallel × contextTokens (\(full)).")
        }
        let (cache, overflow) = profile.kvPoolTokens.map {
          let (product, overflow) = one.cacheBytes.multipliedReportingOverflow(by: UInt64($0))
          return (product / UInt64(max(1, loaded.contextTokens)), overflow)
        } ?? one.cacheBytes.multipliedReportingOverflow(by: UInt64(parallel))
        guard !overflow else { throw failure("resource_pressure", "Model memory geometry overflows.") }
        let pool = try core.reserveModelMemory(
          NativeMemoryEstimate(cacheBytes: cache, scratchBytes: one.scratchBytes, overheadBytes: one.overheadBytes),
          job: UUID().uuidString)
        let allocated = try candidate.startBatching(contextTokens: loaded.contextTokens, slots: parallel,
          poolTokens: profile.kvPoolTokens)
        // The measured context (cells and compute buffers of a 512-token micro-batch) beyond the
        // estimate is reserved too; when it does not fit, the load is refused and the context freed
        // with the candidate model.
        var leases = [pool]
        let reserved = pool.bytes
        if allocated > reserved {
          leases.append(try core.reserveModelMemory(NativeMemoryEstimate(scratchBytes: allocated - reserved), job: UUID().uuidString))
        }
        batchLeases = leases
      }
      // The draft loads and pairs before the target is adopted: a refused pair leaves nothing loaded.
      if let draftPlan { try candidate.attachDraft(try await loadGGUFDraft(draftPlan)) }
      ggufModel = candidate; selection = loaded; residentLease = lease; prefillChunk = profile.prefillChunk; promptLookupTokens = nil; residentFlintKernel = false
      appliedAdapter = nil; appliedAdapterBytes = adapter?.weightsBytes ?? 0; adapterIdentity = adapter?.identity
      if let ggufProjector {
        ggufVisionResidency = EngineOnDemandVisionResidency.makeGGUFController(
          model: candidate,
          projector: ggufProjector,
          useGPU: performance.gpuLayers != 0,
          threads: performance.cpuThreads,
          policy: visionResidencyPolicy,
          effectiveOnDemand: useOnDemandGGUFVision,
          initiallyAttached: !useOnDemandGGUFVision && candidate.supportsVision
        )
        acceptsImages = useOnDemandGGUFVision || candidate.supportsVision
      } else {
        ggufVisionResidency = nil
        acceptsImages = candidate.supportsVision
      }
      acceptsVideo = false; videoModelType = nil
      if let plan = streamPlan, let geometry = selected.ggufMoE {
        weightResidency = NativeWeightResidency(
          mode: NativeWeightResidency.streamingRoutedExperts, weightsBytes: selected.weightsBytes,
          reservedWeightBytes: plan.reservedWeightBytes, streamableExpertBytes: geometry.expertBytes)
      } else if clusterPlan == nil {
        weightResidency = NativeWeightResidency(
          mode: NativeWeightResidency.resident, weightsBytes: selected.weightsBytes,
          reservedWeightBytes: split.gpu + split.host, streamableExpertBytes: selected.ggufMoE?.expertBytes ?? 0)
      }
      ggufClusterPlacement = clusterPlacement
      kvCacheConfiguration = nil
      contextShift = profile.contextShift == true
      cacheMode = "gguf-metal-fresh-kv"; loads += 1
      parsers = EngineParsers.gguf(model: selected.identity, description: candidate.description, supportsTools: candidate.supportsTools)
      settle(candidate)
      withExtendedLifetime(transient) {}
      return
    }
    if profile.kvPoolTokens != nil {
      throw failure("unavailable_capability",
        "kvPoolTokens sizes the GGUF key/value page pool; MLX models keep their own caches.")
    }
    if profile.contextShift == true {
      throw failure("unavailable_capability",
        "Context shift is available for GGUF models only: MLX keeps positions in its cached keys and cannot move them.")
    }
    if profile.flashAttention == .off {
      throw failure("unavailable_capability",
        "MLX models always use MLX's fused attention kernel; flash attention can be turned off for GGUF models only.")
    }
    if !profile.ggufPerformance.isDefaultExceptGPULayers || profile.cpuLayerRanges?.isEmpty == false
      || profile.topologyTuning != nil {
      throw failure("unavailable_capability",
        "CPU layer maps, CPU threads, memory mapping and memory locking are GGUF load settings; MLX maps aligned safetensors weights itself.")
    }
    let requestedSlots = min(max(profile.parallel ?? 1, 1), 8)
    if profile.gpuLayers != nil, requestedSlots > 1 || draftModel != nil || profile.mtpDepth != nil
      || profile.kvPrecision != .float16 || profile.kvCacheMode != nil || profile.explicitAsymmetricKVPrecision != nil {
      throw failure("unavailable_capability",
        "MLX GPU layers apply to a single-request text model with a full-precision cache and no draft or MTP model.")
    }
    if profile.batchInvariant == true, requestedSlots < 2 {
      throw failure("unavailable_capability", "Batch-invariant results need a parallel MLX load (parallel 2 to 8).")
    }
    let precision = profile.kvPrecision
    let requestedAsymmetric = profile.explicitAsymmetricKVPrecision
    let asymmetricActive = requestedAsymmetric != nil && requestedAsymmetric?.isFullPrecision == false
    // Dense Qwen35 DFlash keeps the ordinary vision target when prompt reuse is off.
    // Reuse-enabled text requests retain the LLM policy matching the paired text route.
    // Other drafts, quantized caches and concurrent decode retain their text-loader requirements.
    let baseLoader = try await EngineVisionLoader.effectiveLoader(selected, precision: precision,
      weightQuantization: isqPlan != nil,
      textOnly: (dflashDraftSelected && !preservesDFlashVisionTarget) || requestedSlots > 1 || profile.textOnly == true || asymmetricActive)
    let mlxVisionBudget = core.memoryStatus()?.budgetBytes ?? core.wiredBudgetBytes
    let deferMLXVision: Bool
    if baseLoader == .vision, selected.visionWeightsBytes > 0,
      await EngineVisionLoader.canLoadLanguageTrunk(selected) {
      deferMLXVision = visionResidencyPolicy.shouldUseOnDemand(
        totalModelBytes: selected.weightsBytes,
        visionWeightsBytes: selected.visionWeightsBytes,
        budgetBytes: mlxVisionBudget,
        availableBytes: core.memoryStatus()?.availableBytes
      )
    } else {
      deferMLXVision = false
    }
    let loader: NativeModelLoader = deferMLXVision ? .language : baseLoader
    if requestedSlots > 1, loader != .language || profile.kvPrecision != .float16
      || profile.kvCacheMode != nil || asymmetricActive || adapter != nil || draftModel != nil {
      throw failure("unavailable_capability",
        "MLX decode batching requires a full-precision text cache without adapters or draft models.")
    }
    if isqPlan != nil, loader != .language {
      throw failure("unavailable_capability", "Load-time weight quantization is for MLX text models only.")
    }
    // Smelt is checked against the checkpoint's configuration before any weight loads, so a refusal
    // keeps the resident model (specs/vmlx-model-conversions.md, "Smelt partial-expert loading").
    let smeltPlan: (share: Int, experts: Int, perToken: Int)?
    if let share = profile.expertShare {
      guard loader == .language else {
        throw failure("unavailable_capability", "Partial-expert loading is for MLX text mixture-of-experts models only.")
      }
      guard adapter == nil, profile.adapter == nil, profile.adapters?.isEmpty != false, draftModel == nil,
        profile.draftModel == nil, profile.mtpDepth == nil, requestedSlots == 1, !paged, isqPlan == nil else {
        throw failure("unavailable_capability",
          "Partial-expert loading is qualified alone: load it without adapters, speculation, batching, paging or load-time quantization.")
      }
      let shape = try NativeSmelt.validate(
        configuration: HubModelFiles.json(selected.directory.appendingPathComponent("config.json")), share: share)
      smeltPlan = (share, shape.experts, shape.perToken)
    } else {
      smeltPlan = nil
    }
    if profile.kvCacheMode != nil, loader != .language {
      throw failure("unavailable_capability", "TurboQuant balanced is available for MLX text models only.")
    }
    if asymmetricActive, let asym = requestedAsymmetric {
      if loader != .language {
        throw failure("unavailable_capability", "Asymmetric KV-cache quantization is available for MLX text models only.")
      }
      if selected.cacheGeometry?.fixedFullAttentionKV != nil {
        throw failure(
          "unavailable_capability",
          "This model has attention sinks and already keeps its full-attention cache quantized, so asymmetric KV settings are refused. Load it at full precision.")
      }
      if selected.cacheGeometry?.supports(asym) != true {
        throw failure(
          "unavailable_capability",
          "This model's key/value cache cannot use asymmetric precision (K=\(asym.keyBits)-bit, V=\(asym.valueBits)-bit \(asym.valueQuantMode.rawValue), group=\(asym.groupSize)). Load it at full precision.")
      }
    }
    if precision != .float16, selected.cacheGeometry?.fixedFullAttentionKV != nil {
      // Attention-sink layers need their own quantized attention; the generic quantized cache cannot read sinks, and
      // this model already stores its full-attention keys and values quantized (specs/orvlet-engine-flint-sink-kv-row-2129.md).
      throw failure(
        "unavailable_capability",
        "This model has attention sinks and already keeps its full-attention cache quantized, so a \(precision.label) key/value cache setting is refused. Load it at full precision.")
    }
    if precision != .float16, selected.cacheGeometry?.supports(precision) != true {
      throw failure(
        "unavailable_capability",
        "This model's key/value cache cannot be stored at \(precision.label). Load it at full precision.")
    }
    if profile.kvGroupSize != nil, precision.bits == nil, !asymmetricActive {
      throw failure("invalid_input", "kvGroupSize needs an 8-bit or 4-bit key/value cache.")
    }
    if let requested = profile.kvGroupSize, precision.bits != nil,
      selected.cacheGeometry?.quantizationGroup(requested: requested) == nil {
      throw failure(
        "unavailable_capability",
        "This model's \(selected.cacheGeometry?.headDim ?? 0)-wide attention head cannot hold a quantized key/value cache in groups of \(requested); choose 32, 64 or 128 that divides the head, or load at full precision.")
    }
    if NativeInt8KVQualification.requiresNeedle(precision: precision, geometry: selected.cacheGeometry),
      !int8KVQualified, !int8KVQualificationProbe {
      throw failure(
        "unavailable_capability",
        "This model's window is longer than 64K, so an 8-bit key/value cache is refused until a 64K needle test has passed once for this checkpoint and group. Run the Engine's kv-needle qualification, or load at full precision.")
    }
    if paged, loader != .language {
      throw failure("unavailable_capability", "pagedKVCache is available for MLX text models only.")
    }
    let requestedKVCacheConfiguration = profile.kvCacheMode?.mlxConfiguration
    // Operator opt-in float16 attention for float32 families (NativeHalfPrecisionAttention).
    let halfAttention = NativeHalfPrecisionAttention.applies(requested: NativeHalfPrecisionAttention.requested(),
      loader: loader, geometry: selected.cacheGeometry, precision: precision, kvCacheMode: profile.kvCacheMode,
      paged: paged, slots: requestedSlots) && draftModel == nil && profile.mtpDepth == nil && adapter == nil && !asymmetricActive
    let requestedCacheMode: String
    if paged {
      requestedCacheMode = NativePagedSpeculationQualification.cacheMode
    } else if let mode = profile.kvCacheMode {
      requestedCacheMode = mode.cacheIdentity
    } else if asymmetricActive, let asym = requestedAsymmetric {
      requestedCacheMode = "asymmetric:k\(asym.keyBits):v\(asym.valueBits):\(asym.valueQuantMode.rawValue):g\(asym.groupSize)"
    } else if halfAttention {
      requestedCacheMode = NativeHalfPrecisionAttention.cacheMode
    } else if precision == .float16 {
      requestedCacheMode = "upstream"
    } else {
      requestedCacheMode = Self.quantizedCacheMode(precision,
        group: selected.cacheGeometry?.quantizationGroup(requested: profile.kvGroupSize))
    }
    let currentISQ = isqReport.map { NativeInSituQuantization(bits: $0.bits) }
    if let current = selection, current.identity == selected.identity, cacheMode == requestedCacheMode,
      mlxBatchSlots == requestedSlots, batchInvariant == (profile.batchInvariant == true), mlxGPULayers == profile.gpuLayers, currentISQ == profile.isq,
      fusedDecodeTuning == profile.fusedDecode, loadedSteeringFile == profile.steeringFile,
      loadedSteeringProbe == (profile.steeringProbe == true),
      smeltReport?.share == profile.expertShare, acceptsImages == (loader == .vision || deferMLXVision),
      onDemandVisionActive == deferMLXVision {
      // The loader must match too: draft families with a text-only target requirement
      // change `effectiveLoader`, so switching those drafts on or off reloads the weights.
      // Same base weights and cache: replace adapter layers in place, then update derived settings.
      if contextFit?.requested != profile.context {
        let fit = try await settleContext(current, precision: kvPrecision, asymmetric: asymmetricPrecision, requested: profile.context, parallel: requestedSlots,
          float32CPULayers: profile.gpuLayers != nil,
          preferredChunk: profile.prefillChunk ?? Self.defaultPrefillChunk(loader: current.loader, streamsExperts: expertStore != nil),
          acknowledgedBeyondRecommended: profile.acknowledgeBeyondRecommendedContext == true)
        selection?.contextTokens = fit.contextTokens
        contextFit = fit
      }
      prefillChunk = contextFit?.prefillStepTokens ?? profile.prefillChunk
        ?? Self.defaultPrefillChunk(loader: current.loader, streamsExperts: expertStore != nil)
      promptLookupTokens = profile.promptLookupTokens
      if adapterIdentity != adapter?.identity { try await replaceAdapterOwned(adapter) }
      do {
        if profile.mtpDepth == nil { clearMTP() }
        // Hot-attaching a draft to an already-loaded model must install the same row-exact verify
        // projections as a cold draft load so multi-row verification reads quantized weights once.
        if mlxBatchSlots == 1, draftModel != nil, adapter == nil, profile.fusedDecode == nil, let container {
          let installed = try await container.perform { context in
            MLXRowExactQuantizedMatvec.qualifiedMaximumRows(on: context.model) < MLXRowExactQuantizedMatvec.maximumRows
              ? try MLXRowExactQuantizedMatvec.install(on: context.model,
                  rows: MLXRowExactQuantizedMatvec.maximumRows, maximumRows: 32)
              : nil
          }
          if let installed {
            try? FileHandle.standardError.write(contentsOf: Data(
              "orvlet-engine: row-exact MTP verify projections for \(installed.layers) layers\n".utf8))
          }
        }
        try await replaceDraft(draftModel, profile: profile)
        try await replaceMTP(profile.mtpDepth, assistant: assistant, adapter: mtpAdapter)
        try settlePagedSpeculation()
      } catch { await unloadOwned(); throw error }
      // Row 2978: pairing is settled only by a full load. Anything this reload installed in
      // place ends it; the text container is dropped, never adapted.
      if NativePairedTextContainer.invalidated(hasAdapter: adapterIdentity != nil,
        hasDraft: draft != nil || dflashDraft != nil || dsparkDraft != nil || mtpHeadDraft != nil,
        hasMTP: mtp != nil && !pairedAllowsMTP, paged: pagedSpeculation != nil) {
        await dropPairedText()
      }
      settleMLXTuning(stale: tuningStale, requestedDepth: requestedProfile.mtpDepth)
      return
    }
    await unloadOwned()
    // Prefer full residency (fastest); when the whole pack does not fit, keep dense
    // weights resident and let macOS stream cold routed experts from SSD.
    // With in-situ quantization the model stays resident at its quantized size.
    // Text-only loads of multimodal checkpoints skip vision tensors and exclude their bytes.
    let effectiveWeightsBytes = selected.effectiveWeightsBytes(for: loader)
    var resident = NativeMemoryEstimate(
      weightsBytes: isqPlan?.estimatedResidentBytes ?? effectiveWeightsBytes, overheadBytes: 512 << 20)
    let lease: NativeMemoryLease
    var streamingExperts = false
    // Only experts the bounded store can serve stream (row 1269); mapped banks the GPU reads stay
    // wired in full, so any other mixture-of-experts pack must fit like a dense one.
    // In-situ quantization (row 1207) never streams experts: its model stays resident at the quantized size.
    // Row 1975: an MLX-quantized Gemma 4 26B-A4B pack streams through its own store.
    let streamsGemma4 = isqPlan == nil && selected.streamableExpertBytes > 0
      && NativeGemma4ExpertStore.streams(directory: selected.directory)
    let canStreamExperts = isqPlan == nil && selected.streamableExpertBytes > 0
      && (streamsGemma4 || NativeJANGHExpertStore.supports(directory: selected.directory))
    do {
      lease = try core.reserveModelMemory(
        resident, job: UUID().uuidString,
        advice: canStreamExperts ? nil : NativeExpertStreaming.refusalAdvice(directory: selected.directory))
    } catch where canStreamExperts {
      streamingExperts = true
      // The Gemma 4 store keeps only the shared core resident (the expert cache is sized after the
      // context is fixed, under its own lease); the JANGH store reserves a quarter of its experts.
      resident.weightsBytes = streamsGemma4
        ? NativeGemma4ExpertStore.residentCore(directory: selected.directory).bytes
          + UInt64(NativeGemma4ExpertStore.minimumSlots) * NativeGemma4ExpertStore.expertBytes(directory: selected.directory)
        : NativeExpertStreaming.streamingWeightBytes(
          weights: effectiveWeightsBytes, streamable: selected.streamableExpertBytes)
      lease = try core.reserveModelMemory(resident, job: UUID().uuidString)
      try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: streaming routed experts from SSD (\(resident.weightsBytes) of \(effectiveWeightsBytes) weight bytes reserved)\n".utf8))
    }
    // Mapped loading reads no copy; the buffered fallback stages at most one file. In-situ
    // quantization reads one tensor at a time: its full-precision bytes plus quantization working
    // copies are the in-flight bound.
    let loading = NativeMemoryEstimate(
      scratchBytes: isqPlan.map { $0.largestTensorBytes * NativeInSituQuantization.scratchFactor }
        // A Gemma 4 streaming load maps the files and drops the expert banks as each opens (row 1975);
        // the most it materializes is one non-expert tensor.
        ?? (streamsGemma4 && streamingExperts
          ? max(NativeGemma4ExpertStore.residentCore(directory: selected.directory).largestTensor, 1)
          : max(selected.largestWeightFileBytes, 1)),
      // The resident reservation already carries the fixed overhead for a Gemma 4 streaming load (row 1975).
      overheadBytes: streamsGemma4 && streamingExperts ? 0 : 512 << 20)
    let transient = try core.reserveModelMemory(loading, job: UUID().uuidString)
    let poolLease = EngineMLXMemoryPool.shared.acquire()
    let residentBytes = try resident.total()
    let weightsKind = NativeResidentWiring.ticketKind(
      streaming: streamingExperts, residentBytes: residentBytes, wiredBudgetBytes: core.wiredBudgetBytes,
      recommendedWorkingSetBytes: core.budget.recommendedGPUBytes)
    let weights = policy.ticket(size: Int(clamping: residentBytes), kind: weightsKind)
    let loadTicket = policy.ticket(size: Int(try loading.total()), kind: .active)
    if weightsKind == .active {
      try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: wiring \(residentBytes) resident model bytes\n".utf8))
    }
    EngineLoadTrace.mark("mlx.admitted")
    _ = await weights.start()
    _ = await loadTicket.start()
    EngineLoadTrace.mark("mlx.tickets-started")
    var candidate: ModelContainer?
    var candidatePaired: ModelContainer?
    var candidatePairedLease: NativeMemoryLease?
    var candidatePairedTicket: WiredMemoryTicket?
    // The qualified hybrid families of the recurrent-checkpoint reuse (row 2978); one
    // declaration decides both the language load's reuse and a vision load's pairing.
    let qualifiedHybrid = NativePrismHadamardQwen35Contract.declares(directory: selected.directory)
      || NativeShortConvPromptReuse.declares(directory: selected.directory)
      || NativeQwen35PromptReuse.declares(directory: selected.directory)
      || NativeNemotronHPromptReuse.declares(directory: selected.directory)
      || NativeQwen4ExpPromptReuse.declares(directory: selected.directory)
    let pairedWanted = NativePairedTextContainer.applies(.init(
      loader: loader, qualifiedHybrid: qualifiedHybrid, promptReuseEnabled: promptReuseEnabled,
      slots: requestedSlots, hasAdapter: adapter != nil, hasDraft: draftModel != nil,
      paged: paged,
      compiledGraphs: profile.compiledGraphs == true, hasGPULayers: profile.gpuLayers != nil,
      hasSteeringFile: profile.steeringFile != nil, streamingExperts: streamingExperts))
    var candidateAdapter: LoRAContainer?
    var candidateExpertStore: (any NativeRoutedExpertStoring)?
    var candidateLearnedResidency: NativeLearnedResidency.Session?
    var candidateISQ: NativeInSituQuantization.Report?
    do {
      try Task.checkCancellation()
      let loadedContainer: ModelContainer
      if let isq = profile.isq, isqPlan != nil {
        // Layer-by-layer read and quantization (specs/orvlet-engine-in-situ-quantization-row-1207.md).
        let (quantized, report) = try await NativeSnapMLAFactory.$requested.withValue(asymmetricActive) {
          try await NativeInSituQuantization.load(selected, quantization: isq)
        }
        loadedContainer = quantized
        candidateISQ = report
        Stream.gpu.synchronize()
        Memory.clearCache()
      } else {
        // NVFP4 checkpoints are admitted from their headers first (specs/mlx-nvfp4-row-1584.md).
        try NativeNVFP4Checkpoint.validate(directory: selected.directory)
        // 1- and 2-bit MLX affine checkpoints are admitted from their headers too
        // (specs/low-bit-mlx-1bit-ternary-row-1971.md).
        try NativeLowBitCheckpoint.validate(directory: selected.directory)
        // A streaming load never holds the mapped routed banks together (row 1547): the loader
        // drops them as each file opens and leaves shape-only placeholders the store replaces.
        if streamingExperts {
          if streamsGemma4 {
            NativeGemma4ExpertStore.registerSkippedBanks(directory: selected.directory)
          } else {
            NativeJANGHExpertStore.registerSkippedBanks(directory: selected.directory)
          }
        }
        defer { if streamingExperts { OrvletSkippedWeights.unregister(directory: selected.directory) } }
        loadedContainer = try await NativeSnapMLAFactory.$requested.withValue(asymmetricActive) {
          try await EngineVisionLoader.load(selected, loader: loader)
        }
      }
      EngineLoadTrace.mark("mlx.factory-loaded")
      candidate = loadedContainer
      try selected.validate()
      EngineLoadTrace.mark("mlx.validated")
      if pairedWanted {
        // Row 2978: the same checkpoint through the language loader, best-effort, before the
        // context is settled so it is sized with both packs resident. A refused lease or a
        // failed text load leaves the vision load exactly as it was.
        do {
          let pairedWeights = selected.effectiveWeightsBytes(for: .language)
          let pairedEstimate = NativeMemoryEstimate(weightsBytes: pairedWeights, overheadBytes: 512 << 20)
          candidatePairedLease = try core.reserveModelMemory(pairedEstimate, job: UUID().uuidString)
          candidatePairedTicket = policy.ticket(size: Int(clamping: try pairedEstimate.total()), kind: weightsKind)
          if let candidatePairedTicket { _ = await candidatePairedTicket.start() }
          candidatePaired = try await EngineVisionLoader.load(selected, loader: .language)
          EngineLoadTrace.mark("mlx.paired-text-loaded")
          try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: paired text container loaded for media-free turns (row 2978 prompt reuse)\n".utf8))
        } catch {
          candidatePaired = nil
          if let candidatePairedTicket { _ = await candidatePairedTicket.end() }
          candidatePairedTicket = nil
          candidatePairedLease = nil
          try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: paired text container not loaded (\(error)); text turns keep the vision route without prompt reuse\n".utf8))
        }
      }
      if streamingExperts {
        // Before anything runs a forward: drop the mapped banks so Metal never wires them.
        let directory = selected.directory, streamable = selected.streamableExpertBytes
        candidateExpertStore = try await loadedContainer.perform { context in
          NativeUncheckedBox<any NativeRoutedExpertStoring>(value: streamsGemma4
            ? try NativeGemma4ExpertStore.install(on: context.model, directory: directory, streamableBytes: streamable)
            : try NativeJANGHExpertStore.install(on: context.model, directory: directory, streamableBytes: streamable))
        }.value
        try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: routed-expert cache \(candidateExpertStore?.capacityBytes ?? 0) bytes\n".utf8))
        // Streamed shards are re-read for the whole load: check them against the recorded download
        // digests first (row 1547, specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md).
        if let store = candidateExpertStore as? NativeJANGHExpertStore {
          let report = try await NativeExpertShardVerification.verify(directory: directory, shards: store.shards)
          if report.verified > 0 {
            try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: verified \(report.verified) streamed expert shards against recorded digests (\(report.bytesRead) bytes read, \(report.cached) cached)\n".utf8))
          }
          if report.unrecorded > 0 {
            try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: \(report.unrecorded) streamed expert shards have no recorded download digest; they are not verified\n".utf8))
          }
        }
      }
      if requestedSlots > 1 {
        if profile.mtpDepth == nil {
          // A hybrid target carries recurrent state per row even without an MTP head (row 2298).
          try await loadedContainer.perform { context in try MLXDecodeBatchModel.qualifyBatched(context.model) }
        } else {
          // Rows 2020/2126/2133/2298: an MTP load batches verify blocks over one model. Full
          // attention targets use the qualified route; a hybrid target additionally carries
          // recurrent state, which the row view stacks and splits per stream.
          try await loadedContainer.perform { context in try MLXDecodeBatchModel.qualifyMTP(context.model) }
        }
        // Shared decode steps multiply all rows in one dispatch per projection, after a bit-exact
        // probe on these weights (specs/orvlet-engine-mlx-continuous-batching-v153-row-678.md).
        let rowKernelMaximum = profile.mtpDepth == nil ? MLXRowExactQuantizedMatvec.maximumRows : 32
        let rowKernel = try await loadedContainer.perform { context in
          try MLXRowExactQuantizedMatvec.install(on: context.model, rows: requestedSlots,
            maximumRows: rowKernelMaximum, unfusePreparedGDN: true)
        }
        let rowKernelLine = rowKernel.map { "orvlet-engine: row-exact batched projections for \($0.layers) layers (\($0.probedShapes) shapes probed bit-exact at 2-\(min(requestedSlots, MLXRowExactQuantizedMatvec.maximumRows)) rows)\n" }
          ?? "orvlet-engine: row-exact batched projections not used for this model\n"
        try? FileHandle.standardError.write(contentsOf: Data(rowKernelLine.utf8))
      } else if profile.mtpDepth != nil || (draftModel != nil && adapter == nil && profile.fusedDecode == nil) {
        // A single-slot MTP or draft load still verifies a token block in one target forward.
        // Installing the same row-exact layer arithmetic here keeps solo speculative verification
        // bit-identical to one-token plain decoding (rows 2020/2126/2133/2766).
        let installed = try await loadedContainer.perform { context in
          try MLXRowExactQuantizedMatvec.install(on: context.model,
            rows: MLXRowExactQuantizedMatvec.maximumRows, maximumRows: 32)
        }
        if let installed {
          try? FileHandle.standardError.write(contentsOf: Data(
            "orvlet-engine: row-exact MTP verify projections for \(installed.layers) layers\n".utf8))
        }
      }
      if profile.batchInvariant == true {
        // Row 1691: every layer must give a row the same bits at every width up to the slots.
        let report = try await loadedContainer.perform { context in try MLXBatchInvariance.qualify(context.model, slots: requestedSlots) }
        try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: batch-invariant results qualified (\(report.probedShapes) layer shapes at widths 1-\(report.width))\n".utf8))
      }
      // A trained adapter changes the model's layers; apply it before anything measures or wraps them
      // (specs/train-and-export.md).
      if let adapter {
        let installed = try await loadedContainer.perform { context in
          NativeUncheckedBox(value: try adapter.install(on: context.model))
        }
        candidateAdapter = installed.value
      }
      let gpuLayers = profile.gpuLayers
      _ = try await loadedContainer.perform { context in
        try NativeMLXLayerDevices.apply(gpuLayers: gpuLayers, to: context.model)
      }
      // Measure the caches the model builds before an adapter replaces them; this, not a list
      // of architectures, decides each layer's kind.
      let planned: KVCacheStatus?
      if let requestedKVCacheConfiguration {
        let typedStatus = try await loadedContainer.cacheStatus(parameters: GenerateParameters(kvCache: requestedKVCacheConfiguration))
        let attentionLayers = typedStatus.layers.filter { $0.kind.isAttention }
        guard typedStatus.requestedStrategy == .turboQuant, !attentionLayers.isEmpty,
          attentionLayers.allSatisfy({ $0.state == .active || $0.state == .pending }) else {
          throw failure("unavailable_capability", "This model's cache topology cannot apply TurboQuant to every attention layer.")
        }
        planned = typedStatus
      } else {
        planned = try? await loadedContainer.cacheStatus(parameters: nil)
      }
      EngineLoadTrace.mark("mlx.cache-status")
      let topology = planned.map { KVCacheTopology($0) }
      cacheLayoutTags = await loadedContainer.perform { context in
        (try? context.model.newCache(parameters: nil)).flatMap { caches in
          try? caches.map { try NativeCachePersistenceCodec.layoutTag($0) }
        }
      }
      promptLookupCacheTrimmable = await loadedContainer.perform { context in
        (try? context.model.newCache(parameters: nil)).map { !$0.isEmpty && $0.allSatisfy(\.isTrimmable) } == true
      }
      if let candidatePaired {
        pairedTextCacheLayoutTags = await candidatePaired.perform { context in
          (try? context.model.newCache(parameters: nil)).flatMap { caches in
            try? caches.map { try NativeCachePersistenceCodec.layoutTag($0) }
          }
        }
      } else {
        pairedTextCacheLayoutTags = nil
      }
      let allocation = asymmetricActive ? AsymmetricKVAllocation() : nil
      if asymmetricActive, let asym = requestedAsymmetric {
        _ = try await configureAsymmetricKVModel(
          container: loadedContainer, precision: asym, geometry: selected.cacheGeometry, allocationCounter: allocation)
      } else {
        _ = try await configureQuantizedKVModel(
          container: loadedContainer, precision: precision, geometry: selected.cacheGeometry,
          groupSize: profile.kvGroupSize)
      }
      if halfAttention {
        await loadedContainer.update { context in
          context.model = NativeHalfPrecisionKVModelAdapter(base: context.model)
        }
      }
      // A paged load installs the page adapter before requests can create caches. Speculation qualifies
      // the target's real cache topology strictly (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md);
      // the model alone needs at least one ordinary full-attention layer, and its other layers keep their
      // own caches (specs/orvlet-engine-paged-kv-row-1121.md).
      var installedFused: MegakernelDecodeModel?
      let qualifiedTargetLayers: Int?
      if paged, draftModel != nil {
        qualifiedTargetLayers = try await NativePagedSpeculation.qualifyAndInstall(loadedContainer, role: "target")
      } else if paged {
        let layers = await loadedContainer.perform { context in
          ((try? context.model.newCache(parameters: nil)) ?? []).map { type(of: $0) == KVCacheSimple.self }
        }
        guard layers.contains(true) else {
          throw failure("unavailable_capability", "This model has no ordinary full-attention cache layer to page.")
        }
        await configurePagedKVModel(container: loadedContainer,
          hotCache: profile.kvHotCacheMB.map { NativeKVHotCache(megabytes: $0) })
        pagedHotCacheMB = (profile.kvHotCacheMB ?? 0) > 0 ? profile.kvHotCacheMB : nil
        qualifiedTargetLayers = layers.allSatisfy { $0 } ? layers.count : nil
      } else {
        qualifiedTargetLayers = nil
        // Opt-in fused one-token decode for dense Qwen3 (specs/orvlet-engine-megakernel-decode-row-1582.md).
        // A refused install leaves the model and every other behavior untouched.
        if let tuning = profile.fusedDecode {
          switch await installMegakernelDecode(container: loadedContainer, tuning: tuning) {
          case .success(let fused): installedFused = fused
          case .failure(let reason):
            throw failure("unavailable_capability", "fusedDecode cannot be used with this model: \(reason.reason).")
          }
        } else if MegakernelDecode.requested, requestedSlots == 1, adapter == nil, draftModel == nil,
          profile.gpuLayers == nil, requestedKVCacheConfiguration == nil, precision == .float16 {
          if case .success(let fused) = await installMegakernelDecode(container: loadedContainer) { installedFused = fused }
        }
      }
      try Task.checkCancellation()
      var candidateSmelt: NativeSmelt.Report?
      if let smeltPlan {
        candidateSmelt = try await loadedContainer.perform { context in
          guard let module = context.model as? Module else {
            throw CoreFailure(code: "unavailable_capability", message: "The loaded model cannot be reduced to an expert subset.")
          }
          return try NativeSmelt.apply(to: module, share: smeltPlan.share, experts: smeltPlan.experts, perToken: smeltPlan.perToken)
        }
      }
      let loadedTokenizer = await loadedContainer.tokenizer
      let loadedConfiguration = await loadedContainer.configuration
      var loaded = selected
      if let candidateISQ {
        loaded.weightsBytes = candidateISQ.residentBytes
      } else if loader == .language, selected.visionWeightsBytes > 0 {
        loaded.weightsBytes = effectiveWeightsBytes
      }
      if let topology, let geometry = selected.cacheGeometry {
        loaded.cacheGeometry = geometry.reconciled(with: topology)
      }
      // Float16 attention keeps keys, values and scores at 2 bytes; the recurrent state keeps its price.
      if halfAttention { loaded.cacheGeometry?.elementBytes = nil }
      // Settle the context against what is free with the weights resident; the transient load
      // reservation ends with this load, so it counts as free.
      let phaseGeometry = loaded.cacheGeometry, phaseVocabulary = loaded.vocabularySize
      let streamsGemma4Loaded = candidateExpertStore is NativeGemma4ExpertStore
      let phaseDirectory = selected.directory
      phasePricing = try await loadedContainer.perform { context in
        // A paged load prices the wrapped model: paging changes cache storage, not the forwarded
        // shapes, and its per-block attention scores stay inside the conservative workspace price.
        let unwrapped = MegakernelDecodeModel.unwrapped((context.model as? LabPagedKVModelAdapter)?.base ?? context.model)
        if streamsGemma4Loaded,
          let gemma4 = NativeMLXPhasePricing.inspectGemma4Streamed(
            unwrapped, geometry: phaseGeometry, vocabulary: phaseVocabulary, directory: phaseDirectory) {
          return gemma4
        }
        return NativeMLXPhasePricing.inspect(unwrapped, geometry: phaseGeometry, vocabulary: phaseVocabulary)
      }
      EngineLoadTrace.mark("mlx.phase-pricing")
      let loadedFeatures = loader == .vision ? await NativeVLMFeatureCache.attach(to: loadedContainer) : nil
      let fit = try await settleContext(
        loaded, precision: precision, asymmetric: requestedAsymmetric, requested: profile.context, releasingBytes: try loading.total(), parallel: requestedSlots,
        float32CPULayers: profile.gpuLayers != nil,
        preferredChunk: profile.prefillChunk ?? Self.defaultPrefillChunk(loader: loaded.loader, streamsExperts: candidateExpertStore != nil),
        acknowledgedBeyondRecommended: profile.acknowledgeBeyondRecommendedContext == true)
      loaded.contextTokens = fit.contextTokens
      // Row 2401: the paged cache reserves index space for the settled serving context. No key or
      // value block exists until a request writes one.
      if paged {
        let reservedContext = loaded.contextTokens
        pagedReservedPositions = reservedContext
        await loadedContainer.update { context in
          (context.model as? LabPagedKVModelAdapter)?.reservedPositions = reservedContext
        }
      }
      EngineLoadTrace.mark("mlx.context-settled")
      candidateLearnedResidency = NativeLearnedResidency.Registry.shared.begin(identity: selected.identity)
      if let store = candidateExpertStore {
        // Row 1547: budget the context's turn (plus a margin) and give what is left to the expert
        // cache, under its own lease, before the slot pool is allocated. Row 2288: price the
        // configured context with the model's whole cache geometry, and after a restart wait for
        // the previous engine's memory to return before sizing.
        let cacheCost = loaded.cacheGeometry?.cost(precision)
          ?? KVCacheCost(bytesPerToken: loaded.kvBytesPerToken)
        let kvReserve = try NativeExpertStoreSizing.kvReserveBytes(
          cache: cacheCost, tokens: fit.contextTokens)
        let storeWorking = try phasePricing?.workingBytes(chunk: fit.prefillStepTokens ?? PrefillParameters.defaultStepSize)
          ?? NativeTurnAdmissionPlan.workingBytes
        let storeMargin = streamsGemma4
          ? NativeGemma4ExpertStore.streamingTurnMarginBytes
          : NativeExpertStreaming.turnMarginBytes
        let keep = NativeExpertStoreSizing.keepFreeBytes(
          kvReserve: kvReserve, working: storeWorking,
          margin: storeMargin, storeFloor: store.minimumCapacityBytes)
        let waited = NativeExpertStoreSizing.waitForReturn(
          record: NativeExpertStoreSizing.loadExitRecord(), minimumBytes: keep
        ) { core.memoryStatus()?.availableBytes ?? 0 }
        if waited.waited > 0 {
          try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: waited \(String(format: "%.1f", waited.waited)) s for a previous engine's memory to return (\(waited.availableBytes) of \(keep) bytes free)\n".utf8))
        }
        let spare = NativeExpertStoreSizing.spareBytes(
          available: waited.availableBytes, kvReserve: kvReserve,
          working: storeWorking, margin: storeMargin,
          expertBytes: UInt64(max(0, store.expertBytes)),
          ceiling: store.totalBytes > store.capacityBytes ? store.totalBytes - store.capacityBytes : 0)
        if spare > 0, let extra = try? core.reserveModelMemory(
          NativeMemoryEstimate(weightsBytes: spare), job: UUID().uuidString) {
          store.expand(by: spare, lease: extra)
        }
        store.attach(learned: candidateLearnedResidency)
        store.allocatePool()
        try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: routed-expert pool \(store.slotCount) experts, \(store.capacityBytes) bytes (KV reserve \(kvReserve) bytes, spare \(spare) bytes)\n".utf8))
      }
      // Flint's fast paths were verified on specific GPUs; another chip runs a parity check first (row 2185).
      // Row 2205: when a draft model is attached, keep the resident megakernel off by default unless
      // explicitly requested (`profile.flintKernel == true`), matching `MegakernelDecode`'s precedence.
      let flintContextRefusal = NativeFlintMegakernel.contextRefusal(fit.contextTokens)
      let flintKernelAllowed = (profile.flintKernel ?? (draftModel == nil)) && flintContextRefusal == nil
      let flintKernelDisabledNote = flintContextRefusal
        ?? (draftModel != nil && profile.flintKernel == nil
          ? "resident Flint kernel off by default while a draft model is attached"
          : "resident Flint kernel off by the load setting; the native path keeps prompt lookup available")
      let (chipOutcome, kernelNote): (NativeFlintChipCheck.Outcome?, String?) = try await loadedContainer.perform { context in
        guard let flint = context.model as? NativeFlintModel else { return (nil, nil) }
        // Row 2161: the retained prefill checkpoints are charged to the governor like any other kept cache.
        let governor = self.core
        flint.checkpoints.reserve = { bytes in
          try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: bytes, overheadBytes: 0), job: UUID().uuidString)
        }
        let outcome = try flint.verifyChipParity()
        // The resident decode kernel (row 2040) is used only where the fast paths were just confirmed.
        var note: String?
        switch outcome {
        case .verifiedChip, .checkedAndKept:
          note = !flintKernelAllowed ? flintKernelDisabledNote : flint.enableMegakernelIfVerified()
        case .fellBack: note = "resident Flint kernel not used on a chip whose fast paths differed"
        }
        return (outcome, note)
      }
      let kernelOn = try await loadedContainer.perform { context in (context.model as? NativeFlintModel)?.megakernel != nil }
      if let kernelNote { try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: \(kernelNote)\n".utf8)) }
      if let file = profile.steeringFile {
        // Row 2164: install after the chip parity check and kernel choice, so neither is measured
        // through a steered residual stream. No file leaves every layer's arithmetic untouched.
        let hiddenSize = try await loadedContainer.perform { context in
          (context.model as? NativeFlintModel)?.configuration.hiddenSize
        }
        guard let hiddenSize else {
          throw CoreFailure(code: "invalid_input", message: "Residual-stream steering is available for Flint models only.")
        }
        let probe: ((Int, Float, Float) -> Void)? = profile.steeringProbe == true
          ? { layer, projection, norm in
            NativeFlintSteering.standardErrorProbe(layer: layer, projection: projection, norm: norm)
          } : nil
        let steering = try NativeFlintSteering(fileURL: URL(fileURLWithPath: file), hiddenSize: hiddenSize, probe: probe)
        try await loadedContainer.perform { context in
          (context.model as? NativeFlintModel)?.options.steering = steering
        }
        let layers = steering.layers.count
        let probeNote = profile.steeringProbe == true ? " with projection probe" : ""
        try? FileHandle.standardError.write(contentsOf: Data(
          "orvlet-engine: residual steering \(layers) layers from \(file)\(probeNote)\n".utf8))
      }
      loadedSteeringFile = profile.steeringFile
      loadedSteeringProbe = profile.steeringProbe == true
      if let chipOutcome, case .fellBack(let chip, let difference) = chipOutcome {
        try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: \(chip) is not a verified Flint chip and its fast paths differed from the native ones by \(difference); using the native paths\n".utf8))
      }
      // Row 2152: opt-in W4A8 prefill (4-bit weights, dynamic INT8 activations) on Apple M5+ matrix
      // units, gated by per-shape plus full-model load-time logit-difference verification; strictly off by default.
      let installedW4A8: NativeW4A8Prefill.Status = await loadedContainer.perform { context in
        let probeSeed = Array(repeating: "Apple Silicon unified memory bandwidth governs decoding while prefill scales with matrix compute. ", count: 12).joined()
        let encoded = context.tokenizer.encode(text: probeSeed)
        let probeTokens: [Int]? = encoded.isEmpty ? nil : Array((0..<NativeW4A8Prefill.prefillMinTokens).map { encoded[$0 % encoded.count] })
        let status = NativeW4A8Prefill.installIfEnabled(on: context.model, verificationTokens: probeTokens)
        if let flint = context.model as? NativeFlintModel {
          flint.options.w4a8Prefill = status.active
        }
        return status
      }
      if installedW4A8.active {
        try? FileHandle.standardError.write(contentsOf: Data(
          "orvlet-engine: W4A8 prefill active (\(installedW4A8.wrappedLayers) layers, \(installedW4A8.probedShapes) shapes, maxDiff=\(installedW4A8.maxLogitDiff ?? 0), meanDiff=\(installedW4A8.meanLogitDiff ?? 0))\n".utf8))
      } else if installedW4A8.optedIn, let reason = installedW4A8.fallbackReason {
        try? FileHandle.standardError.write(contentsOf: Data(
          "orvlet-engine: W4A8 prefill fell back to FP16 (\(reason))\n".utf8))
      }
      w4a8PrefillStatus = installedW4A8
      inkling2DSpark = try await loadedContainer.perform { context in
        guard let inkling = (context.model as? InklingModel) ?? (context.model as? Inkling2VLM)?.language else { return nil }
        return try NativeInkling2ServingBridge.load(target: inkling, directory: selected.directory)
      }
      if inkling2DSpark != nil {
        try? FileHandle.standardError.write(contentsOf: Data(
          "orvlet-engine: Inkling-2 DSpark speculator warm-loaded (folded Markov head + CoPyro)\n".utf8))
      }
      mlxPoolLease = poolLease
      container = loadedContainer
      pairedTextContainer = candidatePaired
      fusedDecodeModel = installedFused; fusedDecodeTuning = profile.fusedDecode
      selection = loaded; prefillChunk = fit.prefillStepTokens ?? profile.prefillChunk
        ?? Self.defaultPrefillChunk(loader: loaded.loader, streamsExperts: candidateExpertStore != nil)
      compiledGraphs = profile.compiledGraphs == true
      promptLookupTokens = profile.promptLookupTokens; residentFlintKernel = kernelOn
      if compiledGraphsActive { EngineCompiledGraphCache.shared.register(owner: .init(model: loaded.identity, load: graphLoad)) }
      mlxBatchSlots = requestedSlots
      mlxGPULayers = profile.gpuLayers
      batchInvariant = profile.batchInvariant == true && requestedSlots > 1
      mlxBatchDriver = requestedSlots > 1 ? MLXDecodeBatchDriver(batchInvariant: batchInvariant) : nil
      pagedTargetLayers = qualifiedTargetLayers
      pagedSpeculation = nil; pagedReceipt = nil
      contextFit = fit
      tokenizer = loadedTokenizer
      kvPrecision = precision
      asymmetricAllocation = allocation
      asymmetricPrecision = asymmetricActive ? requestedAsymmetric : nil
      kvCacheConfiguration = requestedKVCacheConfiguration
      cacheMode = requestedCacheMode
      recurrentPromptReuse = loader == .language && qualifiedHybrid
      acceptsImages = loader == .vision || deferMLXVision
      onDemandVisionActive = deferMLXVision
      if deferMLXVision {
        let visionTarget = selected
        mlxVisionResidency = EngineOnDemandVisionResidency.makeMLXController(
          selected: selected,
          policy: visionResidencyPolicy,
          effectiveOnDemand: true,
          initialContainer: nil
        ) {
          try await EngineVisionLoader.load(visionTarget, loader: .vision)
        }
      } else if loader == .vision, selected.visionWeightsBytes > 0 {
        mlxVisionResidency = EngineOnDemandVisionResidency.makeMLXController(
          selected: selected,
          policy: visionResidencyPolicy,
          effectiveOnDemand: false,
          initialContainer: loadedContainer
        ) {
          loadedContainer
        }
      } else {
        mlxVisionResidency = nil
      }
      imageFeatures = loadedFeatures
      videoModelType = (loader == .vision || deferMLXVision) ? Self.modelType(selected.directory) : nil
      acceptsVideo = videoModelType.map(LocalVideoInput.videoModelTypes.contains) == true
      appliedAdapter = candidateAdapter
      isqReport = candidateISQ
      smeltReport = candidateSmelt
      appliedAdapterBytes = adapter?.weightsBytes ?? 0
      adapterIdentity = adapter?.identity
      parsers = EngineParsers.mlx(model: selected.identity, configuration: loadedConfiguration,
        directory: selected.directory, supportsTools: selected.loadConfiguration.supportsTools(template: selected.chatTemplate),
        architecturePatch: selected.loadConfiguration.architecturePatch)
      residentLease = lease
      residentTicket = weights
      pairedTextLease = candidatePairedLease
      pairedTextTicket = candidatePairedTicket
      pairedAllowsMTP = candidatePaired != nil && profile.mtpDepth != nil
      expertStore = candidateExpertStore
      learnedResidency = candidateLearnedResidency
      let prewarmFiles = candidateExpertStore != nil
        ? (candidateLearnedResidency?.applied?.prefixFiles ?? [])
        : (candidateLearnedResidency?.candidatePlan(groups: [])?.prefixFiles ?? [])
      if !prewarmFiles.isEmpty, let cacheStore = automaticPromptCacheStore {
        Task.detached(priority: .utility) { cacheStore.prewarm(files: prewarmFiles) }
      }
      weightResidency = NativeWeightResidency(
        mode: streamingExperts ? NativeWeightResidency.streamingRoutedExperts : NativeWeightResidency.resident,
        weightsBytes: loaded.weightsBytes, reservedWeightBytes: resident.weightsBytes,
        streamableExpertBytes: selected.streamableExpertBytes)
      residentWeightsWired = weightsKind == .active
      loads += 1
      _ = await loadTicket.end()
      withExtendedLifetime(transient) {}
      // Row 2151: a wired resident pack keeps warm while it is idle.
      if residentWeightsWired { startResidencyHeartbeat() }
    } catch {
      stopResidencyHeartbeat()
      residentWeightsWired = false
      if let candidateLearnedResidency { NativeLearnedResidency.Registry.shared.end(candidateLearnedResidency) }
      candidateLearnedResidency = nil
      candidateAdapter = nil
      candidateExpertStore = nil
      candidate = nil
      Stream.gpu.synchronize()
      EngineMLXMemoryPool.shared.clearIfUnused()
      if let candidatePairedTicket { _ = await candidatePairedTicket.end() }
      candidatePaired = nil; candidatePairedTicket = nil; candidatePairedLease = nil
      _ = await loadTicket.end()
      _ = await weights.end()
      withExtendedLifetime((lease, transient, candidate, poolLease)) {}
      throw error
    }
    do {
      try await replaceDraft(draftModel, profile: profile)
      try await replaceMTP(profile.mtpDepth, assistant: assistant, adapter: mtpAdapter)
      try settlePagedSpeculation()
    } catch { await unloadOwned(); throw error }
    settleMLXTuning(stale: tuningStale, requestedDepth: requestedProfile.mtpDepth)
    await inspectSessionDraftHeadSupport()
    EngineLoadTrace.mark("mlx.adopted")
    try await warmPipelines()
    EngineLoadTrace.mark("mlx.pipelines-warmed")
  }

  /// The prefill chunk an MLX text load uses when its profile names none
  /// (specs/orvlet-engine-emerging-engines.md, "Adopted: 2048-token default prefill chunk"): 2048
  /// tokens, the largest admitted chunk and mlx-lm's default step, instead of MLX Swift's 512.
  /// Memory-priced chunk selection still lowers it when a turn does not fit. Vision loads and loads
  /// that stream routed experts from SSD keep the library default.
  /// Row 2843: the number is this chip's row in `ChipTuning` (2,048 on M5/M4/M3, 1,024 on M1/M2 and
  /// 512 on an unknown chip), so a chip class changes here rather than in a second constant.
  static var defaultTextPrefillChunk: Int { ChipTuning.current.prefillChunk }
  static func defaultPrefillChunk(loader: NativeModelLoader, streamsExperts: Bool) -> Int? {
    loader == .language && !streamsExperts ? defaultTextPrefillChunk : nil
  }

  /// The last load's pipeline warm (nil: not run, disabled, or failed). Diagnostic only.
  private(set) var lastPipelineWarmup: NativeMLXPipelineWarmup.Receipt?

  /// Compiles the loaded MLX language model's first-request GPU pipelines before the load reports
  /// ready (specs/orvlet-engine-metal-pipeline-archives-v153-row-1208.md, "Load-time pipeline warm").
  /// A warm failure never fails the load; cancellation does, like the rest of the load.
  private func warmPipelines() async throws {
    lastPipelineWarmup = nil
    // A streaming load (row 1269) skips the warm: its forward would read most routed experts from SSD.
    guard NativeMLXPipelineWarmup.enabled(), let container, selection?.loader == .language, !acceptsImages,
      expertStore == nil else { return }
    let configuration = kvCacheConfiguration
    do {
      lastPipelineWarmup = try await container.perform { context in
        try NativeMLXPipelineWarmup.run(context: context, kvCacheConfiguration: configuration)
      }
    } catch is CancellationError {
      await unloadOwned()
      throw CancellationError()
    } catch {
      lastPipelineWarmup = nil
    }
  }

  /// A GGUF draft the load names, checked against the target (row 653).
  private struct GGUFDraftPlan {
    let selection: LocalMLXModel
    let id: String
    let tokens: Int
  }

  /// Loads a GGUF draft model's weights with their own resident reservation (held by the returned
  /// model) and a transient one for the load itself. Its load progress is not reported: the target's is.
  private func loadGGUFDraft(_ plan: GGUFDraftPlan) async throws -> NativeGGUFModel {
    let advice = "Load the model with a shorter context or without a draft model."
    let lease = try core.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: plan.selection.weightsBytes, overheadBytes: 256 << 20),
      job: UUID().uuidString, advice: advice)
    let transient = try core.reserveModelMemory(
      NativeMemoryEstimate(scratchBytes: plan.selection.weightsBytes, overheadBytes: 256 << 20),
      job: UUID().uuidString, advice: advice)
    let model = try await EngineLoadFractionSink.$current.withValue(nil) {
      try await NativeGGUFModel.load(plan.selection, lease: lease)
    }
    try Task.checkCancellation()
    try plan.selection.validate()
    withExtendedLifetime(transient) {}
    return model
  }

  /// Keeps, replaces or detaches the resident GGUF target's draft (row 653). The caller unloads
  /// everything when this throws, so status never names a draft that is not serving.
  private func replaceGGUFDraft(on target: NativeGGUFModel, plan: GGUFDraftPlan?) async throws {
    if let plan, target.draft != nil, ggufDraftSelection?.identity == plan.selection.identity { return }
    if plan == nil, target.draft == nil { return }
    try target.attachDraft(nil)
    ggufDraftSelection = nil
    releaseGGUFKept()
    guard let plan else { return }
    try target.attachDraft(try await loadGGUFDraft(plan))
  }

  /// An MLX load reports a tuned depth it did not use because the binding is stale.
  private func settleMLXTuning(stale: String?, requestedDepth: Int?) {
    ggufSpeculation = nil
    ggufDraftSelection = nil
    mtpUnavailable = nil
    mtpTuningStale = stale
    mtpRequestedDepth = stale != nil ? requestedDepth : nil
  }

  /// Replaces the active GGUF LoRA stack on a resident GGUF model while the host owns the turn.
  /// On load failure, `lab_gguf_set_lora_adapters` leaves prior adapters and caches untouched.
  private func replaceGGUFAdapterOwned(_ next: EngineAdapterStack?, on model: NativeGGUFModel) throws {
    let specs = (next?.members ?? []).map { ($0.adapter.weightsURL.path, $0.weight) }
    try model.setLoraAdapters(specs)
    // CLabGGUF wiped the kept context and warm KV slots whenever the active tuple changed; drop
    // Swift's kept-context reservation so Swift and C++ agree.
    ggufKept = nil
    appliedAdapter = nil
    appliedAdapterBytes = next?.weightsBytes ?? 0
    adapterIdentity = next?.identity
  }

  /// Replaces adapter layers while the host owns the exclusive model turn.
  private func replaceAdapterOwned(_ next: EngineAdapterStack?) async throws {
    guard let container, let selection else {
      throw failure("provider_failure", "The model is not loaded.")
    }
    guard selection.loader == .language else {
      throw failure("unavailable_capability", "Adapters apply to MLX text models.")
    }
    // Defence in depth: the host checks the same bound before choosing the in-place path.
    guard EngineAdapterStack.inPlaceTransitionFits(currentBytes: appliedAdapterBytes, next: next) else {
      // Not resource_pressure: that code makes the host evict other models and retry.
      throw failure("unavailable_capability",
        "The adapter change exceeds the in-place memory bound; reload the model with the new adapters.")
    }
    let current = NativeUncheckedBox(value: appliedAdapter)
    do {
      let replacement = try await container.perform { context in
        NativeUncheckedBox(value: try EngineAdapterStack.replacing(current: current.value, with: next, on: context.model))
      }
      appliedAdapter = replacement.value
      appliedAdapterBytes = next?.weightsBytes ?? 0
      adapterIdentity = next?.identity
    } catch let error as EngineAdapterReplacementError {
      if error.requiresModelRetirement { await unloadOwned() }
      throw error
    }
  }

  /// The context a load gives the model: the one asked for, or the longest that fits the memory
  /// free now, up to the trained window. Refused when an explicit context does not fit, or when
  /// not even a short one would.
  private func settleContext(
    _ model: LocalMLXModel, precision: KVCachePrecision, asymmetric: AsymmetricKVPrecision? = nil,
    requested: NativeContextChoice,
    releasingBytes: UInt64 = 0, parallel: Int = 1, float32CPULayers: Bool = false,
    preferredChunk: Int? = nil, acknowledgedBeyondRecommended: Bool = false
  ) async throws -> NativeContextFit {
    let trained = model.cacheGeometry?.trainedContextTokens ?? model.contextTokens
    // A model that declares an extended ceiling may go past its recommended window only after the user confirms it
    // (specs/orvlet-engine-flint-context-row-2200.md); any other model keeps the clamp to its trained window.
    var ceilingTokens: Int?
    if case .tokens(let wanted) = requested, wanted > trained, let extended = model.cacheGeometry?.extendedContextTokens {
      guard wanted <= extended else {
        throw failure("invalid_input", "This model's context can be set to at most \(extended) tokens; \(wanted) was requested.")
      }
      guard acknowledgedBeyondRecommended else {
        throw failure("confirmation_required",
          "\(wanted) tokens is beyond this model's recommended \(trained)-token (\(trained / 1024)K) context; answers can get worse the longer the context runs past it. Confirm to use up to \(extended) tokens.")
      }
      ceilingTokens = extended
    }
    var singleStreamCost: KVCacheCost
    if let asymmetric, !asymmetric.isFullPrecision, let geometry = model.cacheGeometry {
      singleStreamCost = geometry.cost(asymmetric)
    } else {
      singleStreamCost = model.cacheGeometry?.cost(precision) ?? KVCacheCost(bytesPerToken: model.kvBytesPerToken)
    }
    if float32CPULayers {
      // A CPU-placed layer keeps a float32 cache (row 1194); charge every layer at float32.
      singleStreamCost.bytesPerToken = try LocalMLXModel.checkedProduct([singleStreamCost.bytesPerToken, 2])
      singleStreamCost.windowBytesPerToken = try LocalMLXModel.checkedProduct([singleStreamCost.windowBytesPerToken, 2])
    }
    var cost = singleStreamCost
    let rows = UInt64(min(max(parallel, 1), 8))
    // Each live slot holds its own cache; batched decode rows attend over it in place.
    cost.bytesPerToken = try LocalMLXModel.checkedProduct([cost.bytesPerToken, rows])
    cost.windowBytesPerToken = try LocalMLXModel.checkedProduct([cost.windowBytesPerToken, rows])
    cost.fixedBytes = try LocalMLXModel.checkedProduct([cost.fixedBytes, rows])
    let status = core.memoryStatus()
    let resident = model.weightsBytes + (512 << 20)
    let ceiling = core.wiredBudgetBytes
    let free = status.map { $0.availableBytes.addingReportingOverflow(releasingBytes) }
      .map { $0.overflow ? UInt64.max : $0.partialValue } ?? (ceiling > resident ? ceiling - resident : 0)
    // Row 2607: a requested context that does not fit at the load's prefill step is tried again at
    // smaller steps, which need less prefill working memory, before the context itself is lowered
    // (Automatic) or refused (explicit). The first step that fits is the one the load runs with.
    let phasePricingSnapshot = self.phasePricing
    let chunks = NativeMLXPhasePricing.loadChunkCandidates(preferredChunk: preferredChunk)
    let fit = try NativeContextFit.chooseFitting(
      requested: requested, trainedTokens: trained, cache: cost, chunks: chunks,
      workingBytes: { chunk in
        let perRow = try phasePricingSnapshot?.workingBytes(chunk: chunk) ?? NativeTurnAdmissionPlan.workingBytes
        return try LocalMLXModel.checkedProduct([perRow, rows])
      },
      availableBytes: free, ceilingTokens: ceilingTokens, parallel: Int(rows),
      perStreamCache: singleStreamCost,
      perStreamWorkingBytes: { chunk in
        try phasePricingSnapshot?.workingBytes(chunk: chunk) ?? NativeTurnAdmissionPlan.workingBytes
      })
    if phasePricing != nil, fit.prefillStepTokens != chunks.first {
      try? FileHandle.standardError.write(contentsOf: Data(
        "orvlet-engine: context \(fit.contextTokens) fits at prefill step \(fit.prefillStepTokens ?? 0) instead of \(chunks.first ?? 0)\n".utf8))
    }
    return fit
  }

  /// A turn's admission for the loaded MLX model, sized to what the turn holds.
  private func turnAdmission(
    _ selection: LocalMLXModel, maximumTokens: Int, clampsResponse: Bool = false,
    phaseEligible: Bool = false, protectedPartition: PromptCachePartition = .default
  ) throws -> NativeMLXTurnAdmission {
    guard let tokenizer else { throw failure("unavailable_capability", "Load a model first.") }
    var plan = selection.turnPlan(maximumTokens: maximumTokens, precision: kvPrecision, asymmetric: asymmetricPrecision)
    plan.clampsResponse = clampsResponse
    let smaller = selection.loader == .language ? selection.cacheGeometry?.smallerPrecision(than: kvPrecision) : nil
    let pricing = phaseEligible && appliedAdapter == nil && draft == nil && mtp == nil
      && kvPrecision == .float16 && asymmetricPrecision == nil && kvCacheConfiguration == nil ? phasePricing : nil
    let hotCache = reuse
    let reclaimIdle: (@Sendable () -> (cleared: Int, tokens: Int))?
    if pricing == nil {
      reclaimIdle = nil
    } else {
      reclaimIdle = { hotCache.reclaimIdle(excluding: protectedPartition) }
    }
    return NativeMLXTurnAdmission(
      core: core, policy: policy, plan: plan, tokenizer: tokenizer, smallerPrecision: smaller,
      phasePricing: pricing, preferredChunk: prefillChunk,
      retainedChunk: pricing == nil ? nil : reuse.retainedChunk(protectedPartition),
      reclaimIdle: reclaimIdle)
  }

  /// One exclusive, ephemeral batch; retained chat caches are untouched.
  func scoreSystemOne(_ request: SystemOneRequest, expectedModelID: String,
    serialReference: Bool = false) async throws -> SystemOneBatchResult {
    try Task.checkCancellation()
    guard !engaged else { throw failure("busy_service", "The Orvlet Engine is busy.") }
    guard let selection, selection.identity == expectedModelID else {
      throw failure("provider_changed", "The loaded model changed before scoring started.")
    }
    beginBusy()
    defer { finishOperation() }
    try selection.validate()
    guard ggufModel != nil || selection.loader == .language else {
      throw SystemOneBatchPrompt.unsupported("Batched System One requires a text language model; vision and audio model wrappers are not qualified.")
    }
    // Byte bound plus tokenizer sentinels is conservative; context bounds every row separately.
    let bound = min(selection.contextTokens, (SystemOneBatchPrompt.prompts(request).map { $0.utf8.count }.max() ?? 0) + 32)
    var estimate = try selection.generationEstimate(tokens: max(1, bound))
    let storageBound = ((bound + 255) / 256) * 256
    estimate.cacheBytes = try LocalMLXModel.checkedProduct([selection.kvBytesPerToken, UInt64(storageBound), UInt64(request.questions.count + 1)])
    if ggufModel == nil {
      estimate.cacheBytes = try LocalMLXModel.checkedProduct([estimate.cacheBytes, 2])
      estimate.weightsBytes = try LocalMLXModel.checkedProduct([selection.weightsBytes, 2])
    }
    // Batched suffix logits and activations scale with rows; prefix calls are bounded to 128.
    estimate.scratchBytes = max(estimate.scratchBytes, UInt64(request.questions.count) * 64 * 1024 * 1024)
    let lease = try core.reserveModelMemory(estimate, job: UUID().uuidString)
    let ticket = policy.ticket(size: Int(try estimate.total()), kind: .active)
    _ = await ticket.start()
    do {
      try Task.checkCancellation()
      let result: SystemOneBatchResult
      if let ggufModel {
        result = try await ggufModel.scoreSystemOne(request, contextLimit: selection.contextTokens, serialReference: serialReference)
      } else if let container {
        result = try await container.perform { context in
          try MLXSystemOneBatch.score(context: context, request: request,
            contextLimit: selection.contextTokens, serialReference: serialReference)
        }
      } else { throw failure("unavailable_capability", "Load a model first.") }
      try Task.checkCancellation()
      try selection.validate()
      responses += 1
      _ = await ticket.end()
      withExtendedLifetime(lease) {}
      return result
    } catch {
      _ = await ticket.end()
      withExtendedLifetime(lease) {}
      throw error
    }
  }

  /// Teacher-forced perplexity of the fixed quantization sample on the loaded model, as one
  /// exclusive operation with its own memory admission (specs/quantization-matrix-v153-row-1097.md).
  func scoreQuantizationSample(expectedModelID: String) async throws -> QuantizationSampleScore {
    try Task.checkCancellation()
    guard !engaged else { throw failure("busy_service", "The Orvlet Engine is busy.") }
    guard let selection, selection.identity == expectedModelID else {
      throw failure("provider_changed", "The loaded model changed before scoring started.")
    }
    beginBusy()
    defer { finishOperation() }
    try selection.validate()
    guard ggufModel != nil || selection.loader == .language else {
      throw failure("unavailable_capability", "Quantization perplexity requires a text language model; vision and audio model wrappers are not qualified.")
    }
    let bound = min(selection.contextTokens, QuantizationEvaluationSampleV153Row1097.maximumScoredTokens)
    var estimate = try selection.generationEstimate(tokens: max(1, bound))
    // Every scored position keeps its full-vocabulary logits for one forward chunk.
    estimate.scratchBytes = max(estimate.scratchBytes, 256 * 1024 * 1024)
    let lease = try core.reserveModelMemory(estimate, job: UUID().uuidString)
    let ticket = policy.ticket(size: Int(try estimate.total()), kind: .active)
    _ = await ticket.start()
    do {
      try Task.checkCancellation()
      let result: QuantizationSampleScore
      if let ggufModel {
        result = try await ggufModel.scoreQuantizationSample(contextLimit: selection.contextTokens)
      } else if let container {
        result = try await container.perform { context in
          try QuantizationMLXScorerV153Row1097.score(context: context, contextLimit: selection.contextTokens)
        }
      } else { throw failure("unavailable_capability", "Load a model first.") }
      try Task.checkCancellation()
      try selection.validate()
      responses += 1
      _ = await ticket.end()
      withExtendedLifetime(lease) {}
      return result
    } catch {
      _ = await ticket.end()
      withExtendedLifetime(lease) {}
      throw error
    }
  }

  /// Row 2023: log-probabilities of a raw prompt's tokens, one exclusive operation with its own admission.
  func scorePromptLogprobs(prompt: String, top: Int, expectedModelID: String) async throws -> [LocalTokenLogprob?] {
    try Task.checkCancellation()
    guard !engaged else { throw failure("busy_service", "The Orvlet Engine is busy.") }
    guard let selection, selection.identity == expectedModelID else {
      throw failure("provider_changed", "The loaded model changed before scoring started.")
    }
    guard ggufModel == nil, selection.loader == .language, let container else {
      throw failure("unavailable_capability", "prompt_logprobs needs a text MLX model; GGUF and vision wrappers do not support it.")
    }
    beginBusy()
    defer { finishOperation() }
    try selection.validate()
    var estimate = try selection.generationEstimate(tokens: min(selection.contextTokens, LocalReplyReceipt.maximumPromptTokens))
    estimate.scratchBytes = max(estimate.scratchBytes, 256 * 1024 * 1024)
    let lease = try core.reserveModelMemory(estimate, job: UUID().uuidString)
    let ticket = policy.ticket(size: Int(try estimate.total()), kind: .active)
    _ = await ticket.start()
    defer { withExtendedLifetime(lease) {} }
    do {
      let limit = selection.contextTokens
      let scored = try await container.perform { try MLXPromptLogprobs.score(context: $0, prompt: prompt, top: top, contextLimit: limit) }
      _ = await ticket.end()
      return scored
    } catch {
      _ = await ticket.end()
      throw error
    }
  }

  /// The Host holds its exclusive turn while this sweep owns the existing container and MTP head.
  /// Every generation has its ordinary governor/wired admission; no retained cache is touched.
  func tuneMTPDepth(model: String, settings: EngineMTPDepthAutotuner.Settings) async throws
    -> EngineMTPDepthAutotuner.Receipt {
    try Task.checkCancellation()
    if ggufModel != nil { return try await tuneGGUFMTPDepth(model: model, settings: settings) }
    guard !engaged, let selection, let container, let mtp,
      selection.identity == mtp.selectionIdentity, ggufModel == nil, mlxBatchSlots == 1,
      draft == nil, appliedAdapter == nil, kvPrecision == .float16, asymmetricPrecision == nil, kvCacheConfiguration == nil else {
      throw failure("unavailable_capability", "Load a supported local MLX target with its native MTP head before tuning.")
    }
    let settings = try settings.validated()
    try selection.validate()
    beginBusy()
    defer { finishOperation() }
    let nonce = UUID().uuidString
    var receipt = try await EngineMTPDepthAutotuner.run(model: model, supportedDepths: mtp.supportedDepths,
      settings: settings, machine: Self.tuningMachine, version: OrvletEngineMain.version) { depth, trial, settings in
      if trial == 0 {
        _ = try await self.measureMTPDepth(selection: selection, container: container, mtp: mtp,
          depth: depth, settings: settings, prompt: EngineBenchmark.prompt(tokens: settings.promptTokens,
            nonce: "MTP warm-up " + nonce + "/" + String(depth ?? 0)))
      }
      return try await self.measureMTPDepth(selection: selection, container: container, mtp: mtp,
        depth: depth, settings: settings, prompt: EngineBenchmark.prompt(tokens: settings.promptTokens,
          nonce: "MTP trial " + nonce + "/" + String(trial)))
    }
    receipt.device = NativeMTPTuningBinding.currentDevice
    receipt.modelIdentity = selection.identity
    receipt.format = "mlx"
    return receipt
  }

  private static var tuningMachine: EngineMTPDepthAutotuner.Receipt.Machine {
    .init(chip: EngineBenchmark.chip(), memoryBytes: ProcessInfo.processInfo.physicalMemory,
      osVersion: ProcessInfo.processInfo.operatingSystemVersionString)
  }

  /// SHA-256 of a generated text, compared in memory by the tuner and never stored.
  private static func digest(_ text: String) -> String {
    SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  /// The GGUF sweep (row 505): baseline ordinary decoding and each MTP depth through the same
  /// one-at-a-time bridge call, a fresh context for every generation, the same prompt per trial.
  private func tuneGGUFMTPDepth(model: String, settings: EngineMTPDepthAutotuner.Settings) async throws
    -> EngineMTPDepthAutotuner.Receipt {
    guard !engaged, let selection, let ggufModel, !ggufModel.isBatched, case .mtp? = ggufSpeculation,
      ggufModel.loadedMTPLayers > 0 else {
      throw failure("unavailable_capability",
        "Load a GGUF with its own MTP layers (an MTP depth in its load options or preset) before tuning.")
    }
    let settings = try settings.validated()
    try selection.validate()
    beginBusy()
    defer { finishOperation() }
    // Measurements must not touch a kept prompt cache: each one evaluates its prompt from scratch.
    releaseGGUFKept()
    let nonce = UUID().uuidString
    var receipt = try await EngineMTPDepthAutotuner.run(model: model,
      supportedDepths: NativeGGUFSelfSpeculation.tunedMTPDepths(includeInexact: settings.includeInexactDepths == true),
      settings: settings, machine: Self.tuningMachine,
      version: OrvletEngineMain.version) { depth, trial, settings in
      if trial == 0 {
        _ = try await self.measureGGUFMTPDepth(selection: selection, model: ggufModel, depth: depth, settings: settings,
          prompt: EngineBenchmark.prompt(tokens: settings.promptTokens, nonce: "MTP warm-up " + nonce + "/" + String(depth ?? 0)))
      }
      return try await self.measureGGUFMTPDepth(selection: selection, model: ggufModel, depth: depth, settings: settings,
        prompt: EngineBenchmark.prompt(tokens: settings.promptTokens, nonce: "MTP trial " + nonce + "/" + String(trial)))
    }
    receipt.device = NativeMTPTuningBinding.currentDevice
    receipt.modelIdentity = selection.identity
    receipt.format = "gguf"
    return receipt
  }

  private func measureGGUFMTPDepth(selection: LocalMLXModel, model: NativeGGUFModel, depth: Int?,
    settings: EngineMTPDepthAutotuner.Settings, prompt: String) async throws -> EngineMTPDepthAutotuner.Sample {
    try Task.checkCancellation()
    try selection.validate()
    guard self.selection?.identity == selection.identity, ggufModel === model else {
      throw failure("provider_changed", "The tuned model changed before its measurement.")
    }
    let request: LocalInferenceRequest = {
      var value = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [],
        toolChoice: .none, parallelTools: false, maxTokens: settings.maxTokens, temperature: 0)
      value.requiresFullContext = true
      value.allowsModelLoad = false
      return value
    }()
    let lease = try core.reserveModelMemory(ggufTurnEstimate(selection), job: UUID().uuidString)
    let observed = LockedBox<NativeGGUFSelfSpeculation.Usage?>(nil)
    let chunk = prefillChunk
    let measurement = try await NativeMTPGeneration.measure { onSnapshot in
      try await NativeAPIGeneration.generate(model: model, request: request, contextLimit: selection.contextTokens,
        prefillChunk: chunk, contextShift: false, keepCache: false,
        speculation: depth.map { .mtp(depth: $0) }, onSpeculation: { observed.value = $0 }, onSnapshot: onSnapshot)
    }
    withExtendedLifetime(lease) {}
    try Task.checkCancellation()
    try selection.validate()
    var verification: NativeSpeculativeVerification?
    if depth != nil {
      guard let usage = observed.value, usage.method == "draft-mtp", usage.rounds > 0, usage.proposed > 0,
        usage.targetCalls > 0, let summary = usage.verification else {
        throw failure("unavailable_capability", "The GGUF MTP sample did not complete a real verification round.")
      }
      verification = summary
    }
    var sample = EngineMTPDepthAutotuner.Sample(outputTokens: measurement.completion.outputTokens,
      generationTokensPerSecond: measurement.measurement.tokensPerSecond,
      durationMs: measurement.measurement.durationMilliseconds,
      promptTokens: measurement.completion.promptTokens, verification: verification)
    sample.outputDigest = Self.digest(measurement.completion.text)
    return try sample.validated()
  }

  /// Measures CPU/Metal layer maps for the loaded GGUF (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md,
  /// "Recommend a layer map"). The Host holds its exclusive turn. Each candidate is loaded through the
  /// ordinary GGUF load with a request-local map (the user's preset and any sidecar are not touched),
  /// warmed up and measured `runs` times on the same prompts; the original profile is reloaded on
  /// every exit path, including cancellation and failure.
  func tuneGGUFTopology(model: String, profile: NativeLoadProfile, settings rawSettings: EngineGGUFTopologyTuner.Settings)
    async throws -> EngineGGUFTopologyTuner.Receipt {
    try Task.checkCancellation()
    // No reference to the loaded model outlives this check: each candidate load unloads it first, and
    // a kept reference would hold its weights and memory lease through the whole sweep.
    guard !engaged, let selection, ggufModel.map({ !$0.isBatched && $0.draft == nil }) == true, ggufSpeculation == nil,
      profile.gpuLayers == nil, profile.draftModel == nil, profile.mtpDepth == nil,
      profile.selfSpeculation == nil, (profile.parallel ?? 1) <= 1 else {
      throw failure("unavailable_capability",
        "Load a GGUF model on its own (no draft model, MTP, self-speculation, parallel requests or GPU layers) before recommending a layer map.")
    }
    let settings = try rawSettings.validated()
    let layerCount = try GGUFDeviceTopologyV153Row1275.layerCount(for: selection)
    let budget = settings.metalBudgetBytes ?? core.memoryStatus()?.budgetBytes ?? UInt64.max
    let nonce = UUID().uuidString
    var candidates: [EngineGGUFTopologyTuner.Candidate] = []
    var readings: [EngineMTPDepthAutotuner.Conditions] = []
    do {
      for map in EngineGGUFTopologyTuner.candidateMaps(layerCount: layerCount) {
        try Task.checkCancellation()
        var candidate = EngineGGUFTopologyTuner.Candidate(cpuLayerRanges: map)
        var placed = profile
        placed.cpuLayerRanges = map
        placed.topologyTuning = nil
        do {
          try await load(selection, profile: placed)
        } catch let error as CoreFailure where error.code == "resource_pressure" {
          candidate.refused = error.message
          candidates.append(candidate)
          continue
        }
        guard self.selection?.identity == selection.identity, let model = ggufModel else {
          throw failure("provider_changed", "The tuned model changed during the layer map sweep.")
        }
        let placement = model.placement
        candidate.cpuLayers = placement.cpuLayers
        candidate.hostWeightBytes = placement.hostBytes
        candidate.metalWeightBytes = placement.metalBytes
        candidate.fits = placement.metalBytes <= budget
        candidate.samples = try await measureTopologyCandidate(selection: selection, model: model,
          settings: settings, nonce: nonce, readings: &readings)
        candidates.append(candidate)
      }
    } catch {
      try? await load(selection, profile: profile)
      throw error
    }
    try await load(selection, profile: profile)
    let (summarized, recommended) = EngineGGUFTopologyTuner.summarize(candidates)
    var receipt = EngineGGUFTopologyTuner.Receipt(version: OrvletEngineMain.version,
      createdAt: ISO8601DateFormatter().string(from: Date()), machine: Self.tuningMachine, model: model,
      settings: settings, layerCount: layerCount, metalBudgetBytes: budget, candidates: summarized, recommended: recommended)
    receipt.device = NativeMTPTuningBinding.currentDevice
    receipt.modelIdentity = selection.identity
    if !readings.isEmpty { receipt.conditions = EngineMTPDepthAutotuner.ConditionSummary(readings) }
    return receipt
  }

  /// One warm-up and `runs` measured generations on the loaded candidate; prompt `trial` is the same
  /// for every candidate, so outputs compare across placements.
  private func measureTopologyCandidate(selection: LocalMLXModel, model: NativeGGUFModel,
    settings: EngineGGUFTopologyTuner.Settings, nonce: String,
    readings: inout [EngineMTPDepthAutotuner.Conditions]) async throws -> [EngineGGUFTopologyTuner.Sample] {
    beginBusy()
    defer { finishOperation() }
    releaseGGUFKept()
    let measurement = settings.measurement
    _ = try await measureGGUFMTPDepth(selection: selection, model: model, depth: nil, settings: measurement,
      prompt: EngineBenchmark.prompt(tokens: settings.promptTokens, nonce: "Topology warm-up " + nonce))
    var samples: [EngineGGUFTopologyTuner.Sample] = []
    for trial in 0..<settings.runs {
      try Task.checkCancellation()
      let start = EngineMTPDepthAutotuner.Conditions.current()
      var sample = try await measureGGUFMTPDepth(selection: selection, model: model, depth: nil, settings: measurement,
        prompt: EngineBenchmark.prompt(tokens: settings.promptTokens, nonce: "Topology trial " + nonce + "/" + String(trial)))
      let end = EngineMTPDepthAutotuner.Conditions.current()
      sample.conditions = EngineMTPDepthAutotuner.SampleConditions(start: start, end: end)
      readings += [start, end]
      samples.append(sample)
    }
    return samples
  }

  private func measureMTPDepth(selection: LocalMLXModel, container: ModelContainer, mtp: NativeMTPModel,
    depth: Int?, settings: EngineMTPDepthAutotuner.Settings, prompt: String) async throws
    -> EngineMTPDepthAutotuner.Sample {
    try Task.checkCancellation()
    try selection.validate()
    guard self.selection?.identity == selection.identity else {
      throw failure("provider_changed", "The tuned model changed before its measurement.")
    }
    let request: LocalInferenceRequest = {
      var value = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [],
        toolChoice: .none, parallelTools: false, maxTokens: settings.maxTokens, temperature: 0)
      value.requiresFullContext = true
      value.allowsModelLoad = false
      return value
    }()
    let admission = try turnAdmission(selection, maximumTokens: settings.maxTokens, clampsResponse: false,
      phaseEligible: false)
    try await admission.begin()
    do {
      try await admission.admit(NativeTurnText(request), imageTokens: 0)
      let measurement = try await EnginePrefillChunk.$current.withValue(prefillChunk) {
        try await NativeMTPGeneration.measure { onSnapshot in
          if let depth {
            return try await NativeMTPGeneration.generate(main: container, targetIdentity: selection.identity,
              mtp: mtp, request: request, contextLimit: selection.contextTokens, depth: depth,
              adaptsDepth: false, onSnapshot: onSnapshot)
          }
          return try await container.perform { context in
            try await NativeAPIGeneration.generate(context: context, request: request,
              contextLimit: selection.contextTokens, reuse: nil, reuseKey: "mtp-tune-cold",
              promptLookup: false, onSnapshot: onSnapshot)
          }
        }
      }
      try Task.checkCancellation()
      try selection.validate()
      guard measurement.completion.cachedPromptTokens == 0 else {
        throw failure("provider_failure", "An MTP depth sample unexpectedly reused a prompt cache.")
      }
      let verification = depth == nil ? nil : mtp.latestVerification
      if depth != nil {
        guard let verification, verification.draftTokenCount > 0,
          verification.roundCount > 0, verification.targetModelCallCount > 0 else {
          throw failure("unavailable_capability", "The MTP sample did not complete a real draft verification round.")
        }
      }
      var sample = EngineMTPDepthAutotuner.Sample(outputTokens: measurement.completion.outputTokens,
        generationTokensPerSecond: measurement.measurement.tokensPerSecond,
        durationMs: measurement.measurement.durationMilliseconds,
        promptTokens: measurement.completion.promptTokens, verification: verification)
      sample.outputDigest = Self.digest(measurement.completion.text)
      _ = try sample.validated()
      await admission.end()
      return sample
    } catch {
      await admission.end()
      throw error
    }
  }

  /// One API turn (OpenAI Chat Completions or Anthropic Messages). Tool calls are proposals the
  /// client executes; the engine never runs a tool.
  func respondToAPI(_ request: LocalInferenceRequest, expectedModelID: String,
    onPromptProgress: (@Sendable (LocalPromptProgress) -> Void)? = nil,
    onLogprobs: (@Sendable ([LocalTokenLogprob]) async -> Void)? = nil,
    onReasoning: (@Sendable (String) async -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    let observationRevision = kvObservation.begin()
    try Task.checkCancellation()
    // The Host gate admits compatible shared turns; exclusive work still owns the engine.
    let mlxBatched = mlxBatchSlots > 1 && mlxBatchDriver != nil
    let ggufIsBatched = ggufModel?.isBatched == true
    let requestHasMedia = EngineImageInput.hasImages(request)
      || EngineImageInput.hasAudio(request)
      || EngineImageInput.hasVideo(request)
    let ggufPolicy = ggufModel != nil
      ? GGUFTurnExecutionPolicy.resolve(
        isBatched: ggufIsBatched,
        hasMedia: requestHasMedia,
        promptReuseEnabled: promptReuseEnabled,
        qualifying: request.qualificationTokenIDsRequested)
      : nil
    let batched = (ggufPolicy?.runsOnBatcher == true) || mlxBatched
    guard !busy, batched || sharedTurns == 0 else { throw failure("busy_service", "The Orvlet Engine is busy.") }
    guard let selection, selection.identity == expectedModelID else {
      throw failure("provider_changed", "The loaded model changed before generation started.")
    }
    guard request.messages.count <= LocalAPIRequest.maximumTurns, request.tools.count <= LocalAPIRequest.maximumTools,
      (request.maxTokens ?? 1) >= 1, (request.temperature ?? 0.7).isFinite,
      (0...2).contains(request.temperature ?? 0.7) else { throw failure("invalid_input", "Invalid generation limits.") }
    if let ids = request.qualificationInputTokenIDs {
      try NativeQualificationInput.validateRuntime(ids, maxTokens: request.maxTokens ?? 1,
        contextTokens: selection.contextTokens, vocabularySize: ggufModel?.vocabularySize ?? selection.vocabularySize,
        serial: !ggufIsBatched && !mlxBatched && (ggufModel != nil ? ggufSpeculation == nil
          : NativeQualificationInput.acceptsMLXLoader(selection.loader) && container != nil && draft == nil && mtp == nil),
        capture: request.qualificationTokenIDsRequested)
    }
    let draftConditioned = request.constrainedMode == .draftConditioned
    if draftConditioned {
      try NativeDraftConditionedDecoding.validate(request)
      guard ggufModel == nil, container != nil, !mlxBatched, !selection.loadConfiguration.harmony else {
        throw failure("unavailable_capability", "Draft-conditioned JSON requires a serial MLX text model.")
      }
    }
    guard !request.needsToolProtocol || supportsTools else {
      throw NativeChatInput.toolsUnsupported()
    }
    try EngineVisionLoader.checkImages(request, acceptsImages: acceptsImages, gguf: ggufModel != nil, acceptsVideo: acceptsVideo)
    if batched { sharedTurns += 1 } else { beginBusy() }
    defer { if batched { finishBatchedTurn() } else { finishOperation() } }
    // The phase receipt describes only this turn: cleared before anything can fail, so a refused
    // begin(), a GGUF turn or a fixed-path turn never leaves the previous request's receipt.
    lastPhaseAdmission = nil
    // A guided_regex pattern compiles on its own queue, time- and step-bounded, before any model work;
    // the engine is already marked busy, so nothing else runs on it during the await.
    if case .regex(let pattern)? = request.responseFormat { _ = try await RegexGrammar.prepare(pattern) }
    try selection.validate()
    // llama.cpp allocates the whole context for every standalone GGUF turn (solo loads and
    // multimodal turns bypassing a batched load), so that is what it reserves.
    // MLX grows its cache with the tokens, so it reserves what this request holds, and owns a
    // wired ticket.
    // A kept GGUF context of this request's partition already holds its memory (it is taken for the
    // turn); any other kept context is released first.
    // A token identity qualification turn prefills a fresh context and keeps none.
    let rolling = ggufPolicy?.rolling == true
    var lease: NativeMemoryLease?
    if ggufPolicy?.needsTurnLease == true {
      lease = try reserveGGUFTurnLease(rolling: rolling, selection: selection)
    }
    // A paged speculative request reserves its own page and verifier memory before it takes any kept
    // prompt cache or reserves its turn; a refusal touches nothing it does not own
    // (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md).
    let pagedServes = !draftConditioned && pagedSpeculation != nil && container != nil && draft != nil
      && !selection.loadConfiguration.harmony && !EngineImageInput.hasImages(request)
      && (NativeSpeculativeGeneration.accepts(request) || NativeSpeculativeGeneration.acceptsPlainText(request))
    var pagedReservation: NativePagedSpeculationReservation?
    if pagedServes, let pagedSpeculation {
      do {
        pagedReservation = try NativePagedSpeculationReservation.reserve(pagedSpeculation, governor: core)
      } catch {
        pagedReceipt = NativePagedSpeculationReceipt(outcome: .refused,
          reservationBytes: pagedSpeculation.requestReservationBytes, reservationReleased: true)
        throw error
      }
    }
    defer { pagedReservation?.release() }
    let outputAllowance = request.maxTokens ?? selection.contextTokens
    let draftAllowance = draftConditioned ? request.draftMaxTokens + NativeDraftConditionedDecoding.cue.utf8.count : 0
    let maximumTurnTokens = min(outputAllowance, selection.contextTokens)
      + min(draftAllowance, max(0, selection.contextTokens - outputAllowance))
    let admission: NativeMLXTurnAdmission? = try ggufModel == nil
      ? turnAdmission(selection, maximumTokens: draftConditioned ? maximumTurnTokens : outputAllowance, clampsResponse: true,
        phaseEligible: request.controls.isEmpty && !EngineImageInput.hasImages(request)
          && !EngineImageInput.hasAudio(request) && request.qualificationInputTokenIDs == nil,
        protectedPartition: request.cachePartition)
      : nil
    var parallelCandidatesAdmitted = false
    // Read by the cancellation path below as well.
    var usedSpeculativeDraft = false
    // Row 2143: the DFlash 2 route keeps its prompt in the main reuse store and persists it alone.
    var usedDFlashRoute = false
    do {
      try await planVideos(request)
      try await planAudios(request)
      if let imageFeatures, EngineImageInput.hasImages(request) {
        imageFeatures.relieve(memoryPressure: core.systemConditions.memoryPressure)
      }
      if let admission {
        try await admission.begin()
        do {
          let turnText = NativeTurnText(draftConditioned ? NativeDraftConditionedDecoding.draftRequest(request) : request)
          try await admission.admit(turnText, imageTokens: EngineImageInput.admissionTokens(request),
            literalTokenCount: request.qualificationInputTokenIDs?.count)
          lastPhaseAdmission = await admission.phaseAdmissionReceipt
        } catch {
          lastPhaseAdmission = await admission.phaseAdmissionReceipt
          throw error
        }
      }
      // A Harmony model's output is parsed by channel on the main path only
      // (specs/orvlet-engine-harmony-and-tokenizer-repairs.md); draft and MTP paths are not used for it.
      let harmonyModel = selection.loadConfiguration.harmony
      // A log-probability record can only be attached to a non-streamed completion here; the
      // stream carries whole text chunks. Requests without log-probabilities are unaffected.
      let mtpLogprobsEligible = request.logprobs == nil || onLogprobs == nil
      let mtpAllowedByRequest = request.speculationRequest != .off
      let mtpShapeEligible = !harmonyModel && mtpAllowedByRequest && (mtp.map {
        !request.returnProgress && NativeMTPGeneration.accepts(request, mtp: $0,
          allowLogprobs: mtpLogprobsEligible, ignoreSpeedGate: true)
      } ?? false)
      // Row 2766: per-request contextual bandit picks one exact strategy; nil keeps the static chain.
      let routed = draftConditioned ? nil : await routeStrategy(request: request, selection: selection, harmony: harmonyModel,
        mtpEligible: mtpShapeEligible, batched: batched, mlxBatched: mlxBatched,
        hasGGUF: ggufModel != nil, hasContainer: container != nil)
      let routedStrategy = routed?.strategy
      let mtpEligible = routedStrategy != nil ? mtpShapeEligible : (!harmonyModel && mtpAllowedByRequest && (mtp.map {
        !request.returnProgress && NativeMTPGeneration.accepts(request, mtp: $0,
          allowLogprobs: mtpLogprobsEligible, ignoreSpeedGate: false)
      } ?? false))
      let env = ProcessInfo.processInfo.environment
      let dflashSpeedGateBypass = env["ORVLET_DFLASH_FORCE_ENABLE"] == "1" && env["ORVLET_DRAFT_SPEED_GATE"] != "1"
      let routeStart = ContinuousClock.now
      func routeAllows(_ names: String...) -> Bool { routedStrategy.map { names.contains($0) } ?? true }
      let usesBatchDriver = NativeStrategyRouting.usesBatchDriver(strategy: routedStrategy, mlxBatched: mlxBatched)
      let nativeMTPWillServe = mtpEligible && routeAllows(
        NativeStrategyRouting.mtp, NativeStrategyRouting.mtpDepthOne,
        NativeStrategyRouting.treeWide, NativeStrategyRouting.treeNarrow,
        NativeStrategyRouting.batchedMTP)
      let wantsDraftParallelCandidates = routedStrategy == nil || routedStrategy == NativeStrategyRouting.draftBatch
      if !draftConditioned, !nativeMTPWillServe, wantsDraftParallelCandidates, !harmonyModel, let admission, let draft,
        draft.cutoff == nil, pagedSpeculation == nil,
        NativeSpeculativeGeneration.prefersParallelCandidates(request), !EngineImageInput.hasImages(request) {
        let draftCacheCost = draft.selection.cacheGeometry?.cost(.float16)
          ?? KVCacheCost(bytesPerToken: draft.selection.kvBytesPerToken)
        parallelCandidatesAdmitted = await admission.admitParallelCandidateRow(draftCache: draftCacheCost)
      }
      // Tool requests read it too: their calls are constrained (specs/orvlet-engine-structured-output.md).
      // Computed before the routing chain so the MTP and DFlash paths can build the same mask for
      // their verify rows (row 2144, specs/orvlet-engine-structured-output.md, "Masks before
      // speculative acceptance").
      let vocabulary = request.responseFormat != nil || request.logprobs != nil || NativeDRYSettings(request.sampling) != nil
        || !request.enabledTools.isEmpty
        ? structuredVocabulary(selection) : nil
      let forwardLatch = NativeForwardFailureLatch()
      var usedSpeedGatedDraft = false
      var automaticCacheContext: NativeAutomaticPromptCache.Context?
      var automaticCachePair: (main: NativeAutomaticPromptCache.Context, draft: NativeAutomaticPromptCache.Context)?
      let result: LocalChatCompletion = try await NativeForwardFailureLatch.$current.withValue(forwardLatch) {
      let result: LocalChatCompletion
      if draftConditioned, let container {
        let serving = servesPairedText(request) ? (pairedTextContainer ?? container) : container
        let chunk = EnginePrefillChunk.effective(await admission?.selectedPrefillChunk ?? prefillChunk)
        let cacheConfiguration = kvCacheConfiguration
        result = try await EnginePrefillChunk.$current.withValue(chunk) {
          try await serving.perform { context in
            try await NativeDraftConditionedDecoding.generate(context: context, request: request,
              contextLimit: selection.contextTokens, vocabulary: vocabulary,
              kvCacheConfiguration: cacheConfiguration, onPromptProgress: onPromptProgress,
              onSnapshot: onSnapshot)
          }
        }
      } else if let ggufModel {
        var ggufVisionPinned = false
        if requestHasMedia, let controller = ggufVisionResidency {
          _ = try await controller.beginImageTurn()
          ggufVisionPinned = true
        }
        defer { if ggufVisionPinned { ggufVisionResidency?.endImageTurn() } }
        do {
          let telemetry = ggufSpeculationTelemetry
          // Row 2585: the agent's saved speculation setting can turn speculation off, or ask for
          // n-gram self-speculation, for this request only; `auto` keeps the load's choice.
          let requestSpeculation: NativeGGUFSelfSpeculation.Mode? = {
            switch request.speculationRequest {
            case .auto: return ggufSpeculation
            case .off: return nil
            case .selfSpeculation: return .ngram(.ngramSimple)
            }
          }()
          result = try await NativeAPIGeneration.generate(model: ggufModel, request: request,
            contextLimit: selection.contextTokens, prefillChunk: EnginePrefillChunk.effective(prefillChunk), contextShift: contextShift,
            keepCache: rolling, speculation: (ggufIsBatched || requestHasMedia) ? nil : requestSpeculation,
            onSpeculation: { telemetry.record($0) },
            onPromptProgress: onPromptProgress, onLogprobs: onLogprobs,
            onReasoning: onReasoning, onSnapshot: onSnapshot)
        } catch {
          if rolling { adoptGGUFKept(partition: request.cachePartition.id, lease: lease) }
          throw error
        }
        if rolling {
          let id = request.cachePartition.id
          var counters = ggufCounters[id] ?? (0, 0, 0, 0, 0, 0)
          counters.requests += 1
          if result.cachedPromptTokens > 0 { counters.hits += 1 } else { counters.misses += 1 }
          counters.reused += result.cachedPromptTokens; counters.prompt += result.promptTokens
          counters.lastUsed = Date().timeIntervalSince1970
          ggufCounters[id] = counters
          // The context stays with its reservation for the next request of this partition.
          adoptGGUFKept(partition: id, lease: lease)
        }
      } else if let container, let mtp, nativeMTPWillServe {
        usedSpeedGatedDraft = true
        let mtpRoute = NativeStrategyRouting.mtpRoute(for: routedStrategy)
        if usesBatchDriver, let driver = mlxBatchDriver {
          // Rows 2020/2126/2133/2298: the request keeps its own MTP head, draft block and cache;
          // the shared driver joins its verify forward with the other ready streams.
          let locals = MLXDecodeBatchTaskLocals(requestMeter: EngineRequestMeter.current,
            reasoningControl: EngineReasoningControl.current, prefillChunk: prefillChunk,
            callerScope: EngineCallerScope.current)
          let operation: MLXDecodeBatchDriver.Operation = { context in
            try await NativeMTPGeneration.generate(context: context, targetIdentity: selection.identity,
              mtp: mtp, request: request, contextLimit: selection.contextTokens, vocabulary: vocabulary,
              depth: mtpRoute.depth, adaptsDepth: mtpRoute.adaptsDepth,
              treeSelection: mtpRoute.tree, onSnapshot: onSnapshot)
          }
          result = try await driver.submit(container: container, maximumRows: mlxBatchSlots,
            locals: locals, activePeerCount: sharedTurns, operation: operation)
        } else {
          // Row 2978: a media-free MTP turn on a paired vision load runs on the text
          // container, under the paired key, like a plain turn.
          let pairedText = servesPairedText(request)
          // Row 2311: the turn's prefill chunk is the one a plain turn of this request would
          // use, bound for the prompt forward and named in the reuse key, so both routes plan
          // one schedule and share one kept entry.
          let chunk = EnginePrefillChunk.effective(await admission?.selectedPrefillChunk ?? prefillChunk
            ?? (pairedText && expertStore == nil ? Self.defaultTextPrefillChunk : nil))
          let reuseKey = promptReuseKey(selection, chunk: chunk)
            + (pairedText ? NativePairedTextContainer.keySuffix : "")
          let reuse = promptReuseEnabled && !mlxBatched && !request.oneShot ? self.reuse : nil
          let fimCache = promptReuseEnabled && !mlxBatched && !request.oneShot ? self.fimPrefixCache : nil
          let wisp21Cache = promptReuseEnabled && !mlxBatched && !request.oneShot ? self.wisp21PrefixCache : nil
          let recurrentReuse = recurrentPromptReuse || pairedText
          let serving = pairedText ? (pairedTextContainer ?? container) : container
          result = try await EnginePrefillChunk.$current.withValue(chunk) {
            try await NativeMTPGeneration.generate(
              main: serving, targetIdentity: selection.identity,
              mtp: mtp, request: request, contextLimit: selection.contextTokens, vocabulary: vocabulary,
              depth: mtpRoute.depth, adaptsDepth: mtpRoute.adaptsDepth,
              treeSelection: mtpRoute.tree,
              reuse: reuse, reuseKey: reuseKey, recurrentReuse: recurrentReuse,
              fimPrefixCache: fimCache, wisp21PrefixCache: wisp21Cache, onSnapshot: onSnapshot)
          }
        }
      } else if let container, let mtpHeadDraft, !harmonyModel, !request.returnProgress,
        routeAllows(NativeStrategyRouting.dflash),
        NativeDFlashGeneration.accepts(request, defaultThinkingBudget: defaultThinkingBudget),
        (routedStrategy != nil || (!NativeMTPGeneration.prefersPlainDecoding(request)
          && NativeDraftSpeedGateRegistry.shared.allowsDrafting(modelIdentity: selection.identity, source: "mtp"))) {
        usedSpeculativeDraft = true
        result = try await NativeDFlashGeneration.generate(main: container, mtpHead: mtpHeadDraft, request: request,
          contextLimit: selection.contextTokens, targetIdentity: selection.identity, vocabulary: vocabulary,
          reuse: promptReuseEnabled && !mlxBatched && !request.oneShot ? self.reuse : nil,
          reuseKey: promptReuseKey(selection, chunk: prefillChunk) + "/draft:" + mtpHeadDraft.id,
          onReasoning: onReasoning, onSnapshot: onSnapshot)
      } else if let container, let dsparkDraft {
        // DSpark serves or refuses: no silent fallback to another decoding route (row 1583).
        guard !harmonyModel, !request.returnProgress else {
          throw failure("unavailable_capability", NativeDSparkGeneration.message("it needs a progress or Harmony stream"))
        }
        usedSpeculativeDraft = true
        result = try await NativeDSparkGeneration.generate(main: container, dspark: dsparkDraft, request: request,
          contextLimit: selection.contextTokens, vocabulary: vocabulary, onSnapshot: onSnapshot)
      } else if let container, let inkling2DSpark, !harmonyModel, !request.returnProgress,
        NativeInkling2ServingBridge.accepts(
          request, agentFeatures: NativeInkling2ServingBridge.supportedAgentFeatures) {
        usedSpeculativeDraft = true
        let dsparkReuse = promptReuseEnabled && !mlxBatched && !request.oneShot ? self.reuse : nil
        let dsparkChunk = EnginePrefillChunk.effective(await admission?.selectedPrefillChunk ?? prefillChunk) ?? PrefillParameters.defaultStepSize
        let dsparkKey = promptReuseKey(selection, chunk: dsparkChunk) + "/inkling2-dspark"
        let dsparkMaxCheckpoints = Self.recommendedCheckpointCap(selection: selection, budget: core.budget)
        result = try await NativeInkling2ServingBridge.generate(
          main: container, engine: inkling2DSpark, request: request,
          contextLimit: selection.contextTokens,
          vocabulary: vocabulary,
          reuse: dsparkReuse, reuseKey: dsparkKey,
          prefillChunkSize: dsparkChunk,
          maxCheckpoints: dsparkMaxCheckpoints,
          onReasoning: onReasoning, onSnapshot: onSnapshot)
      } else if let container, let dflashDraft, routeAllows(NativeStrategyRouting.dflash),
        NativeDFlashAdmission.serves(gate: dflashDraft.gate, harmony: harmonyModel,
          returnProgress: request.returnProgress, request: request, defaultThinkingBudget: defaultThinkingBudget),
        (routedStrategy != nil || dflashSpeedGateBypass
          || NativeDraftSpeedGateRegistry.shared.allowsDrafting(modelIdentity: selection.identity, source: "dflash")) {
        usedSpeculativeDraft = true
        usedDFlashRoute = true
        // Row 2978: a media-free DFlash 2 turn on a paired vision load runs on the text container,
        // under the paired key, exactly like the MTP and plain routes, so `NativeDFlashGeneration`
        // keeps prefix reuse instead of dropping it for the vision container's `MLXVLM.Qwen35`.
        let pairedText = servesPairedText(request)
        let serving = pairedText ? (pairedTextContainer ?? container) : container
        let chunk = EnginePrefillChunk.effective(await admission?.selectedPrefillChunk ?? prefillChunk
          ?? (pairedText && expertStore == nil ? Self.defaultTextPrefillChunk : nil))
        let dflashReuse = promptReuseEnabled && !mlxBatched && !request.oneShot ? self.reuse : nil
        let dflashKey = promptReuseKey(selection, chunk: chunk) + (pairedText ? NativePairedTextContainer.keySuffix : "")
          + "/draft:" + dflashDraft.id
        // Row 2143: the route's cold snapshot is keyed by its own reuse key (target, chunk and draft).
        if dflashReuse != nil, request.automaticPromptCacheEligible, !mlxBatched {
          automaticCacheContext = automaticPromptCacheContext(for: selection, cacheKey: dflashKey, pairedText: pairedText)
        }
        let dflashCacheContext = automaticCacheContext
        result = try await EnginePrefillChunk.$current.withValue(chunk) {
          try await NativeDFlashGeneration.generate(main: serving, draft: dflashDraft, request: request,
          contextLimit: selection.contextTokens, targetIdentity: selection.identity, vocabulary: vocabulary,
          reuse: dflashReuse, reuseKey: dflashKey, automaticCache: dflashCacheContext,
          onReasoning: onReasoning, onSnapshot: onSnapshot)
        }
      } else if let container, let draft, !harmonyModel,
        routeAllows(NativeStrategyRouting.draft, NativeStrategyRouting.draftBatch),
        (NativeSpeculativeGeneration.accepts(request) || NativeSpeculativeGeneration.acceptsPlainText(request)), !EngineImageInput.hasImages(request) {
        usedSpeculativeDraft = true
        let reuse = promptReuseEnabled && !mlxBatched && !request.oneShot ? self.reuse : nil
        let key = selection.identity + "/" + cacheMode + adapterKey + chunkKey + "/" + NativePromptBoundary.policy
          + "/draft:" + draft.selection.identity + (pagedSpeculation?.reuseKeySuffix ?? "")
        let pagedLedger = pagedReservation.map { NativePagedRequestLedger(reservation: $0) }
        if request.automaticPromptCacheEligible, !mlxBatched, pagedLedger == nil {
          if let mainContext = automaticPromptCacheContext(for: selection, cacheKey: key),
            let draftContext = automaticPromptCacheContext(for: draft.selection, cacheKey: key,
              contextTokens: selection.contextTokens) {
            automaticCachePair = (mainContext, draftContext)
          }
        }
        do {
          result = try await EnginePrefillChunk.$current.withValue(EnginePrefillChunk.effective(prefillChunk)) {
            try await NativeSpeculativeGeneration.generate(main: container, draft: draft, request: request,
              contextLimit: selection.contextTokens, reuse: reuse,
              reuseKey: key,
              automaticCacheMain: automaticCachePair?.main,
              automaticCacheDraft: automaticCachePair?.draft,
              automaticCacheEligible: request.automaticPromptCacheEligible && !mlxBatched && pagedLedger == nil,
              parallelCandidates: parallelCandidatesAdmitted && pagedLedger == nil,
              paged: pagedLedger,
              onSnapshot: onSnapshot)
          }
        } catch {
          if let pagedLedger {
            pagedReservation?.release()
            pagedReceipt = pagedLedger.receipt(outcome: error is CancellationError || Task.isCancelled ? .cancelled : .failed)
          }
          throw error
        }
        if let pagedLedger {
          pagedReservation?.release()
          pagedReceipt = pagedLedger.receipt(outcome: .completed)
        }
      } else if let container {
        // On-demand vision residency (`specs/on-demand-vision-residency.md`): mount the vision
        // container only for media turns, leaving the text trunk and active `reuse` KV cache untouched.
        var onDemandVisionContainer: ModelContainer?
        if requestHasMedia, onDemandVisionActive, let controller = mlxVisionResidency {
          onDemandVisionContainer = try await controller.beginImageTurn()
        }
        defer { if onDemandVisionContainer != nil { mlxVisionResidency?.endImageTurn() } }
        // Row 2978: a media-free chat turn on a paired vision load is served by the text
        // container, under its own reuse key, with recurrent reuse on.
        let pairedText = onDemandVisionContainer == nil && servesPairedText(request)
        let serving = onDemandVisionContainer ?? (pairedText ? (pairedTextContainer ?? container) : container)
        // A raw completion leaves every kept cache as it is (it never uses one).
        if request.rawPrompt == nil, !mlxBatched, onDemandVisionContainer == nil { draft?.reuse.clear(request.cachePartition) }
        let reuse = promptReuseEnabled && !mlxBatched && !request.oneShot && onDemandVisionContainer == nil ? self.reuse : nil
        let fimCache = promptReuseEnabled && !mlxBatched && !request.oneShot && onDemandVisionContainer == nil ? self.fimPrefixCache : nil
        let sharedReuse = promptReuseEnabled && usesBatchDriver && EngineCallerScope.current == nil
          && request.cachePartition != .default && !request.oneShot ? self.reuse : nil
        let chunk = EnginePrefillChunk.effective(await admission?.selectedPrefillChunk ?? prefillChunk
          ?? (pairedText && expertStore == nil ? Self.defaultTextPrefillChunk : nil))
        let sharedChunk = min(chunk ?? PrefillParameters.defaultStepSize, NativePromptSchedule.sharedBatchMaximumChunk)
        let sharedPolicy = sharedReuse != nil ? "/shared-remainder:\(sharedChunk)" : ""
        let experimentalReuse = NativeHybridReuseExperiment.enabled && reuse != nil
        let reusePolicyKey = experimentalReuse ? "/experimental-gdn" : ""
        let key = promptReuseKey(selection, chunk: chunk) + sharedPolicy + reusePolicyKey
          + (pairedText ? NativePairedTextContainer.keySuffix : "")
        let governor = self.core
        let sharedReserve: @Sendable (Int, UInt64) throws -> NativeMemoryLease = { cacheBytes, rowBytes in
          try selection.validate()
          // Independent GPU tensors and temporary host-copy storage can coexist during cloning.
          let bytes = try LocalMLXModel.checkedProduct([UInt64(cacheBytes), 2])
          return try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: bytes, overheadBytes: rowBytes),
            job: UUID().uuidString)
        }
        if !experimentalReuse, request.automaticPromptCacheEligible, !mlxBatched {
          automaticCacheContext = automaticPromptCacheContext(for: selection, cacheKey: key, pairedText: pairedText)
        }
        let kvCacheConfiguration = self.kvCacheConfiguration
        let defaultBudget = self.defaultThinkingBudget
        let recurrentReuse = (recurrentPromptReuse || pairedText) && reuse != nil
        // Row 2978: with an MTP head resident, a plain turn also keeps the prompt's hidden rows
        // so a later MTP turn can prime from this entry.
        let captureHidden = mtp != nil
        // The cache owner still validates tokens and schedule; lookup must not bypass its kept boundary.
        let preferKeptPrefix = request.rawPrompt == nil && request.prediction == nil
          && reuse?.retained(request.cachePartition).map { $0.key == key && $0.boundary != nil } == true
        let promptLookup = !preferKeptPrefix && (!usesBatchDriver || request.prediction != nil)
          && (self.draft == nil || routedStrategy == NativeStrategyRouting.promptLookup)
          && (self.mtp == nil || routedStrategy == NativeStrategyRouting.promptLookup)
          && routeAllows(NativeStrategyRouting.promptLookup)
          && selection.loader == .language && promptLookupCacheTrimmable
          && kvPrecision == .float16 && asymmetricPrecision == nil && kvCacheConfiguration == nil
          && !residentFlintKernel && (self.promptLookupTokens ?? 1) > 0
        let explicitPromptLookup = self.promptLookupTokens != nil
          || routedStrategy == NativeStrategyRouting.promptLookup
        let lookupTokens = self.promptLookupTokens
          ?? (routedStrategy == NativeStrategyRouting.promptLookup
            ? min(7, max(1, NativeDraftTreeExactness.exactRows() - 1))
            : NativePromptLookupIterator.maximumProposalTokens)
        let generationCacheContext = automaticCacheContext
        let checkpointCap = Self.recommendedCheckpointCap(selection: selection, budget: core.budget)
        // Only a model loaded with compiled graphs owns any; the others keep the pinned path.
        let graphOwner = compiledGraphsActive ? EngineCompiledGraphCache.Owner(model: selection.identity, load: graphLoad) : nil
        let sessionDraftBinding = currentSessionDraftHeadBinding()
        let operation: MLXDecodeBatchDriver.Operation = { context in
          let dorySchedule = (context.model as? NativeDoryModel)?.executionSchedule(forEffort: request.reasoningEffort)
          let doryLoops = dorySchedule?.activePasses
          let raonAlpha = try RaonSteeringSelection.resolveAlpha(for: context.model, request: request)
          let effectiveKey = (dorySchedule.map { key + "/schedule:" + $0.fingerprint.keyComponent } ?? key)
            + RaonSteeringSelection.keySuffix(alpha: raonAlpha)
          // Dory has no reasoning protocol: `reasoning_effort` only picks the loop count (row 2149), so
          // the thinking flag the effort implies must not reach the template or the sampling route.
          var request = request
          if doryLoops != nil, request.reasoningEffort != nil { request.thinking = nil }
          return try await RaonSteeringSelection.$alpha.withValue(raonAlpha) {
          try await NativeDoryLoopSelection.$loops.withValue(doryLoops) {
          try await NativeDoryLoopSelection.$schedule.withValue(dorySchedule) {
          try await EnginePrefillChunk.$current.withValue(chunk) {
            try await EngineCompiledGraphCache.$owner.withValue(graphOwner) {
            let experiment = experimentalReuse ? NativeHybridReuseExperiment(model: context.model) : nil
            return try await NativeHybridReuseExperiment.$current.withValue(experiment) {
              try await NativeAPIGeneration.generate(context: context, request: request,
                contextLimit: selection.contextTokens,
                modelIdentity: selection.identity,
                sessionDraftHead: sessionDraftBinding,
                reuse: reuse, reuseKey: effectiveKey,
                sharedReuse: sharedReuse, sharedCacheReserve: sharedReserve,
                kvCacheConfiguration: kvCacheConfiguration, defaultThinkingBudget: defaultBudget,
                automaticCache: generationCacheContext, automaticCacheEligible: request.automaticPromptCacheEligible,
                promptLookup: promptLookup, explicitPromptLookup: explicitPromptLookup,
                promptLookupTokens: lookupTokens, recurrentReuse: recurrentReuse,
                captureHidden: captureHidden, maxCheckpoints: checkpointCap,
                fimPrefixCache: fimCache, vocabulary: vocabulary,
                onPromptProgress: onPromptProgress,
                onKVPrecision: { observation in
                  await self.recordKVPrecision(observation, modelIdentity: selection.identity, revision: observationRevision)
                }, onLogprobs: onLogprobs,
                onReasoning: onReasoning, onSnapshot: onSnapshot)
            }
            }
          }
          }
          }
          }
        }
        if usesBatchDriver, let driver = mlxBatchDriver {
          let locals = MLXDecodeBatchTaskLocals(requestMeter: EngineRequestMeter.current,
            reasoningControl: EngineReasoningControl.current, prefillChunk: chunk, callerScope: EngineCallerScope.current)
          result = try await driver.submit(container: serving, maximumRows: mlxBatchSlots,
            locals: locals, activePeerCount: sharedTurns, operation: operation)
        } else {
          result = try await serving.perform { context in try await operation(context) }
        }
      } else { throw failure("unavailable_capability", "Load a model first.") }
      return result
      }
      try Task.checkCancellation()
      try forwardLatch.check()
      try selection.validate()
      responses += 1
      await admission?.end()
      withExtendedLifetime(lease) {}
      if ggufModel == nil && !mlxBatched {
        // The turn's reservation has ended; the kept cache gets one of its own, or is dropped.
        let (mainCommitted, draftCommitted) = commitKeptCaches(selection)
        if usedSpeculativeDraft, !usedDFlashRoute {
          if let draft {
            if mainCommitted, draftCommitted == true, let pair = automaticCachePair,
              let pairAdmission = NativePromptReuse.currentPairedAdmission(main: reuse, draft: draft.reuse,
                partition: request.cachePartition), mayUseAutomaticPromptCache {
              _ = await NativeAutomaticPromptCache.persistPair(mainContext: pair.main, draftContext: pair.draft,
                partition: request.cachePartition, admission: pairAdmission,
                mainEntry: reuse.retained(request.cachePartition), draftEntry: draft.reuse.retained(request.cachePartition),
                mainReuse: reuse, draftReuse: draft.reuse, onFailure: promptCacheSaveFailure)
            } else if !mainCommitted || draftCommitted != true {
              _ = reuse.clear(request.cachePartition)
              _ = draft.reuse.clear(request.cachePartition)
            }
          }
        } else if mainCommitted, request.automaticPromptCacheEligible, let automaticCacheContext,
          let cacheAdmission = reuse.admission(for: request.cachePartition), mayUseAutomaticPromptCache {
          _ = await NativeAutomaticPromptCache.persist(context: automaticCacheContext,
            partition: request.cachePartition, admission: cacheAdmission,
            entry: reuse.retained(request.cachePartition), reuse: reuse, onFailure: promptCacheSaveFailure)
        }
      }
      if let routed {
        recordStrategyReward(routed, outputTokens: result.outputTokens, promptTokens: result.promptTokens,
          seconds: routeStart.duration(to: .now))
      }
      // Row 1723: a completion no draft source served is the plain arm of the measured speed
      // gate for every speed-gated source loaded on this model.
      if !draftConditioned, !usedSpeedGatedDraft, !usedSpeculativeDraft, result.draftUsage == nil,
        result.predictionUsage == nil, result.promptLookupUsage == nil {
        var plainSources: [String] = []
        if let mtp { plainSources.append(mtp.speedGateSource) }
        if mtpHeadDraft != nil, !plainSources.contains("mtp") { plainSources.append("mtp") }
        if dflashDraft != nil { plainSources.append("dflash") }
        if !plainSources.isEmpty {
          let gateDuration = routeStart.duration(to: .now).components
          let gateMilliseconds = (Double(gateDuration.seconds) + Double(gateDuration.attoseconds) / 1e18) * 1_000
          for gateSource in plainSources {
            NativeDraftSpeedGateRegistry.shared.recordPlain(modelIdentity: selection.identity, source: gateSource,
              outputTokens: result.outputTokens, milliseconds: gateMilliseconds)
            if result.outputTokens >= NativeDraftSpeedGate.minimumSampleTokens {
              try? FileHandle.standardError.write(contentsOf: Data(
                ("[orvlet-engine] " + NativeDraftSpeedGateRegistry.shared.summary(modelIdentity: selection.identity, source: gateSource) + "\n").utf8))
            }
          }
        }
      }
      learnedResidency?.notePrompt(tokens: result.promptTokens)
      return result
    } catch {
      kvObservation.clear(expectedRevision: observationRevision)
      let keepsCancelledStage = (error is CancellationError || Task.isCancelled) && ggufModel == nil && !mlxBatched
      // Only this request's own cache is lost; other partitions keep theirs.
      if !mlxBatched, !keepsCancelledStage {
        reuse.discardRunning()
        draft?.reuse.discardRunning()
        fimPrefixCache.discardRunning()
        wisp21PrefixCache.discardRunning()
      }
      await admission?.end()
      withExtendedLifetime(lease) {}
      // A cancelled turn keeps only a prompt prefix its path staged after its token loop stopped
      // (the draft path does, specs/speculative-edits.md "Cancellation"); commit applies the same
      // clear-epoch checks as a completed turn, and a half-kept speculative pair is dropped whole.
      if keepsCancelledStage {
        let (mainCommitted, draftCommitted) = commitKeptCaches(selection)
        if usedSpeculativeDraft, let draftCommitted, mainCommitted != draftCommitted {
          _ = reuse.clear(request.cachePartition)
          _ = draft?.reuse.clear(request.cachePartition)
        }
        // The cancelled turn's admission ends here, as on any other failure.
        reuse.discardRunning()
        draft?.reuse.discardRunning()
        fimPrefixCache.discardRunning()
        wisp21PrefixCache.discardRunning()
      }
      throw error
    }
  }

  /// One routed request: the context it was filed under, the strategy taken and the model it belongs to.
  struct RoutedStrategy: Sendable {
    let context: NativeStrategyBandit.Context
    let strategy: String
    let identity: String
  }

  /// Row 2766: the strategy this request takes, or nil for the static routing chain. Only exact
  /// strategies are offered, so the choice never changes the text.
  private func routeStrategy(request: LocalInferenceRequest, selection: LocalMLXModel, harmony: Bool,
    mtpEligible: Bool, batched: Bool, mlxBatched: Bool, hasGGUF: Bool, hasContainer: Bool) async -> RoutedStrategy? {
    let settings = currentStrategySettings
    guard settings.active, !hasGGUF, (!batched || mlxBatched), hasContainer, dsparkDraft == nil, pagedSpeculation == nil,
      request.qualificationInputTokenIDs == nil else { return nil }
    // Preserve warm prefix affinity and explicit cold SSD prompt-cache turns unless a fixed arm is forced.
    let keepsSoloPrefix = promptReuseEnabled && !mlxBatched && !request.oneShot && request.rawPrompt == nil
      && request.prediction == nil && (reuse.retained(request.cachePartition) != nil
        || draft?.reuse.retained(request.cachePartition) != nil)
    let keepsSharedPrefix = promptReuseEnabled && mlxBatched && EngineCallerScope.current == nil
      && request.cachePartition != .default && !request.oneShot && request.rawPrompt == nil
      && reuse.retained(request.cachePartition) != nil
    let keepsPrefix = keepsSoloPrefix || keepsSharedPrefix
    if settings.fixed == nil, keepsPrefix || (mayUseAutomaticPromptCache && request.automaticPromptCacheEligible) {
      return nil
    }
    var facts = NativeStrategyRouting.Facts()
    if mtpEligible, let mtp {
      facts.mtpServes = true
      facts.mtpDepth = mtp.depth
      facts.mtpSupportedDepths = mtp.supportedDepths
      facts.treeServes = mtp.draftTreeCosts != nil && mtp.eagle3AuxiliaryLayers != nil
        && NativeMTPGeneration.acceptsDraftTree(request)
    }
    if !harmony, !request.returnProgress {
      facts.dflashServes = (mtpHeadDraft != nil
          && NativeDFlashGeneration.accepts(request, defaultThinkingBudget: defaultThinkingBudget))
        || (dflashDraft != nil && NativeDFlashAdmission.serves(gate: dflashDraft?.gate, harmony: harmony,
          returnProgress: request.returnProgress, request: request, defaultThinkingBudget: defaultThinkingBudget))
    }
    facts.draftServes = draft != nil && !harmony && !EngineImageInput.hasImages(request)
      && (NativeSpeculativeGeneration.accepts(request) || NativeSpeculativeGeneration.acceptsPlainText(request))
    facts.draftBatchServes = facts.draftServes && draft?.cutoff == nil && pagedSpeculation == nil
      && NativeSpeculativeGeneration.prefersParallelCandidates(request)
    facts.promptLookupServes = !keepsPrefix && selection.loader == .language && promptLookupCacheTrimmable
      && kvPrecision == .float16 && asymmetricPrecision == nil && kvCacheConfiguration == nil && !residentFlintKernel
      && (promptLookupTokens ?? 1) > 0 && !harmony && !request.needsToolProtocol
      && !EngineImageInput.hasImages(request) && !EngineImageInput.hasVideo(request)
      && !EngineImageInput.hasAudio(request) && NativePromptLookupIterator.accepts(request)
    let driverActive = await mlxBatchDriver?.hasPendingOrActiveJobs() ?? false
    let concurrentActive = mlxBatched && (sharedTurns > 1 || driverActive)
    facts.batchSlotsServe = mlxBatched
    facts.concurrentBatchActive = concurrentActive || (mlxBatched && batchInvariant)
    let context = NativeStrategyBandit.context(for: request, concurrent: concurrentActive)
    let available = NativeStrategyRouting.available(facts, length: context.length)
    guard available.count > 1 else { return nil }
    if strategyBanditIdentity != selection.identity {
      strategyBanditIdentity = selection.identity
      strategyBandit = NativeStrategyBandit(explorationWeight: settings.explorationWeight)
      if let strategyStore, let data = await strategyStore.load(identity: selection.identity) {
        try? strategyBandit.restore(data)
      }
    } else if strategyBandit.explorationWeight != settings.explorationWeight {
      let snapshot = try? strategyBandit.snapshot()
      strategyBandit = NativeStrategyBandit(explorationWeight: settings.explorationWeight)
      if let snapshot { try? strategyBandit.restore(snapshot) }
    }
    guard let strategy = NativeStrategyRouting.choose(settings: settings, context: context,
      available: available, bandit: &strategyBandit) else { return nil }
    return RoutedStrategy(context: context, strategy: strategy, identity: selection.identity)
  }

  /// Row 2766: files the finished request's end-to-end rate under its context and strategy, then
  /// persists the state and the opt-in trace off the engine's executor. Never fails a request.
  private func recordStrategyReward(_ routed: RoutedStrategy, outputTokens: Int, promptTokens: Int,
    seconds duration: Duration) {
    let settings = currentStrategySettings
    let parts = duration.components
    let seconds = Double(parts.seconds) + Double(parts.attoseconds) / 1e18
    if settings.learns, settings.fixed == nil, strategyBanditIdentity == routed.identity,
      let rate = NativeStrategyRouting.reward(outputTokens: outputTokens, seconds: seconds) {
      strategyBandit.record(context: routed.context, strategy: routed.strategy, tokensPerSecond: rate)
      if let strategyStore, let data = try? strategyBandit.snapshot() {
        let identity = routed.identity
        Task.detached(priority: .utility) { await strategyStore.save(data, identity: identity) }
      }
    }
    if let path = settings.tracePath {
      let line = NativeStrategyRouting.traceLine(context: routed.context, strategy: routed.strategy,
        outputTokens: outputTokens, promptTokens: promptTokens, seconds: seconds)
      Task.detached(priority: .utility) { await NativeStrategyRouting.Trace.shared.append(path: path, line: line) }
    }
  }

  /// Commits whatever the finished turn staged in the kept prompt caches under fresh reservations
  /// and ends both owners' running admissions. The draft result is nil without a resident draft.
  private func commitKeptCaches(_ selection: LocalMLXModel) -> (main: Bool, draft: Bool?) {
    let cost = activeKVCacheCost(selection)
    let core = self.core
    let evictsOthers = pagedSpeculation == nil
    let mainCommitted = reuse.commit(evictsOthers: evictsOthers) { tokens, rowBytes in
      try core.reserveModelMemory(NativeMemoryEstimate(cacheBytes: try cost.bytes(tokens: tokens), overheadBytes: rowBytes), job: UUID().uuidString)
    }
    _ = fimPrefixCache.commit { tokens, overheadBytes in
      try core.reserveModelMemory(NativeMemoryEstimate(cacheBytes: try cost.bytes(tokens: tokens), overheadBytes: overheadBytes), job: UUID().uuidString)
    }
    _ = wisp21PrefixCache.commit { tokens, overheadBytes in
      try core.reserveModelMemory(NativeMemoryEstimate(cacheBytes: try cost.bytes(tokens: tokens), overheadBytes: overheadBytes), job: UUID().uuidString)
    }
    // The resident draft reservation covers the active request, not up to eight other
    // retained partitions. Charge each kept cache and raw row until it is taken or cleared.
    var draftCommitted: Bool?
    if let draft {
      let draftCost = draft.selection.cacheGeometry?.cost(.float16) ?? KVCacheCost(bytesPerToken: draft.selection.kvBytesPerToken)
      draftCommitted = draft.reuse.commit(evictsOthers: evictsOthers) { tokens, rowBytes in
        try core.reserveModelMemory(NativeMemoryEstimate(cacheBytes: try draftCost.bytes(tokens: tokens),
          overheadBytes: rowBytes), job: UUID().uuidString)
      }
    }
    return (mainCommitted, draftCommitted)
  }

  /// Runs the startup microbenchmark for one loaded DFlash 2 package (row 1976). Any failure is a
  /// refusal, never an assumed win; the package stays loaded but the request path uses plain decode.
  private func dflashStartupGate(_ package: NativeDFlashDraftPackage) async -> NativeDFlashStartupGate {
    guard let container else { return .disabled("the target is not loaded") }
    // Diagnostic only: forces the measured (not assumed) draft path on for an A/B run when the
    // startup gate refuses it. The gate's verdict is still reported in status; nothing enables
    // speculation without this explicit environment override.
    if ProcessInfo.processInfo.environment["ORVLET_DFLASH_GATE_FORCE"] == "1" {
      return NativeDFlashStartupGate(verdict: .enabled, reason: "forced by ORVLET_DFLASH_GATE_FORCE for measurement",
        plainMedianSeconds: nil, speculativeMedianSeconds: nil, plainTokensPerSecond: nil,
        speculativeTokensPerSecond: nil, generatedTokens: 0, runs: 0)
    }
    do {
      let gate = await container.perform { context in
        NativeDFlashStartupBenchmark.measure(model: context.model, weights: package.weights,
          configuration: package.configuration, proposals: package.proposals, tokenizer: context.tokenizer)
      }
      let line = "orvlet-engine: DFlash 2 startup gate \(gate.verdict.rawValue): \(gate.reason)"
      try? FileHandle.standardError.write(contentsOf: Data((line + "\n").utf8))
      return gate
    } catch {
      return .disabled("the startup benchmark could not run: \(error)")
    }
  }

  /// Loads, replaces or drops the draft model after the loaded model settled its context.
  func replaceDraft(_ next: LocalMLXModel?, profile: NativeLoadProfile) async throws {
    guard let next, let id = Self.effectiveDraftIdentifier(for: next, profile: profile) else {
      draft = nil; dflashDraft = nil; dsparkDraft = nil; mtpHeadDraft = nil; return
    }
    if !NativeDSparkDraftConfiguration.isPackage(next.directory) { dsparkDraft = nil }
    // Another checkpoint's MTP head drafts only for a Prism Hadamard Qwen3.5 target, which has none.
    if let selection, NativeMTPHeadDraft.isSource(next.directory),
      NativePrismHadamardQwen35Contract.declares(directory: selection.directory) {
      draft = nil; dflashDraft = nil
      if let loaded = mtpHeadDraft, loaded.selection.identity == next.identity {
        mtpHeadDraft = try loaded.with(proposals: profile.draftTokens)
        return
      }
      mtpHeadDraft = nil
      guard kvPrecision == .float16 || asymmetricPrecision != nil else {
        throw failure("unavailable_capability", "An MTP head draft needs a full-precision or FOSCAR asymmetric key/value cache.")
      }
      mtpHeadDraft = try await NativeMTPHeadDraft.load(next, id: id, main: selection, proposals: profile.draftTokens, core: core)
      return
    }
    mtpHeadDraft = nil
    // A DSpark package (specs/orvlet-engine-dspark-speculation-row1583.md) loads through its own loader,
    // and this Mac's verify step rates are measured once for its scheduler.
    if NativeDSparkDraftConfiguration.isPackage(next.directory) {
      draft = nil; dflashDraft = nil
      if let loaded = dsparkDraft, loaded.selection.identity == next.identity,
        profile.draftTokens == nil || profile.draftTokens == loaded.proposals { return }
      dsparkDraft = nil
      guard let selection, let container else { throw failure("unavailable_capability", "Load a model first.") }
      guard (kvPrecision == .float16 && cacheMode == "upstream") || asymmetricPrecision != nil else {
        throw failure("unavailable_capability", "A DSpark draft needs a full-precision (16-bit) or FOSCAR asymmetric key/value cache.")
      }
      let loaded = try await NativeDSparkPackage.load(next, id: id, main: selection, core: core, draftTokens: profile.draftTokens)
      let widths = Array(1 ... (loaded.proposals + 1))
      let measured = try await container.perform { context in
        try NativeDSparkPackage.measureProfile(model: context.model, widths: widths)
      }
      loaded.installMeasuredProfile(measured)
      dsparkDraft = loaded
      return
    }
    // A DFlash 2 package is never loaded as an ordinary autoregressive draft.
    if NativeDFlashDraftConfiguration.isPackage(next.directory) {
      draft = nil
      // The same package keeps its weights; only a new draftTokens changes the proposals per round.
      if let loaded = dflashDraft, loaded.selection.identity == next.identity {
        let updated = try loaded.with(proposals: profile.draftTokens)
        // An unchanged proposal count keeps the startup verdict; a new verify width is re-measured.
        dflashDraft = updated.proposals == loaded.proposals
          ? updated : updated.gated(await dflashStartupGate(updated))
        return
      }
      dflashDraft = nil
      guard let selection else { throw failure("unavailable_capability", "Load a model first.") }
      guard kvPrecision == .float16 || asymmetricPrecision != nil else {
        throw failure("unavailable_capability", "A DFlash 2 draft needs a full-precision (16-bit) or FOSCAR asymmetric key/value cache.")
      }
      let loaded: NativeDFlashDraftPackage
      if let testingLoader = testingDFlashPackageLoader {
        loaded = try await testingLoader(next, id, selection, core, profile.draftTokens)
      } else {
        loaded = try await NativeDFlashDraftPackage.load(next, id: id, main: selection, core: core,
          proposals: profile.draftTokens)
      }
      // Row 1976: the draft serves only where a startup microbenchmark measured it faster than
      // plain decoding on this target and Mac. A failed or losing measurement leaves the package
      // loaded but unserved, so requests take the ordinary decode path.
      dflashDraft = loaded.gated(await dflashStartupGate(loaded))
      return
    }
    dflashDraft = nil
    // An explicit draftTokens pins the depth; without it the depth adapts (row 1347).
    let tokens = profile.draftTokens ?? NativeDraftModel.defaultTokens
    let paged = profile.pagedKVCache == true
    if let draft, draft.selection.identity == next.identity, draft.tokens == tokens,
      draft.adaptive == (profile.draftTokens == nil), draft.cutoff == profile.draftCutoff,
      (draft.pagedLayers != nil) == paged { return }
    draft = nil
    guard let selection else { throw failure("unavailable_capability", "Load a model first.") }
    draft = try await NativeDraftModel.load(next, id: id, tokens: profile.draftTokens, cutoff: profile.draftCutoff,
      main: selection, precision: kvPrecision,
      contextTokens: selection.contextTokens, core: core, paged: paged)
  }

  /// Records the paged qualification for the loaded target and draft, or clears it. A draft next to a
  /// paged target must be paged too and the target strictly qualified; otherwise the load is refused
  /// rather than served with mixed caches.
  private func settlePagedSpeculation() throws {
    // Without paging, or with the paged model alone (row 1121), there is no speculation to qualify.
    guard pagesKVCache, let draft else {
      pagedSpeculation = nil; pagedReceipt = nil
      return
    }
    guard let targetLayers = pagedTargetLayers else {
      throw failure("unavailable_capability",
        "The target model's cache topology is not qualified for paged speculative decoding: only full-attention layers can be paged. Load it without the draft model or without pagedKVCache.")
    }
    guard let selection, let draftLayers = draft.pagedLayers else {
      throw failure("unavailable_capability",
        "pagedKVCache needs a qualified paged MLX draft model next to the paged target.")
    }
    let next = NativePagedSpeculationQualification(
      target: NativePagedSpeculationQualification.side(identity: selection.identity, layers: targetLayers,
        geometry: selection.cacheGeometry, fallbackBytesPerToken: selection.kvBytesPerToken),
      draft: NativePagedSpeculationQualification.side(identity: draft.selection.identity, layers: draftLayers,
        geometry: draft.selection.cacheGeometry, fallbackBytesPerToken: draft.selection.kvBytesPerToken),
      vocabularySize: selection.vocabularySize)
    if next != pagedSpeculation { pagedReceipt = nil }
    pagedSpeculation = next
  }

  /// Loads or releases the selected target's own MTP sidecar, or the named Gemma 4 assistant
  /// checkpoint, after its target context is settled.
  private func replaceMTP(_ depth: Int?, assistant: EngineCatalogEntry? = nil,
    adapter: EngineResolvedMTPAdapter? = nil) async throws {
    guard let depth else {
      if mtp?.eagle3AuxiliaryLayers != nil, let container {
        try await container.perform { context in try NativeEagle3Head.attach(nil, to: context.model) }
      }
      clearMTP()
      return
    }
    guard let selection else { throw failure("unavailable_capability", "Load a model first.") }
    if let mtp, mtp.selectionIdentity == selection.identity, mtp.configuredDepth == depth,
      mtp.assistantID == assistant?.id, mtp.adapterID == adapter?.id, mtpContextTokens == selection.contextTokens { return }
    if mtp?.eagle3AuxiliaryLayers != nil, let container {
      try await container.perform { context in try NativeEagle3Head.attach(nil, to: context.model) }
    }
    clearMTP()
    let loaded = if let assistant, NativeEagle3Head.declaresEagle3(URL(fileURLWithPath: assistant.path, isDirectory: true)) {
      try await NativeMTPModel.loadEagle3(selection, head: assistant, depth: depth, core: core)
    } else if let assistant, NativeShortlistHead.declaresShortlist(URL(fileURLWithPath: assistant.path, isDirectory: true)) {
      try await NativeMTPModel.loadShortlist(selection, head: assistant, depth: depth, core: core)
    } else if let assistant {
      try await NativeMTPModel.loadAssistant(selection, assistant: assistant, depth: depth, core: core)
    } else {
      try await NativeMTPModel.load(selection, depth: depth, adapter: adapter,
        textOnly: !acceptsImages, core: core)
    }
    if let layers = loaded.eagle3AuxiliaryLayers {
      guard let container else { throw failure("unavailable_capability", "Load a model first.") }
      // The target emits the head's feature layers only on calls the MTP verifier opts into.
      try await container.perform { context in try NativeEagle3Head.attach(layers, to: context.model) }
    }
    if let head = loaded.eagle3HeadIdentity, let draftTreeCostStore {
      loaded.draftTreeCosts = draftTreeCostStore.load(target: selection.identity, head: head, chip: EngineBenchmark.chip())
    }
    if mlxBatchSlots > 1 {
      // Rows 2020/2126/2133/2298: the shared verify pass carries one verify block per stream.
      // A head that drafts from the target's shared K/V needs a per-row snapshot the batched
      // forward does not produce, and an external assistant is not a target-native head here.
      let needsSharedKV = await loaded.container.perform { $0.model.requiresSharedTargetKV }
      guard loaded.eagle3AuxiliaryLayers == nil, loaded.assistantID == nil, !needsSharedKV else {
        throw failure("unavailable_capability",
          "Concurrent MTP verification needs a target-native head with its own draft cache. Load this head with one request at a time.")
      }
    }
    mtp = loaded
    mtpContextTokens = selection.contextTokens
  }

  /// The Calibrate action for draft trees: measures this Mac's tree costs for the loaded Qwen3 target
  /// and EAGLE-3 head, installs the table for later requests and saves it when the engine has a state
  /// directory (specs/orvlet-engine-dynamic-draft-trees.md, "Calibration").
  func calibrateDraftTree(model: String, settings: NativeDraftTreeCalibration.Settings) async throws
    -> NativeDraftTreeCalibrationReceipt {
    try Task.checkCancellation()
    guard !engaged, let selection, let container, let mtp, selection.identity == mtp.selectionIdentity,
      let headIdentity = mtp.eagle3HeadIdentity, ggufModel == nil else {
      throw failure("unavailable_capability",
        "Load a local Qwen3 MLX target with an EAGLE-3 head or shortlist drafter (mtpAssistant) before calibrating draft trees.")
    }
    let settings = try settings.validated()
    try selection.validate()
    beginBusy()
    defer { finishOperation() }
    let chip = EngineBenchmark.chip()
    let started = ContinuousClock.now
    let table = try await container.perform { context in
      let owned = NativeUncheckedBox(value: context)
      return try await mtp.container.perform { mtpContext in
        // Any feature head that can grow trees: the row 603 EAGLE-3 head or the row 1688 shortlist drafter.
        guard let head = mtpContext.model as? any NativeDraftTreeHead else {
          throw CoreFailure(code: "unavailable_capability", message: "The loaded MTP head cannot draft trees.")
        }
        return try NativeDraftTreeCalibration.measure(model: owned.value.model, drafter: head,
          vocabulary: head.treeVocabularySize, settings: settings, targetIdentity: selection.identity,
          headIdentity: headIdentity, chip: chip, engineVersion: OrvletEngineMain.version)
      }
    }
    try Task.checkCancellation()
    guard self.selection?.identity == selection.identity, self.mtp === mtp else {
      throw failure("provider_changed", "The loaded target or head changed during calibration.")
    }
    mtp.draftTreeCosts = table
    let path = try draftTreeCostStore?.save(table).path
    let parts = started.duration(to: .now).components
    return NativeDraftTreeCalibrationReceipt(model: model, table: table, savedPath: path,
      seconds: Double(parts.seconds) + Double(parts.attoseconds) / 1e18)
  }

  private func clearMTP() {
    mtp = nil
    mtpContextTokens = nil
  }

  func waitUntilIdle() async {
    if engaged { await withCheckedContinuation { idleWaiters.append($0) } }
  }

  private func finishOperation() {
    busy = false
    if !engaged { residencyHeartbeat?.noteIdle() }
    applyDeferredClearsIfIdle()
    resumeIdleWaiters()
  }

  private func finishBatchedTurn() {
    sharedTurns = max(0, sharedTurns - 1)
    if !engaged {
      residencyHeartbeat?.noteIdle()
      applyDeferredClearsIfIdle()
      resumeIdleWaiters()
    }
  }

  private func applyDeferredClearsIfIdle() {
    guard !engaged else { return }
    let deferred = ggufDeferredClear
    ggufDeferredClear = (false, [])
    if deferred.all || ggufKept.map({ deferred.partitions.contains($0.partition) }) == true { releaseGGUFKept() }
    if mlxDeferredClearOnCritical {
      mlxDeferredClearOnCritical = false
      _ = reuse.releaseForMemoryPressure(level: .critical)
      _ = draft?.reuse.releaseForMemoryPressure(level: .critical)
      _ = fimPrefixCache.releaseForMemoryPressure(level: .critical)
      _ = wisp21PrefixCache.releaseForMemoryPressure(level: .critical)
    }
  }

  private func resumeIdleWaiters() {
    guard !engaged else { return }
    let waiters = idleWaiters
    idleWaiters.removeAll()
    for waiter in waiters { waiter.resume() }
  }

  /// Takes the engine's turn (row 2151): pauses the residency heartbeat for its duration.
  private func beginBusy() {
    busy = true
    residencyHeartbeat?.noteBusy()
  }

  /// Row 2151: beats one tiny GPU command every interval while the loaded model is idle.
  private func startResidencyHeartbeat() {
    guard let configuration = residencyHeartbeatConfiguration else { return }
    residencyHeartbeat?.stop()
    let heartbeat = EngineResidencyHeartbeat(configuration: configuration)
    residencyHeartbeat = heartbeat
    heartbeat.start()
  }

  private func stopResidencyHeartbeat() {
    residencyHeartbeat?.stop()
    residencyHeartbeat = nil
  }

  /// What the heartbeat measured for this load (row 2151); nil when it is off.
  func residencyHeartbeatStatistics() -> EngineResidencyHeartbeatStatistics? { residencyHeartbeat?.statistics }

  /// Actual forward counters for the loaded parallel profile.
  func batchingStatus() async -> EngineBatchingStatus? {
    if let ggufModel { return ggufModel.batchingStatus() }
    let stats = reuse.stats(enabled: promptReuseEnabled) { _ in 0 }
    return await mlxBatchDriver?.status(slots: mlxBatchSlots,
      sharedPromptTokens: stats.reusedTokens, sharesPrefixes: promptReuseEnabled)
  }

  /// Tests only: the next batched decode holding a request of this partition fails.
  func failNextBatchForTesting(partition: String) -> Bool { ggufModel?.failNextBatchForTesting(partition: partition) ?? false }
  func verifyGGUFPagesForTesting(_ on: Bool) -> Bool { ggufModel?.verifyPagesForTesting(on) ?? false }

  /// Tests only: whether the engine tracks a kept GGUF context, and the tokens llama.cpp's kept
  /// context holds (nil when none).
  func ggufKeptForTesting() -> (tracked: Bool, native: Int?) { (ggufKept != nil, ggufModel?.keptTokens) }
  /// Tests only: direct access to the engine's MLX prompt-reuse store for memory-pressure unit tests.
  var promptReuseForTesting: NativePromptReuse { reuse }
  /// Tests only: direct access to the engine's multi-anchor hybrid FIM prefix cache.
  var fimPrefixCacheForTesting: NativeHybridFIMPrefixCache { fimPrefixCache }
  /// Tests only: direct access to the engine's Wisp-2.1 Pure-FA LCP prefix cache.
  var wisp21PrefixCacheForTesting: NativeWisp21PrefixCache { wisp21PrefixCache }
  /// Tests only: seeds a tracked kept GGUF reservation without loading a full checkpoint.
  func setGGUFKeptForTesting(partition: String, tokens: Int, lease: NativeMemoryLease) {
    ggufKept = (partition, tokens, lease)
  }
  /// Tests only: toggles in-flight busy state to verify deferred memory-pressure eviction.
  func setBusyForTesting(_ active: Bool) {
    if active { beginBusy() } else { finishOperation() }
  }
  /// Tests only: exercises the exact GGUF turn admission, exclusive/shared serialization, and
  /// governor memory lease acquisition used by `respondToAPI`.
  func runGGUFTurnForTesting(
    isBatched: Bool, hasMedia: Bool, selection: LocalMLXModel,
    body: @Sendable () async throws -> Void
  ) async throws -> (policy: GGUFTurnExecutionPolicy, reservedDuringTurn: UInt64) {
    let policy = GGUFTurnExecutionPolicy.resolve(
      isBatched: isBatched,
      hasMedia: hasMedia,
      promptReuseEnabled: promptReuseEnabled,
      qualifying: false)
    guard !busy, policy.runsOnBatcher || sharedTurns == 0 else {
      throw failure("busy_service", "The Orvlet Engine is busy.")
    }
    if policy.runsOnBatcher { sharedTurns += 1 } else { beginBusy() }
    defer { if policy.runsOnBatcher { finishBatchedTurn() } else { finishOperation() } }
    let lease: NativeMemoryLease? = policy.needsTurnLease
      ? try reserveGGUFTurnLease(rolling: policy.rolling, selection: selection)
      : nil
    let reservedDuringTurn = core.reservedBytes
    do {
      try await body()
      withExtendedLifetime(lease) {}
      return (policy, reservedDuringTurn)
    } catch {
      withExtendedLifetime(lease) {}
      throw error
    }
  }

  func unload() async throws {
    guard !engaged else { throw failure("busy_service", "Stop the active request before unloading.") }
    beginBusy()
    defer { finishOperation() }
    await unloadOwned()
  }

  private func recordKVPrecision(_ observation: NativeKVPrecisionObservation?, modelIdentity: String, revision: UUID) {
    guard selection?.identity == modelIdentity else { return }
    kvObservation.record(observation, expectedRevision: revision)
  }

  func matchingKVPrecision(revision: UUID?, modelIdentity: String?) -> NativeKVPrecisionObservation? {
    guard let revision, !engaged, selection?.identity == modelIdentity else { return nil }
    return kvObservation.matching(expectedRevision: revision)
  }

  private func unloadOwned() async {
    if let identity = selection?.identity { await NativeLookasidePreparationAuthority.shared.invalidate(target: identity) }
    let releasedWeightBytes = residentLease?.bytes ?? 0
    await mlxBatchDriver?.waitUntilDrained()
    mlxBatchDriver = nil
    fusedDecodeModel = nil
    fusedDecodeTuning = nil
    w4a8PrefillStatus = nil
    mlxBatchSlots = 1
    mlxGPULayers = nil
    phasePricing = nil
    _ = kvObservation.begin()
    reuse.clear()
    fimPrefixCache.clear()
    wisp21PrefixCache.clear()
    await dropPairedText()
    releaseGGUFKept()
    ggufCounters = [:]
    ggufSpeculation = nil
    ggufSpeculationTelemetry = NativeGGUFSpeculationTelemetry()
    ggufDraftSelection = nil
    mtpRequestedDepth = nil; mtpUnavailable = nil; mtpTuningStale = nil
    ggufTopologySource = nil; ggufTopologyTuningStale = nil
    if let identity = ggufModel?.performance.cluster?.pskIdentity { ClusterCredentialStore.shared.forget(identity) }
    ggufModel?.closeCluster()
    ggufClusterPlacement = nil
    parsers = nil
    draft = nil
    dflashDraft = nil
    dsparkDraft = nil
    inkling2DSpark = nil
    mtpHeadDraft = nil
    clearMTP()
    sessionDraftHead = nil
    sessionDraftHeadSupported = false
    sessionDraftHeadUnsupportedReason = nil
    sessionDraftHeadGeometry = nil
    sessionDraftHeadLatestVerification = nil
    appliedAdapter = nil
    appliedAdapterBytes = 0
    adapterIdentity = nil
    if let identity = selection?.identity {
      EngineCompiledGraphCache.shared.release(owner: .init(model: identity, load: graphLoad))
    }
    isqReport = nil
    smeltReport = nil
    mlxVisionResidency?.shutdown()
    mlxVisionResidency = nil
    ggufVisionResidency?.shutdown()
    ggufVisionResidency = nil
    testingVisionResidency?.shutdown()
    testingVisionResidency = nil
    onDemandVisionActive = false
    guard container != nil || ggufModel != nil || mlxPoolLease != nil else { return }
    if let imageFeatures, let container {
      imageFeatures.clear()
      await NativeVLMFeatureCache.detach(from: container)
    }
    imageFeatures = nil
    ggufModel = nil
    batchLeases = []
    container = nil
    selection = nil
    loadedSteeringFile = nil
    loadedSteeringProbe = false
    contextFit = nil
    tokenizer = nil
    vocabulary = nil
    acceptsImages = false; acceptsVideo = false; videoModelType = nil
    kvPrecision = .float16
    asymmetricAllocation = nil
    asymmetricPrecision = nil
    kvCacheConfiguration = nil
    cacheLayoutTags = nil
    pairedTextCacheLayoutTags = nil
    promptLookupCacheTrimmable = false
    recurrentPromptReuse = false
    cacheMode = "upstream"
    pagedReservedPositions = nil
    pagedHotCacheMB = nil
    LabPagedKVModelAdapter.restoredHotTier = nil
    pagedTargetLayers = nil; pagedSpeculation = nil; pagedReceipt = nil
    Stream.gpu.synchronize()
    mlxPoolLease?.release()
    mlxPoolLease = nil
    stopResidencyHeartbeat()
    residentWeightsWired = false
    if let residentTicket { _ = await residentTicket.end() }
    residentTicket = nil
    residentLease = nil
    weightResidency = nil
    foldLearnedResidency()
    if let learnedResidency { NativeLearnedResidency.Registry.shared.end(learnedResidency) }
    learnedResidency = nil
    expertStore = nil
    // Row 2288: the next process may size an expert store before these wired pages return.
    NativeExpertStoreSizing.recordExit(
      releasedBytes: releasedWeightBytes, availableBytes: core.memoryStatus()?.availableBytes ?? 0)
  }


  // MARK: Prompt cache control (specs/orvlet-engine-cache-and-reasoning.md)

  private var cacheCost: KVCacheCost? {
    guard let selection else { return nil }
    return activeKVCacheCost(selection)
  }

  /// Row 2765: session-learned draft head inspection, attachment, detach, and idle round execution.
  struct SessionDraftHeadState: Sendable {
    let active: Bool
    let supported: Bool
    let unsupportedReason: String?
    let verificationMode: String?
  }

  private func inspectSessionDraftHeadSupport() async {
    guard let selection, let container, ggufModel == nil, selection.loader == .language,
      !acceptsImages, appliedAdapter == nil, kvPrecision == .float16, asymmetricPrecision == nil, kvCacheConfiguration == nil,
      mlxBatchSlots == 1 else {
      sessionDraftHeadSupported = false
      sessionDraftHeadUnsupportedReason = selection == nil ? nil : "Requires a serial full-precision MLX text model."
      sessionDraftHeadGeometry = nil
      sessionDraftHead = nil
      return
    }
    let check = await container.perform { context in
      NativeSessionDraftHeadRuntime.inspectTarget(context)
    }
    sessionDraftHeadSupported = check.supported
    sessionDraftHeadUnsupportedReason = check.reason
    sessionDraftHeadGeometry = check.supported ? (check.hiddenSize, check.vocabularySize) : nil
    guard check.supported else {
      sessionDraftHead = nil
      return
    }
    attachPersistedSessionDraftHeadIfEligible()
  }

  private func attachPersistedSessionDraftHeadIfEligible() {
    guard NativeDraftHeadSelfTraining.shared.enabled,
      sessionDraftHeadSupported,
      let selection,
      let geometry = sessionDraftHeadGeometry,
      draft == nil, mtp == nil, dflashDraft == nil, dsparkDraft == nil, mtpHeadDraft == nil else {
      sessionDraftHead = nil
      return
    }
    guard let store = NativeDraftHeadSelfTraining.shared.store,
      let loaded = store.loadVerifiedHead(
        for: selection.identity,
        expectedHiddenSize: geometry.hiddenSize,
        expectedVocabularySize: geometry.vocabularySize
      ) else {
      sessionDraftHead = nil
      return
    }
    let mode = NativeDraftHeadSpeculator.Verification(rawValue: loaded.manifest.verificationMode) ?? .exact
    sessionDraftHead = NativeAttachedSessionDraftHead(
      checkpointIdentity: selection.identity,
      hiddenSize: geometry.hiddenSize,
      vocabularySize: geometry.vocabularySize,
      head: loaded.head,
      verification: mode,
      manifest: loaded.manifest
    )
    NativeDraftHeadSelfTraining.shared.recordManifest(loaded.manifest)
  }

  func detachSessionDraftHead() {
    sessionDraftHead = nil
    sessionDraftHeadLatestVerification = nil
  }

  func reconcileSessionDraftHead(enabled: Bool) {
    if !enabled {
      detachSessionDraftHead()
    } else {
      attachPersistedSessionDraftHeadIfEligible()
    }
  }

  func sessionDraftHeadState() -> SessionDraftHeadState {
    let active = NativeDraftHeadSelfTraining.shared.enabled
      && sessionDraftHead != nil
      && sessionDraftHead?.checkpointIdentity == selection?.identity
      && draft == nil && mtp == nil && dflashDraft == nil && dsparkDraft == nil && mtpHeadDraft == nil
    return SessionDraftHeadState(
      active: active,
      supported: sessionDraftHeadSupported,
      unsupportedReason: sessionDraftHeadUnsupportedReason,
      verificationMode: active ? sessionDraftHead?.verification.rawValue : nil
    )
  }

  private func recordSessionDraftHeadVerification(_ telemetry: SpeculativeDecodingTelemetry) {
    sessionDraftHeadLatestVerification = NativeSpeculativeVerification(telemetry)
  }

  private func currentSessionDraftHeadBinding() -> NativeSessionDraftHeadBinding? {
    guard NativeDraftHeadSelfTraining.shared.enabled,
      let selection,
      let attached = sessionDraftHead,
      attached.checkpointIdentity == selection.identity,
      draft == nil, mtp == nil, dflashDraft == nil, dsparkDraft == nil, mtpHeadDraft == nil else { return nil }
    return NativeSessionDraftHeadBinding(
      checkpointIdentity: attached.checkpointIdentity,
      hiddenSize: attached.hiddenSize,
      vocabularySize: attached.vocabularySize,
      head: attached.head,
      verification: attached.verification,
      onVerification: { [weak self] telemetry in
        guard let self else { return }
        Task { await self.recordSessionDraftHeadVerification(telemetry) }
      },
      onFallback: { [weak self] in
        guard let self else { return }
        Task { await self.detachSessionDraftHead() }
      }
    )
  }

  func runSessionDraftHeadTrainingRound(
    checkpointIdentity: String,
    modelId: String,
    shouldContinue: @escaping @Sendable () -> Bool
  ) async -> NativeDraftHeadTrainingRoundOutcome? {
    guard !engaged,
      NativeDraftHeadSelfTraining.shared.enabled,
      sessionDraftHeadSupported,
      let selection, selection.identity == checkpointIdentity,
      let container,
      draft == nil, mtp == nil, dflashDraft == nil, dsparkDraft == nil, mtpHeadDraft == nil else { return nil }
    let samples = NativeDraftHeadSelfTraining.shared.corpus.samples(for: checkpointIdentity)
    guard samples.count >= 5 else { return nil }
    let previousManifest = NativeDraftHeadSelfTraining.shared.manifest(for: checkpointIdentity)
    let incumbentHead = sessionDraftHead?.checkpointIdentity == checkpointIdentity ? sessionDraftHead?.head : nil
    let existingVerification = sessionDraftHead?.verification
    let corpusTokens = NativeDraftHeadSelfTraining.shared.corpus.tokenCount(for: checkpointIdentity)
    let store = NativeDraftHeadSelfTraining.shared.store

    beginBusy()
    defer { finishOperation() }

    let step = await container.perform { context in
      NativeSessionDraftHeadRuntime.runRound(
        context: context,
        checkpointIdentity: checkpointIdentity,
        modelId: modelId,
        samples: samples,
        corpusTokens: corpusTokens,
        previousManifest: previousManifest,
        incumbentHead: incumbentHead,
        existingVerification: existingVerification,
        store: store,
        shouldContinue: shouldContinue
      )
    }
    guard let step else { return nil }
    NativeDraftHeadSelfTraining.shared.recordManifest(step.manifest)
    if let promoted = step.promotedHead, self.selection?.identity == checkpointIdentity,
      NativeDraftHeadSelfTraining.shared.enabled {
      sessionDraftHead = NativeAttachedSessionDraftHead(
        checkpointIdentity: checkpointIdentity,
        hiddenSize: step.manifest.hiddenSize,
        vocabularySize: step.manifest.vocabularySize,
        head: promoted,
        verification: step.verification,
        manifest: step.manifest
      )
    }
    return step.outcome
  }

  /// Row 2161: the loaded Flint model's retained prefill checkpoints (nil for any other model).
  func flintCheckpointStatus() async -> NativeFlintPrefixCheckpoints.Status? {
    guard let container else { return nil }
    return await container.perform { context in (context.model as? NativeFlintModel)?.checkpoints.status }
  }

  /// Row 2161: changes the loaded Flint model's checkpoint caps; nil for any other model.
  func configureFlintCheckpoints(enabled: Bool?, maximumCheckpoints: Int?, memoryCapBytes: UInt64?, clear: Bool)
    async -> NativeFlintPrefixCheckpoints.Status? {
    guard let container else { return nil }
    return await container.perform { context in
      guard let flint = (context.model as? NativeFlintModel)?.checkpoints else { return nil }
      if clear { flint.clear() }
      flint.configure(enabled: enabled, maximumCheckpoints: maximumCheckpoints, memoryCapBytes: memoryCapBytes)
      return flint.status
    }
  }

  /// The kept caches' statistics; `model`, `format` and the slot summary are filled by the host.
  func promptCacheStats() -> PromptCacheStats {
    if ggufModel != nil, ggufModel?.isBatched != true, let selection {
      // The rolling GGUF prompt cache: at most one kept context.
      let bytes = (try? selection.generationEstimate(tokens: selection.contextTokens).cacheBytes) ?? 0
      let partitions = ggufCounters.sorted { $0.value.lastUsed > $1.value.lastUsed }.prefix(64).map { id, counters in
        let kept = ggufKept?.partition == id ? ggufKept : nil
        return PromptCacheStats.Partition(id: id, retained: kept != nil, tokens: kept?.tokens ?? 0, bytes: kept == nil ? 0 : bytes,
          lastUsedAt: counters.lastUsed, requests: counters.requests, hits: counters.hits, misses: counters.misses,
          reusedTokens: counters.reused, promptTokens: counters.prompt)
      }
      let totals = ggufCounters.values.reduce((0, 0, 0, 0, 0)) { ($0.0 + $1.requests, $0.1 + $1.hits, $0.2 + $1.misses, $0.3 + $1.reused, $0.4 + $1.prompt) }
      return PromptCacheStats(enabled: promptReuseEnabled, model: nil, format: "gguf", cacheMode: cacheMode, maximumEntries: 1,
        entries: ggufKept == nil ? 0 : 1, tokens: ggufKept?.tokens ?? 0, bytes: ggufKept == nil ? 0 : bytes,
        requests: totals.0, hits: totals.1, misses: totals.2,
        hitRate: totals.1 + totals.2 == 0 ? nil : Double(totals.1) / Double(totals.1 + totals.2),
        reusedTokens: totals.3, promptTokens: totals.4, partitions: Array(partitions), slots: nil)
    }
    let cost = cacheCost
    let draftCost = draft.map { $0.selection.cacheGeometry?.cost(.float16) ?? KVCacheCost(bytesPerToken: $0.selection.kvBytesPerToken) }
    let draftBytes = draft?.reuse.retainedMemoryBytes { tokens in (try? draftCost?.bytes(tokens: tokens)) ?? 0 } ?? [:]
    var stats = reuse.stats(enabled: promptReuseEnabled, additionalBytes: draftBytes) { tokens in (try? cost?.bytes(tokens: tokens)) ?? 0 }
    stats.format = selection == nil ? nil : ggufModel != nil ? "gguf" : "mlx"
    stats.cacheMode = selection == nil ? nil : cacheMode
    return stats
  }

  /// The loaded model's parsers; the MLX vocabulary kind is read on first use.
  func parserInfo() -> EngineParsers.Loaded? {
    guard var info = parsers, let selection else { return nil }
    if ggufModel == nil {
      let vocabulary = structuredVocabulary(selection)
      info.structuredOutput = .init(method: "token-mask",
        vocabulary: vocabulary.map { $0.kind == .byteLevel ? "byte-level" : "sentencepiece" } ?? "unsupported",
        formats: EngineParsers.responseFormats)
    }
    return info
  }

  private func slotModel() throws -> LocalMLXModel {
    guard let selection else { throw EngineAPIFailure.conflict("No model is loaded. Load one in Orvlet first; cache routes never load models.") }
    guard ggufModel == nil, container != nil else {
      throw EngineAPIFailure.invalid("Cache slots are saved only for MLX models: the engine keeps no GGUF cache between requests.")
    }
    guard fullPrecisionUpstream else {
      throw EngineAPIFailure.invalid("Cache slots are saved only for the 16-bit key/value cache; this model is loaded with a quantized one.")
    }
    guard adapterIdentity == nil else {
      throw EngineAPIFailure.invalid("Cache slots are not saved for a model loaded with an adapter.")
    }
    return selection
  }

  /// Slots preserve an exact owner-produced key, never an arbitrary suffix or a nominal replacement.
  private func slotReuseKey(_ selection: LocalMLXModel, storedKey: String?) throws -> String {
    let key = storedKey ?? promptReuseKey(selection, chunk: nil)
    var chunks: [Int?] = [prefillChunk]
    if phasePricing != nil, appliedAdapter == nil, draft == nil, mtp == nil,
      kvPrecision == .float16, asymmetricPrecision == nil, kvCacheConfiguration == nil {
      let ceiling = max(1, min(prefillChunk ?? 2048, 2048))
      chunks += [ceiling, min(ceiling, 1024), min(ceiling, 512)].map { Optional($0) }
    }
    guard chunks.contains(where: { promptReuseKey(selection, chunk: $0) == key }) else {
      throw EngineAPIFailure.conflict("This slot has an incompatible prefill identity and is preserved unchanged. Load its original settings or save a fresh slot.")
    }
    return key
  }

  /// Saves a partition's kept cache to a slot (specs/orvlet-engine-cache-and-reasoning.md, "Saved
  /// cache slots").
  func saveSlot(name: String, partition: PromptCachePartition, slots: PromptCacheSlots, modelID: String) throws
    -> PromptCacheSlots.Info {
    guard !engaged else { throw failure("busy_service", "The Orvlet Engine is busy.") }
    if let ggufModel { return try saveGGUFSlot(name: name, partition: partition, slots: slots, modelID: modelID, model: ggufModel) }
    let selection = try slotModel()
    guard let entry = reuse.retained(partition), let boundary = entry.boundary else {
      throw EngineAPIFailure.notFound("This partition has no kept cache for the loaded model. Send a request with its prompt_cache_key or cache_salt first.")
    }
    guard !reuse.retainsRecurrentCheckpoints(partition) else {
      throw EngineAPIFailure.invalid("Cache slots are not saved for this model: its linear-attention layers keep a recurrent state that is kept in memory only.")
    }
    let key = try slotReuseKey(selection, storedKey: entry.key)
    try selection.validate()
    guard selection.vocabularySize == boundary.vocabularySize else {
      throw EngineAPIFailure.invalid("The loaded model does not declare a matching output vocabulary for a saved prompt boundary.")
    }
    beginBusy()
    defer { finishOperation() }
    let estimate = ((try? cacheCost?.bytes(tokens: entry.tokens.count)) ?? UInt64(entry.tokens.count) * selection.kvBytesPerToken) + boundary.bytes
    let metadata = [
      "orvlet.model": selection.identity, "orvlet.modelId": modelID, "orvlet.cacheMode": cacheMode,
      "orvlet.reuseKey": key,
      "orvlet.partition": partition.id, "orvlet.tokenCount": String(entry.tokens.count),
      "orvlet.boundaryPolicy": NativePromptBoundary.policy, "orvlet.vocabularySize": String(boundary.vocabularySize),
      "orvlet.prefillSchedule": boundary.schedule?.encoded ?? "none",
      "orvlet.tokens": entry.tokens.map(String.init).joined(separator: ","),
      "orvlet.createdAt": String(Date().timeIntervalSince1970),
    ]
    // A paged cache is written in the portable KVCacheSimple layout. Flattening its pages is a
    // second copy of the keys and values while the slot is written; reserve it first.
    let flattening = pagesKVCache
      ? try core.reserveModelMemory(NativeMemoryEstimate(scratchBytes: estimate), job: UUID().uuidString) : nil
    defer { withExtendedLifetime(flattening) {} }
    return try slots.save(name: name, cache: LabPagedKVModelAdapter.portable(entry.cache), metadata: metadata,
      estimatedBytes: estimate, boundary: boundary)
  }

  /// Installs a slot as its partition's kept cache. The loaded model, its cache mode and the
  /// partition must be exactly those the slot was saved with.
  func restoreSlot(name: String, partition: PromptCachePartition, slots: PromptCacheSlots) throws -> Int {
    guard !engaged else { throw failure("busy_service", "The Orvlet Engine is busy.") }
    if let ggufModel { return try restoreGGUFSlot(name: name, partition: partition, slots: slots, model: ggufModel) }
    let selection = try slotModel()
    try selection.validate()
    guard promptReuseEnabled else { throw EngineAPIFailure.conflict("Prompt reuse is off in this engine.") }
    let url = try slots.existing(name)
    let header = PromptCacheSlots.readMetadata(url)
    if header["orvlet.format"].map({ ["1", "2"].contains($0) }) == true
      || header["orvlet.boundaryPolicy"].map({ NativePromptBoundary.previousPolicies.contains($0) }) == true {
      throw EngineAPIFailure.conflict("This slot uses the previous prompt-cache policy and is preserved unchanged. Send the prompt and save a fresh slot before restoring it.")
    }
    guard header["orvlet.format"] == PromptCacheSlots.formatVersion,
      header["orvlet.boundaryPolicy"] == NativePromptBoundary.policy else {
      throw EngineAPIFailure.invalid("The slot \(name) was not written by this engine.")
    }
    guard header["orvlet.model"] == selection.identity, header["orvlet.cacheMode"] == cacheMode else {
      throw EngineAPIFailure.conflict("The slot \(name) was saved from another model or load settings (\(header["orvlet.modelId"] ?? "unknown")). Load that model to restore it.")
    }
    try NativePromptCacheRuntime.requireCurrent(header, slot: name)
    guard header["orvlet.partition"] == partition.id else {
      throw EngineAPIFailure.conflict("The slot \(name) belongs to another prompt_cache_key or cache_salt.")
    }
    let key = try slotReuseKey(selection, storedKey: header["orvlet.reuseKey"])
    let tokens = (header["orvlet.tokens"] ?? "").split(separator: ",").compactMap { Int($0) }
    guard !tokens.isEmpty, tokens.count == Int(header["orvlet.tokenCount"] ?? ""), tokens.count < selection.contextTokens else {
      throw EngineAPIFailure.invalid("The slot \(name) does not fit the loaded model's context.")
    }
    beginBusy()
    defer { finishOperation() }
    guard PromptCacheSlots.hasBoundaryState(header), let expectedVocabulary = Int(header["orvlet.vocabularySize"] ?? ""),
      let modelVocabulary = selection.vocabularySize, expectedVocabulary == modelVocabulary else {
      throw EngineAPIFailure.invalid("The saved slot has an incompatible prompt boundary.")
    }
    guard let encodedSchedule = header["orvlet.prefillSchedule"], encodedSchedule == "none"
      || NativePromptSchedule(encoded: encodedSchedule, tokens: tokens.count) != nil else {
      throw EngineAPIFailure.invalid("The saved slot has invalid prefill schedule provenance.")
    }
    let schedule = NativePromptSchedule(encoded: encodedSchedule, tokens: tokens.count)
    let plan = try PromptCacheSlotAdmission.inspect(url, metadata: header, vocabularySize: expectedVocabulary)
    let cost = cacheCost ?? KVCacheCost(bytesPerToken: selection.kvBytesPerToken)
    let retainedLease = try core.reserveModelMemory(NativeMemoryEstimate(
      cacheBytes: max(try cost.bytes(tokens: tokens.count), plan.cacheBytes), overheadBytes: plan.rowBytes), job: UUID().uuidString)
    let transientLease = try core.reserveModelMemory(NativeMemoryEstimate(
      scratchBytes: plan.payloadBytes, overheadBytes: plan.rowBytes), job: UUID().uuidString)
    defer { withExtendedLifetime(transientLease) {} }
    let snapshot = try loadPromptCacheSnapshot(url: url)
    var cache = snapshot.cache
    guard let row = snapshot.state?[NativePromptBoundaryRow.stateKey],
      let boundary = NativePromptBoundaryRow(row, vocabularySize: expectedVocabulary, schedule: schedule) else {
      throw EngineAPIFailure.invalid("The saved slot has an invalid prompt logit row.")
    }
    try plan.validateLoaded(cache, row: row, source: url)
    guard !cache.isEmpty, cache.allSatisfy({ $0.offset == tokens.count }) else {
      throw EngineAPIFailure.invalid("The slot \(name) is damaged: its cache does not match its tokens.")
    }
    if pagesKVCache { cache = LabPagedKVModelAdapter.paged(cache) }
    let installed = reuse.installAdmitted(key: key, partition: partition, tokens: tokens,
      cache: cache, boundary: boundary, lease: retainedLease)
    guard installed else {
      throw CoreFailure(code: "resource_pressure", message: "The memory governor refused the restored cache.")
    }
    return tokens.count
  }

  private func failure(_ code: String, _ message: String) -> CoreFailure {
    CoreFailure(code: code, message: message)
  }

  // MARK: GGUF slots (specs/orvlet-engine-gguf-cache-slots.md)

  /// The prefill batch a one-at-a-time GGUF turn uses; a kept context is reused only at this size.
  private var ggufBatchTokens: Int { max(512, prefillChunk ?? 0) }

  private func ggufSlotPreconditions(_ model: NativeGGUFModel) throws -> LocalMLXModel {
    guard let selection else { throw EngineAPIFailure.conflict("No model is loaded. Load one in Orvlet first; cache routes never load models.") }
    guard promptReuseEnabled else { throw EngineAPIFailure.conflict("Prompt reuse is off in this engine.") }
    guard !model.isBatched else { throw EngineAPIFailure.conflict("Saved cache slots are unavailable for batched GGUF models.") }
    guard adapterIdentity == nil else {
      throw EngineAPIFailure.invalid("Cache slots are not saved for a model loaded with an adapter.")
    }
    try selection.validate()
    return selection
  }

  /// Copies the partition's kept llama.cpp context (sequence state and exact token history).
  private func saveGGUFSlot(name: String, partition: PromptCachePartition, slots: PromptCacheSlots, modelID: String,
    model: NativeGGUFModel) throws -> PromptCacheSlots.Info {
    let selection = try ggufSlotPreconditions(model)
    guard ggufKept?.partition == partition.id else {
      throw EngineAPIFailure.notFound("This partition has no kept GGUF cache. Send a request with its prompt_cache_key or cache_salt first.")
    }
    beginBusy()
    defer { finishOperation() }
    let info = try model.cacheSlotStateInfo(partition: partition.id)
    // The exported copy is transient memory beside the kept context.
    let transient = try core.reserveModelMemory(NativeMemoryEstimate(scratchBytes: UInt64(info.bytes)), job: UUID().uuidString)
    defer { withExtendedLifetime(transient) {} }
    let exported = try model.exportCacheSlotState(partition: partition.id, info: info)
    let metadata = [
      "orvlet.model": selection.identity, "orvlet.modelId": modelID,
      "orvlet.runtimeRevision": NativeGGUFModel.revision, "orvlet.cacheMode": "gguf-metal-fresh-kv",
      "orvlet.kvType": "fp16", "orvlet.partition": partition.id,
      "orvlet.contextTokens": String(info.contextTokens), "orvlet.batchTokens": String(info.batchTokens),
      "orvlet.flashAttention": model.flashAttention.rawValue, "orvlet.contextShift": String(contextShift),
      "orvlet.createdAt": String(Date().timeIntervalSince1970),
    ]
    return try slots.saveGGUF(name: name, state: exported.state, tokens: exported.tokens, metadata: metadata)
  }

  /// Installs a GGUF slot as the partition's kept context. Every identity field is checked before the
  /// state payload is read; llama.cpp installs into a fresh candidate context and replaces the kept
  /// one only after the state and its last position are verified.
  private func restoreGGUFSlot(name: String, partition: PromptCachePartition, slots: PromptCacheSlots,
    model: NativeGGUFModel) throws -> Int {
    let selection = try ggufSlotPreconditions(model)
    _ = try slots.existing(name)
    let metadata = PromptCacheSlots.readMetadata(try slots.file(name))
    guard metadata["orvlet.backend"] == "gguf" else {
      throw EngineAPIFailure.invalid("The slot \(name) holds an MLX cache; it cannot be restored into a GGUF model.")
    }
    let header = try slots.inspectGGUF(name)
    let stored = header.metadata
    guard stored["orvlet.model"] == selection.identity, stored["orvlet.runtimeRevision"] == NativeGGUFModel.revision else {
      throw EngineAPIFailure.conflict("The slot \(name) was saved from another model or runtime (\(stored["orvlet.modelId"] ?? "unknown")). Load that model to restore it.")
    }
    guard stored["orvlet.partition"] == partition.id else {
      throw EngineAPIFailure.conflict("The slot \(name) belongs to another prompt_cache_key or cache_salt.")
    }
    guard let contextTokens = Int(stored["orvlet.contextTokens"] ?? ""), contextTokens == selection.contextTokens,
      let batchTokens = Int(stored["orvlet.batchTokens"] ?? ""), batchTokens == ggufBatchTokens,
      stored["orvlet.flashAttention"] == model.flashAttention.rawValue,
      stored["orvlet.contextShift"] == String(contextShift) else {
      throw EngineAPIFailure.conflict("The slot \(name) was saved with other context, prefill, flash-attention or context-shift settings. Load those settings to restore it.")
    }
    let vocabulary = model.vocabularySize
    guard vocabulary > 0, header.tokens.allSatisfy({ $0 >= 0 && Int($0) < vocabulary }) else {
      throw EngineAPIFailure.invalid("The slot \(name) contains a token outside the loaded vocabulary.")
    }
    beginBusy()
    defer { finishOperation() }
    // The restored context needs the same reservation as a turn; the payload is transient beside it.
    let lease = try core.reserveModelMemory(selection.generationEstimate(tokens: selection.contextTokens), job: UUID().uuidString)
    let transient = try core.reserveModelMemory(NativeMemoryEstimate(scratchBytes: UInt64(header.payloadBytes)), job: UUID().uuidString)
    defer { withExtendedLifetime(transient) {} }
    let state = try slots.readGGUFState(header)
    try model.restoreCacheSlotState(partition: partition.id, contextTokens: contextTokens, batchTokens: batchTokens,
      state: state, tokens: header.tokens)
    // llama.cpp freed any previously kept context when it adopted the candidate.
    ggufKept = (partition.id, header.tokens.count, lease)
    return header.tokens.count
  }
}

extension NativeMLXEngine {
  /// A video is checked by AVFoundation before any model work, and planned for the loaded model: a
  /// bounded frame count and size, which admission charges (specs/orvlet-engine-vision.md, "Video
  /// input"). Every path that renders a video (generation and the token utilities) calls this first;
  /// `NativeChatInput.userInput` refuses a video without a plan.
  func planVideos(_ request: LocalInferenceRequest) async throws {
    for video in request.messages.flatMap(\.videos) {
      try await video.check()
      video.plan = LocalVideoInput.plan(modelType: videoModelType ?? "", duration: video.duration ?? LocalVideoInput.maximumSeconds)
    }
  }

  /// Validates raw audio against the active unified-audio checkpoint and its actual processor
  /// configuration before turn admission or prompt rendering. The pinned VLM processor does not
  /// currently materialize UserInput audio, so NativeAPIGeneration owns its LMInput adapter.
  func planAudios(_ request: LocalInferenceRequest) async throws {
    let audios = request.messages.flatMap(\.audios)
    guard audios.count <= EngineAudioInput.maximumAudioParts else {
      throw LocalAPIInputError.invalid("The Orvlet Engine accepts one audio input per request.")
    }
    guard let audio = audios.first else { return }
    guard request.rawPrompt == nil else {
      throw LocalAPIInputError.invalid("Audio input is supported only in chat-completion user messages, not raw prompts.")
    }
    guard !EngineImageInput.hasVideo(request) else {
      throw LocalAPIInputError.invalid("The Orvlet Engine does not accept audio and video together in one request.")
    }
    guard let selection, acceptsImages, container != nil else {
      throw CoreFailure(code: "unavailable_capability", message: "The loaded model does not support audio input; load an audio-capable Gemma 4 model through the MLX vision loader.")
    }
    let modelURL = selection.directory.appendingPathComponent("config.json")
    guard let modelConfiguration = HubModelFiles.json(modelURL),
      let modelType = modelConfiguration["model_type"] as? String,
      modelType == "gemma4_unified" || EngineAudioInput.hasConformerAudio(modelConfiguration) else {
      throw CoreFailure(code: "unavailable_capability", message: "The loaded model does not support audio input.")
    }
    // Gemma 4 Unified uses its unified processor; the Gemma 4 conformer tower (row 586) the Gemma 4 one.
    let processorClass = modelType == "gemma4_unified" ? "Gemma4UnifiedProcessor" : "Gemma4Processor"
    let processorURL = ["preprocessor_config.json", "processor_config.json"].lazy
      .map { selection.directory.appendingPathComponent($0) }
      .first { FileManager.default.fileExists(atPath: $0.path) }
    guard let processorURL, let processorConfiguration = HubModelFiles.json(processorURL),
      (processorConfiguration["processor_class"] as? String).map({ $0 == processorClass }) ?? true else {
      throw CoreFailure(code: "unavailable_capability", message: "The loaded model does not have a usable Gemma 4 audio processor configuration.")
    }
    if !request.messages.flatMap(\.images).isEmpty, modelConfiguration["vision_config"] == nil {
      throw CoreFailure(code: "unavailable_capability", message: "This audio model does not support image input alongside audio.")
    }
    let plan = try audio.validateAndPlan(modelConfiguration: modelConfiguration, processorConfiguration: processorConfiguration)
    guard let tokenizer,
      [plan.audioTokenID, plan.beginAudioTokenID, plan.endAudioTokenID].allSatisfy({ tokenizer.convertIdToToken($0) != nil }) else {
      throw CoreFailure(code: "unavailable_capability", message: "The loaded tokenizer does not expose the Gemma 4 Unified audio token IDs.")
    }
  }
}

extension NativeMLXEngine {
  /// The `model_type` of an MLX model folder's configuration.
  static func modelType(_ directory: URL) -> String? {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")), data.count <= 1024 * 1024,
      let config = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    return config["model_type"] as? String
  }
}
