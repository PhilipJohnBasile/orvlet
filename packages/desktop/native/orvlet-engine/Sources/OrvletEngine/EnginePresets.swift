// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A named or per-model set of defaults (specs/orvlet-engine-runtime-parity.md, "Presets, aliases and
/// per-model defaults"). Orvlet's settings own the list (`orvletEnginePresets`); Main passes it in the
/// engine options and the engine keeps only that copy.
struct EngineModelPreset: Codable, Sendable, Equatable {
  var model: String
  var alias: String?
  var temperature: Double?
  var topP: Double?
  var topK: Int?
  var minP: Double?
  var repetitionPenalty: Double?
  /// Defaults imported/exported through Ollama Modelfiles (specs/ollama-modelfile-presets.md).
  var systemPrompt: String?
  var excludeThinkingBlocks: Bool?
  var stopSequences: [String]?
  var presencePenalty: Double?
  var frequencyPenalty: Double?
  /// DRY sampling defaults (specs/orvlet-engine-runtime-parity.md, "DRY sampling").
  var dryMultiplier: Double?
  var dryBase: Double?
  var dryAllowedLength: Int?
  var dryPenaltyLastN: Int?
  var logitBias: [String: Double]?
  var bannedStrings: [String]?
  var maxTokens: Int?
  var seed: Int?
  var contextTokens: Int?
  var kvBits: Int?
  /// Explicit asymmetric KV-cache overrides (specs/asymmetric-kv-and-snapmla.md).
  var kvKeyBits: Int?
  var kvValueBits: Int?
  var kvValueMode: String?
  var kvGroupSize: Int?
  /// Optional VLM visual token ceiling (`64...16384`) and GGUF `-b`/`-ub` batching controls.
  var maxImageTokens: Int?
  var ggufBatchSize: Int?
  var ggufMicroBatchSize: Int?
  /// Weight precision at load, 16, 8 or 4 (specs/orvlet-engine-in-situ-quantization-row-1207.md).
  var weightBits: Int?
  var kvCacheMode: String?
  var draftModel: String?
  var draftTokens: Int?
  /// Same-target MTP proposals per verification round (specs/orvlet-engine-mtp-speculation.md).
  var mtpDepth: Int?
  /// An installed Gemma 4 assistant checkpoint (catalog id) drafting at `mtpDepth`
  /// (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md).
  var mtpAssistant: String?
  /// The Mac and model files a tuned `mtpDepth` was measured on
  /// (specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md, "Per-device, per-model binding").
  var mtpTuning: NativeMTPTuningBinding?
  /// GGUF draft-model-free self-speculation strategy
  /// (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md).
  var selfSpeculation: String?
  /// A trained adapter applied when this preset loads its model (specs/train-and-export.md).
  var adapter: String?
  /// GGUF continuous batching slots (specs/orvlet-engine-serving.md).
  var parallel: Int?
  /// GGUF key/value page pool cells (specs/orvlet-engine-gguf-kv-pages-row-1206.md).
  var kvPoolTokens: Int?
  /// Flash attention, auto | on | off (specs/orvlet-engine-runtime-parity.md).
  var flashAttention: String?
  /// Stacked adapters with weights (specs/train-and-export.md, "Stacked adapters").
  var adapters: [NativeAdapterWeight]?
  /// Prompt tokens per prefill forward (specs/orvlet-engine-runtime-parity.md, "Prefill chunk").
  var prefillChunk: Int?
  /// GGUF context shift (specs/orvlet-engine-context-shift.md).
  var contextShift: Bool?
  /// MLX compiled sampling graphs (specs/orvlet-engine-compiled-graph-cache-row-1111.md).
  var compiledGraphs: Bool?
  /// Batch-invariant results for a parallel MLX load (row 1691).
  var batchInvariant: Bool?
  /// Row 2452: the Mac GPU power cap while this model's requests run, 2–1000 W.
  var powerLimitWatts: Int?
  /// GGUF performance controls and adaptive draft length
  /// (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
  var gpuLayers: Int?
  /// A measured CPU/Metal layer map (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md): an
  /// empty list is the default all-Metal placement, and either takes precedence over a sidecar file.
  var cpuLayerRanges: [GGUFLayerRange]?
  /// The Mac and model files the layer map was measured on.
  var topologyTuning: NativeGGUFTopologyTuningBinding?
  var cpuThreads: Int?
  var mmap: String?
  var moeCacheBytes: UInt64?
  var mlock: Bool?
  var draftMinContinueProbability: Double?
  var draftMinTokens: Int?
  var keepLoaded: Bool?
  var idleUnloadSeconds: Int?

  init(model: String, alias: String? = nil) { self.model = model; self.alias = alias }

  static let maximumCount = 64

  static func validAlias(_ value: String) -> Bool {
    (1...64).contains(value.utf8.count) && value.utf8.allSatisfy {
      (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || [46, 95, 45, 58, 47].contains($0)
    }
  }

  /// Why this preset cannot be used, or nil.
  var problem: String? {
    let name = alias.map { "The preset '\($0)'" } ?? "The defaults for \(model)"
    func outside<T: Comparable>(_ value: T?, _ range: ClosedRange<T>) -> Bool { value.map { !range.contains($0) } ?? false }
    if model.isEmpty || model.utf8.count > 2048 { return "A preset needs a model." }
    if let alias, !Self.validAlias(alias) {
      return "\(name) has an invalid name: use 1–64 letters, digits, '.', '_', '-', ':' or '/'."
    }
    do {
      var controls: [String: Any] = [:]
      if let logitBias { controls["logit_bias"] = logitBias }
      if let bannedStrings { controls["banned_strings"] = bannedStrings }
      _ = try LocalSamplingControls.parse(controls, route: .chat)
    } catch { return "\(name): invalid logit bias or banned strings (\(error))." }
    if outside(temperature, 0...2) { return "\(name): temperature must be from 0 to 2." }
    if outside(topP, 0...1) { return "\(name): top_p must be from 0 to 1." }
    if outside(topK, 0...100_000) { return "\(name): top_k must be from 0 to 100000." }
    if outside(minP, 0...1) { return "\(name): min_p must be from 0 to 1." }
    if outside(repetitionPenalty, 0...10) { return "\(name): repetition_penalty must be from 0 to 10." }
    if let systemPrompt, (systemPrompt.utf8.count > 48 * 1024 || systemPrompt.contains("\0")) {
      return "\(name): the system prompt must be at most 48 KiB and must not contain NUL."
    }
    if let stopSequences {
      if stopSequences.isEmpty || stopSequences.count > 16 || stopSequences.contains(where: { $0.isEmpty || $0.utf8.count > 1024 || $0.contains("\0") }) {
        return "\(name): use 1–16 non-empty stop sequences, each at most 1 KiB and without NUL."
      }
    }
    if outside(presencePenalty, -2...2) || outside(frequencyPenalty, -2...2) { return "\(name): penalties must be from -2 to 2." }
    if outside(dryMultiplier, 0...100) { return "\(name): the DRY multiplier must be from 0 to 100." }
    if outside(dryBase, 1...10) { return "\(name): the DRY base must be from 1 to 10." }
    if outside(dryAllowedLength, 1...1000) { return "\(name): the DRY allowed length must be from 1 to 1000." }
    if outside(dryPenaltyLastN, -1...1_048_576) { return "\(name): the DRY window must be -1, 0 or a positive number of tokens." }
    if outside(maxTokens, 1...LocalAPIRequest.maximumOutputTokens) { return "\(name): max_tokens must be positive." }
    if outside(seed, 0...Int(UInt32.max)) { return "\(name): seed must be from 0 to \(UInt32.max)." }
    if outside(contextTokens, 512...LocalMLXModel.maximumContextTokens) { return "\(name): the context must be from 512 tokens." }
    if let kvBits, ![16, 8, 4].contains(kvBits) { return "\(name): the key/value cache must be 16, 8 or 4 bits." }
    let hasAsymmetricKV = kvKeyBits != nil || kvValueBits != nil || kvValueMode != nil
    if hasAsymmetricKV {
      if kvCacheMode != nil {
        return "\(name): explicit asymmetric KV settings cannot be combined with kvCacheMode."
      }
      let mode: KVValueQuantMode
      if let rawMode = kvValueMode {
        guard let parsed = KVValueQuantMode(rawValue: rawMode) else {
          return "\(name): kvValueMode must be affine or turbo-quant."
        }
        mode = parsed
      } else {
        mode = .affine
      }
      let resolved = AsymmetricKVPrecision(
        keyBits: kvKeyBits ?? kvBits ?? 16,
        valueBits: kvValueBits ?? (mode == .turboQuant ? 4 : (kvBits ?? 16)),
        valueQuantMode: mode,
        groupSize: kvGroupSize ?? AsymmetricKVPrecision.defaultGroupSize)
      if let problem = resolved.problem { return "\(name): \(problem)" }
    } else if let kvGroupSize, !AsymmetricKVPrecision.supportedGroups.contains(kvGroupSize) {
      return "\(name): kvGroupSize must be 32, 64 or 128."
    }
    if let problem = NativeLoadProfile.maxImageTokensProblem(maxImageTokens) { return "\(name): \(problem)" }
    if let problem = NativeGGUFPerformance.batchProblem(batchSize: ggufBatchSize, microBatchSize: ggufMicroBatchSize) {
      return "\(name): \(problem)"
    }
    if let weightBits, ![16, 8, 4].contains(weightBits) { return "\(name): the weights must load at 16, 8 or 4 bits." }
    if let kvCacheMode, NativeKVCacheMode(rawValue: kvCacheMode) == nil {
      return "\(name): the key/value cache mode is not supported."
    }
    if kvCacheMode != nil, let kvBits, kvBits != 16 {
      return "\(name): TurboQuant cannot be combined with a separate quantized KV precision."
    }
    if outside(draftTokens, NativeDraftModel.tokenRange) { return "\(name): draft tokens must be from 1 to 8." }
    if draftTokens != nil, draftModel == nil { return "\(name): draft tokens need a draft model." }
    if let draftModel, draftModel == model { return "\(name): the draft model must differ from the model." }
    if outside(mtpDepth, NativeMTPModel.depthRange) { return "\(name): MTP depth must be from 1 to 3." }
    if mtpDepth != nil, draftModel != nil { return "\(name): choose a draft model or native MTP, not both." }
    if let mtpAssistant {
      if mtpAssistant.isEmpty || mtpAssistant.utf8.count > 2048 { return "\(name): the MTP assistant must name a model." }
      if mtpDepth == nil { return "\(name): an MTP assistant needs an MTP depth." }
      if mtpAssistant == model { return "\(name): the MTP assistant must differ from the model." }
    }
    if kvCacheMode != nil, draftModel != nil { return "\(name): TurboQuant cannot be combined with draft-model speculation." }
    if kvCacheMode != nil, mtpDepth != nil { return "\(name): TurboQuant cannot be combined with native MTP." }
    if let mtpTuning {
      if let problem = mtpTuning.problem { return "\(name): \(problem)" }
      if mtpTuning.depth != mtpDepth { return "\(name): the tuned MTP depth does not match mtpDepth." }
    }
    if let selfSpeculation {
      if NativeGGUFSelfSpeculation.Strategy(rawValue: selfSpeculation) == nil {
        return "\(name): selfSpeculation must be ngram-simple, ngram-map-k or ngram-mod."
      }
      if mtpDepth != nil || draftModel != nil { return "\(name): choose one of self-speculation, native MTP or a draft model." }
      if kvCacheMode != nil { return "\(name): self-speculation runs on GGUF models; TurboQuant is for MLX models." }
      if (parallel ?? 1) > 1 { return "\(name): self-speculation needs one request at a time; set parallel to 1." }
    }
    if let adapter, !EngineResolvedAdapter.validID(adapter) { return "\(name): the adapter id is not valid." }
    if outside(idleUnloadSeconds, 0...86_400) { return "\(name): the idle time must be from 0 to 86400 seconds." }
    if outside(parallel, 1...8) { return "\(name): parallel requests must be from 1 to 8." }
    if let problem = NativeLoadProfile.kvPoolProblem(kvPoolTokens, parallel: parallel) { return "\(name): \(problem)" }
    if let flashAttention, NativeFlashAttention(rawValue: flashAttention) == nil {
      return "\(name): flash attention must be auto, on or off."
    }
    if let prefillChunk, !NativeLoadProfile.validPrefillChunk(prefillChunk) {
      return "\(name): the prefill chunk must be from 32 to 2048 tokens, in steps of 32."
    }
    if let adapters {
      if adapter != nil { return "\(name): name one adapter or a stack, not both." }
      if let problem = NativeAdapterWeight.problem(adapters) { return "\(name): \(problem)" }
    }
    if let problem = EngineGPUPowerLimit.problem(powerLimitWatts) { return "\(name): \(problem)" }
    if let problem = NativeGGUFPerformance.problem(gpuLayers: gpuLayers, cpuThreads: cpuThreads) { return "\(name): \(problem)" }
    if let cpuLayerRanges {
      if let problem = GGUFDeviceTopologyV153Row1275.problem(cpuLayerRanges) { return "\(name): \(problem)" }
      if !cpuLayerRanges.isEmpty, gpuLayers != nil { return "\(name): a CPU layer map places its own layers; remove gpuLayers." }
    }
    if let topologyTuning {
      if let problem = topologyTuning.problem { return "\(name): \(problem)" }
      if topologyTuning.cpuLayerRanges != cpuLayerRanges { return "\(name): the tuned layer map does not match cpuLayerRanges." }
    }
    if let problem = NativeGGUFPerformance.moeCacheProblem(moeCacheBytes) { return "\(name): \(problem)" }
    if let mmap, NativeMmapMode(rawValue: mmap) == nil { return "\(name): mmap must be auto, on or off." }
    if let problem = NativeDraftCutoff.problem(probability: draftMinContinueProbability, minTokens: draftMinTokens,
      draftTokens: draftTokens, hasDraft: draftModel != nil) { return "\(name): \(problem)" }
    return nil
  }

  /// The load settings this preset names (absent fields keep the defaults).
  var profile: NativeLoadProfile {
    var profile = NativeLoadProfile()
    if let contextTokens { profile.context = .tokens(contextTokens) }
    switch kvBits { case 8: profile.kvPrecision = .int8; case 4: profile.kvPrecision = .int4; default: break }
    profile.kvGroupSize = kvGroupSize
    profile.kvKeyBits = kvKeyBits
    profile.kvValueBits = kvValueBits
    profile.kvValueMode = kvValueMode.flatMap(KVValueQuantMode.init(rawValue:))
    profile.maxImageTokens = maxImageTokens
    profile.ggufBatchSize = ggufBatchSize
    profile.ggufMicroBatchSize = ggufMicroBatchSize
    profile.kvCacheMode = kvCacheMode.flatMap(NativeKVCacheMode.init(rawValue:))
    profile.isq = weightBits.flatMap { try? NativeInSituQuantization.profile(weightBits: $0) }
    profile.draftModel = draftModel
    profile.draftTokens = draftModel == nil ? nil : draftTokens
    profile.mtpDepth = mtpDepth
    profile.mtpAssistant = mtpDepth == nil ? nil : mtpAssistant
    profile.mtpTuning = mtpTuning
    profile.selfSpeculation = selfSpeculation.flatMap(NativeGGUFSelfSpeculation.Strategy.init(rawValue:))
    profile.adapter = adapter
    profile.adapters = adapters
    profile.prefillChunk = prefillChunk
    profile.contextShift = contextShift == true ? true : nil
    profile.compiledGraphs = compiledGraphs == true ? true : nil
    profile.batchInvariant = batchInvariant == true && (parallel ?? 1) > 1 ? true : nil
    profile.parallel = (parallel ?? 1) > 1 ? parallel : nil
    profile.kvPoolTokens = (parallel ?? 1) > 1 ? kvPoolTokens : nil
    profile.flashAttention = flashAttention.flatMap(NativeFlashAttention.init(rawValue:)).flatMap { $0 == .auto ? nil : $0 }
    profile.powerLimitWatts = powerLimitWatts
    profile.gpuLayers = gpuLayers
    profile.cpuLayerRanges = cpuLayerRanges
    profile.topologyTuning = topologyTuning
    profile.cpuThreads = cpuThreads
    profile.moeCacheBytes = moeCacheBytes
    profile.mmap = mmap.flatMap(NativeMmapMode.init(rawValue:)).flatMap { $0 == .auto ? nil : $0 }
    profile.mlock = mlock == true ? true : nil
    profile.draftMinContinueProbability = draftModel == nil ? nil : draftMinContinueProbability
    profile.draftMinTokens = draftModel == nil ? nil : draftMinTokens
    return profile
  }
}

/// The presets the engine was given, checked against the models on this Mac.
struct EnginePresetTable: Sendable {
  private(set) var aliases: [String: EngineModelPreset] = [:]
  private(set) var defaults: [String: EngineModelPreset] = [:]
  private(set) var errors: [String] = []

  init(_ presets: [EngineModelPreset], modelIDs: Set<String>) {
    if presets.count > EngineModelPreset.maximumCount {
      errors.append("Only the first \(EngineModelPreset.maximumCount) presets are used.")
    }
    for preset in presets.prefix(EngineModelPreset.maximumCount) {
      if let problem = preset.problem { errors.append(problem); continue }
      guard modelIDs.contains(preset.model) else {
        errors.append("\(preset.alias.map { "The preset '\($0)'" } ?? "A preset") names \(preset.model), which is not on this Mac.")
        continue
      }
      if let alias = preset.alias {
        guard !modelIDs.contains(alias) else {
          errors.append("The preset '\(alias)' has the name of a model on this Mac; choose another name."); continue
        }
        guard aliases[alias] == nil else { errors.append("Two presets are named '\(alias)'; the first is used."); continue }
        aliases[alias] = preset
      } else {
        guard defaults[preset.model] == nil else {
          errors.append("\(preset.model) has two sets of defaults; the first is used."); continue
        }
        defaults[preset.model] = preset
      }
    }
  }

  /// The model a request's name means and the alias it used, if any.
  func resolve(_ name: String) -> (model: String, alias: String?) {
    if let preset = aliases[name] { return (preset.model, name) }
    return (name, nil)
  }

  /// The preset whose defaults apply: the alias, or the model's own defaults.
  func preset(model: String, alias: String?) -> EngineModelPreset? {
    alias.flatMap { aliases[$0] } ?? defaults[model]
  }

  /// The fields Ollama `/api/show` exposes after alias and model defaults are layered.
  func modelfilePreset(model: String, alias: String?) -> EngineModelPreset? {
    let named = alias.flatMap { aliases[$0] }
    let modelDefaults = defaults[model]
    guard var effective = named ?? modelDefaults else { return nil }
    if effective.temperature == nil { effective.temperature = modelDefaults?.temperature }
    if effective.topP == nil { effective.topP = modelDefaults?.topP }
    if effective.topK == nil { effective.topK = modelDefaults?.topK }
    if effective.minP == nil { effective.minP = modelDefaults?.minP }
    if effective.repetitionPenalty == nil { effective.repetitionPenalty = modelDefaults?.repetitionPenalty }
    if effective.seed == nil { effective.seed = modelDefaults?.seed }
    if effective.contextTokens == nil { effective.contextTokens = modelDefaults?.contextTokens }
    if effective.maxTokens == nil { effective.maxTokens = modelDefaults?.maxTokens }
    if effective.stopSequences == nil { effective.stopSequences = modelDefaults?.stopSequences }
    if effective.systemPrompt == nil { effective.systemPrompt = modelDefaults?.systemPrompt }
    return effective
  }

  /// `request` with the preset's sampling defaults for the fields it leaves out: an alias first,
  /// then the model's defaults. A request's own value always wins.
  func applying(model: String, alias: String?, to request: LocalInferenceRequest) -> LocalInferenceRequest {
    let layers = [alias.flatMap { aliases[$0] }, defaults[model]].compactMap { $0 }
    guard !layers.isEmpty || request.excludeThinkingBlocks == true else { return request }
    func first<T>(_ path: KeyPath<EngineModelPreset, T?>) -> T? { layers.lazy.compactMap { $0[keyPath: path] }.first }
    // Copy the whole request and override only the preset-controlled fields it leaves out, so every
    // other field (cache partition, thinking, reasoning control, format instruction, raw prompt, …)
    // survives, including fields added later.
    var next = request
    next.excludeThinkingBlocks = request.excludeThinkingBlocks ?? first(\.excludeThinkingBlocks)
    if next.excludeThinkingBlocks == true, next.rawPrompt == nil, next.fimPrompt == nil {
      next.messages = HistoricalThinking.excluding(from: next.messages)
    }
    next.maxTokens = request.maxTokens ?? first(\.maxTokens)
    next.temperature = request.temperature ?? first(\.temperature)
    next.stop = request.stop.isEmpty ? (first(\.stopSequences) ?? []) : request.stop
    if request.rawPrompt == nil, !request.messages.contains(where: { $0.role == .system }),
      let systemPrompt = first(\.systemPrompt), !systemPrompt.isEmpty {
      next.messages.insert(LocalChatMessage(role: .system, content: systemPrompt), at: 0)
    }
    next.sampling.topP = request.sampling.topP ?? first(\.topP)
    next.sampling.topK = request.sampling.topK ?? first(\.topK)
    next.sampling.minP = request.sampling.minP ?? first(\.minP)
    next.sampling.repetitionPenalty = request.sampling.repetitionPenalty ?? first(\.repetitionPenalty)
    next.sampling.presencePenalty = request.sampling.presencePenalty ?? first(\.presencePenalty)
    next.sampling.frequencyPenalty = request.sampling.frequencyPenalty ?? first(\.frequencyPenalty)
    next.sampling.seed = request.sampling.seed ?? first(\.seed).map { UInt64($0) }
    next.sampling.dryMultiplier = request.sampling.dryMultiplier ?? first(\.dryMultiplier)
    next.sampling.dryBase = request.sampling.dryBase ?? first(\.dryBase)
    next.sampling.dryAllowedLength = request.sampling.dryAllowedLength ?? first(\.dryAllowedLength)
    next.sampling.dryPenaltyLastN = request.sampling.dryPenaltyLastN ?? first(\.dryPenaltyLastN)
    if !request.controls.providedLogitBias, request.controls.logitBias.isEmpty, let bias = first(\.logitBias) {
      next.controls.logitBias = Dictionary(uniqueKeysWithValues: bias.compactMap { key, value in Int(key).map { ($0, value) } })
    }
    if !request.controls.providedBannedStrings, request.controls.bannedStrings.isEmpty, let banned = first(\.bannedStrings) {
      next.controls.bannedStrings = banned
    }
    return next
  }
}
