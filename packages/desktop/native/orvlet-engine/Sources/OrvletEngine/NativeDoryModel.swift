// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Swift implementation of NVIDIA's normalized-GPT looped Dory 1.0 4B, following the reference
// forward in vLLM's `vllm/model_executor/models/dory.py` (Apache-2.0, NVIDIA copyright).
// Modified by Orvlet contributors, 2026: MLX Swift model, per-loop KV slots and reasoning-effort
// loop selection for specs/orvlet-engine-dory-loops-row-2149.md.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// The loop count and resolved `LoopedExecutionSchedule` of the Dory request in flight. Set by
/// `MLXEngine` around a turn or explicit warm from the request's `reasoning_effort`; a missing
/// value uses the checkpoint's `n_recurrent_loops`.
enum NativeDoryLoopSelection {
  @TaskLocal static var loops: Int?
  @TaskLocal static var schedule: LoopedExecutionSchedule?

  static func withResolved<R>(
    _ model: NativeDoryModel,
    effort: String?,
    operation: () async throws -> R
  ) async throws -> R {
    let resolved = model.executionSchedule(forEffort: effort)
    return try await $loops.withValue(resolved.activePasses) {
      try await $schedule.withValue(resolved) {
        try await operation()
      }
    }
  }

  static func withResolved<R>(
    _ model: NativeDoryModel,
    loops requested: Int,
    operation: () throws -> R
  ) rethrows -> R {
    let resolved = model.executionSchedule(loops: requested)
    return try $loops.withValue(resolved.activePasses) {
      try $schedule.withValue(resolved) {
        try operation()
      }
    }
  }
}

/// `config.json` of a Dory 1.0 checkpoint. Everything outside the reviewed nGPT layout is refused.
struct NativeDoryModelConfiguration: Sendable {
  static let modelType = "dory"
  static let sliding = "sliding_attention", full = "full_attention", mlp = "mlp"
  /// The row maps high effort to four loops; a checkpoint that asks for more keeps that ceiling.
  static var supportedLoops: Int { 4 }

  let hiddenSize: Int
  let intermediateSize: Int
  let layers: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDimension: Int
  let vocabularySize: Int
  let maxPositionEmbeddings: Int
  let inputLayers: Int
  let recurrentLayers: Int
  let outputLayers: Int
  let configuredLoops: Int
  let maximumLoops: Int
  let slidingWindow: Int
  let layerTypes: [String]
  let rope: [String: (base: Float, dimensions: Int)]
  let initializerRange: Float
  let alphaInit: Float
  let gateInit: Float
  let tieWordEmbeddings: Bool

  init(data: Data) throws {
    guard data.count <= 4 << 20,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      root["model_type"] as? String == Self.modelType else {
      throw Self.invalid("Expected a Dory (`model_type: dory`) configuration.")
    }
    func integer(_ name: String, maximum: Int = 1_048_576) throws -> Int {
      guard let number = root[name] as? NSNumber else { throw Self.invalid("Dory requires \(name).") }
      let value = number.intValue
      guard value > 0, value <= maximum else {
        throw Self.invalid("Dory requires a positive \(name) no larger than \(maximum).")
      }
      return value
    }
    hiddenSize = try integer("hidden_size", maximum: 65_536)
    intermediateSize = try integer("intermediate_size")
    layers = try integer("num_hidden_layers", maximum: 1024)
    attentionHeads = try integer("num_attention_heads", maximum: 1024)
    kvHeads = try integer("num_key_value_heads", maximum: 1024)
    headDimension = try integer("head_dim", maximum: 4096)
    vocabularySize = try integer("vocab_size", maximum: 4_194_304)
    maxPositionEmbeddings = try integer("max_position_embeddings", maximum: 4_194_304)
    inputLayers = try integer("n_input_layers", maximum: 1024)
    recurrentLayers = try integer("n_recurrent_layers", maximum: 1024)
    outputLayers = try integer("n_output_layers", maximum: 1024)
    configuredLoops = try integer("n_recurrent_loops", maximum: 8)
    maximumLoops = max(Self.supportedLoops, configuredLoops)
    slidingWindow = try integer("sliding_window", maximum: 4_194_304)
    guard inputLayers + recurrentLayers + outputLayers == layers else {
      throw Self.invalid("Dory's input, recurrent and output layer counts must add up to \(layers).")
    }
    guard attentionHeads % kvHeads == 0 else {
      throw Self.invalid("Dory attention heads must be divisible by key/value heads.")
    }
    let mode = (root["recurrent_kv_cache_mode"] as? String) ?? "per_loop"
    guard mode == "per_loop" else {
      throw Self.invalid("This build keeps per-loop key/value caches; recurrent_kv_cache_mode \(mode) is not supported.")
    }
    guard let declared = root["layer_types"] as? [String], declared.count == layers,
      declared.allSatisfy({ [Self.sliding, Self.full, Self.mlp].contains($0) }) else {
      throw Self.invalid("Dory layer_types must name one sliding_attention, full_attention or mlp entry per layer.")
    }
    layerTypes = declared
    guard declared.contains(Self.mlp), declared.contains(Self.sliding), declared.contains(Self.full) else {
      throw Self.invalid("Dory needs attention and MLP layers.")
    }
    guard let parameters = root["rope_parameters"] as? [String: Any] else {
      throw Self.invalid("Dory requires per-layer-type rope_parameters.")
    }
    var ropes: [String: (base: Float, dimensions: Int)] = [:]
    for type in [Self.sliding, Self.full] {
      guard let entry = parameters[type] as? [String: Any] else {
        throw Self.invalid("Dory rope_parameters is missing \(type).")
      }
      let base = (entry["rope_theta"] as? NSNumber)?.floatValue ?? 10_000
      let factor = (entry["partial_rotary_factor"] as? NSNumber)?.doubleValue ?? 1
      let dimensions = Int(Double(headDimension) * factor)
      guard base.isFinite, base > 0, factor.isFinite, dimensions > 0,
        dimensions <= headDimension, dimensions % 2 == 0 else {
        throw Self.invalid("Dory has an invalid rotary dimension for \(type).")
      }
      ropes[type] = (base, dimensions)
    }
    rope = ropes
    initializerRange = (root["initializer_range"] as? NSNumber)?.floatValue ?? 0.02
    alphaInit = (root["ngpt_alpha_init"] as? NSNumber)?.floatValue ?? 0.05
    gateInit = (root["attention_output_gate_logit_scale_init"] as? NSNumber)?.floatValue
      ?? Float(Double(hiddenSize).squareRoot())
    tieWordEmbeddings = root["tie_word_embeddings"] as? Bool ?? false
    guard initializerRange.isFinite, initializerRange > 0, alphaInit.isFinite, alphaInit > 0,
      gateInit.isFinite, gateInit > 0 else {
      throw Self.invalid("Dory requires positive initializer_range, ngpt_alpha_init and gate scale.")
    }
    guard !tieWordEmbeddings else {
      throw Self.invalid("Dory ships untied embeddings; a tied checkpoint is outside this layout.")
    }
  }

  func loops(forEffort effort: String?) -> Int {
    let key = (effort ?? "").lowercased()
    switch key {
    case "none", "minimal", "low": return 1
    case "medium": return min(2, maximumLoops)
    case "high", "xhigh", "max": return min(4, maximumLoops)
    default: return min(configuredLoops, maximumLoops)
    }
  }

  func effectiveLoops(requested: Int? = NativeDoryLoopSelection.loops) -> Int {
    min(max(1, requested ?? configuredLoops), maximumLoops)
  }

  func executionSchedule(loops requested: Int? = nil) -> LoopedExecutionSchedule {
    let active = effectiveLoops(requested: requested ?? NativeDoryLoopSelection.loops)
    return LoopedExecutionSchedule.dory(configuration: self, loops: active)
  }

  func executionSchedule(forEffort effort: String?) -> LoopedExecutionSchedule {
    executionSchedule(loops: loops(forEffort: effort))
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}

/// Dory's nGPT normalization: `x · rsqrt(Σx² + 1e-6)` with float32 accumulation, cast back to the
/// input dtype (vLLM `justnorm`).
enum NativeDoryNorm {
  static func just(_ x: MLXArray) -> MLXArray {
    let wide = x.asType(.float32)
    return (wide * rsqrt((wide * wide).sum(axis: -1, keepDims: true) + 1e-6)).asType(x.dtype)
  }

  /// nGPT residual interpolation: `justnorm(justnorm(a) + |α·scale|·(justnorm(b) − justnorm(a)))`.
  static func slerp(_ a: MLXArray, _ b: MLXArray, alpha: MLXArray, scale: Float) -> MLXArray {
    let ya = just(a).asType(.float32)
    let yb = just(b).asType(.float32)
    let rate = abs(alpha.asType(.float32) * scale)
    return just(ya + rate * (yb - ya)).asType(a.dtype)
  }
}

/// One physical layer: either GQA with nGPT qk-norm and output gate, or SwiGLU with nGPT suv scales.
final class NativeDoryMixer: Module {
  let config: NativeDoryModelConfiguration
  let type: String
  let scale: Float
  let qkFactor: Float
  let gateFactor: Float
  let rope: RoPE?

  @ModuleInfo(key: "q_proj") var qProj: Linear?
  @ModuleInfo(key: "k_proj") var kProj: Linear?
  @ModuleInfo(key: "v_proj") var vProj: Linear?
  @ModuleInfo(key: "o_proj") var oProj: Linear?
  @ModuleInfo(key: "g_proj") var gProj: Linear?
  @ParameterInfo(key: "sqk") var sqk: MLXArray?
  @ParameterInfo(key: "s_gate") var sGate: MLXArray?

  @ModuleInfo(key: "gate_proj") var gateProj: Linear?
  @ModuleInfo(key: "up_proj") var upProj: Linear?
  @ModuleInfo(key: "down_proj") var downProj: Linear?
  @ParameterInfo(key: "suv_gate") var suvGate: MLXArray?
  @ParameterInfo(key: "suv_up") var suvUp: MLXArray?

  var isAttention: Bool { type != NativeDoryModelConfiguration.mlp }

  init(_ config: NativeDoryModelConfiguration, type: String) {
    self.config = config
    self.type = type
    let qSize = config.attentionHeads * config.headDimension
    let kvSize = config.kvHeads * config.headDimension
    scale = 1 / Float(config.headDimension).squareRoot()
    qkFactor = Float(config.headDimension).squareRoot() / config.initializerRange
    gateFactor = Float(Double(config.gateInit).squareRoot()) / config.initializerRange
    if type == NativeDoryModelConfiguration.mlp {
      rope = nil
      _gateProj.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: false)
      _upProj.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: false)
      _downProj.wrappedValue = Linear(config.intermediateSize, config.hiddenSize, bias: false)
      _suvGate.wrappedValue = MLXArray.zeros([config.intermediateSize])
      _suvUp.wrappedValue = MLXArray.zeros([config.intermediateSize])
    } else {
      let r = config.rope[type]!
      rope = RoPE(dimensions: r.dimensions, traditional: false, base: r.base)
      _qProj.wrappedValue = Linear(config.hiddenSize, qSize, bias: false)
      _kProj.wrappedValue = Linear(config.hiddenSize, kvSize, bias: false)
      _vProj.wrappedValue = Linear(config.hiddenSize, kvSize, bias: false)
      _oProj.wrappedValue = Linear(qSize, config.hiddenSize, bias: false)
      _gProj.wrappedValue = Linear(config.hiddenSize, qSize, bias: false)
      _sqk.wrappedValue = MLXArray.zeros([qSize])
      _sGate.wrappedValue = MLXArray.zeros([qSize])
    }
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?) -> MLXArray {
    guard let qProj, let kProj, let vProj, let oProj, let gProj, let sqk, let sGate, let rope else {
      guard let gateProj, let upProj, let downProj, let suvGate, let suvUp else {
        fatalError("Dory mixer without a sublayer")
      }
      let factor = Float(config.hiddenSize).squareRoot()
      let g = (gateProj(x).asType(.float32) * (suvGate.asType(.float32) * factor)).asType(x.dtype)
      let u = (upProj(x).asType(.float32) * (suvUp.asType(.float32) * factor)).asType(x.dtype)
      let activated = (silu(g.asType(.float32)) * u.asType(.float32)).asType(x.dtype)
      return downProj(NativeDoryNorm.just(activated))
    }
    let (batch, length) = (x.dim(0), x.dim(1))
    let heads = config.attentionHeads, kvHeads = config.kvHeads, headDim = config.headDimension
    var queries = qProj(x).reshaped(batch, length, heads, headDim).transposed(0, 2, 1, 3)
    var keys = kProj(x).reshaped(batch, length, kvHeads, headDim).transposed(0, 2, 1, 3)
    let values = vProj(x).reshaped(batch, length, kvHeads, headDim).transposed(0, 2, 1, 3)
    let gate = gProj(x)
    let offset = cache?.ropeOffset
    queries = applyRotaryPosition(rope, to: queries, offset: offset)
    keys = applyRotaryPosition(rope, to: keys, offset: offset)
    let squared = (sqk.asType(.float32) * qkFactor).reshaped(1, heads, 1, headDim)
    queries = (NativeDoryNorm.just(queries).asType(.float32) * (squared * squared)).asType(queries.dtype)
    keys = NativeDoryNorm.just(keys)
    var output = attentionWithCacheUpdate(queries: queries, keys: keys, values: values,
      cache: cache, scale: scale, mask: mask)
    output = output.transposed(0, 2, 1, 3).reshaped(batch, length, heads * headDim)
    let gateScale = (sGate.asType(.float32) * gateFactor)
    output = (output.asType(.float32)
      * sigmoid(gate.asType(.float32) * (gateScale * gateScale))).asType(output.dtype)
    return oProj(NativeDoryNorm.just(output))
  }
}

final class NativeDoryLayer: Module {
  let alphaScale: Float
  @ModuleInfo(key: "mixer") var mixer: NativeDoryMixer
  @ParameterInfo(key: "attn_alpha") var attnAlpha: MLXArray?
  @ParameterInfo(key: "mlp_alpha") var mlpAlpha: MLXArray?

  init(_ config: NativeDoryModelConfiguration, index: Int) {
    alphaScale = config.alphaInit / config.initializerRange
    let type = config.layerTypes[index]
    _mixer.wrappedValue = NativeDoryMixer(config, type: type)
    if type == NativeDoryModelConfiguration.mlp {
      _mlpAlpha.wrappedValue = MLXArray.zeros([config.hiddenSize])
    } else {
      _attnAlpha.wrappedValue = MLXArray.zeros([config.hiddenSize])
    }
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?) -> MLXArray {
    let output = mixer(x, mask: mask, cache: cache)
    if let alpha = attnAlpha {
      return NativeDoryNorm.slerp(x, output, alpha: alpha, scale: alphaScale)
    }
    if let alpha = mlpAlpha {
      return NativeDoryNorm.slerp(x, output, alpha: alpha, scale: alphaScale)
    }
    fatalError("Dory layer without a residual scale")
  }
}

/// The backbone: input block, the looped recurrent block with the input re-injected, output block.
final class NativeDoryBackbone: Module {
  let config: NativeDoryModelConfiguration
  @ModuleInfo(key: "embeddings") var embeddings: Embedding
  let layers: [NativeDoryLayer]

  struct Slot { let physical: Int; let cache: Int; let sliding: Bool }
  struct RecurrentSlot { let physical: Int; let caches: [Int]; let sliding: Bool }

  let inputSlots: [Slot]
  let recurrentSlots: [RecurrentSlot]
  let outputSlots: [Slot]
  let cacheCount: Int
  private let inputOrdinalByPhysical: [Int?]
  private let recurrentOrdinalByPhysical: [Int?]
  private let outputOrdinalByPhysical: [Int?]
  private let firstFullCache: Int?
  private let firstSlidingCache: Int?

  init(_ config: NativeDoryModelConfiguration) {
    self.config = config
    _embeddings.wrappedValue = Embedding(embeddingCount: config.vocabularySize,
      dimensions: config.hiddenSize)
    layers = (0..<config.layers).map { NativeDoryLayer(config, index: $0) }

    var index = 0
    var input: [Slot] = []
    var inputOrdinals = Array<Int?>(repeating: nil, count: config.layers)
    var recurrentOrdinals = Array<Int?>(repeating: nil, count: config.layers)
    var outputOrdinals = Array<Int?>(repeating: nil, count: config.layers)
    for physical in 0..<config.inputLayers where config.layerTypes[physical] != NativeDoryModelConfiguration.mlp {
      inputOrdinals[physical] = input.count
      input.append(Slot(physical: physical, cache: index,
        sliding: config.layerTypes[physical] == NativeDoryModelConfiguration.sliding))
      index += 1
    }
    let recurrentPhysical = (config.inputLayers..<(config.inputLayers + config.recurrentLayers))
      .filter { config.layerTypes[$0] != NativeDoryModelConfiguration.mlp }
    var recurrent: [RecurrentSlot] = []
    for physical in recurrentPhysical {
      recurrentOrdinals[physical] = recurrent.count
      var caches: [Int] = []
      for _ in 0..<config.maximumLoops {
        caches.append(index)
        index += 1
      }
      recurrent.append(RecurrentSlot(physical: physical, caches: caches,
        sliding: config.layerTypes[physical] == NativeDoryModelConfiguration.sliding))
    }
    var output: [Slot] = []
    for physical in (config.inputLayers + config.recurrentLayers)..<config.layers
      where config.layerTypes[physical] != NativeDoryModelConfiguration.mlp {
      outputOrdinals[physical] = output.count
      output.append(Slot(physical: physical, cache: index,
        sliding: config.layerTypes[physical] == NativeDoryModelConfiguration.sliding))
      index += 1
    }
    inputSlots = input
    recurrentSlots = recurrent
    outputSlots = output
    inputOrdinalByPhysical = inputOrdinals
    recurrentOrdinalByPhysical = recurrentOrdinals
    outputOrdinalByPhysical = outputOrdinals
    cacheCount = index
    firstFullCache = (input + output).first { !$0.sliding }?.cache
      ?? recurrent.first { !$0.sliding }?.caches.first
    firstSlidingCache = (input + output).first { $0.sliding }?.cache
      ?? recurrent.first { $0.sliding }?.caches.first
  }

  /// Resolves the active `LoopedExecutionSchedule` for the current task-local selection (or
  /// checkpoint default when unbound), guaranteeing `A_i + P * A_r + A_o` active cache owners.
  func resolvedSchedule(loops requested: Int? = nil) -> LoopedExecutionSchedule {
    let activeLoops = config.effectiveLoops(requested: requested ?? NativeDoryLoopSelection.loops)
    if requested == nil,
      let bound = NativeDoryLoopSelection.schedule,
      bound.modelFamily == NativeDoryModelConfiguration.modelType,
      bound.maxPasses == config.maximumLoops,
      bound.activePasses == activeLoops,
      bound.activeOwnerCount == inputSlots.count + activeLoops * recurrentSlots.count + outputSlots.count
    {
      return bound
    }
    return LoopedExecutionSchedule.dory(configuration: config, loops: activeLoops)
  }

  /// Active cache slot index for a physical attention layer at `loop` under an `activeLoops`-pass schedule.
  func activeCacheIndex(physical: Int, loop: Int, activeLoops: Int) -> Int? {
    if let ordinal = inputOrdinalByPhysical[physical] {
      return ordinal
    }
    if let ordinal = recurrentOrdinalByPhysical[physical] {
      guard loop >= 0, loop < activeLoops else { return nil }
      return inputSlots.count + ordinal * activeLoops + loop
    }
    if let ordinal = outputOrdinalByPhysical[physical] {
      return inputSlots.count + activeLoops * recurrentSlots.count + ordinal
    }
    return nil
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let schedule = resolvedSchedule()
    let loops = schedule.activePasses
    if let cache, !schedule.validateCacheCount(cache.count) {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "Dory cache count \(cache.count) does not match resolved \(loops)-loop schedule (\(schedule.activeOwnerCount) active owners).")
      return MLXArray.zeros([inputs.dim(0), inputs.dim(1), config.hiddenSize], dtype: embeddings.weight.dtype)
    }
    var hidden = embeddings(inputs)
    let activeFirstFull = schedule.owners.first { $0.kind.isAppendOnly }?.ownerIndex ?? firstFullCache
    let activeFirstSliding = schedule.owners.first { $0.kind.isBoundedWindow }?.ownerIndex ?? firstSlidingCache
    let fullMask = activeFirstFull.flatMap { idx in
      cache.flatMap { idx < $0.count ? createAttentionMask(h: hidden, cache: $0[idx]) : nil }
    } ?? createAttentionMask(h: hidden, cache: nil)
    let slidingMask = activeFirstSliding.flatMap { idx in
      cache.flatMap { idx < $0.count ? createAttentionMask(h: hidden, cache: $0[idx], windowSize: config.slidingWindow) : nil }
    } ?? createAttentionMask(h: hidden, cache: nil, windowSize: config.slidingWindow)
    func mask(_ sliding: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
      sliding ? slidingMask : fullMask
    }
    // Every physical layer runs (MLP sublayers have no cache); attention layers address their
    // active owner index in the resolved `LoopedExecutionSchedule` (`A_i + P * A_r + A_o`).
    func run(_ physical: Int, _ hidden: MLXArray, loop: Int) -> MLXArray {
      let layerType = config.layerTypes[physical]
      if layerType == NativeDoryModelConfiguration.mlp {
        return layers[physical](hidden, mask: .none, cache: nil)
      }
      let sliding = layerType == NativeDoryModelConfiguration.sliding
      let layerCache = cache.flatMap { activeCache in
        activeCacheIndex(physical: physical, loop: loop, activeLoops: loops).map { activeCache[$0] }
      }
      return layers[physical](hidden, mask: mask(sliding), cache: layerCache)
    }
    for physical in 0..<config.inputLayers { hidden = run(physical, hidden, loop: 0) }
    let inputHidden = hidden
    var state = inputHidden
    for loop in 0..<loops {
      hidden = NativeDoryNorm.just(state + inputHidden)
      for physical in config.inputLayers..<(config.inputLayers + config.recurrentLayers) {
        hidden = run(physical, hidden, loop: loop)
      }
      state = NativeDoryNorm.just(hidden)
    }
    hidden = state
    for physical in (config.inputLayers + config.recurrentLayers)..<config.layers {
      hidden = run(physical, hidden, loop: 0)
    }
    return hidden
  }
}

/// The untied head: `x · Wᵀ · (logit_scale / initializer_range)`.
final class NativeDoryHead: Module {
  let config: NativeDoryModelConfiguration
  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "logit_scale") var logitScale: MLXArray

  init(_ config: NativeDoryModelConfiguration) {
    self.config = config
    _weight.wrappedValue = MLXArray.zeros([config.vocabularySize, config.hiddenSize])
    _logitScale.wrappedValue = MLXArray.zeros([config.vocabularySize])
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let logits = x.matmul(weight.swappedAxes(-1, -2))
    return logits * (logitScale.asType(.float32) / config.initializerRange)
  }
}

final class NativeDoryModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let configuration: NativeDoryModelConfiguration
  let vocabularySize: Int
  @ModuleInfo(key: "backbone") var backbone: NativeDoryBackbone
  @ModuleInfo(key: "lm_head") var head: NativeDoryHead

  var kvHeads: [Int] {
    Array(repeating: configuration.kvHeads, count: backbone.resolvedSchedule().activeOwnerCount)
  }
  var loraLayers: [Module] { backbone.layers }

  init(_ configuration: NativeDoryModelConfiguration) {
    self.configuration = configuration
    vocabularySize = configuration.vocabularySize
    _backbone.wrappedValue = NativeDoryBackbone(configuration)
    _head.wrappedValue = NativeDoryHead(configuration)
  }

  func executionSchedule(loops requested: Int? = nil) -> LoopedExecutionSchedule {
    backbone.resolvedSchedule(loops: requested)
  }

  func executionSchedule(forEffort effort: String?) -> LoopedExecutionSchedule {
    backbone.resolvedSchedule(loops: loops(forEffort: effort))
  }

  func validateCache(_ cache: [KVCache], for schedule: LoopedExecutionSchedule? = nil) throws {
    let resolved = schedule ?? backbone.resolvedSchedule()
    try resolved.validateCache(cache)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    head(backbone(inputs, cache: cache))
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try newCache(parameters: parameters, schedule: backbone.resolvedSchedule())
  }

  func newCache(parameters: GenerateParameters?, loops: Int) throws -> [KVCache] {
    try newCache(parameters: parameters, schedule: executionSchedule(loops: loops))
  }

  func newCache(parameters: GenerateParameters?, schedule: LoopedExecutionSchedule) throws -> [KVCache] {
    try schedule.owners.map { owner in
      switch owner.kind {
      case .boundedWindow(let windowSize, _):
        return try makeSlidingWindowKVCache(parameters: parameters, window: windowSize)
      case .appendOnly:
        return try makeAttentionKVCache(parameters: parameters)
      case .recurrentState:
        return try makeAttentionKVCache(parameters: parameters)
      }
    }
  }

  func loops(forEffort effort: String?) -> Int { configuration.loops(forEffort: effort) }
}

enum NativeDoryArchitectureRegistration {
  private static let registration = Task {
    await LLMTypeRegistry.shared.registerModelType(NativeDoryModelConfiguration.modelType) { data in
      NativeDoryModel(try NativeDoryModelConfiguration(data: data))
    }
  }
  static func register() async { await registration.value }
}
