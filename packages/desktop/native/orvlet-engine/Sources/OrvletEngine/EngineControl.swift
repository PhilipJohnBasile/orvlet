// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// The control channel between Orvlet Main and the engine (specs/orvlet-engine.md, "Control
/// protocol"): one JSON object per line, stdin for Main's messages and stdout for the engine's.
///
/// The first line Main writes is `hello`, carrying the protocol version, the access token and the
/// options. The engine answers with `ready` once its loopback listener is bound (port chosen by the
/// kernel), then serves `request` lines with one `response` each and sends `status` events when a
/// model loads or unloads. End of input means Main is gone or wants the engine to stop: the engine
/// stops serving, releases its model and exits.
enum EngineControl {
  static let protocolVersion = 1
  static let helloTimeoutSeconds = 10.0

  struct Hello: Decodable {
    let type: String
    let `protocol`: Int
    let token: String
    let options: EngineOptions?
  }

  struct Request: Decodable {
    let type: String
    let id: String
    let method: String
    let params: Params?
  }

  /// `fusedDecode` tuning; absent fields keep the default tuning.
  struct FusedDecodeParameters: Decodable {
    let headSimdgroups: Int?
    let projectionSimdgroups: Int?
    let projectionRows: Int?
    let ffnSimdgroups: Int?
    let ffnRows: Int?
  }

  struct ClusterLoadParameters: Decodable {
    let peers: [NativeClusterPeer]
    let pskIdentity: String
    let pskKey: String
  }

  struct Params: Decodable {
    let model: String?
    let refresh: Bool?
    /// `startDownload`: exact Hub file paths the user picked (row 2457). Absent keeps every file the
    /// format downloads; listed paths are intersected with the repository and required files stay.
    let files: [String]?
    let contextTokens: Int?
    /// `load`: the user confirmed a context above the model's recommended window (Flint only).
    let acknowledgeBeyondRecommendedContext: Bool?
    let kvBits: Int?
    /// `load`: the 8-bit (or 4-bit) group width, 32 by default (row 2267).
    let kvGroupSize: Int?
    /// `load`: an explicit TurboQuant key/value cache strategy.
    let kvCacheMode: String?
    /// `load`: explicit asymmetric KV-cache overrides (specs/asymmetric-kv-and-snapmla.md).
    let kvKeyBits: Int?
    let kvValueBits: Int?
    let kvValueMode: String?
    /// `load`: VLM visual token ceiling per image (`64...16384`; specs/vision-ocr-preset-and-gguf-batching.md).
    let maxImageTokens: Int?
    /// `load`: GGUF prompt batch (`-b`, `32...8192`) and micro-batch (`-ub`, `32...4096`, `<= ggufBatchSize`).
    let ggufBatchSize: Int?
    let ggufMicroBatchSize: Int?
    /// `load`: a draft model (catalog id) and its tokens per step (specs/orvlet-engine-runtime-parity.md).
    let draftModel: String?
    let draftTokens: Int?
    /// `load`: the selected target's own MTP head depth (specs/orvlet-engine-mtp-speculation.md).
    let mtpDepth: Int?
    /// `load`: an installed Gemma 4 assistant (catalog id) drafting at `mtpDepth`
    /// (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md).
    let mtpAssistant: String?
    /// `load`: a trained MTP-head adapter's id fused into the target's own head at `mtpDepth`
    /// (specs/train-mtp-adapters.md).
    let mtpAdapter: String?
    /// `load`: a trained adapter's id in Orvlet's adapters folder (specs/train-and-export.md).
    let adapter: String?
    /// `load`: GGUF continuous batching slots, 1–8 (specs/orvlet-engine-serving.md).
    let parallel: Int?
    /// `load`: GGUF key/value page pool cells (specs/orvlet-engine-gguf-kv-pages-row-1206.md).
    let kvPoolTokens: Int?
    /// `load`: flash attention, auto | on | off (specs/orvlet-engine-runtime-parity.md).
    let flashAttention: String?
    /// `load`: ask a Flint GGUF for the whole sliding window (`--swa-full`); refused with a typed error
    /// (specs/flint-model-library.md, "llama.cpp fallback for the Flint Q4_1 GGUF", row 2173).
    let swaFull: Bool?
    /// `load`: stacked adapters with weights (specs/train-and-export.md, "Stacked adapters").
    let adapters: [NativeAdapterWeight]?
    /// `load`: prompt tokens per prefill forward (specs/orvlet-engine-runtime-parity.md).
    let prefillChunk: Int?
    /// `load`: GGUF context shift (specs/orvlet-engine-context-shift.md).
    let contextShift: Bool?
    /// `load`: MLX compiled sampling graphs, off unless true
    /// (specs/orvlet-engine-compiled-graph-cache-row-1111.md).
    let compiledGraphs: Bool?
    /// `load`: batch-invariant results for a parallel MLX load, off unless true (row 1691).
    let batchInvariant: Bool?
    /// `load`: a vision checkpoint's text implementation only, without batching (rows 2143/2298).
    let textOnly: Bool?
    /// `load`: the slot's own pin and idle seconds, a preset alias to load, and optional slot role
    /// (`"primary"` default or `"fimSidecar"`, row 3360).
    let keepLoaded: Bool?
    let idleUnloadSeconds: Int?
    let preset: String?
    let slotRole: String?
    /// `load`: the Mac GPU power cap while this model's requests run, 2–1000 W (row 2452).
    let powerLimitWatts: Int?
    /// `load`: GGUF performance controls and adaptive draft length
    /// (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
    let gpuLayers: Int?
    let cpuThreads: Int?
    let mmap: String?
    /// `load`: GGUF mixture of experts: the device cache, in bytes, for routed experts (row 2484).
    let moeCacheBytes: UInt64?
    let mlock: Bool?
    let draftMinContinueProbability: Double?
    let draftMinTokens: Int?
    /// `load`: GGUF self-speculation strategy (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md).
    let selfSpeculation: String?
    /// `load`: paged MLX key/value cache: alone (specs/orvlet-engine-paged-kv-row-1121.md) or with
    /// a draft model for qualified speculation (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md).
    let pagedKVCache: Bool?
    /// `load`: the paged cache's hot tier in megabytes (row 2532,
    /// specs/orvlet-engine-paged-kv-spill-row-2532.md); 0 off.
    let kvHotCacheMB: Int?
    /// `load`: weight precision for a full-precision MLX text model, 16 (default), 8 or 4
    /// (specs/orvlet-engine-in-situ-quantization-row-1207.md).
    let weightBits: Int?
    /// `load`: a GGUF cluster over paired worker Engines with this load's pairing key
    /// (specs/orvlet-engine-distributed-inference-v153-row1197.md, row 502).
    let cluster: ClusterLoadParameters?
    /// `load`: Smelt partial-expert loading, the percent of experts kept (25 or 50; 100 or absent is
    /// every expert) for a verified MLX mixture-of-experts text model (specs/vmlx-model-conversions.md).
    let expertShare: Int?
    /// `load`: the fused one-token decode with this tuning (row 1627,
    /// specs/orvlet-engine-megakernel-decode-row-1582.md, "Load option and kernel sources").
    let fusedDecode: FusedDecodeParameters?
    /// `load`: prompt-lookup tokens per round (0 off, 1 to 8) and, for Flint, false to keep the native decode path.
    let promptLookupTokens: Int?
    let flintKernel: Bool?
    /// `load`: Flint residual-stream steering from this direction file and its projection probe (row 2164).
    let steeringFile: String?
    let steeringProbe: Bool?
    /// `benchmark`: the measurement's settings.
    let promptTokens: Int?
    /// `tuneModel`: fastest, balanced, longestContext or bestQuality (specs/engine-model-tuning.md).
    let tuningGoal: String?
    /// `tuneModel`: quick, standard or deep (specs/engine-model-tuning.md, "Staged search").
    let tuningBudget: String?
    /// `tuneAB` (row 2763): the settings candidate to measure, an `EngineSelfTuning.Candidate` raw value.
    let tuningCandidate: String?
    /// `qualityRun` (row 2927): one suite category (math, instruction, toolJSON, code or needle) and the knobs to score, as JSON of `EngineQualityConfig`.
    let qualityCategory: String?
    let qualityConfig: String?
    /// `qualitySearch` (row 2927): the staged search's budget in seconds, its repeat count, its quality tolerance and
    /// whether this model can turn reasoning off or take a reasoning budget.
    let qualityBudgetSeconds: Double?
    let qualityRepeats: Int?
    let qualityTolerance: Double?
    let qualityThinking: Bool?
    let qualityThinkingBudget: Bool?
    let maxTokens: Int?
    let runs: Int?
    /// `tuneMTPDepth`: also sweep GGUF MTP depths that are not exact (explicit opt-in).
    let includeInexactDepths: Bool?
    /// `tuneGGUFTopology`: the most Metal weight bytes a recommended layer map may use.
    let metalBudgetBytes: UInt64?
    let qualificationTokenIDs: Bool?
    /// Explicit local stdio single-cell input only; never an HTTP field.
    let qualificationInputTokenIDs: [Int]?
    let followUp: Bool?
    let planCalibration: EnginePlanCalibration.Target?
    /// `benchmark`: the cold/resident × fresh-KV/reused-KV pairs (specs/orvlet-engine-runtime-parity.md,
    /// "Benchmark stages").
    let pairs: Bool?
    /// `benchmark`: the pinned-workload label (`<label> run <n>` nonces); nil keeps per-run UUIDs.
    let workload: String?
    /// `benchmark`: cancel the request after this many output chunks (1...4096).
    let cancelAfterChunks: Int?
    /// `benchmark`: declared bench-only fault injection that fails the raw-token pump after this
    /// many raw tokens (1...4096).
    let producerFaultAfterTokens: Int?
    /// `quantizationMatrix`: the Q4_K_M, Q8_0 and BF16 catalog ids (specs/quantization-matrix-v153-row-1097.md).
    let modelIds: [String]?
    let options: EngineOptions?
    let templateEdit: EngineChatTemplateEdit?
    let signatureFingerprint: String?
    let signatureDecision: String?
    // Model library
    let source: ModelHubSource?
    let query: String?
    let format: String?
    let author: String?
    let task: String?
    let sort: String?
    let repository: String?
    let variant: String?
    let acceptLicense: String?
    let acceptCompanionLicense: String?
    let expectedRevision: String?
    let runPlan: NativeDownloadRunPlan?
    /// `modelDetails` and `startDownload`: one pinned 40-hex commit (row 2131); absent means the current commit.
    let revision: String?
    /// `startDownload` of a GGUF variant: also download its vision projector (row 2457).
    let withProjector: Bool?
    /// Datasets (row 2471): `datasetImport` file path, `datasetSample` row count and seed, and the dataset's `name`.
    let datasetPath: String?
    let datasetName: String?
    let sampleCount: Int?
    let sampleSeed: UInt64?
    let id: String?
    /// `monitor`: how many recent log entries to return.
    let logLimit: Int?
    /// `lanSharingStart` (specs/orvlet-engine-lan-sharing.md).
    let lan: EngineLANSharing.Parameters?
    /// `lanSharingPasskeySessions` (row 1515): hashes only.
    let lanPasskey: EngineLANSharing.PasskeyParameters?
    /// `apiKeysSet` and `agentKeysSet` (specs/orvlet-engine-api-keys.md): hashes only.
    let apiKeys: EngineAPIKeyService.NamedParameters?
    let agentKeys: EngineAPIKeyService.AgentParameters?
    /// `apiToolsResult`: Main's answer to an `apiTools` event (specs/engine-api-mcp-tools.md).
    let apiToolsResult: EngineAPIToolBroker.Result?
    /// `apiVideosResult`: Main's answer to an `apiVideos` event (row 1630).
    let apiVideosResult: EngineAPIVideoBroker.Result?
    /// `cancelConfigure` and `ackConfigureOutcome`: the original configure request's id.
    let configureRequestId: String?
    /// `gpuCapture`: the folder the trace is written to (specs/orvlet-engine-power-and-diagnostics.md).
    let directory: String?
    /// `requestFlow`: the request record's id (specs/orvlet-engine-request-flow-row-1591.md).
    let requestId: String?
    /// `promptCacheKeySet`: the cold-tier sealing key, or nil to drop it
    /// (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold snapshots").
    let promptCacheKey: PromptCacheKeyParameter?
    /// `flintCheckpoints` (row 2161): caps to change on the loaded Flint model; all absent only reads the status.
    let flintCheckpoints: FlintCheckpointsParameter?
    /// `setHybridAcceleration` (specs/hybrid-ane-gpu-acceleration.md): live runtime toggle for hybrid ANE+GPU features.
    let hybridAcceleration: NativeHybridANEGPUAccelerator.Preferences?
  }

  struct FlintCheckpointsParameter: Decodable {
    let enabled: Bool?
    let maximumCheckpoints: Int?
    let memoryCapBytes: UInt64?
    let clear: Bool?
  }

  struct PromptCacheKeyParameter: Decodable {
    let keyId: String
    /// 32 bytes, base64.
    let key: String
  }

  /// Validates one `hello` line. Anything else is a protocol error, and the engine exits.
  static func parseHello(_ line: Data) throws -> Hello {
    guard line.count <= 64 * 1024, let hello = try? JSONDecoder().decode(Hello.self, from: line),
      hello.type == "hello" else {
      throw CoreFailure(code: "protocol", message: "The first control message must be hello.")
    }
    guard hello.protocol == protocolVersion else {
      throw CoreFailure(code: "protocol", message: "Unsupported control protocol \(hello.protocol); this engine speaks \(protocolVersion).")
    }
    guard LocalAPIKeyStore.valid(hello.token) else {
      throw CoreFailure(code: "protocol", message: "The access token must be 64 lowercase hexadecimal characters.")
    }
    if let options = hello.options {
      try EngineLibraryFolder.validate(options.libraryFolders ?? [])
      guard (0...86_400).contains(options.idleUnloadSeconds) else {
        throw CoreFailure(code: "protocol", message: "idleUnloadSeconds must be from 0 to 86400.")
      }
      if let problem = options.defaultThinkingBudgetProblem {
        throw CoreFailure(code: "protocol", message: problem)
      }
    }
    return hello
  }

  static func parseRequest(_ line: Data) throws -> Request {
    guard line.count <= 64 * 1024, let request = try? JSONDecoder().decode(Request.self, from: line),
      request.type == "request", !request.id.isEmpty, request.id.utf8.count <= 128 else {
      throw CoreFailure(code: "protocol", message: "Malformed control request.")
    }
    return request
  }

  static func loadProfile(_ rawParams: Params?) throws -> NativeLoadProfile {
    var profile = NativeLoadProfile()
    // Unwrap once to avoid dozens of Optional<Params> stack copies in debug/worker-thread frames.
    guard let params = rawParams else {
      ChipTuning.current.apply(to: &profile, model: nil)
      return profile
    }
    // Row 3010: per-chip defaults first; every explicit parameter below overrides them.
    ChipTuning.current.apply(to: &profile, model: params.model)
    if let tokens = params.contextTokens {
      guard (512...LocalMLXModel.maximumContextTokens).contains(tokens) else {
        throw CoreFailure(code: "invalid_input", message: "contextTokens must be from 512 to \(LocalMLXModel.maximumContextTokens).")
      }
      profile.context = .tokens(tokens)
    }
    if params.acknowledgeBeyondRecommendedContext == true { profile.acknowledgeBeyondRecommendedContext = true }
    if let tokens = params.promptLookupTokens {
      guard (0...NativePromptLookupIterator.largestProposalTokens).contains(tokens) else {
        throw CoreFailure(code: "invalid_input", message: "promptLookupTokens must be from 0 to \(NativePromptLookupIterator.largestProposalTokens).")
      }
      profile.promptLookupTokens = tokens
    }
    if let kernel = params.flintKernel { profile.flintKernel = kernel }
    if let file = params.steeringFile {
      guard !file.isEmpty, file.utf8.count <= 4096 else {
        throw CoreFailure(code: "invalid_input", message: "steeringFile must name a direction file.")
      }
      profile.steeringFile = file
    }
    if params.steeringProbe == true { profile.steeringProbe = true }
    switch params.kvBits {
    case nil: break  // keep the profile's default, which row 3010 may have tuned for this chip
    case 16: profile.kvPrecision = .float16
    case 8: profile.kvPrecision = .int8
    case 4: profile.kvPrecision = .int4
    default: throw CoreFailure(code: "invalid_input", message: "kvBits must be 16, 8 or 4.")
    }
    let hasAsymmetricKV = params.kvKeyBits != nil || params.kvValueBits != nil || params.kvValueMode != nil
    if hasAsymmetricKV {
      guard params.kvCacheMode == nil else {
        throw CoreFailure(code: "invalid_input", message: "Explicit asymmetric KV settings cannot be combined with kvCacheMode.")
      }
      let valueMode: KVValueQuantMode
      if let rawValueMode = params.kvValueMode {
        guard let parsedMode = KVValueQuantMode(rawValue: rawValueMode) else {
          throw CoreFailure(code: "invalid_input", message: "kvValueMode must be affine or turbo-quant.")
        }
        valueMode = parsedMode
      } else {
        valueMode = .affine
      }
      let keyBits = params.kvKeyBits ?? profile.kvPrecision.bits ?? 16
      let valueBits = params.kvValueBits ?? (valueMode == .turboQuant ? 4 : (profile.kvPrecision.bits ?? 16))
      let group = params.kvGroupSize ?? AsymmetricKVPrecision.defaultGroupSize
      let resolved = AsymmetricKVPrecision(keyBits: keyBits, valueBits: valueBits, valueQuantMode: valueMode, groupSize: group)
      if let problem = resolved.problem {
        throw CoreFailure(code: "invalid_input", message: problem)
      }
      profile.kvKeyBits = params.kvKeyBits ?? keyBits
      profile.kvValueBits = params.kvValueBits ?? valueBits
      profile.kvValueMode = valueMode
    }
    if let group = params.kvGroupSize {
      guard [32, 64, 128].contains(group) else {
        throw CoreFailure(code: "invalid_input", message: "kvGroupSize must be 32, 64 or 128.")
      }
      let asymmetricQuantized = hasAsymmetricKV && ((profile.kvKeyBits ?? 16) < 16 || (profile.kvValueBits ?? 16) < 16)
      guard params.kvBits == 8 || params.kvBits == 4 || asymmetricQuantized else {
        throw CoreFailure(code: "invalid_input", message: "kvGroupSize needs kvBits 8 or 4, or quantized asymmetric KV.")
      }
      profile.kvGroupSize = group
    }
    if let rawMode = params.kvCacheMode {
      guard let mode = NativeKVCacheMode(rawValue: rawMode) else {
        throw CoreFailure(code: "invalid_input", message: "kvCacheMode must be turbo-quant-balanced.")
      }
      guard params.kvBits == nil || params.kvBits == 16 else {
        throw CoreFailure(code: "invalid_input", message: "TurboQuant cannot be combined with a separate quantized KV precision.")
      }
      profile.kvCacheMode = mode
    }
    if let problem = NativeLoadProfile.maxImageTokensProblem(params.maxImageTokens) {
      throw CoreFailure(code: "invalid_input", message: problem)
    }
    profile.maxImageTokens = params.maxImageTokens
    if let problem = NativeGGUFPerformance.batchProblem(batchSize: params.ggufBatchSize, microBatchSize: params.ggufMicroBatchSize) {
      throw CoreFailure(code: "invalid_input", message: problem)
    }
    profile.ggufBatchSize = params.ggufBatchSize
    profile.ggufMicroBatchSize = params.ggufMicroBatchSize
    if let draft = params.draftModel {
      guard !draft.isEmpty, draft.utf8.count <= 2048 else { throw CoreFailure(code: "invalid_input", message: "draftModel must name a model.") }
      profile.draftModel = draft
      if let tokens = params.draftTokens {
        // `ORVLET_DFLASH_BLOCK_OVERRIDE` (row 2166, measurement only) runs a DFlash 2 draft on a wider block, so its proposals reach 15.
        let wide = ProcessInfo.processInfo.environment["ORVLET_DFLASH_BLOCK_OVERRIDE"] != nil && (1...15).contains(tokens)
        guard NativeDraftModel.tokenRange.contains(tokens) || wide else {
          throw CoreFailure(code: "invalid_input", message: "draftTokens must be from 1 to 8.")
        }
        profile.draftTokens = tokens
      }
    } else if params.draftTokens != nil {
      throw CoreFailure(code: "invalid_input", message: "draftTokens needs a draftModel.")
    }
    if let mtpDepth = params.mtpDepth {
      guard NativeMTPModel.depthRange.contains(mtpDepth) else {
        throw CoreFailure(code: "invalid_input", message: "mtpDepth must be from 1 to 3.")
      }
      guard params.draftModel == nil else {
        throw CoreFailure(code: "invalid_input", message: "Choose a draft model or native MTP, not both.")
      }
      profile.mtpDepth = mtpDepth
    }
    if let assistant = params.mtpAssistant {
      guard !assistant.isEmpty, assistant.utf8.count <= 2048 else {
        throw CoreFailure(code: "invalid_input", message: "mtpAssistant must name a model.")
      }
      guard params.mtpDepth != nil else {
        throw CoreFailure(code: "invalid_input", message: "mtpAssistant needs an mtpDepth.")
      }
      profile.mtpAssistant = assistant
    }
    if let mtpAdapter = params.mtpAdapter {
      guard EngineResolvedAdapter.validID(mtpAdapter) else {
        throw CoreFailure(code: "invalid_input", message: "mtpAdapter must name an adapter in Orvlet's adapters folder.")
      }
      guard params.mtpDepth != nil, params.mtpAssistant == nil else {
        throw CoreFailure(code: "invalid_input", message: "mtpAdapter needs an mtpDepth on the target's own MTP head.")
      }
      profile.mtpAdapter = mtpAdapter
    }
    if profile.kvCacheMode != nil, params.draftModel != nil || params.mtpDepth != nil {
      throw CoreFailure(code: "invalid_input", message: "TurboQuant cannot be combined with draft-model speculation or native MTP.")
    }
    if let parallel = params.parallel {
      guard (1...8).contains(parallel) else { throw CoreFailure(code: "invalid_input", message: "parallel must be from 1 to 8.") }
      profile.parallel = parallel > 1 ? parallel : nil
    }
    if let problem = NativeLoadProfile.kvPoolProblem(params.kvPoolTokens, parallel: params.parallel) {
      throw CoreFailure(code: "invalid_input", message: problem)
    }
    profile.kvPoolTokens = params.kvPoolTokens
    if let flash = params.flashAttention {
      guard let mode = NativeFlashAttention(rawValue: flash) else {
        throw CoreFailure(code: "invalid_input", message: "flashAttention must be auto, on or off.")
      }
      profile.flashAttention = mode == .auto ? nil : mode
    }
    if params.swaFull == true { profile.swaFull = true }
    if let adapter = params.adapter {
      guard EngineResolvedAdapter.validID(adapter) else {
        throw CoreFailure(code: "invalid_input", message: "An adapter id is 1 to 64 lowercase letters, digits and '-'.")
      }
      profile.adapter = adapter
    }
    if params.contextShift == true { profile.contextShift = true }
    if params.compiledGraphs == true { profile.compiledGraphs = true }
    if params.batchInvariant == true {
      // Row 3357: batch-invariant results promise determinism the fast serving profile does not keep.
      if let problem = EngineServingProfile.active.loadProblem(batchInvariant: true) {
        throw CoreFailure(code: "invalid_serving_profile", message: problem)
      }
      profile.batchInvariant = true
    }
    if params.textOnly == true { profile.textOnly = true }
    if let raw = params.selfSpeculation {
      guard let strategy = NativeGGUFSelfSpeculation.Strategy(rawValue: raw) else {
        throw CoreFailure(code: "invalid_input", message: "selfSpeculation must be ngram-simple, ngram-map-k or ngram-mod.")
      }
      guard params.mtpDepth == nil, params.draftModel == nil else {
        throw CoreFailure(code: "invalid_input", message: "Choose one of self-speculation, native MTP or a draft model.")
      }
      guard (params.parallel ?? 1) <= 1 else {
        throw CoreFailure(code: "invalid_input", message: "Self-speculation needs one request at a time; set parallel to 1.")
      }
      profile.selfSpeculation = strategy
    }
    if let chunk = params.prefillChunk {
      guard NativeLoadProfile.validPrefillChunk(chunk) else {
        throw CoreFailure(code: "invalid_input", message: "prefillChunk must be from 32 to 2048, in steps of 32.")
      }
      profile.prefillChunk = chunk
    }
    if let adapters = params.adapters {
      guard params.adapter == nil else { throw CoreFailure(code: "invalid_input", message: "Name adapter or adapters, not both.") }
      if let problem = NativeAdapterWeight.problem(adapters) { throw CoreFailure(code: "invalid_input", message: problem) }
      profile.adapters = adapters
    }
    if let problem = EngineGPUPowerLimit.problem(params.powerLimitWatts) {
      throw CoreFailure(code: "invalid_input", message: problem)
    }
    profile.powerLimitWatts = params.powerLimitWatts
    if let problem = NativeGGUFPerformance.problem(gpuLayers: params.gpuLayers, cpuThreads: params.cpuThreads) {
      throw CoreFailure(code: "invalid_input", message: problem)
    }
    profile.gpuLayers = params.gpuLayers
    profile.cpuThreads = params.cpuThreads
    if let problem = NativeGGUFPerformance.moeCacheProblem(params.moeCacheBytes) {
      throw CoreFailure(code: "invalid_input", message: problem)
    }
    profile.moeCacheBytes = params.moeCacheBytes
    if let raw = params.mmap {
      guard let mode = NativeMmapMode(rawValue: raw) else {
        throw CoreFailure(code: "invalid_input", message: "mmap must be auto, on or off.")
      }
      profile.mmap = mode == .auto ? nil : mode
    }
    profile.mlock = params.mlock == true ? true : nil
    if let problem = NativeDraftCutoff.problem(probability: params.draftMinContinueProbability,
      minTokens: params.draftMinTokens, draftTokens: params.draftTokens, hasDraft: params.draftModel != nil) {
      throw CoreFailure(code: "invalid_input", message: problem)
    }
    profile.draftMinContinueProbability = params.draftMinContinueProbability
    profile.draftMinTokens = params.draftMinTokens
    profile.isq = try NativeInSituQuantization.profile(weightBits: params.weightBits)
    // An explicit weight width overrides the chip's tuned quant choice for this load.
    if params.weightBits != nil { profile.chipTuning = nil }
    if let fused = params.fusedDecode {
      var tuning = MegakernelDecode.Tuning()
      if let value = fused.headSimdgroups { tuning.headSimdgroups = value }
      if let value = fused.projectionSimdgroups { tuning.projectionSimdgroups = value }
      if let value = fused.projectionRows { tuning.projectionRows = value }
      if let value = fused.ffnSimdgroups { tuning.ffnSimdgroups = value }
      if let value = fused.ffnRows { tuning.ffnRows = value }
      if let problem = tuning.problem { throw CoreFailure(code: "invalid_input", message: problem) }
      profile.fusedDecode = tuning
    }
    if params.pagedKVCache == true {
      if let problem = NativePagedSpeculation.profileProblem(profile) {
        throw CoreFailure(code: "invalid_input", message: problem)
      }
      profile.pagedKVCache = true
    }
    if let megabytes = params.kvHotCacheMB {
      let hot = NativeKVHotCache(megabytes: megabytes)
      if let problem = hot.problem { throw CoreFailure(code: "invalid_input", message: problem) }
      if hot.isActive {
        guard params.pagedKVCache == true else {
          throw CoreFailure(code: "invalid_input", message: "kvHotCacheMB needs pagedKVCache; the hot tier is a paged cache's resident window.")
        }
        guard params.draftModel == nil else {
          throw CoreFailure(code: "invalid_input", message: "kvHotCacheMB is not qualified with a draft model; spill one request at a time without speculation.")
        }
        profile.kvHotCacheMB = megabytes
      }
    }
    if let share = params.expertShare, share != 100 {
      guard NativeSmelt.shares.contains(share) else {
        throw CoreFailure(code: "invalid_input", message: "expertShare must be 25, 50 or 100 (percent of each layer's experts).")
      }
      profile.expertShare = share
    }
    if let cluster = params.cluster {
      let credential = try DistributedInferenceTLSPSK(identity: cluster.pskIdentity, keyHex: cluster.pskKey)
      let clusterProfile = NativeClusterProfile(peers: cluster.peers, pskIdentity: cluster.pskIdentity)
      try clusterProfile.validate()
      guard profile.gpuLayers == nil, profile.draftModel == nil, profile.mtpDepth == nil, profile.selfSpeculation == nil,
        (profile.parallel ?? 1) <= 1, profile.adapter == nil, profile.adapters == nil else {
        throw CoreFailure(code: "invalid_input",
          message: "A cluster load serves one request at a time with every layer placed by the plan: remove gpuLayers, parallel, speculation and adapters.")
      }
      // The key lives in process memory for this load only; the profile carries the identity.
      ClusterCredentialStore.shared.deposit(credential)
      profile.cluster = clusterProfile
    }
    return profile
  }

  /// The slot residency a control `load` names.
  static func loadResidency(_ rawParams: Params?) throws -> EngineSlotResidency {
    guard let params = rawParams else { return EngineSlotResidency(keepLoaded: nil, idleUnloadSeconds: nil) }
    if let seconds = params.idleUnloadSeconds, !EngineSlotResidency.secondsRange.contains(seconds) {
      throw CoreFailure(code: "invalid_input", message: "idleUnloadSeconds must be from 0 to 86400.")
    }
    return EngineSlotResidency(keepLoaded: params.keepLoaded, idleUnloadSeconds: params.idleUnloadSeconds)
  }

  /// The residency slot role a control `load` names (`primary` default or `fimSidecar`, row 3360).
  static func loadSlotRole(_ rawParams: Params?) throws -> EngineSlotRole {
    guard let raw = rawParams?.slotRole?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return .primary
    }
    guard let role = EngineSlotRole(rawValue: raw) else {
      throw CoreFailure(code: "invalid_input", message: "slotRole must be 'primary' or 'fimSidecar'.")
    }
    return role
  }

  /// A control `load` by preset alias names nothing else that sets how the model loads.
  static func validatePresetLoad(_ rawParams: Params?) throws -> String? {
    guard let params = rawParams, let preset = params.preset else { return nil }
    guard !preset.isEmpty, preset.utf8.count <= 64 else {
      throw CoreFailure(code: "invalid_input", message: "preset must name an alias of 1 to 64 characters.")
    }
    let others: [Any?] = [params.model, params.contextTokens, params.acknowledgeBeyondRecommendedContext, params.kvBits, params.kvGroupSize, params.kvCacheMode, params.kvKeyBits, params.kvValueBits, params.kvValueMode, params.maxImageTokens, params.ggufBatchSize, params.ggufMicroBatchSize, params.draftModel,
      params.draftTokens, params.mtpDepth, params.mtpAssistant, params.mtpAdapter, params.adapter, params.parallel, params.flashAttention, params.adapters, params.cluster,
      params.prefillChunk, params.contextShift, params.pagedKVCache, params.compiledGraphs, params.batchInvariant, params.weightBits, params.kvPoolTokens,
      params.expertShare, params.fusedDecode, params.promptLookupTokens, params.flintKernel, params.swaFull, params.powerLimitWatts]
    guard others.allSatisfy({ $0 == nil }) else {
      throw CoreFailure(code: "invalid_input", message: "A preset load takes its model and load settings from the preset; name only the preset (with keepLoaded or idleUnloadSeconds).")
    }
    return preset
  }
}

/// Writes control messages to the protocol stream, one line each, serialized.
final class ControlWriter: @unchecked Sendable {
  private let handle: FileHandle
  private let lock = NSLock()

  init(handle: FileHandle) { self.handle = handle }

  func send(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
    else { return }
    lock.withLock {
      do { try handle.write(contentsOf: data + Data([0x0A])) } catch {}
    }
  }

  func send<T: Encodable>(type: String, key: String, value: T, extra: [String: Any] = [:]) {
    guard let data = try? JSONEncoder().encode(value),
      let encoded = try? JSONSerialization.jsonObject(with: data) else { return }
    var object = extra
    object["type"] = type
    object[key] = encoded
    send(object)
  }
}

/// Reads newline-delimited messages from a file descriptor on a background thread.
final class LineReader: @unchecked Sendable {
  private let handle: FileHandle
  private var buffer = Data()
  /// Skipping the rest of a line that was too long, up to its newline.
  private var discarding = false
  static let maximumLineBytes = 64 * 1024

  /// A line longer than the limit: it is skipped whole, and the next line is read normally.
  struct Oversized: Error {}

  init(handle: FileHandle) { self.handle = handle }

  /// The next line, or nil at end of input. A line longer than the limit throws `Oversized` once,
  /// after it was skipped; reading can go on.
  func next() throws -> Data? {
    while true {
      if let newline = buffer.firstIndex(of: 0x0A) {
        let line = buffer[buffer.startIndex..<newline]
        buffer = Data(buffer[buffer.index(after: newline)...])
        if discarding { discarding = false; throw Oversized() }
        if line.isEmpty { continue }
        guard line.count <= Self.maximumLineBytes else { throw Oversized() }
        return Data(line)
      }
      if buffer.count > Self.maximumLineBytes {
        discarding = true
        buffer.removeAll(keepingCapacity: true)
      }
      let chunk = handle.availableData
      if chunk.isEmpty { return nil }
      buffer.append(chunk)
    }
  }
}
