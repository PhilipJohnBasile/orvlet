// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Takes the request routing, snapshot-delta streaming and on-request loading ideas of the earlier project's
// LocalModelResponder.swift and LocalAPIModelHost.swift (Copyright 2026 Philip John Basile,
// Apache-2.0), rewritten for independently owned resident model slots.

import Foundation
import MLX

/// What the engine reports about itself on the control channel (`status`).
/// Control `fusedDecodeSources` reply.
struct EngineFusedDecodeSources: Codable, Sendable, Equatable {
  struct Kernel: Codable, Sendable, Equatable {
    let name: String
    let sha256: String
    let bytes: Int
    let source: String
  }
  let kernels: [Kernel]
}

struct EngineStatus: Codable, Sendable, Equatable {
  struct LoadedModel: Codable, Sendable, Equatable {
    let id: String
    let name: String
    let format: String
    let contextTokens: Int
    let trainedContextTokens: Int?
    let weightsBytes: UInt64
    let loadedAt: Double
    let loadSeconds: Double
    let supportsTools: Bool
    /// Load settings: key/value precision in bits (16, 8 or 4) and the context the load asked for
    /// (nil when it took the longest that fits).
    var kvBits: Int? = nil
    var observedKVPrecision: NativeKVPrecisionObservation? = nil
    /// Explicit MLX cache strategy, present only when a named mode was selected.
    var kvCacheMode: String? = nil
    /// Explicit asymmetric KV-cache settings when configured (specs/asymmetric-kv-and-snapmla.md, row 3270).
    var kvKeyBits: Int? = nil
    var kvValueBits: Int? = nil
    var kvValueMode: String? = nil
    /// Optional VLM image token ceiling and GGUF -b / -ub batching controls (specs/vision-ocr-preset-and-gguf-batching.md, row 3272).
    var maxImageTokens: Int? = nil
    var ggufBatchSize: Int? = nil
    var ggufMicroBatchSize: Int? = nil
    /// Row 2452: the GPU power cap this model applies while its requests run, in watts.
    var powerLimitWatts: Int? = nil
    /// True when the MLX cache is paged (`pagedKVCache`), with the pages held now
    /// (specs/orvlet-engine-paged-kv-row-1121.md).
    var pagedKVCache: Bool? = nil
    var kvLivePages: Int? = nil
    /// Index pages the paged cache reserved for the whole serving context at load (row 2401).
    var kvReservedPages: Int? = nil
    /// Paged KV hot tier (row 2532): the load's resident budget in megabytes, the key/value bytes
    /// resident and spilled now, and the tier's read/write counters since load.
    var kvHotCacheMB: Int? = nil
    var kvResidentBytes: Int? = nil
    var kvPeakResidentBytes: Int? = nil
    var kvSpilledBytes: Int? = nil
    var kvSpill: LabPagedKVSpillCounters.Values? = nil
    var requestedContextTokens: Int? = nil
    /// Presets and draft models (specs/orvlet-engine-runtime-parity.md): the alias the load came from,
    /// whether the model is pinned, its idle time, and the draft model with its acceptance so far.
    var alias: String? = nil
    var keepLoaded: Bool? = nil
    var idleUnloadSeconds: Int? = nil
    var draftModel: String? = nil
    var draftTokens: Int? = nil
    var draftAcceptance: Double? = nil
    /// A DSpark draft's cumulative acceptance statistics (specs/orvlet-engine-dspark-speculation-row1583.md).
    var dspark: NativeDSparkStatusSummary? = nil
    /// Row 2435: a block-diffusion model's denoising steps per block and confidence threshold.
    var denoisingSteps: Int? = nil
    var denoisingThreshold: Double? = nil
    var mtpDepth: Int? = nil
    var mtpAcceptance: Double? = nil
    /// The installed Gemma 4 assistant drafting for this target (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md).
    var mtpAssistant: String? = nil
    /// A requested MTP depth this load does not use and why: the GGUF has no MTP layers
    /// (`mtpUnavailable`), or a tuned depth was measured on another Mac or other model files
    /// (`mtpTuningStale`: device | model).
    var mtpRequestedDepth: Int? = nil
    var mtpUnavailable: String? = nil
    var mtpTuningStale: String? = nil
    /// GGUF self-speculation strategy and the share of its proposals the target accepted
    /// (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md).
    var selfSpeculation: String? = nil
    var selfSpeculationAcceptance: Double? = nil
    /// Latest completed speculative decode counts for this exact loaded model snapshot.
    var speculativeVerification: NativeSpeculativeVerification? = nil
    /// The trained adapter applied at load (specs/train-and-export.md), and the base model it names.
    var adapter: String? = nil
    /// Stacked adapters with weights (specs/train-and-export.md, "Stacked adapters").
    var adapters: [NativeAdapterWeight]? = nil
    /// GGUF continuous batching slots the load asked for (specs/orvlet-engine-serving.md).
    var parallel: Int? = nil
    /// Flash attention the load asked for: auto, on or off (specs/orvlet-engine-runtime-parity.md).
    var flashAttention: String? = nil
    /// The attention kernel that setting resolved to in an executed graph (GGUF; specs/metal-flash-attention-toggle.md).
    var attentionKernel: NativeAttentionKernel? = nil
    /// Prompt tokens per prefill forward when the load chose it.
    var prefillChunk: Int? = nil
    /// GGUF context shift is on (specs/orvlet-engine-context-shift.md).
    var contextShift: Bool? = nil
    /// MLX compiled sampling graphs are on for this model (specs/orvlet-engine-compiled-graph-cache-row-1111.md).
    var compiledGraphs: Bool? = nil
    /// Batch-invariant results are on for this parallel MLX load (row 1691).
    var batchInvariant: Bool? = nil
    /// GGUF performance controls (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md): the
    /// requested Metal layers (nil all), the layers llama.cpp placed on Metal and the model's layers,
    /// the effective worker threads, and memory mapping and locking as requested.
    var gpuLayers: Int? = nil
    var offloadedLayers: Int? = nil
    var layerCount: Int? = nil
    var cpuThreads: Int? = nil
    var mmap: String? = nil
    var mlock: Bool? = nil
    /// Device topology (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md): decoder layers on
    /// CPU buffers and the host/Metal weight buffer bytes llama.cpp allocated.
    var cpuLayers: Int? = nil
    var hostWeightBytes: UInt64? = nil
    var metalWeightBytes: UInt64? = nil
    /// `preset` or `file`, and why a tuned layer map was not used (`device` or `model`).
    var topologySource: String? = nil
    var topologyTuningStale: String? = nil
    /// A GGUF cluster load's placement across this Mac and the paired workers
    /// (specs/orvlet-engine-distributed-inference-v153-row1197.md, row 502).
    var clusterPlacement: NativeClusterPlacement? = nil
    /// Adaptive draft length (same spec, section 2) and the mean draft tokens per round.
    var draftMinContinueProbability: Double? = nil
    var draftMinTokens: Int? = nil
    /// In-situ quantization applied at load (specs/orvlet-engine-in-situ-quantization-row-1207.md).
    var isq: NativeInSituQuantization.Report? = nil
    /// Smelt partial-expert loading: resident and total experts (specs/vmlx-model-conversions.md).
    var smelt: NativeSmelt.Report? = nil
    var draftMeanTokens: Double? = nil
    /// Qualified paged speculation (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md).
    var pagedSpeculation: NativePagedSpeculationStatus? = nil
    /// MLX weight admission (row 1269, specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md):
    /// `resident` or `streaming-routed-experts`, the weight bytes the memory budget reserved and the
    /// routed-expert bytes that can page from the mapped files.
    var weightResidency: String? = nil
    var reservedWeightBytes: UInt64? = nil
    var streamableExpertBytes: UInt64? = nil
    /// The bounded routed-expert cache of a streaming load: capacity, resident bytes and experts,
    /// hits, misses, bytes read from SSD and evictions since the load.
    var expertCache: NativeJANGHExpertStore.Statistics? = nil
    /// The fused one-token decode of this load (specs/orvlet-engine-megakernel-decode-row-1582.md,
    /// "Load option and kernel sources"); nil when it is not installed.
    var fusedDecode: FusedDecode? = nil
    /// Opt-in W4A8 prefill status and logit-difference safety gate receipt (row 2152); nil when no model is loaded.
    var w4a8Prefill: NativeW4A8Prefill.Status? = nil
    /// Dynamic on-demand vision encoder residency telemetry (`specs/on-demand-vision-residency.md`).
    var visionResidency: OnDemandVisionResidencyTelemetry? = nil
  }
  struct FusedDecode: Codable, Sendable, Equatable {
    struct Kernel: Codable, Sendable, Equatable {
      let name: String
      let sha256: String
      let bytes: Int
    }
    let tuning: MegakernelDecode.Tuning
    let kernels: [Kernel]
    let fusedForwards: Int
    let baseForwards: Int
  }
  struct Memory: Codable, Sendable, Equatable {
    let budgetBytes: UInt64
    let availableBytes: UInt64
    let reservedBytes: UInt64
    /// Reservations outside Metal's working set (GGUF layers on the CPU).
    var reservedHostBytes: UInt64? = nil
    let mlxActiveBytes: Int
    let mlxCacheBytes: Int
    let mlxPeakBytes: Int
    var mlxMemoryLimitBytes: Int? = nil
    var mlxCacheLimitBytes: Int? = nil
    let processFootprintBytes: UInt64?
    let physicalBytes: UInt64
    /// The loaded model's key/value cache (engine monitor; an estimate, see NativeMLXStatus).
    var kvCacheBytes: UInt64? = nil
    /// Bytes held by the loaded model's tensor buffers (weights only), reported apart from the
    /// key/value cache and scratch (row 2449). Nil when no model is loaded.
    var modelTensorBytes: UInt64? = nil
    /// MLX memory in use beyond tensor buffers and the key/value cache: working buffers (row 2449).
    var scratchBytes: UInt64? = nil
    /// This process's cumulative storage reads and page-ins since it started (row 1269), so a
    /// client can measure the I/O of a turn whose routed experts stream from SSD.
    var processDiskReadBytes: UInt64? = nil
    var processPageIns: UInt64? = nil
  }
  struct Conditions: Codable, Sendable, Equatable {
    /// 0 normal, 1 warning, 2 critical.
    let memoryPressure: UInt32
    /// 0 nominal … 3 critical.
    let thermalState: UInt32
    let lowPowerMode: Bool
  }
  /// Row 3010: the detected chip and the tuned defaults this engine applies. `simulated` is true
  /// when `ORVLET_SIMULATED_CHIP` supplied the profile; the UI labels it.
  struct Chip: Codable, Sendable, Equatable {
    let name: String
    let family: String
    let tier: String
    let isMacBookNeo: Bool
    let simulated: Bool
    let gpuCores: Int?
    let memoryBytes: UInt64?
    let tuning: ChipTuning
    var perfLevel0Name: String? = nil
    var perfLevel1Name: String? = nil
    var hardwareCapabilities: ChipProfile.HardwareCapabilities? = nil
  }
  /// `idle` (nothing loaded), `loading`, `ready`, `busy`.
  let state: String
  let model: LoadedModel?
  let loadingModel: String?
  let embeddingModel: String?
  let memory: Memory
  let conditions: Conditions
  /// Row 3010: the detected chip and its tuned defaults; nil only from an older engine.
  var chip: Chip? = nil
  let requestsServed: Int
  let requestsWaiting: Int
  let promptReuse: Bool
  let retainedPromptTokens: Int
  let lastReusedPromptTokens: Int
  let idleUnloadSeconds: Int
  /// Seconds since this engine process started its model host (row 2713).
  let uptimeSeconds: Int
  /// Row 2544: the free-memory margin the router keeps before a new load; nil or zero is off.
  var freeMemoryMarginBytes: UInt64? = nil
  /// Row 2544: models the router unloaded before a load to keep the margin free.
  var marginEvictions: Int = 0
  /// Row 2544: the latest model unloaded for the margin.
  var lastMarginEviction: String? = nil
  let lastError: String?
  /// Orvlet's models folder, where downloads are installed (Model library).
  var modelsDirectory: String? = nil
  var libraryFolders: [EngineLibraryFolder]? = nil
  var libraryFolderStatus: [EngineLibraryFolderStatus]? = nil
  /// Presets that could not be used, and why.
  var presetErrors: [String]? = nil
  /// The image model loaded now (specs/orvlet-engine-images.md).
  var imageModel: String? = nil
  /// Background requests among those waiting (specs/orvlet-engine-serving.md).
  var waitingBackground: Int? = nil
  /// Continuous batching of a GGUF model loaded with `parallel` slots.
  var batching: EngineBatchingStatus? = nil
  /// Sealed cold snapshots: whether they are required and the id of the key the engine holds (the
  /// key itself is never reported).
  var promptCacheEncryption: PromptCacheEncryptionStatus? = nil
  /// Row 2606: the cold prompt cache on disk; nil while the tier is off.
  var promptCacheDisk: PromptCacheDiskStatus? = nil
  /// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md): live status of local idle draft-head training.
  struct DraftHeadSelfTrainingStatus: Codable, Sendable, Equatable {
    let enabled: Bool
    /// `disabled`, `idle`, `training`, or `paused`.
    let state: String
    let modelId: String?
    let checkpointIdentity: String?
    let supported: Bool
    let unsupportedReason: String?
    let corpusSamples: Int
    let corpusTokens: Int
    let corpusDiskBytes: UInt64
    let roundsCompleted: Int
    let baselineAcceptance: Double?
    let shippedAcceptance: Double?
    let acceptanceDelta: Double?
    let lastRoundAcceptance: Double?
    let activeDraftHead: Bool
    let verificationMode: String?
    let liveProposed: Int
    let liveAccepted: Int
    let storedCheckpoints: Int
    let storedDiskBytes: UInt64
  }
  /// Row 2539: what the RAM prefix cache gave back on memory-pressure events.
  var promptCachePressure: PromptCachePressureStatus? = nil
  /// Row 2765: local idle draft-head self-training state, corpus counts, acceptance delta, and active head.
  var draftHeadSelfTraining: DraftHeadSelfTrainingStatus? = nil
  /// Hybrid ANE + GPU accelerator status and telemetry (specs/hybrid-ane-gpu-acceleration.md).
  var hybridAcceleration: NativeHybridANEGPUAccelerator.Status? = nil
  /// Resident chat slots currently held by the router (specs/orvlet-engine-runtime-parity.md).
  var residentSlots: [EngineResidentSlot]? = nil
  /// Dedicated pinned FIM sidecar residency status (row 3360, specs/orvlet-engine.md, "FIM sidecar slot").
  var fimSidecar: EngineFIMSidecarSlot.Status? = nil
  /// The process's arithmetic serving profile (`--profile exact|fast`, row 3357).
  var servingProfile: EngineServingProfileMetadata? = EngineServingProfile.active.metadata
}

extension EngineStatus {
  /// Row 2449 (callers and tests use this spelling); the implementation lives on the Host.
  static func tensorBufferBytes(
    weightsBytes: UInt64, hostBytes: UInt64?, metalBytes: UInt64?, mlxActiveBytes: Int, kvCacheBytes: UInt64?
  ) -> (tensor: UInt64, scratch: UInt64) {
    EngineModelHost.tensorBufferBytes(weightsBytes: weightsBytes, hostBytes: hostBytes, metalBytes: metalBytes,
      mlxActiveBytes: mlxActiveBytes, kvCacheBytes: kvCacheBytes)
  }
}

struct PromptCacheDiskStatus: Codable, Sendable, Equatable {
  let maxBytes: UInt64
  let usedBytes: UInt64
  let files: Int
}

struct PromptCachePressureStatus: Codable, Sendable, Equatable {
  let releases: Int
  let lastReleasedBytes: UInt64
  let totalReleasedBytes: UInt64
  /// 1 warning, 2 critical; 0 before any event.
  let lastLevel: UInt32
  let lastAt: Double?
}

struct PromptCacheEncryptionStatus: Codable, Sendable, Equatable {
  let required: Bool
  let keyId: String?
}

enum EngineModelStatusProjection {
  /// A status result may complete after the Host has selected a different resident model.
  /// Never attach an old Engine generation's tracker to the new model snapshot.
  static func speculativeVerification(engineModelIdentity: String?, residentModelIdentity: String,
    summary: NativeSpeculativeVerification?) -> NativeSpeculativeVerification? {
    guard engineModelIdentity == residentModelIdentity else { return nil }
    return summary
  }
}

/// One admitted request's turn.
struct EngineRequestTurn: Sendable {
  let modelID: String
  let identity: String
  let shared: Bool
  let engine: NativeMLXEngine
  /// Row 2452: the loaded model's GPU power cap for this request, in watts.
  var powerLimitWatts: Int? = nil
  var restoreProfile: NativeLoadProfile? = nil
  var alias: String? = nil
  /// Row 3360: scheduler lane held by this turn (`controlLaneID` in single-slot mode or model id in dual-slot mode).
  var lane: String = EngineStepScheduler.controlLaneID
  /// Row 3360: whether this turn executes on the primary coding agent slot or the pinned FIM sidecar slot.
  var slotRole: EngineSlotRole = .primary
}

final class EngineTurnWaiterCancellation: @unchecked Sendable {
  private let lock = NSLock()
  private var waiterID: UInt64?
  private var cancellationRequested = false
  private var removedBeforeAdmission = false

  func install(_ id: UInt64) -> Bool {
    lock.withLock {
      waiterID = id
      return cancellationRequested
    }
  }

  func requestCancellation() -> UInt64? {
    lock.withLock {
      cancellationRequested = true
      return waiterID
    }
  }

  func markRemovedBeforeAdmission() {
    lock.withLock { removedBeforeAdmission = true }
  }

  var wasRemovedBeforeAdmission: Bool { lock.withLock { removedBeforeAdmission } }
}

/// What the GGUF batcher is doing (specs/orvlet-engine-serving.md).
struct EngineBatchingStatus: Codable, Sendable, Equatable {
  let slots: Int
  let running: Int
  let waiting: Int
  let peak: Int
  let steps: Int
  let sharedSteps: Int
  let sharedPromptTokens: Int
  let sharesPrefixes: Bool
  /// What creating the batched context added to the process footprint (measured at load).
  var allocatedBytes: UInt64? = nil
  /// MLX: request rows summed over all decode steps (divided by `steps`, the mean batch width).
  var decodeRows: Int? = nil
  /// MLX: prompt chunks and other single-request forwards, each run alone between decode steps.
  var exclusiveForwards: Int? = nil
  /// MLX: shared speculative verify (or hybrid decode) forwards that carried more than one row.
  var sharedVerifySteps: Int? = nil
  /// MLX: request rows summed over shared verify forwards.
  var verifyRows: Int? = nil
  /// MLX: widest shared verify forward.
  var peakVerifyRows: Int? = nil
  /// GGUF: the key/value page pool after the last step (specs/orvlet-engine-gguf-kv-pages-row-1206.md).
  var kvPool: EngineKVPoolStatus? = nil
}

/// The GGUF key/value page pool, read from llama.cpp's cell metadata (counts only; no tokens or text).
struct EngineKVPoolStatus: Codable, Sendable, Equatable {
  let pageTokens: Int
  let poolTokens: Int
  let paging: Bool
  let cells: Int
  let usedCells: Int
  let freeCells: Int
  /// Cells held by more than one sequence (shared prompt prefixes).
  let sharedCells: Int
  /// Cells up to the last used one, which attention reads; `holes` are free cells inside it.
  let span: Int
  let holes: Int
  let pagesUsed: Int
  let peakUsedCells: Int
  let pagedOut: Int
  let pagedIn: Int
  let pagedOutBytes: UInt64
  let waitingPagedOut: Int
  /// Tests only: page-ins read back and compared byte for byte.
  var pagedInVerified: Int? = nil
  var pagedInMismatched: Int? = nil
  var pagedInMismatchDetail: String? = nil

  init?(json object: [String: Any]) {
    func int(_ key: String) -> Int? { (object[key] as? NSNumber)?.intValue }
    guard let pageTokens = int("pageTokens"), let poolTokens = int("poolTokens"), let cells = int("cells"),
      let usedCells = int("usedCells"), let freeCells = int("freeCells"), let sharedCells = int("sharedCells"),
      let span = int("span"), let holes = int("holes"), let pagesUsed = int("pagesUsed"),
      let peakUsedCells = int("peakUsedCells"), let pagedOut = int("pagedOut"), let pagedIn = int("pagedIn"),
      let pagedOutBytes = (object["pagedOutBytes"] as? NSNumber)?.uint64Value, let waiting = int("waitingPagedOut")
    else { return nil }
    self.pageTokens = pageTokens; self.poolTokens = poolTokens; self.paging = object["paging"] as? Bool ?? false
    self.cells = cells; self.usedCells = usedCells; self.freeCells = freeCells; self.sharedCells = sharedCells
    self.span = span; self.holes = holes; self.pagesUsed = pagesUsed; self.peakUsedCells = peakUsedCells
    self.pagedOut = pagedOut; self.pagedIn = pagedIn; self.pagedOutBytes = pagedOutBytes; self.waitingPagedOut = waiting
    self.pagedInVerified = int("pagedInVerified"); self.pagedInMismatched = int("pagedInMismatched")
    self.pagedInMismatchDetail = object["pagedInMismatchDetail"] as? String
  }
}

/// A Boolean option that decodes as false when its key is absent, as its specification requires.
@propertyWrapper
struct AbsentAsFalse: Codable, Sendable, Equatable {
  var wrappedValue: Bool
  init(wrappedValue: Bool) { self.wrappedValue = wrappedValue }
  init(from decoder: any Decoder) throws { wrappedValue = try decoder.singleValueContainer().decode(Bool.self) }
  func encode(to encoder: any Encoder) throws {
    var container = encoder.singleValueContainer()
    try container.encode(wrappedValue)
  }
}

extension KeyedDecodingContainer {
  func decode(_ type: AbsentAsFalse.Type, forKey key: Key) throws -> AbsentAsFalse {
    try decodeIfPresent(type, forKey: key) ?? AbsentAsFalse(wrappedValue: false)
  }
}

/// Settings Main passes in `hello`.
struct EngineOptions: Codable, Sendable, Equatable {
  var idleUnloadSeconds: Int = 900
  var promptReuse: Bool = true
  /// Opt-in for the engine-owned cold prompt-cache tier; absent/false stays memory-only.
  @AbsentAsFalse var automaticPromptCachePersistence: Bool = false
  /// Row 2606: size cap of the cold tier in bytes; absent keeps the engine maximum (16 GB).
  var automaticPromptCacheMaxBytes: UInt64? = nil
  /// Opt-in: seal cold-tier snapshots with the key Main sends in `promptCacheKeySet`
  /// (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold snapshots"). Without that key the
  /// cold tier is inactive; it never falls back to plaintext.
  @AbsentAsFalse var automaticPromptCacheEncryption: Bool = false
  /// Opt-in (row 2531): keep a hybrid model's float32 recurrent-state checkpoints as bfloat16, half the bytes. A restored
  /// state is then bfloat16-accurate, within tolerance of float32 rather than bit-identical (specs/native-recurrent-state-bf16-row2531.md).
  @AbsentAsFalse var recurrentStateBF16: Bool = false
  /// Row 2533: size in MiB of the bounded row cache of a streamed n-gram (PLE) table; 0 loads the whole table
  /// (the `off` mode). Absent keeps the environment value or the 64 MiB default (specs/qwen4-exp-architecture.md).
  var pleRowCacheMiB: Int? = nil
  /// Opt-in: Stable Diffusion VAE decoding runs its convolutions through the Apple tensor bridge
  /// (specs/orvlet-engine-apple-tensor-bridge.md). Off by default: it was not measured faster.
  @AbsentAsFalse var appleTensorBridgeImageDecoding: Bool = false
  /// Opt-in per-request metrics file (row 2268): an absolute path; absent writes nothing.
  var metricsFile: String? = nil
  /// API-wide automatic context-overflow compaction for chat requests (row 2017). Off keeps the
  /// refusal and measures nothing; a request may also turn it on with `orvlet_compaction`.
  @AbsentAsFalse var apiCompaction: Bool = false
  /// The most pixels one image is given to the model with, applied to the next request even while
  /// the engine runs (row 2637). Absent means the default of 1,048,576; a value outside
  /// 65,536...4,194,304 is refused at `hello` and `configure`.
  var imageMaxPixels: Int? = nil
  /// Server-run web research for API chat requests (row 2021). Off means no resolve, connect or read.
  @AbsentAsFalse var apiResearch: Bool = false
  var researchProvider: String? = nil
  var researchEndpoint: String? = nil
  /// Row 2765 opt-out: `false` stops recording finished turns for idle draft-head training and drops what was kept.
  /// Absent keeps the default (on); training data stays in memory on this machine.
  var draftHeadSelfTraining: Bool? = nil
  /// Browser origins allowed to call the local API with the key (row 2375).
  var trustedOrigins: [String]? = nil
  var memoryLimitBytes: Int? = nil
  var cacheLimitBytes: Int? = nil
  var wiredLimitBytes: Int? = nil
  /// Row 2544: the model router unloads the least recently used idle, unpinned models before a new
  /// load would leave less than this much of the admission budget free. Nil or zero is off.
  var freeMemoryMarginBytes: UInt64? = nil
  /// Orvlet's own models folder, scanned read-only with the other stores.
  var modelsDirectory: String?
  var libraryFolders: [EngineLibraryFolder]?
  /// The home directory whose Ollama, LM Studio and Hugging Face stores are scanned.
  var home: String?
  /// Where the engine keeps its download list (`{dataRoot}/engine`).
  var stateDirectory: String?
  /// Orvlet's proxy and certificate settings for Model library requests.
  var network: HubNetworkOptions?
  /// The sentence encoder `/v1/embeddings` serves, chosen in Orvlet's settings (catalog id).
  var embeddingModel: String?
  /// Aliases and per-model defaults from Orvlet's settings (EnginePresets.swift).
  var presets: [EngineModelPreset]?
  /// The image model `/v1/images/generations` serves, chosen in Orvlet's settings (catalog id).
  var imageModel: String?
  /// Orvlet's adapters folder (`{dataRoot}/adapters`); a load's `adapter` must be a folder in it
  /// (specs/train-and-export.md).
  var adaptersDirectory: String?
  /// `performance`, `balanced` (default) or `quiet` (specs/orvlet-engine-power-and-diagnostics.md).
  var powerMode: String?
  /// Contention-gated hybrid ANE + GPU accelerator preferences (specs/hybrid-ane-gpu-acceleration.md).
  var hybridAcceleration: NativeHybridANEGPUAccelerator.Preferences? = nil
  /// Opt-in cross-request Recall store (row 1702, specs/orvlet-engine-tensorfold-rows-1702-1706.md);
  /// the same as `--recall`, `--recall-dir`, `--recall-gib` and `--recall-read-only`.
  var recall: Bool?
  var recallDirectory: String?
  var recallGib: Double?
  var recallReadOnly: Bool?
  /// How long a background response is kept before it expires, 60 to 604,800 seconds; nil is 24 hours
  /// (specs/openai-responses-hosted-tools.md, "Retention").
  var backgroundResponseTTLSeconds: Int?
  /// Row 2151: keep a wired resident model warm with an idle GPU heartbeat. Off unless set here or
  /// by `ORVLET_ENGINE_RESIDENCY_HEARTBEAT=1`.
  @AbsentAsFalse var residencyHeartbeat: Bool = false
  /// Row 2151: seconds between beats (0.5-60; omitted keeps 2).
  var residencyHeartbeatSeconds: Double?
  /// Engine-wide default cap on model-origin thinking tokens for thinking requests that state no
  /// budget (row 3085); a positive integer, validated at `hello` and `configure`.
  var defaultThinkingBudget: Int? = nil
  /// Row 2152: opt-in W4A8 (4-bit weights, dynamic INT8 activations) prefill on Apple M5+ matrix
  /// units, gated by a load-time logit-difference check. Strictly off by default unless set here
  /// or by `ORVLET_ENGINE_W4A8_PREFILL=1`.
  @AbsentAsFalse var w4a8Prefill: Bool = false
  /// Dynamic on-demand vision encoder residency policy (`specs/on-demand-vision-residency.md`).
  /// Defaults to `autoTightFit` with a 60-second idle TTL when omitted.
  var visionResidencyPolicy: OnDemandVisionResidencyPolicy? = nil
  /// Opt-in Apple Personal Voice inclusion for Read aloud (specs/neural-voice-synthesis.md). Off by default.
  @AbsentAsFalse var allowPersonalVoice: Bool = false

  /// Why `defaultThinkingBudget` is not usable, or nil when it is (row 3085).
  var defaultThinkingBudgetProblem: String? {
    guard let defaultThinkingBudget else { return nil }
    return (1...LocalAPIRequest.maximumOutputTokens).contains(defaultThinkingBudget) ? nil
      : "defaultThinkingBudget must be a positive integer up to \(LocalAPIRequest.maximumOutputTokens)."
  }
}

/// Serves `/v1/models`, `/v1/chat/completions`, `/v1/messages` and `/v1/embeddings` from a bounded
/// set of model slots, and carries out the control channel's `load`, `unload` and `listModels`.
///
/// Requests keep the process-wide priority/arrival turn. A request naming a resident model reuses
/// that model's engine; a request naming a model on this Mac that is not resident loads it just in
/// time. The memory governor bounds the resident set; under a load refusal the host evicts the
/// least-recently-used idle, unpinned slot and retries. Each model has its own idle TTL.
actor EngineModelHost: LocalModelResponding, LocalEmbeddingResponding, LocalCLIPClassifyingResponding, EngineContextAdmitting,
  EngineCacheControlling, LocalLoadedModelsReporting {
  /// Splits a loaded model's memory into tensor buffers and scratch (row 2449). A GGUF reports the
  /// buffers llama.cpp allocated; other formats report their weights, capped at MLX's live memory.
  static func tensorBufferBytes(
    weightsBytes: UInt64, hostBytes: UInt64?, metalBytes: UInt64?, mlxActiveBytes: Int, kvCacheBytes: UInt64?
  ) -> (tensor: UInt64, scratch: UInt64) {
    let allocated = (hostBytes ?? 0) &+ (metalBytes ?? 0)
    let active = UInt64(max(0, mlxActiveBytes))
    let tensor = allocated > 0 ? allocated : (active > 0 ? min(weightsBytes, active) : weightsBytes)
    let kv = kvCacheBytes ?? 0
    return (tensor, active > tensor &+ kv ? active - tensor - kv : 0)
  }
  private let governor: EngineGovernor
  let modelSignatures: ModelSignatureTrust
  /// Kept for existing diagnostics/tests when no chat slot is selected. Serving paths capture the
  /// selected slot engine and never use this fallback across an await.
  private let idleEngine: NativeMLXEngine
  /// One-line start-up notices (an option a model cannot honour); the engine process prints them.
  private var startupNotice: (@Sendable (String) -> Void)?
  private var cacheSaveFailureNotice: (@Sendable (String) -> Void)?
  func setCacheSaveFailureNotice(_ notice: (@Sendable (String) -> Void)?) { cacheSaveFailureNotice = notice }
  func setStartupNotice(_ notice: (@Sendable (String) -> Void)?) { startupNotice = notice }
  private var automaticPromptCacheStore: AutomaticPromptCacheStore?
  private var automaticPromptCachePersistenceEnabled = false
  /// The cold-tier sealing key Main sent (`promptCacheKeySet`); memory only, never logged or reported.
  private var promptCacheSealingKey: PromptCacheSealingKey?
  private var automaticPromptCacheSealing: AutomaticPromptCacheSealing {
    AutomaticPromptCacheSealing(required: options.automaticPromptCacheEncryption, key: promptCacheSealingKey)
  }
  private var appliedMemoryControls: EngineMLXMemoryControlsV153Row1186?
  var engine: NativeMLXEngine { loaded?.engine ?? idleEngine }
  let chatTemplates: EngineChatTemplateStore
  private(set) var options: EngineOptions
  private var catalog: [EngineCatalogEntry] = []
  private var scanned = false
  private var catalogRevision: UInt64 = 0
  /// The catalog scan in flight and the revision it scans for. Callers that need the catalog while
  /// it runs (the startup scan and a first `load`, for example) wait for that one scan instead of
  /// starting a second, concurrent scan of the same folders.
  private var catalogScan: (revision: UInt64, task: Task<EngineCatalogScan, Never>)?
  private var libraryRevision: UInt64 = 0
  private var folderStatus: [EngineLibraryFolderStatus] = []
  private let scanCatalog: @Sendable (EngineOptions) async -> EngineCatalogScan
  private(set) var slots: [String: EngineModelSlot] = [:]
  private(set) var activeModelID: String?
  /// Dedicated pinned FIM sidecar model ID when co-resident (row 3360).
  private(set) var fimSidecarModelID: String?
  var loaded: EngineModelSlot? { activeModelID.flatMap { slots[$0] } }
  var fimSidecarSlot: EngineModelSlot? { fimSidecarModelID.flatMap { slots[$0] } }
  var hasResidentFIMSidecar: Bool { fimSidecarResidency.isResident || fimSidecarSlot != nil }
  /// Active cooperative Metal prefill chunk ceiling (`<= 512` tokens) while a pinned `fimSidecar` is co-resident.
  var cooperativePrefillChunkCeiling: Int? {
    guard hasResidentFIMSidecar else { return nil }
    return EngineFIMSidecarSlot.preemptionChunk(requested: fimSidecarResidency.decision?.prefillChunk)
  }
  var loadedAlias: String? { loaded?.alias }
  private var loadingModel: String?
  private var embedding: (id: String, path: String, model: any NativeSentenceEncoder)?
  private var embeddingGeneration: UInt64 = 0
  private var embeddingSelectionRevision: UInt64 = 0
  private var embeddingHint: NativeEmbeddingKeepAlive?
  private var embeddingDeadline: ContinuousClock.Instant?
  private var embeddingExpiryTask: Task<Void, Never>?
  private var embeddingIdleDeadline: Date?
  private var embeddingIdleTask: Task<Void, Never>?
  private let loadEmbedding: @Sendable (EngineCatalogEntry, EngineGovernor) async throws -> any NativeSentenceEncoder
  private var served = 0
  private let startedAt = Date()
  private var lastError: String?
  /// Row 2544: models the router unloaded before a load to keep the configured margin free.
  private var marginEvictions = 0
  private var lastMarginEviction: String?
  /// Per-model turn scheduler (specs/orvlet-engine.md): control lane for loads/unloads/single-model
  /// compatibility turns, plus per-model lanes so resident Reasoner + FIM sidecar interleave.
  private var scheduler = EngineStepScheduler()
  /// Step-granular GPU arbiter shared across co-resident lanes.
  let stepArbiter = EngineGPUStepArbiter()
  /// Dedicated pinned FIM sidecar residency lease & leading pressure hook (row 3360).
  private let fimSidecarResidency: EngineFIMSidecarResidency
  private var aneUtilityTurn = ANEUtilityTurn()
  private let supportsANEUtility = ChipProfile.current.family == .m5 && ChipProfile.current.tier == .max
  var gateBusy: Bool { !scheduler.isIdle }
  /// Requests (and image turns) running now.
  var activeWork = 0
  /// The model tuning job (row 2303, EngineModelHost+Tuning.swift) and whether a candidate load must skip the saved profile.
  var modelTuning = EngineModelTuner.Progress()
  var modelTuningTask: Task<Void, Never>?
  var tuningBypass = false
  var tuningCallerProfile: NativeLoadProfile?
  var qualitySearchDepth = 0
  var autoSelfTuningGeneration: UInt64 = 0
  var autoSelfTuningTask: Task<Void, Never>?
  var autoSelfTuningModelID: String?
  var autoSelfTuningRunning = false
  /// Row 2765: idle-triggered draft-head training scheduler state (EngineModelHost+DraftHeadTraining.swift).
  var draftHeadTrainingGeneration: UInt64 = 0
  var draftHeadTrainingTask: Task<Void, Never>?
  var draftHeadTrainingModelID: String?
  var lastCanaryCheckedAt: [String: ContinuousClock.Instant] = [:]
  var turnsSinceLastCanary: [String: Int] = [:]
  func noteCanaryBaseline(modelIdentity: String) {
    lastCanaryCheckedAt[modelIdentity] = .now
    turnsSinceLastCanary[modelIdentity] = 0
  }
  private var mtpDepthTuning: (id: UUID, task: Task<EngineMTPDepthAutotuner.Receipt, any Error>)?
  /// One explicit GGUF layer map sweep (row 1275), admitted like an MTP depth sweep.
  private var topologyTuning: (id: UUID, task: Task<EngineGGUFTopologyTuner.Receipt, any Error>)?
  /// Admission stamp only; NativeMLXEngine owns the observation and its revision.
  private var kvObservationProjectionRevision = UUID()
  private var queuedModelRequests: [String: Int] = [:]
  private var idleTasks: [String: Task<Void, Never>] = [:]
  /// Process-wide epoch source prevents an old timer from matching a later slot with the same id.
  private var idleEpoch: UInt64 = 0
  /// Compatibility for the test-only `prepare`/`finishRequest` pair used by SystemOne tests.
  private var compatibilityPreparedModelID: String?
  /// The process-wide `/lora-adapters` defaults by library id; nil until a client sets them
  /// (specs/orvlet-engine-lora-adapters.md). Never persisted.
  var loraAPIDefaults: [String: Double]?
  /// Test hook: the next request-local adapter restore fails as if the reload had failed.
  var failNextAdapterRestoreForTesting = false
  func setFailNextAdapterRestoreForTesting(_ value: Bool) { failNextAdapterRestoreForTesting = value }
  private var optionsRevision: UInt64 = 0
  /// The 64K needle records an 8-bit long-context key/value cache needs (row 2267).
  let int8KVQualification: NativeInt8KVQualification.Store
  private let onChange: @Sendable (EngineStatus) async -> Void
  /// The image model's host (specs/orvlet-engine-images.md), told about chat loads and unloads.
  private var images: EngineImageHost?
  /// Load events for Main (specs/orvlet-engine-load-progress.md).
  private var loadProgressHandler: @Sendable (EngineLoadProgress) -> Void = { _ in }
  /// The chat-model load running now, and whether `cancelLoad` asked it to stop.
  private var currentLoad: (loadId: String, model: String, task: Task<Void, any Error>)?
  private var cancelledLoadIDs: Set<String> = []
  private let pressureObserverID = LockedBox<UUID?>(nil)

  init(governor: EngineGovernor, options: EngineOptions,
    onChange: @escaping @Sendable (EngineStatus) async -> Void = { _ in },
    scanCatalog: @escaping @Sendable (EngineOptions) async -> EngineCatalogScan = EngineModelHost.discoverCatalog,
    loadEmbedding: @escaping @Sendable (EngineCatalogEntry, EngineGovernor) async throws -> any NativeSentenceEncoder = EngineModelHost.loadEmbeddingModel) {
    self.governor = governor
    self.fimSidecarResidency = EngineFIMSidecarResidency(governor: governor)
    self.options = options
    NativeRecurrentCheckpoints.halfSizeState.value = options.recurrentStateBF16
    NativeW4A8Prefill.optionEnabled.value = options.w4a8Prefill
    NativeQwen4ExpPLERowCachePolicy.configuredMiB.value = options.pleRowCacheMiB
    self.onChange = onChange
    self.scanCatalog = scanCatalog
    self.loadEmbedding = loadEmbedding
    self.modelSignatures = ModelSignatureTrust(directory: options.stateDirectory)
    self.chatTemplates = EngineChatTemplateStore(directory: options.stateDirectory)
    self.int8KVQualification = NativeInt8KVQualification.Store(directory: options.stateDirectory)
    LocalMLXIdentityCache.shared.use(home: options.home)
    NativeLearnedResidency.Registry.shared.configure(stateDirectory: options.stateDirectory, chip: EngineBenchmark.chip())
    KernelShapeAutotuner.configure(stateDirectory: options.stateDirectory)
    NativeDraftHeadSelfTraining.shared.configure(stateDirectory: options.stateDirectory)
    if let training = options.draftHeadSelfTraining { NativeDraftHeadSelfTraining.shared.setEnabled(training) }
    if let hybrid = options.hybridAcceleration { NativeHybridANEGPUAccelerator.shared.configure(hybrid) }
    automaticPromptCacheStore = Self.promptCacheStore(for: options)
    automaticPromptCachePersistenceEnabled = automaticPromptCacheStore != nil
    // Sealing is required from the first request when the option is on; its key arrives later.
    idleEngine = NativeMLXEngine(core: governor, promptReuse: options.promptReuse, defaultThinkingBudget: options.defaultThinkingBudget,
      automaticPromptCacheStore: automaticPromptCacheStore,
      automaticPromptCachePersistenceEnabled: automaticPromptCachePersistenceEnabled,
      automaticPromptCacheSealing: AutomaticPromptCacheSealing(required: options.automaticPromptCacheEncryption, key: nil),
      draftTreeCostStore: Self.draftTreeCostStore(stateDirectory: options.stateDirectory),
      strategyStore: Self.strategyStore(stateDirectory: options.stateDirectory),
      residencyHeartbeat: Self.residencyHeartbeatConfiguration(options),
      visionResidencyPolicy: options.visionResidencyPolicy ?? .defaultPolicy)
    pressureObserverID.value = governor.addPressureObserver { [weak self] level in
      guard let self else { return }
      Task(priority: .utility) {
        _ = await self.handleMemoryPressure(level: level, fromGovernorObserver: true)
      }
    }
    fimSidecarResidency.setOnEvictModel { [weak self] evictedModelID in
      guard let self else { return }
      Task(priority: .utility) {
        await self.drainEvictedFIMSidecarSlot(modelID: evictedModelID)
      }
    }
  }

  deinit {
    fimSidecarResidency.setOnEvictModel(nil)
    if let id = pressureObserverID.value { governor.removePressureObserver(id) }
  }

  /// Sets or drops the cold-tier sealing key (control `promptCacheKeySet`). Every engine switches to
  /// it before the next admission; sealed snapshots of other keys are wiped.
  func setPromptCacheSealingKey(_ key: PromptCacheSealingKey?) async throws {
    try await acquire()
    defer { release() }
    promptCacheSealingKey = key
    optionsRevision &+= 1
    try await synchronizePromptReuse()
  }

  private func promptCacheDiskStatus() -> PromptCacheDiskStatus? {
    guard automaticPromptCachePersistenceEnabled, let store = automaticPromptCacheStore,
      let usage = try? store.diskUsage() else { return nil }
    return PromptCacheDiskStatus(maxBytes: store.totalByteLimit, usedBytes: usage.bytes, files: usage.files)
  }

  var promptCacheEncryptionStatus: PromptCacheEncryptionStatus {
    PromptCacheEncryptionStatus(required: options.automaticPromptCacheEncryption, keyId: promptCacheSealingKey?.keyId)
  }

  /// Keeps only snapshots of the current mode in the cold tier: sealing required wipes plaintext
  /// snapshots (and sealed ones of another key once the key is known); plaintext mode wipes sealed
  /// ones, whose key Main has deleted (specs/orvlet-engine-cache-and-reasoning.md, "Changes of key or
  /// mode wipe the tier").
  func enforcePromptCacheTierMode() async throws {
    guard automaticPromptCachePersistenceEnabled, let store = automaticPromptCacheStore else { return }
    let sealing = automaticPromptCacheSealing
    if sealing.required {
      _ = try await store.wipeOffActor(nil, kind: .plaintext, keepingSealedKeyId: nil)
      if let key = sealing.key { _ = try await store.wipeOffActor(nil, kind: .sealed, keepingSealedKeyId: key.keyId) }
    } else {
      _ = try await store.wipeOffActor(nil, kind: .sealed, keepingSealedKeyId: nil)
    }
  }

  /// Row 2234 (cold snapshot expiry): when the engine starts, cold-tier snapshots unused for 14
  /// days are removed. A sweep failure is logged, never fatal; an unreadable file is kept.
  func expireColdSnapshots() async {
    guard let store = automaticPromptCacheStore else { return }
    let cutoff = Date(timeIntervalSinceNow: -AutomaticPromptCacheStore.snapshotExpirySeconds)
    do { _ = try await store.removeSnapshotsUnusedOffActor(since: cutoff) }
    catch { cacheSaveFailureNotice?("The saved prompt caches could not be checked for expired snapshots.") }
    // Row 2237: blocks no live manifest references are unreachable; drop them at startup.
    let folder = store.folder
    _ = await Task.detached(priority: .utility) { NativeColdKVBlocks.removeUnreferencedBlocks(in: folder) }.value
  }

  private static func promptCacheStore(for options: EngineOptions) -> AutomaticPromptCacheStore? {
    guard options.automaticPromptCachePersistence,
      let directory = options.stateDirectory?.trimmingCharacters(in: .whitespacesAndNewlines),
      !directory.isEmpty else { return nil }
    return AutomaticPromptCacheStore(stateDirectory: URL(fileURLWithPath: directory, isDirectory: true),
      maximumTotalBytes: options.automaticPromptCacheMaxBytes ?? AutomaticPromptCacheStore.maximumTotalBytes)
  }

  // MARK: Image generation (EngineImageHost.swift)

  func attachImages(_ host: EngineImageHost) { images = host }

  /// An image generation takes a turn in the same arrival order as chat requests. At a denoising
  /// step boundary it yields to a request already waiting, so chat is answered during a long media
  /// job instead of after it (row 2648). MLX work never overlaps: the turn is fully released first.
  private var mediaGateHeld = false
  private var mediaActive = false

  func beginImageTurn() async throws {
    try await acquire()
    mediaGateHeld = true
    mediaActive = true
    activeWork += 1
  }

  func endImageTurn(counted: Bool = true) {
    if counted { served += 1 }
    activeWork = max(0, activeWork - 1)
    mediaActive = false
    if mediaGateHeld {
      mediaGateHeld = false
      release()
    }
  }

  /// Called between denoising steps. Only when another request is already waiting: gives it the turn,
  /// then takes the media turn back when that request has finished. A cancelled wait leaves the media
  /// turn unheld, so `endImageTurn` does not release a turn another request owns.
  func yieldMediaTurnToWaitingRequest() async {
    guard mediaGateHeld, scheduler.hasWaiters, !Task.isCancelled else { return }
    mediaGateHeld = false
    release()
    // Let the waiting request be admitted before this task asks again; the gate then serves it first.
    try? await Task.sleep(for: .milliseconds(5))
    guard !Task.isCancelled else { return }
    do {
      try await acquire()
      mediaGateHeld = true
    } catch {
      mediaGateHeld = false
    }
  }

  /// A load or unload never drops the image model under a running generation (row 2648).
  func mediaGenerationActive() -> Bool { mediaGateHeld || mediaActive }

  /// The chat model loaded now, for the image memory refusal.
  func loadedChatModel() async -> ImageMemoryPolicy.ChatModel? {
    let residents = slots.values.map { ($0.entry.name, $0.engine) }
    guard !residents.isEmpty else { return nil }
    var names: [String] = []
    var bytes: UInt64 = 0
    for (name, engine) in residents {
      guard let resident = await engine.residentModel() else { continue }
      names.append(name)
      let (sum, overflow) = bytes.addingReportingOverflow(resident.weightsBytes)
      bytes = overflow ? UInt64.max : sum
    }
    guard !names.isEmpty else { return nil }
    return .init(name: names.joined(separator: ", "), bytes: bytes)
  }

  func setLoadProgressHandler(_ handler: @escaping @Sendable (EngineLoadProgress) -> Void) {
    loadProgressHandler = handler
  }

  /// Cancels the chat-model load in progress (any, or only `model`). Never waits for a turn.
  func cancelLoad(model: String? = nil) -> (cancelled: Bool, model: String?) {
    guard let load = currentLoad, model == nil || model == load.model else { return (false, nil) }
    cancelledLoadIDs.insert(load.loadId)
    load.task.cancel()
    return (true, load.model)
  }

  func setLoadingModel(_ id: String?) async {
    loadingModel = id
    await publish()
  }

  struct BufferCacheClear: Codable, Sendable {
    let status: EngineStatus
    let deferred: Bool
  }

  /// Buffer-only operation: preserves resident model and prompt-cache ownership.
  func clearMLXBufferCache() async throws -> BufferCacheClear {
    try await acquire()
    defer { release() }
    try Task.checkCancellation()
    let cleared = EngineMLXMemoryPool.shared.clearIfUnused()
    return BufferCacheClear(status: await status(), deferred: !cleared)
  }

  func publishStatus() async { await publish() }
  func systemConditionsSnapshot() -> NativeSystemConditions { governor.systemConditions }
  func systemConditionsProvider() -> @Sendable () -> NativeSystemConditions {
    let gov = governor
    return { gov.systemConditions }
  }
  func tryEnterExclusiveTurnForBackground() -> Bool { scheduler.tryEnter(shared: false) }

  /// Row 1110's controlled reference read (EngineBandwidthReference.swift). Refused while a request
  /// holds a turn; otherwise it takes an exclusive turn, so no generation overlaps it, and reserves
  /// its buffers with the governor. Never loads or unloads a model.
  func measureBandwidthReference() async throws -> EngineBandwidthReference.Measurement {
    guard scheduler.isIdle else {
      throw CoreFailure(code: "busy",
        message: "A request is running. Measure the reference read when the Orvlet Engine is idle.")
    }
    try await acquire()
    defer { release() }
    try Task.checkCancellation()
    guard let device = EngineSystemMemory.device else {
      throw CoreFailure(code: "unavailable_capability", message: "This Mac has no Metal device.")
    }
    let bytes = EngineBandwidthReference.bufferBytes(recommendedWorkingSet: device.recommendedMaxWorkingSetSize)
    var estimate = NativeMemoryEstimate()
    estimate.scratchBytes = bytes + EngineBandwidthReference.sinkBytes
    let lease = try governor.reserveModelMemory(estimate, job: "bandwidth reference",
      advice: "Unload a model or close other apps, then measure again.")
    let measurement = try await Task.detached(priority: .userInitiated) {
      try EngineBandwidthReference.measure(device: device, bufferBytes: bytes)
    }.value
    // The reservation covers the buffers until the workload has released them.
    withExtendedLifetime(lease) {}
    EngineBandwidthReferenceStore.shared.record(measurement)
    return measurement
  }

  /// The existing governor owns the calibration's transient graph reservation.
  func reservePlanCalibrationMemory() throws -> NativeMemoryLease {
    var estimate = NativeMemoryEstimate(); estimate.scratchBytes = 3 * 1024 * 1024 * 1024
    return try governor.reserveModelMemory(estimate, job: "model speed calibration",
      advice: "Calibration needs an additional synthetic graph working set. Raise the governor or free memory first.")
  }

  func configure(_ next: EngineOptions, request: EngineConfigureOperation? = nil) async throws {
    try EngineLibraryFolder.validate(next.libraryFolders ?? [])
    if let pixels = next.imageMaxPixels, !EngineImageDesktopRange.isValid(pixels) {
      throw CoreFailure(code: "invalid_input", message: "imageMaxPixels must be from \(EngineImageDesktopRange.minimumPixels) to \(EngineImageDesktopRange.maximumPixels).")
    }
    if let problem = next.defaultThinkingBudgetProblem {
      throw CoreFailure(code: "invalid_input", message: problem)
    }
    if let visionPolicy = next.visionResidencyPolicy {
      _ = try visionPolicy.validated()
    }
    let controls = try EngineMLXMemoryControlsV153Row1186(
      memoryLimitBytes: next.memoryLimitBytes, cacheLimitBytes: next.cacheLimitBytes,
      wiredLimitBytes: next.wiredLimitBytes)
    // Presets, library identity and cache policy stay fixed across an admitted growth commit.
    try await acquire()
    defer { release() }
    try Task.checkCancellation()
    try configureMemoryControls(controls, request: request)
    let previous = options
    options = next
    NativeRecurrentCheckpoints.halfSizeState.value = next.recurrentStateBF16
    NativeW4A8Prefill.optionEnabled.value = next.w4a8Prefill
    NativeQwen4ExpPLERowCachePolicy.configuredMiB.value = next.pleRowCacheMiB
    // Row 2637: the next request's images are prepared at this ceiling (nil restores the default);
    // one store with /v1/vision/settings, last writer wins.
    try EngineImageLimits.setModelPixels(next.imageMaxPixels ?? EngineImageLimits.defaultModelPixels)
    LocalMLXIdentityCache.shared.use(home: next.home)
    if previous.stateDirectory != next.stateDirectory {
      NativeDraftHeadSelfTraining.shared.configure(stateDirectory: next.stateDirectory)
    }
    if let training = next.draftHeadSelfTraining, training != NativeDraftHeadSelfTraining.shared.enabled {
      if !training { cancelIdleDraftHeadTraining() }
      NativeDraftHeadSelfTraining.shared.setEnabled(training)
      for slot in slots.values {
        await slot.engine.reconcileSessionDraftHead(enabled: training)
      }
    }
    if let hybrid = next.hybridAcceleration {
      NativeHybridANEGPUAccelerator.shared.configure(hybrid)
    }
    automaticPromptCacheStore = Self.promptCacheStore(for: next)
    automaticPromptCachePersistenceEnabled = automaticPromptCacheStore != nil
    // Row 2234: enabling the tier mid-run also expires snapshots the last run left behind.
    if automaticPromptCacheStore != nil, previous.automaticPromptCachePersistence != next.automaticPromptCachePersistence {
      await expireColdSnapshots()
    }
    optionsRevision &+= 1
    if previous.libraryFolders != next.libraryFolders || previous.modelsDirectory != next.modelsDirectory || previous.home != next.home || previous.embeddingModel != next.embeddingModel {
      embeddingSelectionRevision &+= 1
    }
    if previous.libraryFolders != next.libraryFolders || previous.modelsDirectory != next.modelsDirectory || previous.home != next.home {
      catalogRevision &+= 1
      libraryRevision &+= 1
      scanned = false
      folderStatus = []
      clearEmbedding()
    }
    if previous.embeddingModel != next.embeddingModel { clearEmbedding() }
    // Apply new TTL and pin settings before yielding to the image host, so a timer waking during
    // configuration cannot unload a slot under the previous policy.
    rescheduleIdleSlots()
    await images?.configure(next)
    try await synchronizePromptReuse()
    embeddingIdleTask?.cancel(); embeddingIdleTask = nil; embeddingIdleDeadline = nil
    if scheduler.isIdle { scheduleEmbeddingIdleUnload() }
  }

  private func configureMemoryControls(_ controls: EngineMLXMemoryControlsV153Row1186, request: EngineConfigureOperation?) throws {
    guard appliedMemoryControls != controls else {
      try request?.beginMutation()
      return
    }
    try request?.beginMutation()
    try controls.apply(to: governor)
    appliedMemoryControls = controls
  }

  private func synchronizePromptReuse() async throws {
    var configurationError: (any Error)?
    while true {
      let revision = optionsRevision
      let enabled = options.promptReuse
      let defaultBudget = options.defaultThinkingBudget
      let visionPolicy = options.visionResidencyPolicy ?? .defaultPolicy
      let engines = [idleEngine] + slots.values.map(\.engine)
      let cacheStore = automaticPromptCacheStore
      let cachePersistenceEnabled = automaticPromptCachePersistenceEnabled
      let cacheSealing = automaticPromptCacheSealing
      for engine in engines {
        await engine.setPromptReuse(enabled)
        await engine.setDefaultThinkingBudget(defaultBudget)
        await engine.setVisionResidencyPolicy(visionPolicy)
        do {
          try await engine.configureAutomaticPromptCachePersistence(cachePersistenceEnabled, store: cacheStore,
            sealing: cacheSealing)
        } catch {
          // Even if one tier cannot be erased, configure every engine so a setting-off transition
          // stops future reads/writes everywhere before reporting the storage error.
          if configurationError == nil { configurationError = error }
        }
      }
      guard revision == optionsRevision else { continue }
      // Every engine now reads and writes only the current mode; remove the other mode's snapshots.
      do { try await enforcePromptCacheTierMode() } catch { if configurationError == nil { configurationError = error } }
      if let configurationError { throw configurationError }
      return
    }
  }

  // MARK: Catalog

  nonisolated static func discoverCatalog(_ options: EngineOptions) async -> EngineCatalogScan {
    await Task.detached(priority: .utility) {
      EngineLoadTrace.mark("catalog.begin")
      let existing = ModelDiscovery.discover(home: EngineUserDirectories.home(configured: options.home),
        orvletModels: options.modelsDirectory.map { URL(fileURLWithPath: $0) })
      EngineLoadTrace.mark("catalog.discovered \(existing.count)")
      var result = EngineLibraryDiscovery.scan(existing: existing, folders: options.libraryFolders ?? [])
      EngineLoadTrace.mark("catalog.library-scanned \(result.entries.count)")
      result.entries = await ModelDiscovery.assess(result.entries)
      EngineLoadTrace.mark("catalog.assessed \(result.entries.count)")
      return result
    }.value
  }

  /// The published Flint-DFlash2 drafter pairing and what this Mac has for it (row 2205).
  func flintDrafterStatus() async -> NativeFlintDrafterPairing.Status {
    NativeFlintDrafterPairing.status(entries: await models())
  }

  func models(refresh: Bool = false) async -> [EngineCatalogEntry] {
    if refresh { catalogRevision &+= 1; scanned = false }
    while !scanned {
      let revision = catalogRevision
      let task: Task<EngineCatalogScan, Never>
      if let inFlight = catalogScan, inFlight.revision == revision {
        task = inFlight.task
      } else {
        let scan = scanCatalog, options = options
        task = Task { await scan(options) }
        catalogScan = (revision, task)
      }
      let found = await task.value
      if catalogScan?.revision == revision { catalogScan = nil }
      // Configuration and refresh can change while filesystem assessment yields.
      guard revision == catalogRevision else { continue }
      catalog = found.entries
      folderStatus = found.folders
      scanned = true
    }
    return catalog
  }

  /// Deletes a model from Orvlet's own models folder (Model library). A loaded model is refused.
  func deleteModel(_ id: String) async throws -> [EngineCatalogEntry] {
    guard let folder = options.modelsDirectory.map({ URL(fileURLWithPath: $0, isDirectory: true) }) else {
      throw CoreFailure(code: "not_deletable", message: "Orvlet has no models folder.")
    }
    guard let entry = await entry(id) else {
      throw CoreFailure(code: "model_not_found", message: "No model named '\(id)' was found on this Mac. Refresh the Library.")
    }
    if slots[id] != nil || loadingModel == id {
      throw CoreFailure(code: "busy", message: "\(entry.name) is loaded. Unload it before deleting it.")
    }
    let bytes = try ModelLibraryInfo.delete(entry, modelsDirectory: folder)
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] deleted \(entry.id) (\(bytes) bytes) from the models folder\n".utf8))
    return await models(refresh: true)
  }

  func entry(_ id: String) async -> EngineCatalogEntry? {
    if let found = await models().first(where: { $0.id == id }) { return found }
    return await models(refresh: true).first(where: { $0.id == id })
  }

  // MARK: Turn-taking

  /// Takes a turn: exclusive, or shared with other requests for a batched model. Waiters are
  /// served by priority (`EngineRequestPriority.current`) with aging, then arrival. Passing a
  /// model `lane` lets co-resident models (e.g., Reasoner + pinned FIM sidecar) hold active turns
  /// concurrently and interleave step-by-step via `stepArbiter`.
  func acquire(shared: Bool = false, lane: String = EngineStepScheduler.controlLaneID) async throws {
    if Task.isCancelled { throw CancellationError() }
    let caller = shared ? EngineCallerScope.current : nil
    let priority = EngineRequestPriority.current
    let cancellation = EngineTurnWaiterCancellation()
    if !scheduler.tryEnter(lane: lane, shared: shared, caller: caller, priority: priority) {
      await withTaskCancellationHandler {
        await withCheckedContinuation { continuation in
          if Task.isCancelled {
            cancellation.markRemovedBeforeAdmission()
            continuation.resume()
            return
          }
          let id = scheduler.enqueue(lane: lane, priority: priority, shared: shared, caller: caller,
            now: .now, continuation: continuation)
          if cancellation.install(id) { cancelTurnWaiter(id, cancellation: cancellation) }
          for waiter in scheduler.admit(now: .now) { waiter.resume() }
        }
      } onCancel: {
        if let id = cancellation.requestCancellation() {
          Task { await self.cancelTurnWaiter(id, cancellation: cancellation) }
        }
      }
    }
    embeddingIdleTask?.cancel(); embeddingIdleTask = nil; embeddingIdleDeadline = nil
    if Task.isCancelled {
      if !cancellation.wasRemovedBeforeAdmission { release(shared: shared, lane: lane) }
      throw CancellationError()
    }
    kvObservationProjectionRevision = UUID()
  }

  private func cancelTurnWaiter(_ id: UInt64, cancellation: EngineTurnWaiterCancellation) {
    let result = scheduler.cancelWaiter(id, now: .now)
    guard let removed = result.removed else { return }
    cancellation.markRemovedBeforeAdmission()
    removed.resume()
    for waiter in result.resumed { waiter.resume() }
  }

  /// Admits or discloses single-slot status for the pinned FIM sidecar slot (row 3360).
  @discardableResult
  func admitFIMSidecar(_ request: EngineFIMSidecarSlot.Request, modelID: String? = nil) throws -> EngineFIMSidecarSlot.Decision {
    try fimSidecarResidency.admit(request, modelID: modelID)
  }

  var fimSidecarDecision: EngineFIMSidecarSlot.Decision? { fimSidecarResidency.decision }
  var fimSidecarStatus: EngineFIMSidecarSlot.Status? { fimSidecarResidency.status }

  /// Evicts the FIM sidecar lease (and triggers slot drain if a real sidecar slot is resident).
  @discardableResult
  func evictFIMSidecar() -> UInt64 { fimSidecarResidency.evict() }

  /// Cleanly unloads the dedicated pinned FIM sidecar slot without disrupting the primary coding
  /// agent's residency, `activeModelID`, lease, or KV cache (row 3360).
  func unloadFIMSidecar() async throws -> EngineStatus {
    try await acquire()
    defer { release() }
    await unloadFIMSidecarOwned()
    await publish()
    return await status()
  }

  private func unloadFIMSidecarOwned() async {
    let targetID = fimSidecarModelID ?? fimSidecarResidency.residentModelID
    if let targetID, let slot = slots[targetID], slot.role == .fimSidecar {
      await unloadSlotOwned(targetID)
    }
    fimSidecarModelID = nil
    _ = fimSidecarResidency.unload()
  }

  private func drainEvictedFIMSidecarSlot(modelID: String?) async {
    let targetID = modelID ?? fimSidecarModelID
    guard let targetID, let slot = slots[targetID], slot.role == .fimSidecar else { return }
    await unloadSlotOwned(targetID)
    await publish()
  }

  /// Summed resident weight and KV cache estimates of all primary (non-sidecar) model slots.
  func primaryFootprintBytes() async -> (weights: UInt64, kv: UInt64) {
    var weights: UInt64 = 0
    var kv: UInt64 = 0
    for slot in slots.values where slot.role != .fimSidecar {
      let resident = await slot.engine.residentModel()
      let engineStatus = await slot.engine.status()
      let slotWeights = resident?.weightsBytes ?? UInt64(max(0, slot.entry.sizeBytes))
      let slotKV = engineStatus.kvCacheBytes ?? 0
      let (wSum, wOver) = weights.addingReportingOverflow(slotWeights)
      weights = wOver ? .max : wSum
      let (kSum, kOver) = kv.addingReportingOverflow(slotKV)
      kv = kOver ? .max : kSum
    }
    return (weights, kv)
  }

  /// Evaluates whether a candidate FIM sidecar fits within `<= 80% recommendedMaxWorkingSetSize`
  /// alongside the currently resident primary coding agent.
  func evaluateFIMSidecarHeadroom(
    sidecarBytes: UInt64,
    metalOverheadBytes: UInt64 = 0,
    prefillChunk: Int? = nil
  ) async -> EngineFIMSidecarSlot.Decision {
    let primary = await primaryFootprintBytes()
    return governor.fimSidecarDecision(
      EngineFIMSidecarSlot.Request(
        agentWeightsBytes: primary.weights,
        agentKVBytes: primary.kv,
        sidecarBytes: sidecarBytes,
        metalOverheadBytes: metalOverheadBytes,
        prefillChunk: prefillChunk
      )
    )
  }

  /// Tests only: evaluates real governor admission (`<= 80% recommendedMaxWorkingSetSize`,
  /// `>= 24 GiB`, `.normal` pressure) and mounts a synthetic pinned `fimSidecar` slot without
  /// loading GPU/Metal weights or displacing `activeModelID`.
  @discardableResult
  func installFIMSidecarForTesting(
    _ slot: EngineModelSlot,
    request: EngineFIMSidecarSlot.Request
  ) throws -> EngineFIMSidecarSlot.Decision {
    let decision = try fimSidecarResidency.admit(request, modelID: slot.entry.id)
    guard decision.admitted else { return decision }
    if let priorID = fimSidecarModelID, priorID != slot.entry.id, slots[priorID]?.role == .fimSidecar {
      slots.removeValue(forKey: priorID)
      scheduler.removeLane(priorID)
    }
    var sidecarSlot = slot
    sidecarSlot.role = .fimSidecar
    sidecarSlot.profile.prefillChunk = decision.prefillChunk
    sidecarSlot.residency = EngineSlotResidency(keepLoaded: true, idleUnloadSeconds: 0)
    slots[sidecarSlot.entry.id] = sidecarSlot
    fimSidecarModelID = sidecarSlot.entry.id
    scheduler.setSharedCapacity(1, forLane: sidecarSlot.entry.id)
    return decision
  }

  /// Loads a model into the dedicated pinned `fimSidecar` slot when headroom permits (row 3360).
  /// Never evicts a resident primary coding agent: when headroom is insufficient or the Mac is
  /// `< 24 GiB`, records the single-slot disclosure cleanly and leaves primary residency untouched.
  func loadFIMSidecar(
    _ id: String,
    profile: NativeLoadProfile = NativeLoadProfile(),
    alias: String? = nil,
    metalOverheadBytes: UInt64 = 0
  ) async throws -> (status: EngineStatus, decision: EngineFIMSidecarSlot.Decision) {
    try await acquire()
    defer { release() }
    let decision = try await loadFIMSidecarOwned(
      id, profile: profile, alias: alias, metalOverheadBytes: metalOverheadBytes
    )
    return (await status(), decision)
  }

  private func loadFIMSidecarOwned(
    _ id: String,
    profile requestedProfile: NativeLoadProfile? = nil,
    alias: String? = nil,
    metalOverheadBytes: UInt64 = 0
  ) async throws -> EngineFIMSidecarSlot.Decision {
    guard let entry = await entry(id) else {
      throw CoreFailure(code: "model_not_found", message: "No model named '\(id)' was found on this Mac. Refresh the model list.")
    }
    guard FileManager.default.fileExists(atPath: entry.path) else {
      throw CoreFailure(code: "model_not_found", message: "The model folder is unavailable. Reconnect its volume and refresh the Library.")
    }
    guard entry.kind == "chat" else {
      throw CoreFailure(code: "unavailable_capability", message: "\(entry.name) cannot be loaded as a FIM sidecar. \(entry.readiness)")
    }
    try await admitModelSignature(entry)
    // Reuse already-resident pinned FIM sidecar when unchanged.
    if let existing = slots[id], existing.role == .fimSidecar,
      existing.catalogRevision == libraryRevision,
      existing.artifactPath == entry.location.resolvingSymlinksInPath().standardizedFileURL.path,
      let current = fimSidecarResidency.decision, current.admitted {
      return current
    }
    let inspected = try await LocalMLXModel.inspect(entry.location)
    let estimatedSidecarBytes = max(inspected.weightsBytes, UInt64(max(0, entry.sizeBytes)))
    let decision = await evaluateFIMSidecarHeadroom(
      sidecarBytes: estimatedSidecarBytes,
      metalOverheadBytes: metalOverheadBytes,
      prefillChunk: requestedProfile?.prefillChunk
    )
    guard decision.admitted else {
      fimSidecarResidency.recordDecision(decision)
      await publish()
      return decision
    }
    // Never duplicate or overwrite a primary slot that already holds the exact same model.
    if let existingPrimary = slots[id], existingPrimary.role != .fimSidecar {
      let sharing = EngineFIMSidecarSlot.Decision(
        mode: .singleSlot,
        ceilingBytes: decision.ceilingBytes,
        requiredBytes: decision.requiredBytes,
        prefillChunk: decision.prefillChunk,
        disclosure: "Single-slot serving: '\(id)' is already resident in the primary slot, so FIM completions share it directly."
      )
      fimSidecarResidency.recordDecision(sharing)
      await publish()
      return sharing
    }
    if let priorID = fimSidecarModelID, priorID != id {
      await unloadFIMSidecarOwned()
    }
    var profile = requestedProfile ?? NativeLoadProfile()
    profile.prefillChunk = decision.prefillChunk
    let admittedRevision = libraryRevision
    let canonicalPath = entry.location.resolvingSymlinksInPath().standardizedFileURL.path
    let resolvedDraft = try await resolveEffectiveDraft(profile: profile, target: entry)
    let modelEngine = makeModelEngine()
    let started = Date()
    loadingModel = id
    await publish()
    do {
      try await loadFreshSlot(
        id, entry: entry, engine: modelEngine, profile: profile, callerProfile: profile,
        downloadPlan: nil, alias: alias, started: started, admittedRevision: admittedRevision,
        canonicalPath: canonicalPath, resolvedDraft: resolvedDraft, topologySignature: nil,
        role: .fimSidecar, allowEviction: false, onEvict: { _ in }
      )
      if var mounted = slots[id] {
        mounted.role = .fimSidecar
        mounted.residency = EngineSlotResidency(keepLoaded: true, idleUnloadSeconds: 0)
        slots[id] = mounted
      }
      fimSidecarModelID = id
      scheduler.setSharedCapacity(1, forLane: id)
      let actualBytes = await modelEngine.residentModel()?.weightsBytes ?? estimatedSidecarBytes
      fimSidecarResidency.bindSlot(modelID: id, residentBytes: actualBytes, decision: decision)
      await publish()
      return decision
    } catch {
      if (error as? CoreFailure)?.code == "resource_pressure" {
        let refused = EngineFIMSidecarSlot.Decision(
          mode: .singleSlot,
          ceilingBytes: decision.ceilingBytes,
          requiredBytes: decision.requiredBytes,
          prefillChunk: decision.prefillChunk,
          disclosure: LocalModelServer.message(for: error)
        )
        fimSidecarResidency.recordDecision(refused)
        await publish()
        return refused
      }
      throw error
    }
  }

  /// Tests only: the next batched decode holding a request of this partition fails.
  func failNextBatchForTesting(partition: String) async -> Bool { await engine.failNextBatchForTesting(partition: partition) }
  func verifyGGUFPagesForTesting(_ on: Bool) async -> Bool { await engine.verifyGGUFPagesForTesting(on) }

  /// Tests only: the kept GGUF context as the engine tracks it and as llama.cpp holds it.
  func ggufKeptForTesting() async -> (tracked: Bool, native: Int?) { await engine.ggufKeptForTesting() }

  /// Tests only: turns prompt reuse on or off in the engine.
  func setPromptReuseForTesting(_ enabled: Bool) async { await engine.setPromptReuse(enabled) }

  /// Tests: shared turns without a batched model, and a short aging interval.
  func configureTurnsForTesting(sharedCapacity: Int, agingSeconds: Double = 30) {
    scheduler.sharedCapacity = sharedCapacity
    scheduler.agingSeconds = agingSeconds
  }

  func queuedTurnWaitersForTesting() -> Int { scheduler.waiterCount }

  /// Leaves a turn. A shared turn's caller and priority are the task's, as when it was taken.
  func release(shared: Bool = false, lane: String = EngineStepScheduler.controlLaneID) {
    if lane == EngineStepScheduler.controlLaneID, !shared, aneUtilityTurn.deferExclusiveRelease() { return }
    let resumed = scheduler.leave(lane: lane, shared: shared, caller: shared ? EngineCallerScope.current : nil,
      priority: EngineRequestPriority.current, now: .now)
    if resumed.isEmpty, scheduler.isIdle {
      scheduleIdleUnloads()
      scheduleEmbeddingIdleUnload()
    }
    for waiter in resumed { waiter.resume() }
  }

  private func enqueueModelRequest(_ id: String) {
    queuedModelRequests[id, default: 0] += 1
    cancelIdleUnload(for: id)
  }

  private func dequeueModelRequest(_ id: String) {
    let count = queuedModelRequests[id, default: 0]
    if count <= 1 { queuedModelRequests.removeValue(forKey: id) }
    else { queuedModelRequests[id] = count - 1 }
  }

  private func nextIdleEpoch() -> UInt64 {
    idleEpoch = EngineModelSlots.nextGeneration(after: idleEpoch)
    return idleEpoch
  }

  func selectSlot(_ id: String) {
    activeModelID = id
    let cap = slots[id]?.profile.parallel ?? 1
    scheduler.sharedCapacity = cap
    scheduler.setSharedCapacity(cap, forLane: id)
  }

  func engineForModel(_ id: String) -> NativeMLXEngine? { slots[id]?.engine }

  private func cancelIdleUnload(for id: String) {
    idleTasks.removeValue(forKey: id)?.cancel()
    guard var slot = slots[id] else { return }
    slot.expiryGeneration = nextIdleEpoch()
    slot.idleDeadline = nil
    slots[id] = slot
  }

  private func scheduleIdleUnloads() {
    for id in Array(slots.keys).sorted() { scheduleIdleUnload(for: id) }
  }

  private func scheduleIdleUnload(for id: String) {
    guard var slot = slots[id] else { return }
    guard slot.activeRequests == 0, queuedModelRequests[id, default: 0] == 0 else { return }
    let pinned = isModelPinned(id, alias: slot.alias)
    let seconds = effectiveIdleUnloadSeconds(model: id, alias: slot.alias)
    let deadline = EngineModelSlots.idleDeadline(since: slot.idleSince, seconds: seconds, pinned: pinned)
    if slot.idleDeadline == deadline, idleTasks[id] != nil { return }
    idleTasks.removeValue(forKey: id)?.cancel()
    slot.expiryGeneration = nextIdleEpoch()
    slot.idleDeadline = deadline
    slots[id] = slot
    guard let deadline else { return }
    let generation = slot.expiryGeneration
    idleTasks[id] = Task { [weak self] in
      let wait = max(0, deadline.timeIntervalSinceNow)
      do { try await Task.sleep(for: .seconds(wait)) } catch { return }
      guard !Task.isCancelled else { return }
      await self?.unloadSlotIfExpired(id, expectedGeneration: generation)
    }
  }

  private func rescheduleIdleSlots() {
    for id in Array(slots.keys) {
      guard var slot = slots[id], slot.activeRequests == 0, queuedModelRequests[id, default: 0] == 0 else { continue }
      idleTasks.removeValue(forKey: id)?.cancel()
      slot.expiryGeneration = nextIdleEpoch()
      slot.idleDeadline = nil
      slots[id] = slot
      scheduleIdleUnload(for: id)
    }
  }

  private func scheduleEmbeddingIdleUnload() {
    guard embedding != nil, embeddingHint == nil, options.idleUnloadSeconds > 0 else { return }
    let deadline = Date().addingTimeInterval(TimeInterval(options.idleUnloadSeconds))
    if embeddingIdleDeadline == deadline, embeddingIdleTask != nil { return }
    embeddingIdleTask?.cancel()
    embeddingIdleDeadline = deadline
    embeddingIdleTask = Task { [weak self] in
      let wait = max(0, deadline.timeIntervalSinceNow)
      do { try await Task.sleep(for: .seconds(wait)) } catch { return }
      guard !Task.isCancelled else { return }
      await self?.unloadEmbeddingIfIdle(deadline: deadline)
    }
  }

  private func unloadEmbeddingIfIdle(deadline: Date) async {
    guard scheduler.isIdle, !scheduler.hasWaiters,
      embedding != nil, embeddingHint == nil, embeddingIdleDeadline == deadline,
      Date() >= deadline, scheduler.tryEnter(shared: false, caller: nil) else { return }
    embeddingIdleTask = nil
    embeddingIdleDeadline = nil
    clearEmbedding()
    release()
    await publish()
  }

  private func expirySnapshot(for slot: EngineModelSlot, id: String) -> EngineModelSlots.Expiry {
    EngineModelSlots.Expiry(generation: slot.expiryGeneration, deadline: slot.idleDeadline,
      pinned: isModelPinned(id, alias: slot.alias), activeRequests: slot.activeRequests,
      queuedRequests: queuedModelRequests[id, default: 0], hasTurnWaiters: scheduler.hasWaiters)
  }

  /// A timer can wake after a request was queued or settings changed. Drop only the task whose
  /// epoch it owns, then schedule again if this same slot is idle.
  private func rearmIdleUnloadIfCurrent(_ id: String, expectedGeneration: UInt64) {
    guard let slot = slots[id], slot.expiryGeneration == expectedGeneration else { return }
    idleTasks.removeValue(forKey: id)
    if slot.activeRequests == 0, queuedModelRequests[id, default: 0] == 0, !scheduler.hasWaiters {
      scheduleIdleUnload(for: id)
    }
  }

  private func unloadSlotIfExpired(_ id: String, expectedGeneration: UInt64) async {
    guard let initial = slots[id], initial.expiryGeneration == expectedGeneration else { return }
    guard EngineModelSlots.shouldExpire(expectedGeneration: expectedGeneration,
      current: expirySnapshot(for: initial, id: id), now: Date()) else {
      rearmIdleUnloadIfCurrent(id, expectedGeneration: expectedGeneration)
      return
    }
    do { try await acquire() } catch {
      rearmIdleUnloadIfCurrent(id, expectedGeneration: expectedGeneration)
      return
    }
    defer { release() }
    guard let current = slots[id], EngineModelSlots.shouldExpire(expectedGeneration: expectedGeneration,
      current: expirySnapshot(for: current, id: id), now: Date()) else {
      rearmIdleUnloadIfCurrent(id, expectedGeneration: expectedGeneration)
      return
    }
    let seconds = effectiveIdleUnloadSeconds(model: id, alias: current.alias)
    idleTasks.removeValue(forKey: id)
    await unloadSlotOwned(id)
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] unloaded idle model \(id) after \(seconds) s\n".utf8))
    await publish()
  }

  /// Compatibility hook used by idle-unload tests: retire unpinned idle chat and unhinted embedding.
  func unloadIfIdle() async {
    guard scheduler.isIdle, !scheduler.hasWaiters else { return }
    let chatID = activeModelID.flatMap { id in
      slots[id].flatMap { isModelPinned(id, alias: $0.alias) ? nil : id }
    }
    guard chatID != nil || (embedding != nil && embeddingHint == nil) else { return }
    do { try await acquire() } catch { return }
    defer { release() }
    if let id = chatID, let slot = slots[id], !isModelPinned(id, alias: slot.alias) {
      await unloadSlotOwned(id)
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] unloaded idle model \(id) after \(effectiveIdleUnloadSeconds(model: id, alias: slot.alias)) s\n".utf8))
    }
    if embeddingHint == nil { clearEmbedding() }
    await publish()
  }

  /// One explicit tuning task, including its wait for the existing exclusive gate.
  func tuneMTPDepth(id: UUID, model: String, settings: EngineMTPDepthAutotuner.Settings) async throws
    -> EngineMTPDepthAutotuner.Receipt {
    guard mtpDepthTuning == nil, topologyTuning == nil else {
      throw CoreFailure(code: "busy_service", message: "A tuning sweep is already pending.")
    }
    _ = try settings.validated()
    let task = Task { try await self.tuneMTPDepthOwned(model: model, settings: settings) }
    mtpDepthTuning = (id, task)
    defer { if mtpDepthTuning?.id == id { mtpDepthTuning = nil } }
    return try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
  }

  func cancelMTPDepth(id: UUID) -> Bool {
    guard let current = mtpDepthTuning, current.id == id else { return false }
    current.task.cancel()
    return true
  }

  private func tuneMTPDepthOwned(model: String, settings: EngineMTPDepthAutotuner.Settings) async throws
    -> EngineMTPDepthAutotuner.Receipt {
    try await acquire()
    defer { release() }
    try Task.checkCancellation()
    guard let slot = loaded, slot.entry.id == model || slot.alias == model else {
      throw CoreFailure(code: "provider_changed", message: "The requested MTP target is no longer the loaded model.")
    }
    try await admitModelSignature(slot.entry)
    activeWork += 1
    defer { activeWork = max(0, activeWork - 1) }
    await publish()
    do {
      var receipt = try await slot.engine.tuneMTPDepth(model: slot.entry.id, settings: settings)
      try Task.checkCancellation()
      guard loaded?.identity == slot.identity, loaded?.at == slot.at else {
        throw CoreFailure(code: "provider_changed", message: "The loaded target changed during the MTP sweep.")
      }
      receipt.alias = slot.alias
      receipt.loadedAt = slot.at.timeIntervalSince1970
      if let directory = options.stateDirectory {
        receipt.receiptPath = try EngineMTPDepthAutotuner.save(receipt, stateDirectory: directory).path
      }
      await publish()
      return receipt
    } catch {
      await publish()
      throw error
    }
  }

  /// One explicit layer map sweep on the loaded GGUF, including its wait for the exclusive gate
  /// (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md, "Recommend a layer map").
  func tuneGGUFTopology(id: UUID, model: String, settings: EngineGGUFTopologyTuner.Settings) async throws
    -> EngineGGUFTopologyTuner.Receipt {
    guard topologyTuning == nil, mtpDepthTuning == nil else {
      throw CoreFailure(code: "busy_service", message: "A tuning sweep is already pending.")
    }
    _ = try settings.validated()
    let task = Task { try await self.tuneGGUFTopologyOwned(model: model, settings: settings) }
    topologyTuning = (id, task)
    defer { if topologyTuning?.id == id { topologyTuning = nil } }
    return try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
  }

  func cancelGGUFTopology(id: UUID) -> Bool {
    guard let current = topologyTuning, current.id == id else { return false }
    current.task.cancel()
    return true
  }

  private func tuneGGUFTopologyOwned(model: String, settings: EngineGGUFTopologyTuner.Settings) async throws
    -> EngineGGUFTopologyTuner.Receipt {
    try await acquire()
    defer { release() }
    try Task.checkCancellation()
    guard let slot = loaded, slot.entry.id == model || slot.alias == model, slot.entry.format == "gguf" else {
      throw CoreFailure(code: "provider_changed", message: "The requested GGUF is no longer the loaded model.")
    }
    try await admitModelSignature(slot.entry)
    activeWork += 1
    defer { activeWork = max(0, activeWork - 1) }
    await publish()
    do {
      var receipt = try await slot.engine.tuneGGUFTopology(model: slot.entry.id, profile: slot.profile, settings: settings)
      try Task.checkCancellation()
      guard loaded?.identity == slot.identity, loaded?.at == slot.at else {
        throw CoreFailure(code: "provider_changed", message: "The loaded model changed during the layer map sweep.")
      }
      receipt.alias = slot.alias
      receipt.loadedAt = slot.at.timeIntervalSince1970
      if let directory = options.stateDirectory {
        receipt.receiptPath = try EngineGGUFTopologyTuner.save(receipt, stateDirectory: directory).path
      }
      await publish()
      return receipt
    } catch {
      await publish()
      throw error
    }
  }

  // MARK: Load and unload

  /// Tests only: installs a synthetic resident slot to exercise slot-reuse validation and
  /// in-place drafter replacement checks without loading GPU/Metal weights.
  func installSlotForTesting(_ slot: EngineModelSlot) {
    slots[slot.entry.id] = slot
    selectSlot(slot.entry.id)
  }

  /// Tests only: reads the current library revision for building matching synthetic resident slots.
  func currentLibraryRevisionForTesting() -> UInt64 {
    libraryRevision
  }

  /// Tests only: exercises `loadOwned` under the host turn gate (e.g. with `allowReload: false`
  /// to assert resident slot reuse, signature admission, or stale-slot invalidation on pure CPU).
  @discardableResult
  func loadOwnedForTesting(
    _ id: String,
    profile: NativeLoadProfile? = nil,
    alias: String? = nil,
    allowReload: Bool = false
  ) async throws -> Bool {
    try await acquire()
    defer { release() }
    return try await loadOwned(id, profile: profile, alias: alias, allowReload: allowReload)
  }

  /// Loads a chat model by catalog id; the control channel's `load`.
  func load(_ id: String, profile: NativeLoadProfile = NativeLoadProfile(), alias: String? = nil,
    residency: EngineSlotResidency = EngineSlotResidency()) async throws -> EngineStatus {
    try await acquire()
    defer { release() }
    try await loadOwned(id, profile: profile, alias: alias)
    applyResidency(residency, to: id)
    return await status()
  }

  /// Sets a slot's own pin and idle time (specs/orvlet-engine-runtime-parity.md, "Residency set at
  /// load or by a request"). The idle deadline is scheduled again when the turn is released.
  func applyResidency(_ update: EngineSlotResidency, to model: String) {
    guard update != EngineSlotResidency(), var slot = slots[model] else { return }
    slot.residency = slot.residency.merging(update)
    slots[model] = slot
    cancelIdleUnload(for: model)
  }

  /// Automatic serving-window growth shares the same exclusive gate as load, unload and generation.
  func admitContext(_ request: EngineContextAdmissionRequest) async throws -> EngineContextAdmissionResult {
    guard EngineCallerScope.current == nil else { throw EngineAPIFailure.invalid("Only the Engine owner can expand context.") }
    try await acquire()
    defer { release() }
    try Task.checkCancellation()
    let table = await presetTable()
    let (id, alias) = table.resolve(request.model)
    if slots[id] == nil { try await loadOwned(id, profile: table.preset(model: id, alias: alias)?.profile, alias: alias) }
    guard let slot = slots[id], let resident = await slot.engine.residentModel() else {
      throw CoreFailure(code: "model_not_found", message: "The requested model is not loaded.")
    }
    if let alias, let preset = table.preset(model: id, alias: alias), preset.profile != slot.profile {
      throw EngineAPIFailure.conflict("The selected preset differs from the resident model; its normal load must complete before context admission.")
    }
    // Re-read original metadata; a resident model's contextTokens is its serving window.
    let original = try await bindChatTemplate(try await LocalMLXModel.inspect(slot.entry.location), entry: slot.entry)
    try await admitModelSignature(slot.entry)
    let resolvedDraft = try await resolveEffectiveDraft(profile: slot.profile, target: slot.entry)
    guard original.identity == resident.identity, slot.catalogRevision == libraryRevision,
      slot.artifactPath == slot.entry.location.resolvingSymlinksInPath().standardizedFileURL.path,
      slot.draftPath == resolvedDraft?.canonicalPath,
      slot.draftFingerprint == resolvedDraft?.fingerprint else {
      throw CoreFailure(code: "provider_changed", message: "The model library changed; load the model again before context admission.")
    }
    let trained = max(resident.contextTokens, original.cacheGeometry?.trainedContextTokens ?? original.contextTokens)
    let current = resident.contextTokens
    func result(_ outcome: String, tokens: Int? = nil, reason: String? = nil) -> EngineContextAdmissionResult {
      .init(model: request.model, outcome: outcome, previousContextTokens: current,
        contextTokens: tokens ?? current, trainedContextTokens: trained, reason: reason)
    }
    guard request.requiredContextTokens > current else { return result("unchanged") }
    let automatic = slot.profile.context == .automatic
    guard let target = EngineContextAdmissionPolicy.target(current: current,
      required: request.requiredContextTokens, trained: trained, automatic: automatic) else {
      return result("refused", reason: automatic
        ? "The requested context exceeds this model's trained limit of \(trained) tokens."
        : "This model has an explicit context cap of \(current) tokens.")
    }
    do {
      if (slot.profile.parallel ?? 1) > 1 || slot.profile.draftModel != nil || resolvedDraft != nil
        || slot.draftPath != nil || slot.profile.mtpDepth != nil || slot.profile.selfSpeculation != nil {
        // Retain the original slot and all its leases until the candidate is fully admitted.
        let candidate = makeModelEngine()
        let started = Date()
        do {
          var selected = original
          selected.contextTokens = trained
          var profile = slot.profile
          profile.context = .tokens(target)
          let inspectedDraft = try await inspectResolvedDraft(resolvedDraft)
          try await candidate.load(selected, profile: profile, draft: inspectedDraft,
            adapter: try adapterSelection(profile, entry: slot.entry),
            assistant: try await assistantSelection(profile, target: slot.entry),
            mtpAdapter: try mtpAdapterSelection(profile, entry: slot.entry, selected: selected),
            int8KVQualified: int8KVQualified(selected, profile: profile))
          try await configureNewEngineToCurrentOptions(candidate)
          try await admitModelSignature(slot.entry)
          try await revalidateResolvedDraft(resolvedDraft, inspected: inspectedDraft)
          try Task.checkCancellation()
          guard let replacement = await candidate.residentModel(), replacement.contextTokens >= target else {
            throw CoreFailure(code: "resource_pressure", message: "The replacement could not admit the larger context.")
          }
          try replacement.validate()
          try Task.checkCancellation()
          var callerGrown = slot.callerProfile
          callerGrown.context = .tokens(target)
          slots[id] = EngineModelSlot(entry: slot.entry, engine: candidate, identity: replacement.identity,
            at: Date(), seconds: Date().timeIntervalSince(started), profile: profile, callerProfile: callerGrown,
            catalogRevision: slot.catalogRevision, artifactPath: slot.artifactPath,
            draftPath: resolvedDraft?.canonicalPath, draftFingerprint: resolvedDraft?.fingerprint,
            alias: slot.alias, lastUsed: slot.lastUsed, idleSince: slot.idleSince,
            idleDeadline: slot.idleDeadline, expiryGeneration: slot.expiryGeneration, activeRequests: 0,
            residency: slot.residency, topologySignature: slot.topologySignature)
          selectSlot(id)
          try? await slot.engine.unload()
        } catch {
          try? await candidate.unload()
          throw error
        }
      } else {
        try await slot.engine.growContext(to: target, trainedTokens: trained)
      }
      await publish()
      return result("expanded", tokens: target)
    } catch {
      if Task.isCancelled || error is CancellationError { throw CancellationError() }
      return result("refused", reason: String(LocalModelServer.message(for: error).prefix(4096)))
    }
  }

  func unload(model: String? = nil) async throws -> EngineStatus {
    try await acquire()
    defer { release() }
    if let model {
      let trimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
      let matchedID: String?
      if slots[trimmed] != nil {
        matchedID = trimmed
      } else {
        matchedID = slots.first(where: { $0.key == model || $0.value.alias == trimmed })?.key
      }
      if let matchedID {
        let wasSidecar = matchedID == fimSidecarModelID || slots[matchedID]?.role == .fimSidecar
        await unloadSlotOwned(matchedID)
        if wasSidecar { _ = fimSidecarResidency.unload() }
      } else if trimmed == fimSidecarModelID || trimmed == fimSidecarResidency.residentModelID {
        await unloadFIMSidecarOwned()
      }
    } else {
      await unloadOwned()
    }
    await publish()
    return await status()
  }

  /// Whether a model's base weights must (re)load. Adapter-only changes keep the resident model.
  /// `requested == nil` keeps the model's existing settings.
  static func needsReload(
    loadedID: String?, loadedProfile: NativeLoadProfile?, requestedID: String, requested: NativeLoadProfile?
  ) -> Bool {
    guard let loadedID, loadedID == requestedID else { return true }
    guard let requested else { return false }
    guard let loadedProfile else { return true }
    return loadedProfile != requested && !changesOnlyAdapters(from: loadedProfile, to: requested)
  }

  /// The most adapter bytes an in-place swap may hold at once (outgoing kept for rollback plus
  /// incoming): the fixed overhead every resident MLX reservation already includes.
  static let maximumAdapterTransitionBytes: UInt64 = EngineAdapterStack.maximumInPlaceTransitionBytes

  /// Whether swapping `current` for `next` stays within `maximumAdapterTransitionBytes`. An
  /// unresolvable stack never swaps in place; the reload path reports its error.
  static func adapterTransitionFits(current: Result<EngineAdapterStack?, any Error>,
    next: Result<EngineAdapterStack?, any Error>) -> Bool {
    guard case .success(let outgoing) = current, case .success(let incoming) = next,
      let currentBytes = outgoing == nil ? 0 : outgoing?.weightsBytes else { return false }
    return EngineAdapterStack.inPlaceTransitionFits(currentBytes: currentBytes, next: incoming)
  }

  static func changesOnlyAdapters(from current: NativeLoadProfile, to requested: NativeLoadProfile) -> Bool {
    guard current != requested else { return false }
    var currentBase = current
    currentBase.adapter = nil
    currentBase.adapters = nil
    var requestedBase = requested
    requestedBase.adapter = nil
    requestedBase.adapters = nil
    return currentBase == requestedBase
  }

  /// `profile == nil` loads a model that is not loaded with the default settings and keeps a loaded
  /// one as it is; a control `load` always names its settings.
  /// Returns true when this call loaded the model into a new slot (not when it reused one).
  @discardableResult
  private func loadOwned(_ id: String, profile requestedProfile: NativeLoadProfile? = nil, alias: String? = nil, allowReload: Bool = true) async throws -> Bool {
    EngineLoadTrace.mark("host.load.begin \(id)")
    guard let entry = await entry(id) else {
      throw CoreFailure(code: "model_not_found", message: "No model named '\(id)' was found on this Mac. Refresh the model list.")
    }
    guard FileManager.default.fileExists(atPath: entry.path) else {
      throw CoreFailure(code: "model_not_found", message: "The model folder is unavailable. Reconnect its volume and refresh the Library.")
    }
    EngineLoadTrace.mark("host.catalog-entry")
    try await admitModelSignature(entry)
    EngineLoadTrace.mark("host.signature-admitted")
    let admittedRevision = libraryRevision
    let canonicalPath = entry.location.resolvingSymlinksInPath().standardizedFileURL.path
    let existing = slots[id]
    var requestedProfile = requestedProfile
    var downloadPlan: NativeDownloadRunPlan?
    if !tuningBypass, existing == nil || requestedProfile != nil,
      requestedProfile?.context == nil || requestedProfile?.context == .automatic {
      downloadPlan = try await NativeDownloadRunPlan.read(at: entry.location)
      if let plan = downloadPlan {
        _ = try plan.validated(budget: governor.memoryStatus()?.budgetBytes ?? governor.budget.usableBytes)
        var intent = requestedProfile ?? NativeLoadProfile()
        intent.context = .tokens(plan.contextTokens)
        requestedProfile = intent
      }
    }
    let callerProfile: NativeLoadProfile
    if tuningBypass {
      callerProfile = tuningCallerProfile ?? existing?.callerProfile ?? requestedProfile ?? NativeLoadProfile()
    } else {
      callerProfile = requestedProfile ?? existing?.callerProfile ?? NativeLoadProfile()
    }
    var profile = tuningBypass ? (requestedProfile ?? callerProfile) : (existing != nil && requestedProfile == nil ? existing!.profile : callerProfile)
    // A saved tuning profile fills the load settings the caller left at their defaults (row 2303), and an
    // adopted self-tuning change (row 2763) is laid on top: the history is the setting in force.
    if existing == nil || requestedProfile != nil, !tuningBypass {
      let saved = await savedTuning(for: entry)?.chosen ?? EngineModelTuner.Knobs()
      let history: [EngineSelfTuning.Entry]
      if let directory = options.stateDirectory {
        history = EngineSelfTuning.HistoryStore(stateDirectory: directory)
          .load(modelIdentity: (await tuningKey(entry)).modelIdentity)
      } else {
        history = []
      }
      profile = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved, history: history)
    }
    let resolvedDraft = try await resolveEffectiveDraft(profile: profile, target: entry)
    let draftPath = resolvedDraft?.canonicalPath
    let draftFingerprint = resolvedDraft?.fingerprint
    // An adapter-only change swaps layers in place when the outgoing and incoming adapter arrays fit
    // the resident reservation's fixed overhead together; a larger change reloads the slot instead.
    let adapterOnlyChange = requestedProfile != nil && existing.map { Self.changesOnlyAdapters(from: $0.profile, to: profile) } == true
    let requestedAdapters: Result<EngineAdapterStack?, any Error>? = adapterOnlyChange && allowReload
      ? Result { try adapterSelection(profile, entry: entry) } : nil
    // A requested stack that cannot be resolved is refused before the resident model loses its
    // adapter or its weights (specs/orvlet-engine-lora-hot-swap-v153-row-1107.md).
    if case .failure(let error)? = requestedAdapters { throw error }
    // A GGUF device topology sidecar (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md) is
    // part of what a slot was loaded with. A new or edited file is validated, and a conflicting
    // gpuLayers refused, before the resident slot is touched; a changed file then reloads the slot.
    var topologySignature: Data?
    if entry.format == "gguf" {
      topologySignature = try await GGUFDeviceTopologyV153Row1275.signature(nextTo: entry.location)
      // A preset's layer map takes precedence over the sidecar and is checked against the model too.
      if requestedProfile != nil, let ranges = profile.cpuLayerRanges, !ranges.isEmpty {
        let inspected = try await LocalMLXModel.inspect(entry.location)
        _ = try GGUFDeviceTopologyV153Row1275.indices(ranges,
          layerCount: GGUFDeviceTopologyV153Row1275.layerCount(for: inspected))
        guard profile.gpuLayers == nil else {
          throw CoreFailure(code: "unavailable_capability",
            message: "A CPU layer map places its own layers; remove gpuLayers from the preset.")
        }
      }
      if profile.cpuLayerRanges == nil, let topologySignature,
        topologySignature != existing?.topologySignature || requestedProfile != nil {
        let inspected = try await LocalMLXModel.inspect(entry.location)
        _ = try GGUFDeviceTopologyV153Row1275.parse(topologySignature,
          layerCount: GGUFDeviceTopologyV153Row1275.layerCount(for: inspected))
        guard profile.gpuLayers == nil else {
          throw CoreFailure(code: "unavailable_capability",
            message: "A GGUF device topology places its own CPU layers; remove gpuLayers or the topology file.")
        }
      }
    }
    let swapsInPlace = (entry.format == "gguf" && requestedAdapters != nil)
      || (entry.format == "mlx" && requestedAdapters.flatMap { next in
        existing.map { slot in
          Self.adapterTransitionFits(current: Result { try adapterSelection(slot.profile, entry: entry) }, next: next)
        }
      } == true)
    if let existing, existing.catalogRevision == libraryRevision, existing.artifactPath == canonicalPath,
      existing.draftPath == draftPath, existing.draftFingerprint == draftFingerprint,
      existing.topologySignature == topologySignature,
      !adapterOnlyChange || swapsInPlace || !allowReload {
      if adapterOnlyChange {
        guard allowReload else {
          throw CoreFailure(code: "model_not_found", message: "The model library changed. Load this model in Orvlet before using the Ollama API.")
        }
        do {
          var selected = try await LocalMLXModel.inspect(entry.location)
          selected = try await bindChatTemplate(selected, entry: entry)
          let draft = try await inspectResolvedDraft(resolvedDraft)
          let adapter = try adapterSelection(profile, entry: entry)
          let assistant = try await assistantSelection(profile, target: entry)
          let mtpAdapter = try mtpAdapterSelection(profile, entry: entry, selected: selected)
          try await configureNewEngineToCurrentOptions(existing.engine)
          try await loadWithMemoryEviction(existing.engine, id: id, selected: selected, profile: profile,
            draft: draft, adapter: adapter, assistant: assistant, mtpAdapter: mtpAdapter)
          try await admitModelSignature(entry)
          try await revalidateResolvedDraft(resolvedDraft, inspected: draft)
          guard let resident = await existing.engine.residentModel() else {
            throw CoreFailure(code: "provider_failure", message: "The model did not stay loaded after its adapter changed.")
          }
          if var updated = slots[id] {
            updated.profile = profile
            updated.callerProfile = callerProfile
            updated.identity = resident.identity
            if alias != nil { updated.alias = alias }
            updated.lastUsed = .now
            updated.idleSince = Date()
            slots[id] = updated
          }
          if let plan = downloadPlan, let resident = await existing.engine.residentModel() {
            try plan.validateOutcome(context: resident.contextTokens, residency: await existing.engine.status().weightResidency?.mode)
          }
          selectSlot(id)
          cancelIdleUnload(for: id)
          lastError = nil
          await publish()
          return false
        } catch {
          if await existing.engine.residentModel() == nil { await unloadSlotOwned(id) }
          lastError = LocalModelServer.message(for: error)
          await publish()
          throw error
        }
      }
      if !Self.needsReload(loadedID: existing.entry.id, loadedProfile: existing.profile, requestedID: id,
        requested: requestedProfile == nil ? nil : profile) {
        if var reused = slots[id] {
          if alias != nil { reused.alias = alias }
          if !tuningBypass, requestedProfile != nil { reused.callerProfile = callerProfile }
          reused.lastUsed = .now
          slots[id] = reused
        }
        if let plan = downloadPlan, let resident = await existing.engine.residentModel() {
          try plan.validateOutcome(context: resident.contextTokens, residency: await existing.engine.status().weightResidency?.mode)
        }
        selectSlot(id)
        cancelIdleUnload(for: id)
        return false
      }
    }
    guard allowReload else {
      throw CoreFailure(code: "model_not_found", message: "The model library changed. Load this model in Orvlet before using the Ollama API.")
    }
    guard entry.kind == "chat" else {
      throw CoreFailure(code: "unavailable_capability", message: "\(entry.name) cannot be loaded as a chat model. \(entry.readiness)")
    }
    if existing != nil { await unloadSlotOwned(id) }
    loadingModel = id
    await publish()
    let started = Date()
    let modelEngine = makeModelEngine()
    // Load events (specs/orvlet-engine-load-progress.md): Main, and the request that opted in.
    let loadID = UUID().uuidString.lowercased()
    let observer = EngineLoadObserver.current
    let handler = loadProgressHandler
    let emit: @Sendable (EngineLoadProgress) -> Void = { event in
      handler(event)
      observer?(event)
    }
    var startedEvent = EngineLoadProgress(loadId: loadID, model: id, phase: .started)
    startedEvent.format = entry.format
    startedEvent.weightsBytes = entry.sizeBytes > 0 ? UInt64(entry.sizeBytes) : nil
    emit(startedEvent)
    let throttle = EngineLoadProgressThrottle()
    let fractionSink = EngineLoadFractionSink { value, estimated in
      guard let admitted = throttle.admit(value) else { return }
      var event = EngineLoadProgress(loadId: loadID, model: id, phase: .progress)
      event.fraction = (admitted * 10_000).rounded() / 10_000
      event.estimated = estimated
      emit(event)
    }
    let work = Task<Void, any Error> {
      try await EngineLoadFractionSink.$current.withValue(fractionSink) {
        try await self.loadFreshSlot(id, entry: entry, engine: modelEngine, profile: profile, callerProfile: callerProfile, downloadPlan: downloadPlan,
          alias: alias, started: started, admittedRevision: admittedRevision, canonicalPath: canonicalPath,
          resolvedDraft: resolvedDraft, topologySignature: topologySignature, onEvict: { victim in
            var event = EngineLoadProgress(loadId: loadID, model: id, phase: .evicting)
            event.evictedModel = victim
            emit(event)
          })
      }
    }
    currentLoad = (loadID, id, work)
    defer {
      if currentLoad?.loadId == loadID { currentLoad = nil }
      cancelledLoadIDs.remove(loadID)
    }
    do {
      try await withTaskCancellationHandler { try await work.value } onCancel: { work.cancel() }
    } catch {
      let explicitlyCancelled = cancelledLoadIDs.contains(loadID)
      let cancelled = explicitlyCancelled || error is CancellationError || Task.isCancelled
      var event = EngineLoadProgress(loadId: loadID, model: id, phase: cancelled ? .cancelled : .failed)
      event.error = cancelled
        ? .init(code: "load_cancelled", message: EngineLoadProgress.cancelledMessage)
        : .init(code: (error as? CoreFailure)?.code ?? "provider_failure",
          message: String(LocalModelServer.message(for: error).prefix(4096)))
      emit(event)
      if explicitlyCancelled {
        // The owner of a load that `cancelLoad` stopped gets a typed failure, not a dropped request.
        throw CoreFailure(code: "load_cancelled", message: EngineLoadProgress.cancelledMessage)
      }
      throw cancelled && !(error is CancellationError) ? CancellationError() : error
    }
    // Ready only after the identity check and one short test generation (row 2256).
    do { try await verifyLoaded(id) } catch {
      await unloadSlotOwned(id)
      var failed = EngineLoadProgress(loadId: loadID, model: id, phase: .failed)
      failed.error = .init(code: EngineLoadVerification.failureCode, message: String(LocalModelServer.message(for: error).prefix(4096)))
      emit(failed)
      throw error
    }
    var succeeded = EngineLoadProgress(loadId: loadID, model: id, phase: .succeeded)
    succeeded.seconds = (Date().timeIntervalSince(started) * 1000).rounded() / 1000
    emit(succeeded)
    return true
  }

  /// The post-load checks of row 2256: the checkpoint's manifest names the model that loaded, and the model completes
  /// one short generation. Each failure says which check failed.
  private func verifyLoaded(_ id: String) async throws {
    guard let slot = slots[id], let resident = await slot.engine.residentModel() else {
      throw EngineLoadVerification.identityFailure(manifestID: "(none)", loaded: id)
    }
    if let manifest = EngineLoadVerification.manifestModelID(directory: resident.directory),
      !EngineLoadVerification.matches(manifestID: manifest, folder: resident.directory.lastPathComponent, catalogID: slot.entry.id) {
      throw EngineLoadVerification.identityFailure(manifestID: manifest, loaded: slot.entry.id)
    }
    var probe = LocalInferenceRequest(messages: [.init(role: .user, content: "Reply with one word: ready.")], tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: 4, temperature: 0)
    probe.cachePartition = .default
    // A model that always reasons refuses a request that does not say so.
    if await alwaysReasons(model: id) { probe.thinking = true }
    do {
      let result = try await EngineSelfTuning.$isInternalProbe.withValue(true) {
        try await NativeLearnedResidency.$suppressRecording.withValue(true) {
          try await slot.engine.respondToAPI(probe, expectedModelID: slot.identity, onSnapshot: { _ in })
        }
      }
      guard result.outputTokens > 0 else { throw EngineLoadVerification.generationFailure("the model produced no token.") }
    } catch let failure as CoreFailure where failure.code == EngineLoadVerification.failureCode {
      throw failure
    } catch {
      throw EngineLoadVerification.generationFailure(String(LocalModelServer.message(for: error).prefix(300)))
    }
  }

  /// The body of a fresh chat-slot load; runs in the cancellable load task of `loadOwned`.
  private func loadFreshSlot(_ id: String, entry: EngineCatalogEntry, engine modelEngine: NativeMLXEngine,
    profile: NativeLoadProfile, callerProfile: NativeLoadProfile, downloadPlan: NativeDownloadRunPlan?, alias: String?, started: Date,
    admittedRevision: UInt64, canonicalPath: String, resolvedDraft: EngineResolvedDraft?, topologySignature: Data?,
    role: EngineSlotRole = .primary, allowEviction: Bool = true,
    onEvict: @escaping @Sendable (String) -> Void) async throws {
    // MLX has no per-byte callback: estimate from the footprint (specs/orvlet-engine-load-progress.md).
    let sampler: Task<Void, Never>? = {
      guard entry.format == "mlx", entry.sizeBytes > 0, let sink = EngineLoadFractionSink.current,
        let baseline = Self.processFootprint() else { return nil }
      let weights = UInt64(entry.sizeBytes)
      return Task.detached(priority: .utility) {
        while !Task.isCancelled {
          try? await Task.sleep(nanoseconds: 250_000_000)
          guard !Task.isCancelled, let now = Self.processFootprint(),
            let fraction = EngineMLXLoadEstimate.fraction(baseline: baseline, current: now, weightsBytes: weights) else { continue }
          sink.report(fraction, true)
        }
      }
    }()
    defer { sampler?.cancel() }
    do {
      // A new primary chat slot releases an idle image model as before; a FIM sidecar never evicts
      // primary models or unrelated slots.
      if allowEviction {
        await images?.release(reason: "chat model load")
      }
      EngineLoadTrace.mark("host.fresh-slot")
      var selected = try await LocalMLXModel.inspect(entry.location)
      EngineLoadTrace.mark("host.inspected")
      selected = try await bindChatTemplate(selected, entry: entry)
      EngineLoadTrace.mark("host.chat-template")
      let draft = try await inspectResolvedDraft(resolvedDraft)
      let adapter = try adapterSelection(profile, entry: entry)
      let assistant = try await assistantSelection(profile, target: entry)
      let mtpAdapter = try mtpAdapterSelection(profile, entry: entry, selected: selected)
      try await loadWithMemoryEviction(modelEngine, id: id, selected: selected, profile: profile,
        draft: draft, adapter: adapter, assistant: assistant, mtpAdapter: mtpAdapter,
        allowEviction: allowEviction, onEvict: onEvict)
      EngineLoadTrace.mark("host.engine-loaded")
      sampler?.cancel()
      try Task.checkCancellation()
      try await admitModelSignature(entry)
      EngineLoadTrace.mark("host.signature-readmitted")
      try await revalidateResolvedDraft(resolvedDraft, inspected: draft)
      try await configureNewEngineToCurrentOptions(modelEngine)
      if options.automaticPromptCachePersistence, let reason = await modelEngine.promptCachePersistenceInertReason {
        startupNotice?(PromptCachePersistenceNotice.line(model: id, reason: reason))
      }
      guard let resident = await modelEngine.residentModel() else {
        throw CoreFailure(code: "provider_failure", message: "The model did not stay loaded.")
      }
      if let plan = downloadPlan {
        _ = try plan.validated(budget: governor.memoryStatus()?.budgetBytes ?? governor.budget.usableBytes)
        try plan.validateOutcome(context: resident.contextTokens, residency: await modelEngine.status().weightResidency?.mode)
      }
      slots[id] = EngineModelSlot(entry: entry, engine: modelEngine, identity: resident.identity,
        at: Date(), seconds: Date().timeIntervalSince(started), profile: profile, callerProfile: callerProfile,
        catalogRevision: admittedRevision, artifactPath: canonicalPath,
        draftPath: resolvedDraft?.canonicalPath, draftFingerprint: resolvedDraft?.fingerprint,
        alias: alias, lastUsed: .now, idleSince: Date(), idleDeadline: nil, expiryGeneration: nextIdleEpoch(),
        activeRequests: 0, topologySignature: topologySignature, role: role)
      if role != .fimSidecar {
        selectSlot(id)
      } else {
        scheduler.setSharedCapacity(1, forLane: id)
      }
      lastError = nil
      try? FileHandle.standardError.write(contentsOf: Data(String(format: "[orvlet-engine] loaded %@ in %.2f s\n", entry.id, Date().timeIntervalSince(started)).utf8))
    } catch {
      try? await modelEngine.unload()
      loadingModel = nil
      lastError = LocalModelServer.message(for: error)
      await publish()
      throw error
    }
    loadingModel = nil
    await publish()
  }

  func makeModelEngine() -> NativeMLXEngine {
    NativeMLXEngine(core: governor, promptReuse: options.promptReuse, defaultThinkingBudget: options.defaultThinkingBudget,
      automaticPromptCacheStore: automaticPromptCacheStore,
      automaticPromptCachePersistenceEnabled: automaticPromptCachePersistenceEnabled,
      automaticPromptCacheSealing: automaticPromptCacheSealing,
      draftTreeCostStore: Self.draftTreeCostStore(stateDirectory: options.stateDirectory),
      strategyStore: Self.strategyStore(stateDirectory: options.stateDirectory),
      residencyHeartbeat: Self.residencyHeartbeatConfiguration(options),
      visionResidencyPolicy: options.visionResidencyPolicy ?? .defaultPolicy)
  }

  /// Row 2151: the resident-model keep-warm interval. The load option wins; otherwise the process
  /// environment (`ORVLET_ENGINE_RESIDENCY_HEARTBEAT=1`) opts in, which is how the real-weight
  /// measurement compares the same build with the heartbeat on and off.
  private static func residencyHeartbeatConfiguration(_ options: EngineOptions)
    -> EngineResidencyHeartbeatConfiguration? {
    if options.residencyHeartbeat {
      return EngineResidencyHeartbeatConfiguration(interval: options.residencyHeartbeatSeconds ?? 2)
    }
    return EngineResidencyHeartbeatConfiguration(environment: ProcessInfo.processInfo.environment)
  }

  /// Draft-tree cost tables live in the engine's state directory (specs/orvlet-engine-dynamic-draft-trees.md).
  private static func strategyStore(stateDirectory: String?) -> NativeStrategyRouting.Store? {
    guard let directory = stateDirectory?.trimmingCharacters(in: .whitespacesAndNewlines), !directory.isEmpty
    else { return nil }
    return NativeStrategyRouting.Store(stateDirectory: URL(fileURLWithPath: directory, isDirectory: true))
  }

  private static func draftTreeCostStore(stateDirectory: String?) -> NativeDraftTreeCostStore? {
    guard let directory = stateDirectory?.trimmingCharacters(in: .whitespacesAndNewlines), !directory.isEmpty
    else { return nil }
    return NativeDraftTreeCostStore(stateDirectory: URL(fileURLWithPath: directory, isDirectory: true))
  }

  /// The draft-tree Calibrate action on the loaded model, with the exclusive turn held while it measures.
  func calibrateDraftTree(model: String, settings: NativeDraftTreeCalibration.Settings) async throws
    -> NativeDraftTreeCalibrationReceipt {
    guard mtpDepthTuning == nil, topologyTuning == nil else {
      throw CoreFailure(code: "busy_service", message: "A tuning sweep is already pending.")
    }
    _ = try settings.validated()
    try await acquire()
    defer { release() }
    try Task.checkCancellation()
    guard let slot = loaded, slot.entry.id == model || slot.alias == model else {
      throw CoreFailure(code: "provider_changed", message: "The requested draft-tree target is no longer the loaded model.")
    }
    try await admitModelSignature(slot.entry)
    activeWork += 1
    defer { activeWork = max(0, activeWork - 1) }
    await publish()
    do {
      let receipt = try await slot.engine.calibrateDraftTree(model: slot.entry.id, settings: settings)
      await publish()
      return receipt
    } catch {
      await publish()
      throw error
    }
  }

  private func configureNewEngineToCurrentOptions(_ engine: NativeMLXEngine) async throws {
    while true {
      let revision = optionsRevision
      await engine.setPromptReuse(options.promptReuse)
      await engine.setDefaultThinkingBudget(options.defaultThinkingBudget)
      await engine.setVisionResidencyPolicy(options.visionResidencyPolicy ?? .defaultPolicy)
      await engine.setPromptCacheSaveFailure(cacheSaveFailureNotice)
      try await engine.configureAutomaticPromptCachePersistence(automaticPromptCachePersistenceEnabled,
        store: automaticPromptCacheStore, sealing: automaticPromptCacheSealing)
      if revision == optionsRevision { return }
    }
  }

  /// Whether an 8-bit load of this model may proceed: full precision and short windows always can;
  /// a long-window checkpoint needs a saved 64K needle pass for the group it will use.
  func int8KVQualified(_ selected: LocalMLXModel, profile: NativeLoadProfile) -> Bool {
    guard NativeInt8KVQualification.requiresNeedle(precision: profile.kvPrecision,
      geometry: selected.cacheGeometry) else { return true }
    guard let group = selected.cacheGeometry?.quantizationGroup(requested: profile.kvGroupSize) else {
      return false
    }
    return int8KVQualification.qualifies(model: selected.identity, groupSize: group)
  }

  func loadWithMemoryEviction(
    _ engine: NativeMLXEngine, id: String, selected: LocalMLXModel, profile: NativeLoadProfile,
    draft: LocalMLXModel?, adapter: EngineAdapterStack?, assistant: EngineCatalogEntry? = nil,
    mtpAdapter: EngineResolvedMTPAdapter? = nil, int8KVQualificationProbe: Bool = false,
    allowEviction: Bool = true,
    onEvict: (@Sendable (String) -> Void)? = nil
  ) async throws {
    var evicted: Set<String> = []
    let int8Qualified = int8KVQualificationProbe || int8KVQualified(selected, profile: profile)
    // Row 2544: the router's margin is a pre-load policy. Models it unloads here are reported through
    // the same `evicting` load event as the after-refusal evictions below.
    let incomingBytes = profile.textOnly == true || selected.loader == .language
      ? selected.effectiveWeightsBytes(for: .language)
      : selected.weightsBytes
    if allowEviction {
      await unloadForMargin(id: id, incomingBytes: incomingBytes, onEvict: onEvict)
    }
    while true {
      do {
        try await engine.load(selected, profile: profile, draft: draft, adapter: adapter, assistant: assistant,
          mtpAdapter: mtpAdapter, int8KVQualified: int8Qualified,
          int8KVQualificationProbe: int8KVQualificationProbe)
        return
      } catch {
        guard allowEviction,
          (error as? CoreFailure)?.code == "resource_pressure",
          governor.systemConditions.memoryPressure < 2
        else { throw error }
        // Row 3360: evict the optional pinned FIM sidecar strictly BEFORE primary agent KV or slots.
        if let sidecarVictim = await evictFIMSidecarForPrimaryLoad(excluding: id, alreadyEvicted: evicted) {
          evicted.insert(sidecarVictim)
          onEvict?(sidecarVictim)
          continue
        }
        guard let victim = EngineModelSlots.leastRecentlyUsed(slots.values.compactMap { slot in
            guard slot.entry.id != id, !evicted.contains(slot.entry.id) else { return nil }
            return EngineModelSlots.Candidate(modelID: slot.entry.id, lastUsed: slot.lastUsed,
              pinned: isModelPinned(slot.entry.id, alias: slot.alias), activeRequests: slot.activeRequests,
              queuedRequests: queuedModelRequests[slot.entry.id, default: 0])
          })
        else { throw error }
        evicted.insert(victim)
        onEvict?(victim)
        await unloadSlotOwned(victim)
      }
    }
  }

  /// Evicts any resident `fimSidecar` (slot and/or residency lease) before evicting primary slots.
  private func evictFIMSidecarForPrimaryLoad(excluding id: String, alreadyEvicted: Set<String>) async -> String? {
    if let sidecarID = fimSidecarModelID, sidecarID != id, !alreadyEvicted.contains(sidecarID),
      let slot = slots[sidecarID], slot.activeRequests == 0, queuedModelRequests[sidecarID, default: 0] == 0 {
      _ = fimSidecarResidency.evict()
      await unloadSlotOwned(sidecarID)
      return sidecarID
    }
    if fimSidecarResidency.isResident {
      let label = fimSidecarResidency.residentModelID ?? "fimSidecar"
      if label != id, !alreadyEvicted.contains(label) {
        let released = fimSidecarResidency.evict()
        if released > 0 { return label }
      }
    }
    return nil
  }

  /// Tests only: runs the real `unloadForMargin` pre-load eviction policy and returns the exact
  /// order of evicted model IDs (proving `fimSidecar` evicts before primary slots).
  func evictForPrimaryLoadMarginForTesting(incomingID: String, incomingBytes: UInt64) async -> [String] {
    let evicted = LockedBox<[String]>([])
    await unloadForMargin(id: incomingID, incomingBytes: incomingBytes) { victim in
      evicted.value = evicted.value + [victim]
    }
    return evicted.value
  }

  /// Row 2544: the router's free-memory margin. Before a load starts, unload the least recently used
  /// idle, unpinned models while the new load would leave less than the configured margin free. It
  /// never refuses a load by itself: the governor still decides, and a load that still does not fit
  /// falls through to the existing after-refusal eviction.
  private func unloadForMargin(
    id: String, incomingBytes: UInt64, onEvict: (@Sendable (String) -> Void)?
  ) async {
    guard let margin = options.freeMemoryMarginBytes, margin > 0 else { return }
    var alreadyEvicted: Set<String> = []
    let (needed, overflow) = incomingBytes.addingReportingOverflow(margin)
    // Row 3360: if the margin is short, evict the optional FIM sidecar first before any primary slot.
    if !overflow, (governor.memoryStatus()?.availableBytes ?? 0) < needed,
      let sidecarVictim = await evictFIMSidecarForPrimaryLoad(excluding: id, alreadyEvicted: alreadyEvicted) {
      alreadyEvicted.insert(sidecarVictim)
      marginEvictions += 1
      lastMarginEviction = sidecarVictim
      onEvict?(sidecarVictim)
    }
    // A bounded loop: each pass unloads one model and re-reads the memory the unload actually freed.
    for _ in 0..<8 {
      let available = governor.memoryStatus()?.availableBytes ?? 0
      let candidates = slots.values.compactMap { slot -> EngineModelSlots.MarginCandidate? in
        guard slot.entry.id != id, !alreadyEvicted.contains(slot.entry.id) else { return nil }
        return EngineModelSlots.MarginCandidate(
          modelID: slot.entry.id, lastUsed: slot.lastUsed,
          pinned: isModelPinned(slot.entry.id, alias: slot.alias), activeRequests: slot.activeRequests,
          queuedRequests: queuedModelRequests[slot.entry.id, default: 0],
          residentBytes: UInt64(max(0, slot.entry.sizeBytes)))
      }
      let victims = EngineModelSlots.evictionsToKeepMargin(
        availableBytes: available, incomingBytes: incomingBytes, marginBytes: margin, candidates: candidates)
      guard let victim = victims.first else { return }
      alreadyEvicted.insert(victim)
      marginEvictions += 1
      lastMarginEviction = victim
      onEvict?(victim)
      await unloadSlotOwned(victim)
    }
  }

  func unloadSlotOwned(_ id: String) async {
    guard let slot = slots[id] else { return }
    let wasFIMSidecar = id == fimSidecarModelID || slot.role == .fimSidecar
    cancelIdleUnload(for: id)
    cancelAutoSelfTuningIfUnloading(id)
    cancelIdleDraftHeadTraining(for: id)
    await slot.engine.waitUntilIdle()
    try? await slot.engine.unload()
    slots.removeValue(forKey: id)
    if wasFIMSidecar, fimSidecarModelID == id {
      fimSidecarModelID = nil
    }
    if activeModelID == id {
      activeModelID = slots.values
        .filter { $0.role != .fimSidecar }
        .max { lhs, rhs in lhs.lastUsed < rhs.lastUsed }?.entry.id
    }
    scheduler.removeLane(id)
    scheduler.sharedCapacity = activeModelID.flatMap { slots[$0] }?.profile.parallel ?? 1
  }

  func reloadChatTemplate(_ id: String) async throws -> EngineChatTemplateView {
    try await acquire()
    defer { release() }
    let profile = slots[id]?.callerProfile ?? slots[id]?.profile ?? NativeLoadProfile()
    let alias = slots[id]?.alias
    await unloadSlotOwned(id)
    try await loadOwned(id, profile: profile, alias: alias)
    return try await chatTemplateView(id)
  }

  func unloadOwned(preservingRetainedEmbedding: Bool = false) async {
    for id in Array(slots.keys) { await unloadSlotOwned(id) }
    fimSidecarModelID = nil
    _ = fimSidecarResidency.unload()
    if !preservingRetainedEmbedding || embeddingHint == nil { clearEmbedding() }
    await images?.release(reason: "unload")
  }

  /// Trust mutations hold the same exclusive turn as model work and retire all resident artifacts.
  func signaturePolicyChanged() async {
    await unloadOwned()
    await publish()
  }

  /// Ends every request and releases every model; used when the engine shuts down.
  func shutdown() async {
    if let id = pressureObserverID.value {
      governor.removePressureObserver(id)
      pressureObserverID.value = nil
    }
    fimSidecarResidency.setOnEvictModel(nil)
    EngineGPUPowerLimit.shared.releaseNow()
    cancelAutoSelfTuningIfUnloading(nil)
    cancelIdleDraftHeadTraining()
    for task in idleTasks.values { task.cancel() }
    idleTasks.removeAll()
    embeddingIdleTask?.cancel(); embeddingIdleTask = nil; embeddingIdleDeadline = nil
    for slot in slots.values {
      await slot.engine.waitUntilIdle()
      try? await slot.engine.unload()
    }
    slots.removeAll()
    activeModelID = nil
    fimSidecarModelID = nil
    scheduler.sharedCapacity = 1
    _ = fimSidecarResidency.unload()
    clearEmbedding()
    await images?.release(reason: "shutdown")
  }

  // MARK: Status

  /// Row 2151: what the loaded slot's keep-warm heartbeat measured (nil when it is off or unloaded).
  func residencyHeartbeatStatistics() async -> EngineResidencyHeartbeatStatistics? {
    await engine.residencyHeartbeatStatistics()
  }

  func status() async -> EngineStatus {
    let projectionRevision = kvObservationProjectionRevision
    let selected = loaded
    let selectedEngine = selected?.engine ?? idleEngine
    let engineStatus = await selectedEngine.status()
    let memory = governor.memoryStatus()
    let conditions = governor.systemConditions
    var model: EngineStatus.LoadedModel?
    if let selected, let resident = await selectedEngine.residentModel() {
      model = .init(
        id: selected.entry.id, name: selected.entry.name, format: selected.entry.format,
        contextTokens: resident.contextTokens,
        trainedContextTokens: engineStatus.contextFit?.trainedTokens ?? resident.gguf?.contextTokens,
        weightsBytes: resident.weightsBytes, loadedAt: selected.at.timeIntervalSince1970,
        loadSeconds: selected.seconds, supportsTools: await selectedEngine.supportsTools)
      model?.kvBits = selected.profile.kvPrecision.bits ?? 16
      model?.kvCacheMode = selected.profile.kvCacheMode?.rawValue
      model?.kvKeyBits = selected.profile.kvKeyBits
      model?.kvValueBits = selected.profile.kvValueBits
      model?.kvValueMode = selected.profile.kvValueMode?.rawValue
      model?.maxImageTokens = selected.profile.maxImageTokens
      model?.powerLimitWatts = selected.profile.powerLimitWatts
      model?.pagedKVCache = selected.profile.pagedKVCache
      model?.kvLivePages = engineStatus.kvLivePages
      model?.kvReservedPages = engineStatus.kvReservedPages
      model?.kvHotCacheMB = engineStatus.kvHotCacheMB
      model?.kvResidentBytes = engineStatus.kvResidentBytes
      model?.kvPeakResidentBytes = engineStatus.kvPeakResidentBytes
      model?.kvSpilledBytes = engineStatus.kvSpilledBytes
      model?.kvSpill = engineStatus.kvSpill
      if case .tokens(let tokens) = selected.profile.context { model?.requestedContextTokens = tokens }
      let preset = await presetTable().preset(model: selected.entry.id, alias: selected.alias)
      model?.alias = selected.alias
      model?.keepLoaded = EngineModelSlots.isPinned(presetKeepLoaded: preset?.keepLoaded == true, slot: selected.residency)
      model?.idleUnloadSeconds = effectiveIdleUnloadSeconds(model: selected.entry.id, alias: selected.alias, preset: preset)
      model?.draftModel = engineStatus.draftModel
      model?.draftTokens = engineStatus.draftTokens
      model?.draftAcceptance = engineStatus.draftAcceptance
      model?.denoisingSteps = resident.denoisingSteps
      model?.denoisingThreshold = resident.denoisingThreshold
      model?.dspark = engineStatus.dspark
      model?.mtpDepth = engineStatus.mtpDepth
      model?.mtpAcceptance = engineStatus.mtpAcceptance
      model?.mtpAssistant = engineStatus.mtpAssistant
      model?.mtpRequestedDepth = engineStatus.mtpRequestedDepth
      model?.mtpUnavailable = engineStatus.mtpUnavailable
      model?.mtpTuningStale = engineStatus.mtpTuningStale
      model?.selfSpeculation = engineStatus.selfSpeculation
      model?.selfSpeculationAcceptance = engineStatus.selfSpeculationAcceptance
      model?.speculativeVerification = EngineModelStatusProjection.speculativeVerification(
        engineModelIdentity: engineStatus.modelIdentity, residentModelIdentity: resident.identity,
        summary: engineStatus.speculativeVerification)
      model?.adapter = selected.profile.adapter
      model?.adapters = selected.profile.adapters
      model?.parallel = selected.profile.parallel
      model?.flashAttention = (selected.profile.flashAttention ?? .auto).rawValue
      let rawPrefillChunk = engineStatus.contextFit?.prefillStepTokens ?? selected.profile.prefillChunk
      model?.prefillChunk = NativePrefillCacheLineAlignment.enabled
        ? NativePrefillCacheLineAlignment.aligned(rawPrefillChunk, neuralAccelerators: ChipProfile.current.hasGPUTensorOps)
        : rawPrefillChunk
      model?.contextShift = selected.profile.contextShift
      model?.compiledGraphs = await selected.engine.compiledGraphsActive ? true : nil
      model?.batchInvariant = await selected.engine.batchInvariantActive ? true : nil
      model?.fusedDecode = await selected.engine.fusedDecodeStatus
      model?.w4a8Prefill = await selected.engine.w4a8PrefillStatus
      model?.visionResidency = engineStatus.visionResidency
      model?.draftMinContinueProbability = engineStatus.draftCutoff?.minContinueProbability
      model?.draftMinTokens = engineStatus.draftCutoff?.minTokens
      model?.draftMeanTokens = engineStatus.draftMeanTokens
      model?.pagedSpeculation = engineStatus.pagedSpeculation
      if let residency = engineStatus.weightResidency {
        model?.weightResidency = residency.mode
        model?.reservedWeightBytes = residency.reservedWeightBytes
        model?.streamableExpertBytes = residency.streamableExpertBytes
      }
      model?.expertCache = engineStatus.expertCache
      model?.isq = engineStatus.isq
      model?.smelt = engineStatus.smelt
      if selected.entry.format == "gguf" {
        model?.gpuLayers = selected.profile.gpuLayers
        model?.offloadedLayers = engineStatus.ggufOffloadedLayers
        model?.layerCount = engineStatus.ggufLayerCount
        model?.cpuThreads = engineStatus.ggufCPUThreads
        model?.cpuLayers = engineStatus.ggufCPULayers
        model?.hostWeightBytes = engineStatus.ggufHostWeightBytes
        model?.metalWeightBytes = engineStatus.ggufMetalWeightBytes
        model?.attentionKernel = engineStatus.ggufAttentionKernel
        model?.topologySource = engineStatus.ggufTopologySource
        model?.topologyTuningStale = engineStatus.ggufTopologyTuningStale
        model?.clusterPlacement = engineStatus.ggufClusterPlacement
        model?.mmap = (selected.profile.mmap ?? .auto).rawValue
        model?.mlock = selected.profile.mlock ?? false
        model?.ggufBatchSize = selected.profile.ggufBatchSize
        model?.ggufMicroBatchSize = selected.profile.ggufMicroBatchSize
      }
    }
    let presetErrors = await presetTable().errors.nilIfEmpty
    let imageModel = await images?.loadedModelID()
    let batching = await selectedEngine.batchingStatus()
    let observation = await selectedEngine.matchingKVPrecision(
      revision: engineStatus.kvObservationRevision, modelIdentity: engineStatus.modelIdentity)
    if kvObservationProjectionRevision == projectionRevision,
      loaded.map { $0.engine === selectedEngine } == true, loadingModel == nil, activeWork == 0,
      engineStatus.busy == false {
      model?.observedKVPrecision = observation
    }
    // No awaited reads follow the final observation revision/admission check.
    let state = loadingModel != nil ? "loading" : activeWork > 0 ? "busy" : model != nil ? "ready" : "idle"
    let processIO = EngineProcessIO.current()
    let tensorBytes = model.map {
      Self.tensorBufferBytes(weightsBytes: $0.weightsBytes, hostBytes: $0.hostWeightBytes, metalBytes: $0.metalWeightBytes,
        mlxActiveBytes: MLX.Memory.activeMemory, kvCacheBytes: engineStatus.kvCacheBytes)
    }
    return EngineStatus(
      state: state, model: model, loadingModel: loadingModel, embeddingModel: embedding?.id,
      memory: .init(
        budgetBytes: memory?.budgetBytes ?? governor.budget.usableBytes,
        availableBytes: memory?.availableBytes ?? 0, reservedBytes: governor.reservedBytes,
        reservedHostBytes: governor.reservedHostBytes > 0 ? governor.reservedHostBytes : nil,
        mlxActiveBytes: MLX.Memory.activeMemory, mlxCacheBytes: MLX.Memory.cacheMemory,
        mlxPeakBytes: MLX.Memory.peakMemory, mlxMemoryLimitBytes: MLX.Memory.memoryLimit,
        mlxCacheLimitBytes: MLX.Memory.cacheLimit, processFootprintBytes: Self.processFootprint(),
        physicalBytes: governor.budget.physicalBytes, kvCacheBytes: engineStatus.kvCacheBytes,
        modelTensorBytes: tensorBytes?.tensor, scratchBytes: tensorBytes?.scratch,
        processDiskReadBytes: processIO?.diskReadBytes, processPageIns: processIO?.pageIns),
      conditions: .init(
        memoryPressure: conditions.memoryPressure, thermalState: conditions.thermalState,
        lowPowerMode: conditions.lowPowerMode),
      chip: {
        let profile = ChipProfile.current
        return .init(name: profile.name, family: String(describing: profile.family), tier: profile.tier.rawValue,
          isMacBookNeo: profile.isMacBookNeo, simulated: profile.simulated, gpuCores: profile.gpuCores,
          memoryBytes: profile.memoryBytes, tuning: ChipTuning.current,
          perfLevel0Name: profile.perfLevel0Name, perfLevel1Name: profile.perfLevel1Name,
          hardwareCapabilities: profile.hardwareCapabilities)
      }(),
      requestsServed: served, requestsWaiting: scheduler.waiterCount, promptReuse: options.promptReuse,
      retainedPromptTokens: engineStatus.retainedPromptTokens,
      lastReusedPromptTokens: engineStatus.lastReusedPromptTokens,
      idleUnloadSeconds: options.idleUnloadSeconds, uptimeSeconds: Int(Date().timeIntervalSince(startedAt)),
      freeMemoryMarginBytes: options.freeMemoryMarginBytes, marginEvictions: marginEvictions,
      lastMarginEviction: lastMarginEviction,
      lastError: lastError, modelsDirectory: options.modelsDirectory, libraryFolders: options.libraryFolders ?? [], libraryFolderStatus: folderStatus,
      presetErrors: presetErrors,
      imageModel: imageModel, waitingBackground: scheduler.waitingBackground,
      batching: batching, promptCacheEncryption: promptCacheEncryptionStatus,
      promptCacheDisk: promptCacheDiskStatus(),
      promptCachePressure: {
        let r = governor.promptCachePressureRelease
        return .init(releases: r.releases, lastReleasedBytes: r.lastReleasedBytes, totalReleasedBytes: r.totalReleasedBytes,
          lastLevel: r.lastLevel, lastAt: r.lastAt?.timeIntervalSince1970)
      }(),
      draftHeadSelfTraining: await draftHeadSelfTrainingStatus(selected: selected, selectedEngine: selectedEngine),
      hybridAcceleration: NativeHybridANEGPUAccelerator.shared.status(),
      residentSlots: await residentSlots(),
      fimSidecar: fimSidecarResidency.status)
  }

  /// What `/api/ps` reports: every resident chat slot plus the embedding encoder and image model.
  func loadedModels() async -> [LocalLoadedModel] {
    var models: [LocalLoadedModel] = []
    let residentSlots = slots.values.sorted { lhs, rhs in
      lhs.lastUsed > rhs.lastUsed
    }
    for slot in residentSlots {
      let resident = await slot.engine.residentModel()
      let pinned = isModelPinned(slot.entry.id, alias: slot.alias)
      let busy = slot.activeRequests > 0 || queuedModelRequests[slot.entry.id, default: 0] > 0
      models.append(.init(id: slot.entry.id, format: slot.entry.format,
        sizeBytes: resident?.weightsBytes ?? 0, contextTokens: resident?.contextTokens,
        expiresAt: pinned || busy ? nil : slot.idleDeadline))
    }
    if let id = embedding?.id { models.append(.init(id: id, format: nil, sizeBytes: 0, contextTokens: nil, expiresAt: nil)) }
    if let id = await images?.loadedModelID() { models.append(.init(id: id, format: nil, sizeBytes: 0, contextTokens: nil, expiresAt: nil)) }
    return models
  }

  /// What the control method `loadedModels` reports: every resident chat slot with its residency.
  /// Control `fusedDecodeSources`: the loaded model's generated fused-decode kernels with their
  /// full Metal source (specs/orvlet-engine-megakernel-decode-row-1582.md).
  func fusedDecodeSources() async throws -> EngineFusedDecodeSources {
    guard let selected = loaded, let sources = await selected.engine.fusedDecodeSources else {
      throw CoreFailure(code: "unavailable_capability", message: "No model with fused decode is loaded.")
    }
    return EngineFusedDecodeSources(kernels: sources.map {
      .init(name: $0.name, sha256: $0.sha256, bytes: $0.bytes, source: $0.source)
    })
  }

  func residentSlots() async -> [EngineResidentSlot] {
    var result: [EngineResidentSlot] = []
    for slot in slots.values.sorted(by: { $0.lastUsed > $1.lastUsed }) {
      let id = slot.entry.id
      let resident = await slot.engine.residentModel()
      let pinned = isModelPinned(id, alias: slot.alias)
      let busy = slot.activeRequests > 0 || queuedModelRequests[id, default: 0] > 0
      result.append(EngineResidentSlot(id: id, name: slot.entry.name, format: slot.entry.format, alias: slot.alias,
        sizeBytes: resident?.weightsBytes ?? 0, contextTokens: resident?.contextTokens, selected: activeModelID == id,
        keepLoaded: pinned, idleUnloadSeconds: effectiveIdleUnloadSeconds(model: id, alias: slot.alias),
        expiresAt: pinned || busy ? nil : slot.idleDeadline?.timeIntervalSince1970, busy: busy, slotRole: slot.role))
    }
    return result
  }

  private func publish() async {
    await onChange(await status())
  }

  /// This process's physical footprint, as Activity Monitor's Memory column reports it.
  nonisolated static func processFootprint() -> UInt64? {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
    let result = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
      }
    }
    return result == KERN_SUCCESS ? info.phys_footprint : nil
  }

  // MARK: LocalModelResponding

  func modelIdentifiers() async -> [String] {
    slots.values.sorted { lhs, rhs in
      if lhs.entry.id == activeModelID { return true }
      if rhs.entry.id == activeModelID { return false }
      return lhs.lastUsed > rhs.lastUsed
    }.map(\.entry.id)
  }

  func keepAliveSeconds() async -> Int? { options.idleUnloadSeconds }

  func fimSidecarModelIdentifier() async -> String? {
    if let id = fimSidecarModelID, slots[id] != nil { return id }
    return nil
  }

  func modelListing() async -> [LocalModelListing] {
    let chat = await models().filter { $0.kind == "chat" }
    let residentSlots = slots
    let activeID = activeModelID
    var runtimeDetails: [String: (context: Int?, acceptsImages: Bool, tools: Bool)] = [:]
    for (id, slot) in residentSlots {
      let resident = await slot.engine.residentModel()
      runtimeDetails[id] = (resident?.contextTokens, await slot.engine.acceptsImageInput(), await slot.engine.supportsTools)
    }
    // The selected/default resident comes first; other residents follow by recency.
    let sorted = chat.sorted { lhs, rhs in
      let lhsRank = lhs.id == activeID ? 0 : residentSlots[lhs.id] == nil ? 2 : 1
      let rhsRank = rhs.id == activeID ? 0 : residentSlots[rhs.id] == nil ? 2 : 1
      if lhsRank != rhsRank { return lhsRank < rhsRank }
      if let left = residentSlots[lhs.id], let right = residentSlots[rhs.id], left.lastUsed != right.lastUsed {
        return left.lastUsed > right.lastUsed
      }
      return lhs.id < rhs.id
    }
    let models = sorted.map {
      let detail = runtimeDetails[$0.id]
      var listing = LocalModelListing(id: $0.id, loaded: residentSlots[$0.id] != nil, format: $0.format,
        contextTokens: detail?.context)
      listing.vision = $0.capabilities?.contains("vision") == true && (detail == nil || detail?.acceptsImages == true)
      listing.reasoning = $0.capabilities?.contains("reasoning") == true
      listing.reasoningControls = $0.reasoningControls
      // The loaded runtime's decision, else the installed template's (specs/orvlet-engine.md, `supports_tools`).
      listing.tools = detail?.tools ?? ($0.capabilities.map { $0.contains("tools") })
      return listing
    }
    return models + (await aliasListing(models))
  }

  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws
    -> LocalChatCompletion {
    try await complete(model: model, request: .init(messages: messages, tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: maxTokens, temperature: temperature))
  }

  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws
    -> LocalModelStream {
    try await stream(model: model, request: .init(messages: messages, tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: maxTokens, temperature: temperature))
  }

  func complete(model name: String, request original: LocalInferenceRequest) async throws -> LocalChatCompletion {
    // A gateway caller's request never carries the owner's default partition (specs/orvlet-engine-serving.md).
    assert(EngineCallerScope.current == nil || original.cachePartition != .default, "a gateway request lost its caller partition")
    let meter = EngineRequestMeter.current
    let (model, alias, request) = try await resolvePreset(name, original)
    let adapters = try await adapterSelection(for: request, model: model)
    let hasMedia = EngineImageInput.hasImages(request) || EngineImageInput.hasAudio(request) || EngineImageInput.hasVideo(request)
    let turn = try await prepareTurn(model: model, allowsLoad: request.allowsModelLoad, alias: alias, adapters: adapters,
      ttl: request.ttlSeconds, hasMedia: hasMedia, isFIMRequest: request.fimPrompt != nil)
    meter?.admitted(model: model, gguf: await turn.engine.residentModel()?.gguf != nil)
    // Opt-in model-stage measurement of this request (specs/orvlet-engine-request-flow-row-1591.md).
    let stageProfile = await EngineStageProfiler.shared.begin(meter: meter, engine: turn.engine)
    defer { stageProfile?.end(); meter?.finished() }
    // Row 2452: cap this model's GPU power for the request, and sample it while tokens decode.
    let powerToken = EngineGPUPowerLimit.shared.begin(model: name, watts: turn.powerLimitWatts)
    defer { EngineGPUPowerLimit.shared.end(powerToken) }
    let powerSampler = EngineGPUPowerSampler()
    defer { meter?.gpuPower(powerSampler.stop(), limitWatts: turn.powerLimitWatts) }
    let cooperativeCeiling = turn.slotRole == .fimSidecar ? EngineFIMSidecarSlot.maxPrefillChunk : cooperativePrefillChunkCeiling
    let arbiter = stepArbiter
    let flushCheck: (@Sendable () -> Bool)? = cooperativeCeiling != nil
      ? { @Sendable in arbiter.hasPendingInteractiveFIMSync || arbiter.isFIMActiveSync }
      : nil
    do {
      let execute: @Sendable () async throws -> LocalChatCompletion = {
        try await EnginePrefillChunk.$cooperativeCeiling.withValue(cooperativeCeiling) {
          try await EnginePrefillChunk.$shouldFlushChunkBoundary.withValue(flushCheck) {
            var scored: [LocalTokenLogprob?]?
            if let top = request.promptLogprobs, let raw = request.rawPrompt {
              scored = try await turn.engine.scorePromptLogprobs(prompt: raw, top: top, expectedModelID: turn.identity)
            }
            var result = try await turn.engine.respondToAPI(request, expectedModelID: turn.identity, onReasoning: { _ in
              meter?.token()
              powerSampler.start()
            }, onSnapshot: { _ in
              meter?.token()
              powerSampler.start()
            })
            result.promptLogprobs = scored
            return result
          }
        }
      }
      let result = turn.slotRole == .fimSidecar
        ? try await arbiter.withStep(lane: turn.lane, kind: .fimChunk, priority: .interactive, execute)
        : try await execute()
      await finishRequest(turn)
      await noteCompletedUserTurn(turn: turn, request: request, reply: result)
      scheduleIdlePrefill(turn: turn, request: request, reply: result)
      if !request.draftTrainingExcluded, !request.oneShot, request.rawPrompt == nil,
        request.qualificationInputTokenIDs == nil, result.toolCalls.isEmpty, !result.text.isEmpty {
        scheduleIdleDraftHeadTraining(modelID: turn.modelID, checkpointIdentity: turn.identity)
      }
      return result
    } catch {
      await finishRequest(turn)
      throw error
    }
  }

  func stream(model name: String, request original: LocalInferenceRequest) async throws -> LocalModelStream {
    assert(EngineCallerScope.current == nil || original.cachePartition != .default, "a gateway request lost its caller partition")
    let meter = EngineRequestMeter.current
    let (model, alias, request) = try await resolvePreset(name, original)
    let adapters = try await adapterSelection(for: request, model: model)
    let hasMedia = EngineImageInput.hasImages(request) || EngineImageInput.hasAudio(request) || EngineImageInput.hasVideo(request)
    let turn = try await prepareTurn(model: model, allowsLoad: request.allowsModelLoad, alias: alias, adapters: adapters,
      ttl: request.ttlSeconds, hasMedia: hasMedia, isFIMRequest: request.fimPrompt != nil)
    meter?.admitted(model: model, gguf: await turn.engine.residentModel()?.gguf != nil)
    let engine = turn.engine
    let cooperativeCeiling = turn.slotRole == .fimSidecar ? EngineFIMSidecarSlot.maxPrefillChunk : cooperativePrefillChunkCeiling
    let arbiter = stepArbiter
    let flushCheck: (@Sendable () -> Bool)? = cooperativeCeiling != nil
      ? { @Sendable in arbiter.hasPendingInteractiveFIMSync || arbiter.isFIMActiveSync }
      : nil
    // Opt-in model-stage measurement of this request (specs/orvlet-engine-request-flow-row-1591.md).
    let stageProfile = await EngineStageProfiler.shared.begin(meter: meter, engine: engine)
    let (stream, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    let tracker = SnapshotDeltas(), reasoningTracker = SnapshotDeltas()
    // Row 2452: the cap is applied before the stream returns; the worker releases it after the last
    // token, and the sampler measures only the decode interval.
    let powerToken = EngineGPUPowerLimit.shared.begin(model: name, watts: turn.powerLimitWatts)
    let powerSampler = EngineGPUPowerSampler()
    let worker = Task {
      defer {
        stageProfile?.end()
        meter?.gpuPower(powerSampler.stop(), limitWatts: turn.powerLimitWatts)
        EngineGPUPowerLimit.shared.end(powerToken)
        meter?.finished()
      }
      var completed: LocalChatCompletion?
      do {
        try Task.checkCancellation()
        var progress: (@Sendable (LocalPromptProgress) -> Void)?
        if request.returnProgress {
          progress = { (update: LocalPromptProgress) -> Void in _ = continuation.yield(LocalModelStreamEvent.promptProgress(update)) }
        }
        let progressCallback = progress
        let execute: @Sendable () async throws -> LocalChatCompletion = {
          try await EnginePrefillChunk.$cooperativeCeiling.withValue(cooperativeCeiling) {
            try await EnginePrefillChunk.$shouldFlushChunkBoundary.withValue(flushCheck) {
              try await engine.respondToAPI(request, expectedModelID: turn.identity, onPromptProgress: progressCallback, onLogprobs: { entries in
                continuation.yield(.logprobs(entries))
              }, onReasoning: { text in
                meter?.token()
                powerSampler.start()
                if let delta = reasoningTracker.delta(for: text) { continuation.yield(.reasoning(delta)) }
              }, onSnapshot: { text in
                meter?.token()
                powerSampler.start()
                if let delta = tracker.delta(for: text) { continuation.yield(.text(delta)) }
              })
            }
          }
        }
        let result = turn.slotRole == .fimSidecar
          ? try await arbiter.withStep(lane: turn.lane, kind: .fimChunk, priority: .interactive, execute)
          : try await execute()
        if let reasoning = result.reasoning, let delta = reasoningTracker.delta(for: reasoning) { continuation.yield(.reasoning(delta)) }
        if let delta = tracker.delta(for: result.text) { continuation.yield(.text(delta)) }
        for call in result.toolCalls { continuation.yield(.toolCall(call)) }
        completed = result
        continuation.yield(.completion(result))
        continuation.finish()
      } catch { continuation.finish(throwing: error) }
      await self.finishRequest(turn)
      if let completed {
        await self.noteCompletedUserTurn(turn: turn, request: request, reply: completed)
        self.scheduleIdlePrefill(turn: turn, request: request, reply: completed)
        if !request.draftTrainingExcluded, !request.oneShot, request.rawPrompt == nil,
          request.qualificationInputTokenIDs == nil, completed.toolCalls.isEmpty, !completed.text.isEmpty {
          self.scheduleIdleDraftHeadTraining(modelID: turn.modelID, checkpointIdentity: turn.identity)
        }
      }
    }
    continuation.onTermination = { state in if case .cancelled = state { worker.cancel() } }
    return LocalModelStream(events: stream, cancel: { worker.cancel() }, wait: { await worker.value })
  }

  /// Takes this request's turn and makes sure its model is loaded. Errors here (an unknown model,
  /// a refused load) reach the client as an HTTP status.
  func prepare(model: String, allowsLoad: Bool = true, alias: String? = nil) async throws -> String {
    let turn = try await prepareTurn(model: model, allowsLoad: allowsLoad, alias: alias, allowShared: false)
    compatibilityPreparedModelID = turn.modelID
    return turn.identity
  }

  /// Pure shared-turn eligibility decision: multimodal requests on batched GGUF loads bypass
  /// llama.cpp's text batcher and must serialize exclusively with a governor turn lease.
  nonisolated static func allowsSharedTurn(
    format: String, parallel: Int?, sharedCapacity: Int, hasMedia: Bool,
    requestedProfileMatchesLoaded: Bool
  ) -> Bool {
    guard (parallel ?? 1) > 1, sharedCapacity > 1 else { return false }
    if hasMedia, format == "gguf" { return false }
    return requestedProfileMatchesLoaded
  }

  /// Whether a request for `model` can share the turn: the loaded model has `parallel` slots,
  /// the request would not reload it (no preset asking for other settings), and it is not a
  /// multimodal turn on a batched GGUF model.
  private func sharesTurn(_ model: String, profile: NativeLoadProfile?, hasMedia: Bool = false) -> Bool {
    guard let loaded = slots[model], activeModelID == model else { return false }
    let matches = profile == nil || profile == loaded.profile || profile == loaded.callerProfile
    return Self.allowsSharedTurn(
      format: loaded.entry.format,
      parallel: loaded.profile.parallel,
      sharedCapacity: scheduler.sharedCapacity,
      hasMedia: hasMedia,
      requestedProfileMatchesLoaded: matches
    )
  }

  private func beginModelRequest(_ model: String) throws -> EngineModelSlot {
    guard var slot = slots[model] else {
      throw CoreFailure(code: "provider_failure", message: "The model is not loaded.")
    }
    cancelIdleUnload(for: model)
    slot = slots[model] ?? slot
    slot.lastUsed = .now
    slot.activeRequests += 1
    slots[model] = slot
    activeWork += 1
    // Row 3360: FIM sidecar requests never hijack `activeModelID` away from the primary coding agent.
    if slot.role != .fimSidecar {
      selectSlot(model)
    }
    return slot
  }

  /// Selects a per-model scheduler lane when dual-slot co-residency (`fimSidecar` + primary) is
  /// active and the requested slot is already resident without requiring a control-lane reload.
  private func dualSlotLane(
    for model: String,
    requestedProfile: NativeLoadProfile?,
    adapters: EngineAdapterRequestSelection
  ) -> String {
    guard fimSidecarSlot != nil,
      let slot = slots[model],
      slot.catalogRevision == libraryRevision,
      adapters.weights == nil,
      requestedProfile == nil || requestedProfile == slot.profile || requestedProfile == slot.callerProfile
    else { return EngineStepScheduler.controlLaneID }
    return model
  }

  /// The load profile a request asks for: its preset (nil keeps the resident slot), with an adapter
  /// selection applied on top (specs/orvlet-engine-lora-adapters.md).
  private func requestedProfile(model: String, alias: String?, allowsLoad: Bool,
    adapters: EngineAdapterRequestSelection) async -> NativeLoadProfile? {
    let preset = allowsLoad ? await presetProfile(model: model, alias: alias) : nil
    guard allowsLoad, let weights = adapters.weights else { return preset }
    let table = await presetTable()
    let base = preset ?? slots[model]?.callerProfile ?? slots[model]?.profile ?? table.preset(model: model, alias: nil)?.profile ?? NativeLoadProfile()
    return base.applyingAdapters(weights)
  }

  /// Takes this request's turn (shared for one batched GGUF slot, or per-model lane when a pinned
  /// `fimSidecar` is co-resident) and binds the selected engine.
  /// `restoreProfile` is set when a request-local adapter selection replaced the slot's profile.
  func prepareTurn(model: String, allowsLoad: Bool = true, alias: String? = nil, allowShared: Bool = true,
    adapters: EngineAdapterRequestSelection = .inherit, ttl: Int? = nil, hasMedia: Bool = false,
    isFIMRequest: Bool = false) async throws
    -> EngineRequestTurn {
    // A request that took the model supersedes any idle prefill or background self-tuning.
    EngineIdlePrefill.cancel()
    cancelAutoSelfTuningForIncomingRequest()
    cancelIdleDraftHeadTraining()
    NativeDraftHeadSelfTraining.shared.noteRequestStarted()
    var requested = await requestedProfile(model: model, alias: alias, allowsLoad: allowsLoad, adapters: adapters)
    var lane = dualSlotLane(for: model, requestedProfile: requested, adapters: adapters)
    var shared = lane == EngineStepScheduler.controlLaneID && allowShared && sharesTurn(model, profile: requested, hasMedia: hasMedia)
    enqueueModelRequest(model)
    var queued = true
    var held = false
    do {
      try await acquire(shared: shared, lane: lane)
      held = true
      dequeueModelRequest(model)
      queued = false
      // If a co-resident model lane was invalidated while waiting behind a control turn, fall back to control.
      if lane != EngineStepScheduler.controlLaneID,
        slots[model] == nil || dualSlotLane(for: model, requestedProfile: requested, adapters: adapters) != lane {
        release(shared: shared, lane: lane)
        held = false
        lane = EngineStepScheduler.controlLaneID
        shared = false
        enqueueModelRequest(model)
        queued = true
        try await acquire(shared: false, lane: lane)
        held = true
        dequeueModelRequest(model)
        queued = false
      }
      // The selected slot can change while this request waits behind a shared batch.
      if shared, !sharesTurn(model, profile: requested, hasMedia: hasMedia) {
        release(shared: true, lane: lane)
        held = false
        shared = false
        enqueueModelRequest(model)
        queued = true
        try await acquire(shared: false, lane: lane)
        held = true
        dequeueModelRequest(model)
        queued = false
      }
      if lane != EngineStepScheduler.controlLaneID {
        let slot = try beginModelRequest(model)
        return EngineRequestTurn(modelID: model, identity: slot.identity, shared: false, engine: slot.engine,
          powerLimitWatts: slot.profile.powerLimitWatts, lane: lane, slotRole: slot.role)
      }
      if shared {
        let slot = try beginModelRequest(model)
        return EngineRequestTurn(modelID: model, identity: slot.identity, shared: true, engine: slot.engine,
          powerLimitWatts: slot.profile.powerLimitWatts, lane: lane, slotRole: slot.role)
      }
      // The Ollama-compatible routes never load or replace a model (checked with the turn held).
      guard allowsLoad || slots[model] != nil else {
        throw CoreFailure(code: "model_not_found", message: "'\(model)' is not loaded in the Orvlet Engine. Load it in Orvlet; Ollama API requests never load or replace models.")
      }
      // An explicit selection on a no-load route must match the resident slot; it cannot switch it.
      if !allowsLoad, case .requestLocal(let weights) = adapters, let resident = slots[model],
        resident.profile.adapterWeights != weights.sorted(by: { $0.id < $1.id }) {
        throw CoreFailure(code: "invalid_input", message: "This request may not load or replace a model, so its lora selection must match the adapters already loaded.")
      }
      // Re-read with the turn held: the resident slot may have changed while this request waited.
      requested = await requestedProfile(model: model, alias: alias, allowsLoad: allowsLoad, adapters: adapters)
      let previous = slots[model]?.callerProfile ?? slots[model]?.profile
      var restoreProfile: NativeLoadProfile?
      if adapters.weights != nil, let requested, previous != requested {
        // Refuse a bad stack before the resident slot is unloaded.
        if let entry = await entry(model) { _ = try adapterSelection(requested, entry: entry) }
        if case .requestLocal = adapters {
          let table = await presetTable()
          restoreProfile = previous ?? table.preset(model: model, alias: nil)?.profile ?? NativeLoadProfile()
        }
      }
      // Row 3360: if `/v1/fim/completions` requests a distinct model while a primary coding agent
      // is already resident, admit it into the pinned `fimSidecar` slot when headroom allows,
      // and never silently evict the primary coding agent when headroom is insufficient.
      let hasPrimaryResident = slots.values.contains { $0.role != .fimSidecar }
      if isFIMRequest, slots[model] == nil, hasPrimaryResident {
        let decision = try await loadFIMSidecarOwned(model, profile: requested, alias: alias)
        guard decision.admitted, slots[model] != nil else {
          throw CoreFailure(
            code: "resource_pressure",
            message: decision.disclosure
              ?? "Single-slot serving: insufficient GPU working-set headroom to co-locate the FIM sidecar alongside the primary coding agent."
          )
        }
      } else {
        let loadedNow = try await loadOwned(model, profile: requested, alias: alias, allowReload: allowsLoad)
        // A request's ttl applies only to the slot its own turn loaded (ignored otherwise).
        if let ttl, allowsLoad, loadedNow { applyResidency(EngineSlotResidency(idleUnloadSeconds: ttl), to: model) }
      }
      let slot = try beginModelRequest(model)
      return EngineRequestTurn(modelID: model, identity: slot.identity, shared: false, engine: slot.engine,
        powerLimitWatts: slot.profile.powerLimitWatts, restoreProfile: restoreProfile, alias: alias,
        lane: lane, slotRole: slot.role)
    } catch {
      if queued { dequeueModelRequest(model) }
      if held { release(shared: shared, lane: lane) }
      throw error
    }
  }

  /// Ends a turn from `prepareTurn`. A request-local adapter profile is replaced by the previous
  /// profile while the exclusive turn is still held, so no other request observes it.
  func finishRequest(_ turn: EngineRequestTurn) async {
    if let restore = turn.restoreProfile, slots[turn.modelID] != nil {
      await slots[turn.modelID]?.engine.waitUntilIdle()
      do {
        if failNextAdapterRestoreForTesting {
          failNextAdapterRestoreForTesting = false
          throw CoreFailure(code: "provider_failure", message: "Injected adapter-profile restore failure.")
        }
        try await loadOwned(turn.modelID, profile: restore, alias: turn.alias)
      } catch {
        // Fail closed (specs/orvlet-engine-lora-adapters.md): never leave request-local layers resident.
        await unloadSlotOwned(turn.modelID)
        lastError = "The model was unloaded because its adapters could not be restored after a request-local lora selection: \(LocalModelServer.message(for: error)) Load it again to continue."
        try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] unloaded \(turn.modelID): request-local adapter profile could not be restored\n".utf8))
        await publish()
      }
    }
    finishRequest(modelID: turn.modelID, shared: turn.shared, lane: turn.lane)
  }

  func finishRequest(modelID: String, shared: Bool = false, lane: String = EngineStepScheduler.controlLaneID) {
    served += 1
    activeWork = max(0, activeWork - 1)
    if var slot = slots[modelID] {
      slot.activeRequests = max(0, slot.activeRequests - 1)
      if slot.activeRequests == 0 { slot.idleSince = Date() }
      slots[modelID] = slot
    }
    release(shared: shared, lane: lane)
  }

  /// Legacy test hook paired with `prepare`; production requests finish against their captured id.
  func finishRequest(shared: Bool = false) {
    guard let modelID = compatibilityPreparedModelID ?? activeModelID else {
      release(shared: shared)
      return
    }
    compatibilityPreparedModelID = nil
    finishRequest(modelID: modelID, shared: shared)
  }

  // MARK: Idle prefill (rows 2018 and 2169)

  /// After a reply, the conversation *through* that reply is prefilled into the kept prompt cache
  /// once the engine has been quiet, so the next turn decodes without re-reading the answer and its
  /// usage reports the reused tokens (specs/orvlet-engine-idle-prefill-row-2018.md).
  private func scheduleIdlePrefill(turn: EngineRequestTurn, request: LocalInferenceRequest,
    reply: LocalChatCompletion) {
    guard options.promptReuse else { return }
    guard let plan = EngineIdlePrefill.plan(request: request, reply: reply, model: turn.modelID,
      identity: turn.identity) else { return }
    EngineIdlePrefill.install(plan) { [weak self] plan in await self?.runIdlePrefill(plan) }
  }

  /// Runs a waiting plan. Its turn is taken only when the gate admits it right now, so an idle
  /// prefill can never queue ahead of a client, and only while the plan is still the newest one and
  /// its model is still the resident one that served the reply.
  private func runIdlePrefill(_ plan: EngineIdlePrefill.Plan) async {
    guard options.promptReuse, activeWork == 0, EngineIdlePrefill.stillCurrent(plan),
      slots[plan.model]?.identity == plan.identity else { return }
    guard scheduler.tryEnter(shared: false) else { return }
    guard EngineIdlePrefill.stillCurrent(plan), slots[plan.model]?.identity == plan.identity else {
      release(shared: false)
      return
    }
    embeddingIdleTask?.cancel(); embeddingIdleTask = nil; embeddingIdleDeadline = nil
    kvObservationProjectionRevision = UUID()
    guard let taken = try? beginModelRequest(plan.model) else {
      release(shared: false)
      return
    }
    // The prefill is not a served request: it takes the slot's bookkeeping, never the client's counters.
    defer {
      activeWork = max(0, activeWork - 1)
      if var slot = slots[plan.model] {
        slot.activeRequests = max(0, slot.activeRequests - 1)
        if slot.activeRequests == 0 { slot.idleSince = Date() }
        slots[plan.model] = slot
      }
      release(shared: false)
    }
    // Best effort: a busy engine, a refusal or a model that keeps no cache simply leaves the next
    // turn cold. Nothing is logged but counts, and no prompt text or reply is written anywhere.
    _ = try? await taken.engine.warmIdlePrefillCache(plan.request, expectedModelID: taken.identity)
  }

  // MARK: Prompt cache, slots and parsers (specs/orvlet-engine-cache-and-reasoning.md)

  private var cacheSlots: PromptCacheSlots? {
    options.stateDirectory.map { PromptCacheSlots(stateDirectory: URL(fileURLWithPath: $0, isDirectory: true)) }
  }

  private func requireSlots() throws -> PromptCacheSlots {
    guard let cacheSlots else { throw EngineAPIFailure.invalid("This engine has no state folder, so it cannot keep cache slots.") }
    return cacheSlots
  }

  /// Row 2161: the loaded Flint model's retained prefill checkpoints; nil when the loaded model is not Flint.
  func flintCheckpointStatus() async -> NativeFlintPrefixCheckpoints.Status? {
    await loaded?.engine.flintCheckpointStatus()
  }

  func configureFlintCheckpoints(enabled: Bool?, maximumCheckpoints: Int?, memoryCapBytes: UInt64?, clear: Bool)
    async throws -> NativeFlintPrefixCheckpoints.Status {
    guard let engine = loaded?.engine, let status = await engine.configureFlintCheckpoints(
      enabled: enabled, maximumCheckpoints: maximumCheckpoints, memoryCapBytes: memoryCapBytes, clear: clear) else {
      throw EngineAPIFailure.conflict("The loaded model is not a Flint model, so it keeps no prefill checkpoints.")
    }
    return status
  }

  /// Never waits for a turn and never loads anything.
  func promptCacheStats() async -> PromptCacheStats {
    let selected = loaded
    let selectedEngine = selected?.engine ?? idleEngine
    var stats = await selectedEngine.promptCacheStats()
    stats.model = selected?.entry.id
    stats.slots = cacheSlots?.summary()
    return stats
  }

  /// Cache warming (specs/orvlet-engine-cache-and-reasoning.md): takes a turn, never loads a model.
  func warmPromptCache(model named: String?, _ original: LocalInferenceRequest) async throws -> (model: String, receipt: NativeAPIGeneration.WarmReceipt) {
    guard let defaultModel = activeModelID else { throw EngineAPIFailure.conflict("No model is loaded. Load one in Orvlet first; cache routes never load models.") }
    let (model, alias, request) = try await resolvePreset(named ?? defaultModel, original)
    guard model == defaultModel, slots[model] != nil else {
      throw EngineAPIFailure.conflict("\(named ?? model) is not the loaded model; cache warming never loads or replaces one.")
    }
    let turn = try await prepareTurn(model: model, allowsLoad: false, alias: alias, allowShared: false)
    defer { finishRequest(modelID: turn.modelID, shared: turn.shared) }
    let receipt = try await turn.engine.warmCache(request, expectedModelID: turn.identity)
    return (model, receipt)
  }

  // MARK: Imprint (row 2019)

  /// Row 2019 (`specs/orvlet-engine-cache-and-reasoning.md`, "Imprint"): the three imprint routes.
  /// The disk-retention refusal comes first, before every model check, so a client always learns why
  /// there is no imprint; none of the three loads or replaces a model.
  private func requireImprintRetention() throws {
    guard automaticPromptCachePersistenceEnabled, automaticPromptCacheStore != nil else {
      throw EngineImprint.retentionOff()
    }
  }

  /// The model turn an imprint chat body takes: resolution, the not-the-loaded-model refusal and an
  /// immediate (never queued) turn on the resident model.
  private func prepareImprintTurn(_ named: String?, _ original: LocalInferenceRequest) async throws
    -> (turn: EngineRequestTurn, model: String, request: LocalInferenceRequest) {
    try requireImprintRetention()
    guard let defaultModel = activeModelID else {
      throw EngineAPIFailure.conflict("No model is loaded. Load one in Orvlet first; imprint routes never load models.")
    }
    let (model, alias, request) = try await resolvePreset(named ?? defaultModel, original)
    guard model == defaultModel, slots[model] != nil else {
      throw EngineAPIFailure.conflict("\(named ?? model) is not the loaded model; imprint never loads or replaces one.")
    }
    let turn = try await prepareTurn(model: model, allowsLoad: false, alias: alias, allowShared: false)
    return (turn, model, request)
  }

  /// `POST /orvlet/cache/imprint`: how many of this chat's prompt tokens would resume from the kept
  /// RAM state and from the cold tier right now. Takes a turn only to render the chat's prompt.
  func imprintQuery(model named: String?, _ original: LocalInferenceRequest) async throws -> EngineImprint.Query {
    let (turn, model, request) = try await prepareImprintTurn(named, original)
    defer { finishRequest(modelID: turn.modelID, shared: turn.shared) }
    var query = try await turn.engine.imprintQuery(request, expectedModelID: turn.identity)
    query.model = model
    return query
  }

  /// `POST /orvlet/cache/imprint/preload`: the same chat's cold snapshot, loaded into the kept RAM
  /// cache before the client sends its turn. Generates nothing.
  func imprintPreload(model named: String?, _ original: LocalInferenceRequest) async throws -> EngineImprint.Preload {
    let (turn, model, request) = try await prepareImprintTurn(named, original)
    defer { finishRequest(modelID: turn.modelID, shared: turn.shared) }
    var preload = try await turn.engine.imprintPreload(request, expectedModelID: turn.identity)
    preload.model = model
    return preload
  }

  /// `POST /orvlet/cache/imprint/delete`: one chat's stored prompt states — every resident engine's
  /// kept RAM entry (draft halves included) and the cold-tier snapshots of its partition. Refused
  /// while disk retention is off: the partition's RAM state stays reachable through cache clearing.
  func imprintDelete(_ partition: PromptCachePartition?) async throws -> EngineImprint.Delete {
    try requireImprintRetention()
    guard let partition else {
      throw EngineAPIFailure.invalid("Name the chat whose stored prompt state to delete.")
    }
    guard let store = automaticPromptCacheStore else { throw EngineImprint.retentionOff() }
    let digest = AutomaticPromptCacheIdentity(partition: partition, cacheKey: "unused").partitionDigest
    let diskFiles = try await Task.detached(priority: .utility) { () throws -> Int in
      try store.list().filter { $0.fileName.hasPrefix(digest + "-") }.count
    }.value
    let engines = [idleEngine] + slots.values.map(\.engine)
    var entries = 0
    var tokens = 0
    for engine in engines {
      // Each engine's own clear also removes the shared cold tier for this partition; the extra
      // removal below keeps that true when a slot's engine skipped it (a store it never held).
      let result = try await engine.clearPromptCache(partition)
      entries += result.cleared
      tokens += result.tokens
    }
    try await Task.detached(priority: .utility) { try store.remove(partition: partition) }.value
    return EngineImprint.Delete(partition: partition.id, ramEntriesDropped: entries, ramTokensDropped: tokens,
      diskFilesRemoved: diskFiles)
  }

  /// Tiered memory-pressure eviction across every resident engine and the idle engine
  /// (`specs/orvlet-engine-context-shift.md`). Safe to call directly in tests or from the
  /// governor's macOS memory-pressure observer without disrupting in-flight generations.
  @discardableResult
  func handleMemoryPressure(level: EngineMemoryPressureLevel) async -> EngineMemoryPressureEvictionReport {
    await handleMemoryPressure(level: level, fromGovernorObserver: false)
  }

  private func handleMemoryPressure(level: EngineMemoryPressureLevel, fromGovernorObserver: Bool) async -> EngineMemoryPressureEvictionReport {
    var aggregate = EngineMemoryPressureEvictionReport(level: level)
    guard level != .normal else { return aggregate }
    cancelIdleDraftHeadTraining()
    // Row 3360: evict the pinned FIM sidecar strictly BEFORE primary agent KV.
    if !fromGovernorObserver {
      let sidecarID = fimSidecarModelID
      let freedSidecar = fimSidecarResidency.evict()
      var sidecarBytes = freedSidecar
      if let sidecarID, let slot = slots[sidecarID], slot.role == .fimSidecar {
        if sidecarBytes == 0 {
          sidecarBytes = await slot.engine.residentModel()?.weightsBytes ?? UInt64(max(0, slot.entry.sizeBytes))
        }
        await unloadSlotOwned(sidecarID)
      }
      if sidecarBytes > 0 || sidecarID != nil {
        aggregate.fimSidecarEvicted = true
        aggregate.fimSidecarBytesFreed = sidecarBytes
        if level == .warning, sidecarBytes > 0 {
          governor.recordAsyncPressureRelease(
            bytes: sidecarBytes,
            level: level,
            countRelease: true
          )
          try? FileHandle.standardError.write(contentsOf: Data(
            "[orvlet-engine] memory pressure (warning): evicted pinned FIM sidecar (\(sidecarBytes) B); primary coding agent KV preserved\n".utf8
          ))
          await publish()
          return aggregate
        }
      }
    } else if let sidecarID = fimSidecarModelID, let slot = slots[sidecarID], slot.role == .fimSidecar,
      !fimSidecarResidency.isResident {
      await unloadSlotOwned(sidecarID)
    }
    let engines = [idleEngine] + slots.values.filter { $0.role != .fimSidecar }.map(\.engine)
    for engine in engines {
      aggregate.merge(await engine.handleMemoryPressure(level: level))
    }
    if aggregate.totalBytesFreed > 0 {
      governor.recordAsyncPressureRelease(
        bytes: aggregate.totalBytesFreed,
        level: level,
        countRelease: !fromGovernorObserver
      )
    }
    if aggregate.didEvictOrDefer {
      let label = level == .critical ? "critical" : "warning"
      try? FileHandle.standardError.write(contentsOf: Data(
        "[orvlet-engine] memory pressure (\(label)): evicted fimSidecar=\(aggregate.fimSidecarEvicted), \(aggregate.mlxEntriesEvicted) MLX cache(s), \(aggregate.ggufWarmSlotsEvicted) GGUF warm slot(s), ggufKept=\(aggregate.ggufKeptEvicted), deferred=\(aggregate.ggufDeferredClear || aggregate.mlxDeferredClear)\n".utf8
      ))
    }
    return aggregate
  }

  /// Drops kept caches without waiting for a running request (whose own cache is then not kept).
  func clearPromptCache(_ partition: PromptCachePartition?) async throws -> (cleared: Int, tokens: Int) {
    // Each resident slot owns a separate in-memory prompt cache. Clear must reach all of them.
    let engines = [idleEngine] + slots.values.map(\.engine)
    var cleared = 0
    var tokens = 0
    var clearError: (any Error)?
    for engine in engines {
      do {
        let result = try await engine.clearPromptCache(partition)
        cleared += result.cleared
        tokens += result.tokens
      } catch {
        // Continue through every resident engine so a storage failure cannot leave later slots
        // untouched. EngineCacheAPI returns the failure instead of a successful clear response.
        if clearError == nil { clearError = error }
      }
    }
    if let clearError { throw clearError }
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] cleared \(cleared) kept prompt cache(s)\n".utf8))
    return (cleared, tokens)
  }

  /// Zero-wipe of one partition's (or every partition's) kept caches in every resident engine
  /// (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe"). Never waits for a running request
  /// and never unloads anything; other partitions, saved slots and models are untouched.
  func wipePromptCache(_ partition: PromptCachePartition?) async throws -> EngineCacheWipeReceipt {
    let engines = [idleEngine] + slots.values.map(\.engine)
    var receipt = EngineCacheWipeReceipt()
    receipt.mlxActiveBytesBefore = MLX.Memory.activeMemory
    var wipeError: (any Error)?
    for engine in engines {
      do { receipt.result.add(try await engine.wipePromptCache(partition)) }
      catch { if wipeError == nil { wipeError = error } }
    }
    if let wipeError { throw wipeError }
    receipt.mlxActiveBytesAfter = MLX.Memory.activeMemory
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] wiped \(receipt.result.cleared) kept prompt cache(s) and \(receipt.result.disk.files) cold file(s)\n".utf8))
    return receipt
  }

  func listCacheSlots() async throws -> [PromptCacheSlots.Info] {
    try requireSlots().list()
  }

  /// Takes the model's turn: the cache is read while no request runs.
  func saveCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> PromptCacheSlots.Info {
    let slots = try requireSlots()
    _ = try slots.file(name)
    try await acquire()
    defer { release() }
    guard let selected = loaded else {
      throw EngineAPIFailure.conflict("No model is loaded. Load one in Orvlet first; cache routes never load models.")
    }
    return try await selected.engine.saveSlot(name: name, partition: partition, slots: slots, modelID: selected.entry.id)
  }

  /// Takes the model's turn: the restored cache is installed while no request runs.
  func restoreCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> Int {
    let slots = try requireSlots()
    // A missing slot is a 404 at once, without waiting for the model's turn.
    _ = try slots.existing(name)
    try await acquire()
    defer { release() }
    guard let selected = loaded else {
      throw EngineAPIFailure.conflict("No model is loaded. Load one in Orvlet first; cache routes never load models.")
    }
    return try await selected.engine.restoreSlot(name: name, partition: partition, slots: slots)
  }

  func eraseCacheSlot(_ name: String) async throws {
    try requireSlots().erase(name)
  }

  func parsers() async -> EngineParsers {
    let selected = loaded
    let selectedEngine = selected?.engine ?? idleEngine
    var info = EngineParsers(loaded: await selectedEngine.parserInfo(), available: EngineParsers.available)
    if let id = selected?.entry.id { info.loaded?.model = id }
    return info
  }

  private func canOverlapANE(_ plan: CoreMLComputePlanReportRow1122?) -> Bool {
    supportsANEUtility && !aneUtilityTurn.isHeld && scheduler.exclusive && !scheduler.hasWaiters
      && slots.values.contains { $0.activeRequests > 0 && $0.entry.format == "mlx" }
      && governor.systemConditions.memoryPressure == 0 && plan?.qualifiesForConcurrentANE == true
  }

  private func beginANEUtility(plan: CoreMLComputePlanReportRow1122?, scratchBytes: UInt64) -> NativeMemoryLease? {
    guard !Task.isCancelled, canOverlapANE(plan),
      let lease = ANEUtilityTurn.reserve(governor: governor, scratchBytes: scratchBytes),
      aneUtilityTurn.tryEnter() else { return nil }
    embeddingIdleTask?.cancel(); embeddingIdleTask = nil; embeddingIdleDeadline = nil
    return lease
  }

  private func endANEUtility() {
    if aneUtilityTurn.leave() { release() }
  }

  func runSileroPrediction<T: Sendable>(plan: CoreMLComputePlanReportRow1122?,
    _ body: @escaping @Sendable () throws -> T) async throws -> T {
    let scratch = SileroVADModel.predictionScratchBytes
    let overlap = beginANEUtility(plan: plan, scratchBytes: scratch)
    if overlap == nil { try await acquire() }
    defer {
      if overlap != nil { endANEUtility() } else { release() }
    }
    let lease = try overlap ?? governor.reserveModelMemory(.init(scratchBytes: scratch), job: "Silero VAD")
    defer { withExtendedLifetime(lease) {} }
    try Task.checkCancellation()
    let result = try await Task.detached(priority: .userInitiated, operation: body).valueCancellingOnCancel()
    try Task.checkCancellation()
    return result
  }

  // MARK: LocalEmbeddingResponding

  nonisolated static func loadEmbeddingModel(_ entry: EngineCatalogEntry, governor: EngineGovernor) async throws -> any NativeSentenceEncoder {
    if entry.format == "gguf" { return try await NativeGGUFEncoder.load(entry.location, core: governor) }
    if await NativeDecoderEmbeddingSelection.readiness(entry.location) != nil {
      let selection = try await NativeDecoderEmbeddingSelection.inspect(entry.location)
      return try await NativeDecoderEmbeddingModel.load(selection, core: governor)
    }
    if NativeCLIPEmbeddingSelection.isCandidate(entry.location) {
      let selection = try await NativeCLIPEmbeddingSelection.inspect(entry.location)
      return try await NativeCLIPEmbeddingModel.load(selection, core: governor)
    }
    let selection = try await NativeEmbeddingSelection.inspect(entry.location)
    return try await NativeEmbeddingModel.load(selection, core: governor)
  }

  private func clearEmbedding() {
    embeddingGeneration &+= 1
    embeddingExpiryTask?.cancel(); embeddingExpiryTask = nil
    embeddingIdleTask?.cancel(); embeddingIdleTask = nil; embeddingIdleDeadline = nil
    embeddingDeadline = nil; embeddingHint = nil; embedding = nil
  }

  private func checkEmbeddingAdmission(_ model: String, generation: UInt64) throws {
    try Task.checkCancellation()
    guard generation == embeddingGeneration,
      options.embeddingModel?.trimmingCharacters(in: .whitespaces) == model else {
      throw CoreFailure(code: "model_not_found", message: "The configured embedding model or library changed while this request was running. Retry with the current selection.")
    }
  }

  private func applyEmbeddingLifetime(_ hint: NativeEmbeddingKeepAlive?) {
    embeddingExpiryTask?.cancel(); embeddingExpiryTask = nil
    embeddingIdleTask?.cancel(); embeddingIdleTask = nil; embeddingIdleDeadline = nil
    embeddingHint = hint; embeddingDeadline = nil
    guard case .seconds(let seconds) = hint else { return }
    guard seconds > 0 else { clearEmbedding(); return }
    let generation = embeddingGeneration
    let deadline = ContinuousClock.now.advanced(by: .seconds(seconds))
    embeddingDeadline = deadline
    embeddingExpiryTask = Task { [weak self] in
      do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
      await self?.expireEmbedding(generation: generation, deadline: deadline)
    }
  }

  private func expireEmbedding(generation: UInt64, deadline: ContinuousClock.Instant) async {
    guard generation == embeddingGeneration, embeddingDeadline == deadline else { return }
    do { try await acquire() } catch { return }
    defer { release() }
    guard generation == embeddingGeneration, embeddingDeadline == deadline, ContinuousClock.now >= deadline else { return }
    embeddingExpiryTask = nil
    clearEmbedding()
    await publish()
  }

  func configuredEmbeddingModel() async -> String? {
    guard let id = options.embeddingModel?.trimmingCharacters(in: .whitespaces), !id.isEmpty else { return nil }
    return id
  }

  func embeddingModelIdentifiers() async -> [String] {
    guard let configured = await configuredEmbeddingModel(),
      let entry = await entry(configured), entry.kind == "embedding" else { return [] }
    return [entry.id]
  }

  /// Encodes with the embedding model chosen in settings. A request naming another model is
  /// refused: an API request never chooses or swaps the encoder.
  func embed(model: String, inputs: [String]) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor) {
    try await embed(model: model, inputs: inputs, options: .init())
  }

  func embed(model: String, inputs: [String], options requestOptions: NativeEmbeddingRequestOptions) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor) {
    let selectionRevision = embeddingSelectionRevision
    guard let configured = await configuredEmbeddingModel() else {
      throw CoreFailure(code: "unavailable_capability",
        message: "No embedding model is chosen. Choose one in Orvlet: Settings → Model library → Use for embeddings.")
    }
    guard model == configured else {
      throw CoreFailure(code: "model_not_found", message: "This engine serves the embedding model '\(configured)' chosen in Orvlet's settings.")
    }
    // A cold or changing model always takes the normal turn, including signature admission.
    var overlap: NativeMemoryLease?
    var residentEntry: EngineCatalogEntry?
    if requestOptions.keepAlive != .seconds(0), canOverlapANE(embedding?.model.computePlanReport),
      let candidate = await entry(model), candidate.kind == "embedding",
      selectionRevision == embeddingSelectionRevision,
      let embedding, embedding.id == model,
      embedding.path == candidate.location.resolvingSymlinksInPath().standardizedFileURL.path {
      overlap = beginANEUtility(plan: embedding.model.computePlanReport, scratchBytes: 64 << 20)
      if overlap != nil { residentEntry = candidate }
    }
    if overlap == nil { try await acquire() }
    defer {
      if overlap != nil { endANEUtility() } else { release() }
      withExtendedLifetime(overlap) {}
    }
    // The setting may have changed while this request waited for its turn.
    guard selectionRevision == embeddingSelectionRevision,
      options.embeddingModel?.trimmingCharacters(in: .whitespaces) == model else {
      throw CoreFailure(code: "model_not_found", message: "The embedding model or library chosen in Orvlet's settings changed. Retry with the current selection.")
    }
    let generation = embeddingGeneration
    if residentEntry == nil { residentEntry = await entry(model) }
    guard let entry = residentEntry, entry.kind == "embedding" else {
      throw CoreFailure(code: "model_not_found", message: "No embedding model named '\(model)' was found on this Mac.")
    }
    try await admitModelSignature(entry)
    try checkEmbeddingAdmission(model, generation: generation)
    let canonicalPath = entry.location.resolvingSymlinksInPath().standardizedFileURL.path
    let encoder: any NativeSentenceEncoder
    var loadNanoseconds: Int64 = 0
    if let embedding, embedding.id == model, embedding.path == canonicalPath {
      encoder = embedding.model
    } else {
      guard overlap == nil else {
        throw CoreFailure(code: "model_not_found", message: "The resident embedding model changed. Retry with the current selection.")
      }
      embedding = nil
      let loadStarted = ContinuousClock.now
      encoder = try await loadEmbedding(entry, governor)
      try await admitModelSignature(entry)
      try checkEmbeddingAdmission(model, generation: generation)
      embedding = (model, canonicalPath, encoder)
      loadNanoseconds = NativeEmbeddingInputPolicy.nanoseconds(loadStarted.duration(to: .now))
      await publish()
    }
    let meter = EngineRequestMeter.current
    meter?.admitted(model: model, gguf: entry.format == "gguf")
    defer { meter?.finished() }
    var vectors: [[Double]] = [], tokens = 0
    let checkpointPipeline = requestOptions.profile == .checkpoint ? encoder.checkpointPipeline : nil
    if requestOptions.profile == .checkpoint {
      guard checkpointPipeline != nil, requestOptions.policy == .completeWindows, requestOptions.contextTokens == nil else {
        throw CoreFailure(code: "unavailable_capability", message: "The checkpoint profile requires an admitted dense sentence encoder and its original token window.")
      }
    }
    for input in inputs {
      try Task.checkCancellation()
      let encoded = requestOptions.profile == .checkpoint
        ? try await encoder.checkpointSentenceVector(input)
        : try await encoder.sentenceVector(input, policy: requestOptions.policy, contextTokens: requestOptions.contextTokens)
      guard let value = encoded else {
        throw LocalAPIInputError.invalid("Embedding inputs must contain text.")
      }
      vectors.append(value.vector)
      tokens += value.promptTokens
    }
    try checkEmbeddingAdmission(model, generation: generation)
    applyEmbeddingLifetime(requestOptions.keepAlive)
    served += 1
    let dimensions = encoder.dimensions
    // One compatibility identity for every vector of the response (specs/orvlet-engine-embedding-runtime-identity.md).
    let identity = encoder.compatibilityIdentity(policy: requestOptions.policy, contextTokens: requestOptions.contextTokens,
      checkpoint: requestOptions.profile == .checkpoint)
    return (LocalEmbeddingCompletion(model: model, vectors: vectors, promptTokens: tokens, loadDurationNanoseconds: loadNanoseconds,
      computePlan: encoder.computePlanReport, checkpointPipeline: checkpointPipeline, identity: identity?.compatibilityKey),
      LocalEmbeddingDescriptor(id: model, label: model, dimensions: dimensions))
  }

  func rerankCrossEncoder(model: String, query: String, documents: [String]) async throws -> NativeQwenRerankResult? {
    let selectionRevision = embeddingSelectionRevision
    guard let configured = await configuredEmbeddingModel() else {
      throw CoreFailure(code: "unavailable_capability",
        message: "No embedding model is chosen. Choose one in Orvlet: Settings → Model library → Use for embeddings.")
    }
    guard model == configured else {
      throw CoreFailure(code: "model_not_found", message: "This engine serves the embedding model '\(configured)' chosen in Orvlet's settings.")
    }
    try await acquire()
    defer { release() }
    guard selectionRevision == embeddingSelectionRevision, await configuredEmbeddingModel() == model else {
      throw CoreFailure(code: "model_not_found", message: "The embedding model or library chosen in Orvlet's settings changed. Retry with the current selection.")
    }
    let generation = embeddingGeneration
    guard let entry = await entry(model), entry.kind == "embedding" else {
      throw CoreFailure(code: "model_not_found", message: "No embedding model named '\(model)' was found on this Mac.")
    }
    try await admitModelSignature(entry)
    try checkEmbeddingAdmission(model, generation: generation)
    let canonicalPath = entry.location.resolvingSymlinksInPath().standardizedFileURL.path
    let encoder: any NativeSentenceEncoder
    if let embedding, embedding.id == model, embedding.path == canonicalPath {
      encoder = embedding.model
    } else {
      embedding = nil
      encoder = try await loadEmbedding(entry, governor)
      try await admitModelSignature(entry)
      try checkEmbeddingAdmission(model, generation: generation)
      embedding = (model, canonicalPath, encoder)
      await publish()
    }
    guard encoder.supportsCrossEncoderRerank else { return nil }
    let meter = EngineRequestMeter.current
    meter?.admitted(model: model, gguf: entry.format == "gguf")
    defer { meter?.finished() }
    let ranked = try await encoder.rankDocuments(query: query, documents: documents)
    try checkEmbeddingAdmission(model, generation: generation)
    applyEmbeddingLifetime(nil)
    served += 1
    return NativeQwenRerankResult(scores: ranked.scores, promptTokens: ranked.promptTokens, scoring: .ggufRank)
  }

  /// Encodes typed text and images with the currently selected dual encoder. The route cannot
  /// switch the selected encoder, and its output is discarded if settings change during admission.
  func embedMultimodal(model: String, inputs: [LocalMultimodalEmbeddingInput]) async throws
    -> (LocalMultimodalEmbeddingCompletion, LocalMultimodalEmbeddingDescriptor) {
    let selectionRevision = embeddingSelectionRevision
    guard let configured = await configuredEmbeddingModel() else {
      throw CoreFailure(code: "unavailable_capability",
        message: "No embedding model is chosen. Choose one in Orvlet: Settings → Model library → Use for embeddings.")
    }
    guard model == configured else {
      throw CoreFailure(code: "model_not_found", message: "This engine serves the embedding model '\(configured)' chosen in Orvlet's settings.")
    }
    try await acquire()
    activeWork += 1
    defer {
      activeWork = max(0, activeWork - 1)
      release()
    }
    guard selectionRevision == embeddingSelectionRevision, await configuredEmbeddingModel() == model else {
      throw CoreFailure(code: "model_not_found", message: "The embedding model or library chosen in Orvlet's settings changed. Retry with the current selection.")
    }
    let generation = embeddingGeneration
    let (multimodal, loadNanoseconds) = try await selectedMultimodalEncoder(model, generation: generation)
    let meter = EngineRequestMeter.current
    meter?.admitted(model: model)
    defer { meter?.finished() }
    var vectors: [[Double]] = [], promptTokens = 0, remainingWindows = LocalMultimodalEmbeddingRequest.maximumTextWindows
    for input in inputs {
      try Task.checkCancellation()
      let result = try await multimodal.multimodalVector(input, maximumTextWindows: remainingWindows)
      guard result.textWindows >= 0, result.textWindows <= remainingWindows else {
        throw CoreFailure(code: "provider_failure", message: "The multimodal encoder exceeded its tokenizer-window budget.")
      }
      remainingWindows -= result.textWindows
      promptTokens += result.promptTokens
      vectors.append(result.vector)
      try checkEmbeddingAdmission(model, generation: generation)
    }
    try checkEmbeddingAdmission(model, generation: generation)
    applyEmbeddingLifetime(nil)
    served += 1
    return (LocalMultimodalEmbeddingCompletion(model: model, vectors: vectors, promptTokens: promptTokens,
      loadDurationNanoseconds: loadNanoseconds),
      LocalMultimodalEmbeddingDescriptor(id: model, dimensions: multimodal.dimensions, identity: multimodal.multimodalIdentity))
  }
  /// Called only while this Host holds the embedding turn; both routes share one resident owner.
  private func selectedMultimodalEncoder(_ model: String, generation: UInt64) async throws
    -> (any NativeMultimodalEmbeddingEncoder, Int64) {
    guard let entry = await entry(model), entry.kind == "embedding" else {
      throw CoreFailure(code: "model_not_found", message: "No embedding model named '\(model)' was found on this Mac.")
    }
    guard NativeCLIPEmbeddingSelection.isCandidate(entry.location) else {
      throw CoreFailure(code: "unavailable_capability", message: "The selected embedding model supports text only. Choose a local CLIP dual encoder for image/text embeddings.")
    }
    try await admitModelSignature(entry)
    try checkEmbeddingAdmission(model, generation: generation)
    let canonicalPath = entry.location.resolvingSymlinksInPath().standardizedFileURL.path
    let encoder: any NativeSentenceEncoder
    var loadNanoseconds: Int64 = 0
    if let embedding, embedding.id == model, embedding.path == canonicalPath {
      encoder = embedding.model
    } else {
      embedding = nil
      let loadStarted = ContinuousClock.now
      encoder = try await loadEmbedding(entry, governor)
      try await admitModelSignature(entry)
      try checkEmbeddingAdmission(model, generation: generation)
      embedding = (model, canonicalPath, encoder)
      loadNanoseconds = NativeEmbeddingInputPolicy.nanoseconds(loadStarted.duration(to: .now))
      await publish()
    }
    guard let multimodal = encoder as? any NativeMultimodalEmbeddingEncoder else {
      throw CoreFailure(code: "unavailable_capability", message: "The selected embedding model supports text only. Choose a local CLIP dual encoder for image/text embeddings.")
    }
    return (multimodal, loadNanoseconds)
  }

  func classifyImage(model: String, image: LocalImageInput, labels: [String]) async throws
    -> (NativeCLIPClassification, LocalMultimodalEmbeddingDescriptor) {
    let revision = embeddingSelectionRevision
    guard let configured = await configuredEmbeddingModel(), configured == model else {
      throw CoreFailure(code: "model_not_found", message: "Classification uses the embedding model chosen in Settings → Model library. Choose a local CLIP model there.")
    }
    try await acquire()
    activeWork += 1
    defer { activeWork = max(0, activeWork - 1); release() }
    guard revision == embeddingSelectionRevision, await configuredEmbeddingModel() == model else {
      throw CoreFailure(code: "model_not_found", message: "The selected embedding model changed. Retry with the current selection.")
    }
    let generation = embeddingGeneration
    let (encoder, _) = try await selectedMultimodalEncoder(model, generation: generation)
    guard let classifier = encoder as? any NativeCLIPClassifyingEncoder else {
      throw CoreFailure(code: "unavailable_capability", message: "Choose a local CLIP model that supports image classification.")
    }
    let meter = EngineRequestMeter.current
    meter?.admitted(model: model)
    defer { meter?.finished() }
    let result = try await classifier.classifyImage(image, labels: labels)
    try checkEmbeddingAdmission(model, generation: generation)
    applyEmbeddingLifetime(nil)
    served += 1
    return (result, LocalMultimodalEmbeddingDescriptor(id: model, dimensions: classifier.dimensions,
      identity: classifier.multimodalIdentity))
  }

}

/// Tracks what has already been sent from a cumulative snapshot stream, so each event carries
/// only the new text.
final class SnapshotDeltas: @unchecked Sendable {
  private let lock = NSLock()
  private var sent = ""

  /// Compared as UTF-8, not as Characters. A combining mark, a Devanagari vowel sign or an emoji
  /// modifier joins the character before it, so the previous snapshot is not a Character prefix of
  /// the next one ("कि".hasPrefix("क") is false). Comparing Characters dropped such deltas, and the
  /// stream then failed its completion check.
  func delta(for text: String) -> String? {
    lock.lock()
    defer { lock.unlock() }
    let sentBytes = sent.utf8.count
    guard text.utf8.count > sentBytes, text.utf8.starts(with: sent.utf8) else {
      if !text.utf8.elementsEqual(sent.utf8) { sent = text }
      return nil
    }
    // Both are valid UTF-8, so a byte prefix ends on a scalar boundary.
    let delta = String(decoding: text.utf8.dropFirst(sentBytes), as: UTF8.self)
    sent = text
    return delta
  }
}
