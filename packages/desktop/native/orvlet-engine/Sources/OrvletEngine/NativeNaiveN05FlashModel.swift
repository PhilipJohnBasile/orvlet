// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Architecture follows the Naive-N0.5-Flash reference (NaiveAI revision 0235b3b5)
// ported by Osaurus vmlx-swift (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: public MLX Swift port with strict loading, JANGH2 routed experts and
// exact decode/prefill fast paths.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Routed expert banks that replace `switch_mlp`'s affine SwitchGLU. JANGH2
/// codebook banks implement this; ordinary affine packs use SwitchGLU instead.
protocol NativeNaiveN05RoutedExperts: Module {
  func callRouted(_ input: MLXArray, indices: MLXArray, scores: MLXArray) -> MLXArray
}

final class NativeNaiveN05Indexer: Module {
  let config: NativeNaiveN05Contract
  let wq: Linear
  let wk: Linear
  @ModuleInfo(key: "k_norm") var keyNorm: LayerNorm
  @ModuleInfo(key: "weights_proj") var weightsProjection: Linear

  init(_ c: NativeNaiveN05Contract) {
    config = c
    wq = Linear(c.hiddenDimensions, c.indexerHeads * c.indexerDimensions, bias: false)
    wk = Linear(c.hiddenDimensions, c.indexerDimensions, bias: false)
    _keyNorm.wrappedValue = LayerNorm(
      dimensions: c.indexerDimensions, eps: 1e-5, affine: true, bias: true)
    _weightsProjection.wrappedValue = Linear(c.hiddenDimensions, c.indexerHeads, bias: false)
  }

  func project(_ states: MLXArray, positions: MLXArray, rotaryTables: NativeNaiveN05Math.RotaryTables?)
    -> (MLXArray, MLXArray, MLXArray)
  {
    let c = config
    let batch = states.dim(0), length = states.dim(1)
    var q = NativeNaiveN05Math.rotaryBLHD(
      wq(states).reshaped(batch, length, c.indexerHeads, c.indexerDimensions),
      positions: positions, dimensions: c.fullAttention.rotaryDimensions,
      theta: c.fullAttention.ropeTheta, tables: rotaryTables)
    var k = NativeNaiveN05Math.rotaryBLHD(
      keyNorm(wk(states)).reshaped(batch, length, 1, c.indexerDimensions),
      positions: positions, dimensions: c.fullAttention.rotaryDimensions,
      theta: c.fullAttention.ropeTheta, tables: rotaryTables)
    // Rounding is per row of the last axis, so it can run before the head transpose.
    if c.indexerPrecision == .fp8E4M3 {
      q = NativeNaiveN05Math.roundIndexerFP8Fused(q)
      k = NativeNaiveN05Math.roundIndexerFP8Fused(k)
    }
    q = q.transposed(0, 2, 1, 3)
    k = k.transposed(0, 2, 1, 3)
    let weights = weightsProjection(states) * Float(1 / sqrt(Double(c.indexerHeads)))
    // Cache representation is F32 also for bf16 mode; values are unchanged.
    return (q.asType(.float32), k.asType(.float32), weights.asType(.float32))
  }

  /// Optional row-chunk budget (elements of the [B, heads, rows, keys] F32
  /// intermediate) from `ORVLET_N05_INDEXER_CHUNK_ELEMENTS`. Off by default:
  /// chunked scores differ from the single pass by F32 rounding, which can
  /// flip near-tie top-k selections (specs/naive-n05-flash-architecture.md).
  static let rowChunkBudget = ProcessInfo.processInfo
    .environment["ORVLET_N05_INDEXER_CHUNK_ELEMENTS"].flatMap(Int.init).map { max(1, $0) }

  /// Per-head scores are [B, heads, rows, keys] F32 before the head sum. With
  /// a `budget`, query rows are processed in chunks so that intermediate
  /// stays within `budget` elements.
  func scores(
    query: MLXArray, keys: MLXArray, weights: MLXArray,
    budget: Int = NativeNaiveN05Indexer.rowChunkBudget ?? .max
  ) -> MLXArray {
    let rows = query.dim(2), perRow = query.dim(0) * query.dim(1) * keys.dim(2)
    let chunk = max(1, budget / max(1, perRow))
    func part(_ q: MLXArray, _ w: MLXArray) -> MLXArray {
      let scores = maximum(matmul(q, keys.swappedAxes(-1, -2)), 0)
      return (scores * w.transposed(0, 2, 1).expandedDimensions(axis: -1)).sum(axis: 1)
    }
    guard rows > chunk else { return part(query, weights) }
    let parts = stride(from: 0, to: rows, by: chunk).map { start in
      let end = min(rows, start + chunk)
      return part(query[0..., 0..., start..<end, 0...], weights[0..., start..<end, 0...])
    }
    return concatenated(parts, axis: 1)
  }
}

final class NativeNaiveN05Attention: Module {
  let config: NativeNaiveN05Contract
  let geometry: NativeNaiveN05Contract.Attention
  let sliding: Bool
  @ModuleInfo(key: "q_proj") var query: Linear
  @ModuleInfo(key: "k_proj") var key: Linear
  @ModuleInfo(key: "v_proj") var value: Linear
  @ModuleInfo(key: "o_proj") var output: Linear
  let indexer: NativeNaiveN05Indexer?
  @ParameterInfo(key: "attention_sink_bias") var sink: MLXArray?

  init(_ c: NativeNaiveN05Contract, layer: Int) {
    config = c
    sliding = c.attentionKinds[layer] == .sliding
    geometry = sliding ? c.slidingAttention : c.fullAttention
    let g = geometry
    _query.wrappedValue = Linear(
      c.hiddenDimensions, g.heads * g.keyDimensions, bias: c.attentionBias)
    _key.wrappedValue = Linear(
      c.hiddenDimensions, g.kvHeads * g.keyDimensions, bias: c.attentionBias)
    _value.wrappedValue = Linear(
      c.hiddenDimensions, g.kvHeads * g.valueDimensions, bias: c.attentionBias)
    _output.wrappedValue = Linear(g.heads * g.valueDimensions, c.hiddenDimensions, bias: false)
    _sink.wrappedValue = g.hasSink ? MLXArray.zeros([g.heads]) : nil
    indexer = sliding ? nil : NativeNaiveN05Indexer(c)
  }

  /// `paddingIsFull`: every padding entry is true, so a single query row
  /// admits every cached key (the cache keeps only in-window rows).
  func callAsFunction(
    _ states: MLXArray, positions: MLXArray, padding: MLXArray, cache: NativeNaiveN05Cache?,
    rotaryTables: NativeNaiveN05Math.RotaryTables?, paddingIsFull: Bool = false
  ) throws -> MLXArray {
    let g = geometry, batch = states.dim(0), length = states.dim(1)
    let past = cache?.offset ?? 0
    let keyOffset = cache?.keyOffset ?? 0
    let q = NativeNaiveN05Math.rotaryBLHD(
      query(states).reshaped(batch, length, g.heads, g.keyDimensions),
      positions: positions, dimensions: g.rotaryDimensions, theta: g.ropeTheta,
      tables: rotaryTables
    ).transposed(0, 2, 1, 3)
    var k = NativeNaiveN05Math.rotaryBLHD(
      key(states).reshaped(batch, length, g.kvHeads, g.keyDimensions),
      positions: positions, dimensions: g.rotaryDimensions, theta: g.ropeTheta,
      tables: rotaryTables
    ).transposed(0, 2, 1, 3)
    var v = value(states).reshaped(batch, length, g.kvHeads, g.valueDimensions)
      .transposed(0, 2, 1, 3)
    // The value scale is applied once as rows enter the cache (cache v2), not
    // to the whole history every step; the products are identical.
    if let scale = config.valueScale { v = v * MLXArray(Float(scale), dtype: v.dtype) }
    let projectedIndex = indexer?.project(states, positions: positions, rotaryTables: rotaryTables)
    var indexKeys = projectedIndex?.1
    if let cache {
      let full = try cache.append(keys: k, values: v, indexer: indexKeys)
      k = full.0
      v = full.1
      indexKeys = full.2
    }
    let layout = NativeNaiveN05Math.MaskLayout(
      queryOffset: past, keyOffset: keyOffset, window: sliding ? config.window : nil)
    // Window caches keep window-1 rows, so the newest query sees all of them.
    let everyKey = paddingIsFull && length == 1
      && (layout.window.map { k.dim(2) <= $0 } ?? (keyOffset == 0 && k.dim(2) == past + 1))
    var allowed: MLXArray? =
      everyKey
      ? nil
      : NativeNaiveN05Math.allowedMask(
        padding: padding, queryOffset: past, length: length,
        keyOffset: keyOffset, keyLength: k.dim(2), window: layout.window)
    if let indexer, let projectedIndex, let indexKeys {
      let scores = indexer.scores(
        query: projectedIndex.0, keys: indexKeys, weights: projectedIndex.2)
      allowed =
        allowed.map {
          NativeNaiveN05Math.sparseMask(scores: scores, allowed: $0, topK: config.indexerTopK)
        } ?? NativeNaiveN05Math.sparseMask(scores: scores, topK: config.indexerTopK)
    }
    let result = NativeNaiveN05Math.attention(
      query: q, key: k, value: v, allowed: allowed,
      sink: sink, valueScale: nil, layout: layout)
    return output(result.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
  }
}

final class NativeNaiveN05Router: Module {
  let config: NativeNaiveN05Contract
  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "e_score_correction_bias") var correction: MLXArray

  init(_ c: NativeNaiveN05Contract) {
    config = c
    _weight.wrappedValue = MLXArray.zeros([c.expertCount, c.hiddenDimensions], dtype: .float32)
    _correction.wrappedValue = MLXArray.zeros([c.expertCount], dtype: .float32)
  }

  func callAsFunction(_ x: MLXArray) -> (MLXArray, MLXArray) {
    let logits = matmul(x.asType(.float32), weight.asType(.float32).T)
    let indices: MLXArray
    var scores: MLXArray
    if NativeNaiveN05Math.usesFusedRouter(logits, routes: config.routes) {
      (indices, scores) = NativeNaiveN05Math.routerTopK(
        logits: logits, correction: correction, routes: config.routes)
    } else {
      let probabilities = sigmoid(logits)
      indices = argPartition(
        -(probabilities + correction.asType(.float32)), kth: config.routes - 1, axis: -1
      )[.ellipsis, ..<config.routes]
      scores = takeAlong(probabilities, indices, axis: -1)
    }
    if config.normalizeRoutes {
      scores = scores / (scores.sum(axis: -1, keepDims: true) + 1e-20)
    }
    var routed = (indices, scores * Float(config.routingScale))
    if let cutoff = NativeExpertTopP.current {
      routed = NativeExpertTopP.apply(indices: routed.0, scores: routed.1, cutoff: cutoff)
    }
    return routed
  }
}

/// Row 2362: opt-in adaptive routed-expert count. After the router picks its fixed number of experts
/// per token, the experts beyond the smallest prefix (by weight) that holds `p` of the token's total
/// routing weight, and beyond `minimumRoutes`, are dropped: their index is replaced by the token's
/// strongest expert (already selected, so no extra bank is fetched) and their weight becomes zero. The
/// kept weights are rescaled to the original sum. Off unless `ORVLET_ENGINE_EXPERT_TOPP` is a number in
/// (0, 1). Shapes do not change, so streaming, caching and the fused expert kernels are untouched.
enum NativeExpertTopP {
  struct Cutoff: Equatable {
    let p: Float
    let minimumRoutes: Int
  }

  static let environmentName = "ORVLET_ENGINE_EXPERT_TOPP"
  static let minimumEnvironmentName = "ORVLET_ENGINE_EXPERT_TOPP_MIN"

  static let current: Cutoff? = parse(ProcessInfo.processInfo.environment)

  static func parse(_ environment: [String: String]) -> Cutoff? {
    guard let text = environment[environmentName], let p = Float(text), p > 0, p < 1 else { return nil }
    let minimum = environment[minimumEnvironmentName].flatMap(Int.init).map { max(1, $0) } ?? 2
    return Cutoff(p: p, minimumRoutes: minimum)
  }

  /// `indices` and `scores` are [..., routes].
  static func apply(indices: MLXArray, scores: MLXArray, cutoff: Cutoff) -> (MLXArray, MLXArray) {
    let order = argSort(-scores, axis: -1)
    let sorted = takeAlong(scores, order, axis: -1)
    let total = sorted.sum(axis: -1, keepDims: true) + 1e-20
    // An expert is kept while the weight of the stronger ones before it is still below p.
    let before = (cumsum(sorted, axis: -1) - sorted) / total
    let rank = MLXArray(0..<Int32(scores.dim(-1))).reshaped([1, scores.dim(-1)])
    let keepSorted = (before .< cutoff.p) .|| (rank .< Int32(cutoff.minimumRoutes))
    let keep = takeAlong(keepSorted, argSort(order, axis: -1), axis: -1)
    let strongest = takeAlong(indices, order[.ellipsis, 0..<1], axis: -1)
    let newIndices = MLX.where(keep, indices, strongest)
    let kept = MLX.where(keep, scores, MLXArray(Float(0)))
    let rescale = scores.sum(axis: -1, keepDims: true) / (kept.sum(axis: -1, keepDims: true) + 1e-20)
    return (newIndices, kept * rescale)
  }
}

final class NativeNaiveN05DenseMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(_ c: NativeNaiveN05Contract) {
    _gate.wrappedValue = Linear(c.hiddenDimensions, c.denseDimensions, bias: false)
    _up.wrappedValue = Linear(c.hiddenDimensions, c.denseDimensions, bias: false)
    _down.wrappedValue = Linear(c.denseDimensions, c.hiddenDimensions, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { down(silu(gate(x)) * up(x)) }
}

final class NativeNaiveN05MoE: Module, UnaryLayer {
  let gate: NativeNaiveN05Router
  // Separate projections keep original gate/up/down names and affine loading.
  @ModuleInfo(key: "switch_mlp") var experts: Module

  init(_ c: NativeNaiveN05Contract, experts: (Module & NativeNaiveN05RoutedExperts)? = nil) {
    gate = NativeNaiveN05Router(c)
    if let experts {
      _experts.wrappedValue = experts
    } else {
      _experts.wrappedValue = SwitchGLU(
        inputDims: c.hiddenDimensions,
        hiddenDims: c.expertDimensions, numExperts: c.expertCount)
    }
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (indices, scores) = gate(x)
    // Custom format construction supplies its complete weighted operation.
    // The ordinary affine branch retains Naive-specific contribution rounding.
    guard let affine = experts as? SwitchGLU else {
      return (experts as! any NativeNaiveN05RoutedExperts).callRouted(
        x, indices: indices, scores: scores)
    }
    let selected = affine(x, indices)
    let weighted = (selected.asType(.float32) * scores.expandedDimensions(axis: -1))
      .asType(x.dtype)
    return weighted.sum(axis: -2).asType(x.dtype)
  }
}

final class NativeNaiveN05DecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var attention: NativeNaiveN05Attention
  @ModuleInfo(key: "input_layernorm") var inputNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postNorm: RMSNorm
  let mlp: UnaryLayer

  init(
    _ c: NativeNaiveN05Contract, layer: Int,
    routed: (Module & NativeNaiveN05RoutedExperts)?
  ) {
    _attention.wrappedValue = NativeNaiveN05Attention(c, layer: layer)
    _inputNorm.wrappedValue = RMSNorm(dimensions: c.hiddenDimensions, eps: Float(c.normEpsilon))
    _postNorm.wrappedValue = RMSNorm(dimensions: c.hiddenDimensions, eps: Float(c.normEpsilon))
    mlp =
      c.routedLayers[layer]
      ? NativeNaiveN05MoE(c, experts: routed) : NativeNaiveN05DenseMLP(c)
  }

  func callAsFunction(
    _ x: MLXArray, positions: MLXArray, padding: MLXArray, cache: NativeNaiveN05Cache?,
    rotaryTables: NativeNaiveN05Math.RotaryTables?, paddingIsFull: Bool = false
  ) throws -> MLXArray {
    let h =
      try x
      + attention(
        inputNorm(x), positions: positions, padding: padding, cache: cache,
        rotaryTables: rotaryTables, paddingIsFull: paddingIsFull)
    return h + mlp(postNorm(h))
  }

  /// The same layer with its input already normalized: returns the residual
  /// after attention and the MLP output, whose sum is this layer's output. The
  /// attention residual add is fused with `postNorm` (exact, see `addRMSNorm`).
  func residualStep(
    _ x: MLXArray, normed: MLXArray, positions: MLXArray, padding: MLXArray,
    cache: NativeNaiveN05Cache?, rotaryTables: NativeNaiveN05Math.RotaryTables?,
    paddingIsFull: Bool
  ) throws -> (residual: MLXArray, mlp: MLXArray) {
    let attended = try attention(
      normed, positions: positions, padding: padding, cache: cache,
      rotaryTables: rotaryTables, paddingIsFull: paddingIsFull)
    let (h, hNormed) = NativeNaiveN05Math.addRMSNorm(
      x, attended, weight: postNorm.weight, eps: postNorm.eps)
    return (h, mlp(hNormed))
  }
}

final class NativeNaiveN05Backbone: Module {
  @ModuleInfo(key: "embed_tokens") var embedding: Embedding
  let layers: [NativeNaiveN05DecoderLayer]
  let norm: RMSNorm

  init(_ c: NativeNaiveN05Contract, routedFactory: NativeNaiveN05FlashModel.RoutedFactory?) throws
  {
    _embedding.wrappedValue = Embedding(
      embeddingCount: c.vocabularySize, dimensions: c.hiddenDimensions)
    layers = try (0..<c.layerCount).map { layer in
      let routed = c.routedLayers[layer] ? try routedFactory?(layer, c) : nil
      return NativeNaiveN05DecoderLayer(c, layer: layer, routed: routed)
    }
    norm = RMSNorm(dimensions: c.hiddenDimensions, eps: Float(c.normEpsilon))
  }
}

/// `naive_n05_flash` language model: hybrid sparse (DSA indexer) and
/// sliding-window attention with attention sinks over a sigmoid-routed MoE.
final class NativeNaiveN05FlashModel: Module, LLMModel {
  typealias RoutedFactory = (Int, NativeNaiveN05Contract) throws -> (
    Module & NativeNaiveN05RoutedExperts
  )
  let contract: NativeNaiveN05Contract
  let model: NativeNaiveN05Backbone
  static let clearAfterPrefill = ProcessInfo.processInfo.environment["ORVLET_TMP_CLEAR_AFTER_PREFILL"] == "1"
  private var prefillPending = false
  @ModuleInfo(key: "lm_head") var head: Linear

  init(_ c: NativeNaiveN05Contract, routedFactory: RoutedFactory? = nil) throws {
    contract = c
    model = try NativeNaiveN05Backbone(c, routedFactory: routedFactory)
    _head.wrappedValue = Linear(c.hiddenDimensions, c.vocabularySize, bias: false)
    super.init()
    self.train(false)
  }

  var loraLayers: [Module] {
    model.layers.flatMap { [$0.attention as Module, $0.mlp as Module] }
  }

  /// Qwen3-Coder-style XML calls declared as `tool_parser: xml_function`
  /// on the model card; Hermes-style JSON parsers are explicitly not it.
  var toolCallFormat: ToolCallFormat? { .xmlFunction }

  /// Think-XML reasoning (`reasoning_parser: think_xml`): the template toggles
  /// thinking with `enable_thinking`, the model opens the span itself, and the
  /// card's low/high/max efforts are `reasoning_effort` template kwargs — not
  /// budget enforcement, which is therefore not declared.
  var reasoningConfig: ReasoningConfig? {
    // Delimiter literals stay split so this source never contains a complete
    // assistant tool-call span that a tool-parsing agent would execute.
    ReasoningConfig(
      startDelimiter: "<" + "think" + ">", endDelimiter: "</" + "think" + ">",
      promptStrategy: .templateFlag(key: "enable_thinking", defaultOn: true))
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    contract.attentionKinds.map { kind in
      NativeNaiveN05Cache(
        window: kind == .sliding ? contract.window : nil,
        requiresIndexer: kind == .sparse)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let naive = cache?.map { $0 as! NativeNaiveN05Cache }
    let past = naive?.first?.offset ?? 0
    guard inputs.ndim == 2,
      naive == nil
        || (naive!.count == contract.layerCount && naive!.allSatisfy { $0.offset == past })
    else { preconditionFailure("Naive-N0.5 cache geometry mismatch") }
    let padding = MLXArray.ones([inputs.dim(0), past + inputs.dim(1)], dtype: .bool)
    if NativeNaiveN05Math.referenceDecode {
      return try! callAsFunction(inputs, padding: padding, positions: nil, cache: naive)
    }
    // All-true padding: positions are the absolute offsets (cumsum - 1).
    let positions = broadcast(
      MLXArray(Int32(past)..<Int32(past + inputs.dim(1))).expandedDimensions(axis: 0),
      to: inputs.shape)
    return try! callAsFunction(
      inputs, padding: padding, positions: positions, cache: naive, paddingIsFull: true)
  }

  func callAsFunction(
    _ tokens: MLXArray, padding: MLXArray, positions suppliedPositions: MLXArray?,
    cache: [NativeNaiveN05Cache]?, paddingIsFull: Bool = false
  ) throws -> MLXArray {
    let past = cache?.first?.offset ?? 0
    guard tokens.ndim == 2, cache == nil || (cache!.count == contract.layerCount
      && cache!.allSatisfy { $0.offset == past })
    else { throw NativeJANGHMetadata.invalid("Naive-N0.5 cache geometry mismatch") }
    guard padding.shape == [tokens.dim(0), past + tokens.dim(1)]
    else { throw NativeJANGHMetadata.invalid("Naive-N0.5 padding geometry mismatch") }
    let positions =
      suppliedPositions
      ?? maximum(cumsum(padding.asType(.int32), axis: -1) - 1, 0)[0..., past...]
    guard positions.shape == tokens.shape
    else { throw NativeJANGHMetadata.invalid("Naive-N0.5 position geometry mismatch") }
    // TEMPORARY A/B: ORVLET_TMP_CLEAR_AFTER_PREFILL=1 returns cached buffers once, at the first
    // single-token step after a multi-token forward (the prefill graph has been evaluated by then).
    if Self.clearAfterPrefill {
      if tokens.dim(1) > 1 { prefillPending = true } else if prefillPending {
        prefillPending = false
        Memory.clearCache()
      }
    }
    let profiling = NativeNaiveN05DecodeProfile.enabled && tokens.dim(1) == 1
    if profiling { eval(tokens, padding, positions); NativeNaiveN05DecodeProfile.mark(.start) }
    let rotaryTables = NativeNaiveN05Math.RotaryTables(positions: positions)
    // Each layer's output (residual + MLP) is added together with the next
    // layer's input norm (and the final norm) in one fused, exact launch.
    var h = model.embedding(tokens)
    var pendingMLP: MLXArray?
    for (i, layer) in model.layers.enumerated() {
      let normed: MLXArray
      if let mlpOutput = pendingMLP {
        (h, normed) = NativeNaiveN05Math.addRMSNorm(
          h, mlpOutput, weight: layer.inputNorm.weight, eps: layer.inputNorm.eps)
      } else {
        normed = layer.inputNorm(h)
      }
      (h, pendingMLP) = try layer.residualStep(
        h, normed: normed, positions: positions, padding: padding, cache: cache?[i],
        rotaryTables: rotaryTables, paddingIsFull: paddingIsFull)
      if profiling && NativeNaiveN05DecodeProfile.perLayer {
        let t0 = DispatchTime.now().uptimeNanoseconds
        eval([h, pendingMLP!] + (cache?[i].state ?? []))
        NativeNaiveN05DecodeProfile.layer(
          contract.attentionKinds[i] == .sliding ? 0 : 1,
          Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6)
      }
    }
    let final =
      pendingMLP.map {
        NativeNaiveN05Math.addRMSNorm(h, $0, weight: model.norm.weight, eps: model.norm.eps).normed
      } ?? model.norm(h)
    let logits = head(final)
    if profiling {
      NativeNaiveN05DecodeProfile.mark(.built)
      eval([logits] + (cache ?? []).flatMap { $0.state })
      NativeNaiveN05DecodeProfile.mark(.evaluated, past: past)
    }
    NativeNaiveN05TokenTrace.shared?.record(logits: logits, past: past, length: tokens.dim(1))
    return logits
  }
}

/// Qualification trace (`ORVLET_N05_TOKEN_TRACE=<file>`): for every forward, the
/// last row's top-2 token ids and logits as one JSON line (`past`, `length`,
/// `top1`, `logit1`, `top2`, `logit2`, `margin`), so greedy runs of two builds or
/// prefill variants can be compared token by token. It synchronizes the GPU per
/// forward; diagnostic only, nothing in the app sets it.
final class NativeNaiveN05TokenTrace: @unchecked Sendable {
  static let shared: NativeNaiveN05TokenTrace? = {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_N05_TOKEN_TRACE"], !path.isEmpty,
      FileManager.default.createFile(atPath: path, contents: nil),
      let handle = FileHandle(forWritingAtPath: path)
    else { return nil }
    return NativeNaiveN05TokenTrace(handle: handle)
  }()

  private let handle: FileHandle
  private let lock = NSLock()
  private init(handle: FileHandle) { self.handle = handle }

  func record(logits: MLXArray, past: Int, length: Int) {
    let row = logits[0, logits.dim(1) - 1].asType(.float32)
    let order = argSort(-row)[..<2]
    let values = take(row, order)
    eval(order, values)
    let ids = order.asArray(Int32.self), top = values.asArray(Float.self)
    let line = String(
      format: "{\"past\":%d,\"length\":%d,\"top1\":%d,\"logit1\":%.6f,\"top2\":%d,\"logit2\":%.6f,\"margin\":%.6f}\n",
      past, length, ids[0], top[0], ids[1], top[1], top[0] - top[1])
    lock.withLock { handle.write(Data(line.utf8)) }
  }
}

extension MLXArray {
  /// Safetensors dtype spelling for admission messages.
  var dtypeName: String {
    switch dtype {
    case .uint32: return "U32"
    case .float16: return "F16"
    case .bfloat16: return "BF16"
    case .float32: return "F32"
    default: return "\(dtype)"
    }
  }
}

/// TEMPORARY decode profile (ORVLET_N05_DECODE_PROFILE=1): graph build vs synchronous eval.
enum NativeNaiveN05DecodeProfile {
  enum Mark { case start, built, evaluated }
  static let enabled = ProcessInfo.processInfo.environment["ORVLET_N05_DECODE_PROFILE"] != nil
  static let perLayer = ProcessInfo.processInfo.environment["ORVLET_N05_DECODE_PROFILE"] == "2"
  nonisolated(unsafe) static var layers = [0.0, 0.0]
  static func layer(_ kind: Int, _ ms: Double) { layers[kind] += ms }
  nonisolated(unsafe) static var started: UInt64 = 0
  nonisolated(unsafe) static var built: UInt64 = 0
  nonisolated(unsafe) static var sums = (build: 0.0, eval: 0.0, count: 0)
  static func mark(_ m: Mark, past: Int = 0) {
    let now = DispatchTime.now().uptimeNanoseconds
    switch m {
    case .start: started = now
    case .built: built = now
    case .evaluated:
      sums.build += Double(built - started) / 1e6
      sums.eval += Double(now - built) / 1e6
      sums.count += 1
      if sums.count == 16 {
        FileHandle.standardError.write(Data(String(
          format: "N05DECODE past=%d build=%.2fms eval=%.2fms sliding=%.2fms sparse=%.2fms\n", past,
          sums.build / 16, sums.eval / 16, layers[0] / 16, layers[1] / 16).utf8))
        sums = (0, 0, 0)
        layers = [0, 0]
      }
    }
  }
}
