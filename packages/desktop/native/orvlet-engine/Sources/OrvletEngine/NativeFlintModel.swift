// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Swift implementation of the Recursive Flint architecture (model_type "flint",
// specs/orvlet-engine-flint-architecture-row-2036.md), adapted from rec's MLX model
// (github.com/recursive-oss/rec, engine/src/rec_mlx/model.py, revision 497c9035923e6886fbaa6f9bc557b30eb3857a42,
// licensed under the Apache License, Version 2.0, whose text is in third-party/upstream).
// Modified by Orvlet: changes are listed in third-party/copied-components.json and specs/orvlet-engine-flint-architecture-row-2036.md.
// Modified by Orvlet contributors, 2026: rewritten from Python/mlx-lm for MLX Swift public primitives; the
// configuration is validated before allocation, the 8-bit embedding is built pre-quantized, the cache split uses
// the pinned library's hybrid cache, and rec's Metal kernels, scheduler and CLI are not included.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN


/// Prefill choices the tests flip to compare against the dense forms (rows 2176 and 2179). Product code keeps the defaults.
final class NativeFlintRuntimeOptions: @unchecked Sendable {
  /// Sliding-layer prefill attends each block of queries only to the keys inside the window (specs/orvlet-engine-flint-prefill-row-2176.md).
  var bandedWindowPrefill = true
  /// Query rows per block of the banded form.
  var bandBlock = 512
  /// The banded form is used for chunks longer than this. At the Engine's largest prefill chunk (2,048) the fused kernel with a
  /// mask array is as fast (measured 10.1 s dense against 10.7 s banded for 32K tokens), so shorter chunks keep the dense form.
  var bandedMinimumQueries = 2048
  /// Row 2176: a cold prompt longer than two of these prefills in chunks of this size, so the banded sliding-window
  /// attention (which only pays above 2,048 queries) is reached on the Engine's own path. 0 keeps the 2,048 grid.
  var longPrefillChunk = 8192
  /// Full-attention prefill builds an explicit mask array instead of the kernel's causal mode (row 2179).
  var explicitFullMask = false
  /// Prefill attention asks MLX for its fused Metal 4 matrix-unit kernel explicitly instead of leaving the route to the
  /// heuristic (specs/orvlet-engine-matrix-unit-prefill-row-2127.md). Asked only where the fused full-attention kernel
  /// accepts the call (more than eight queries, supported head dimension), so an unsupported shape keeps the heuristic
  /// instead of raising; MLX raises rather than falls back when `forceFused` names an unavailable kernel.
  /// Row 2843: this chip's `ChipTuning` row says whether the force applies (M3 and newer); older chips keep the heuristic.
  var matrixUnitPrefill = ChipTuning.current.matrixUnitPrefill
  /// The head dimensions the fused full-attention kernel accepts for queries longer than eight
  /// (mirrors `has_fused_kernel` in the pinned MLX).
  static let matrixUnitPrefillHeadDimensions = [64, 72, 80, 96, 128, 192, 256]
  /// Opt-in residual-stream steering and projection probe (row 2164); nil leaves every layer's
  /// arithmetic untouched.
  var steering: NativeFlintSteering?
  /// Opt-in W4A8 prefill flag (row 2152, default off).
  var w4a8Prefill = false
}

struct NativeFlintConfiguration {
  let hiddenSize: Int, intermediateSize: Int, expertSize: Int, sharedExpertSize: Int
  let hiddenLayers: Int, attentionHeads: Int, kvHeads: Int, headDimension: Int
  let numExperts: Int, topK: Int, vocabularySize: Int, slidingWindow: Int
  let epsilon: Float, ropeTheta: Float
  let layerTypes: [String], noRopeLayers: Set<Int>, denseLayers: Set<Int>
  let quantGroupSize: Int, quantBits: Int, embeddingBits: Int, routedExpertBits: Int
  let maxPositionEmbeddings: Int
  /// Quantization of the full-attention layers' key/value cache (`kv_key_bits`, `kv_value_bits`, `kv_group_size`).
  let kvKeyBits: Int, kvValueBits: Int, kvGroupSize: Int

  init(data: Data) throws {
    guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      value["model_type"] as? String == "flint" else { throw Self.invalid("Expected flint configuration.") }
    func integer(_ name: String, default fallback: Int? = nil, maximum: Int = 1_048_576) throws -> Int {
      guard let number = value[name] as? Int ?? fallback, number > 0, number <= maximum else {
        throw Self.invalid("Flint requires a positive \(name) no larger than \(maximum).")
      }
      return number
    }
    hiddenSize = try integer("hidden_size", maximum: 65_536)
    intermediateSize = try integer("intermediate_size")
    expertSize = try integer("moe_intermediate_size")
    sharedExpertSize = try integer("shared_expert_intermediate_size")
    hiddenLayers = try integer("num_hidden_layers", maximum: 1024)
    attentionHeads = try integer("num_attention_heads", maximum: 1024)
    kvHeads = try integer("num_key_value_heads", maximum: 1024)
    headDimension = try integer("head_dim", maximum: 4096)
    numExperts = try integer("num_experts", maximum: 4096)
    topK = try integer("num_experts_per_tok", maximum: numExperts)
    vocabularySize = try integer("vocab_size", maximum: 4_194_304)
    slidingWindow = try integer("sliding_window", maximum: 1_048_576)
    maxPositionEmbeddings = try integer("max_position_embeddings", default: 262_144, maximum: 16_777_216)
    guard attentionHeads % kvHeads == 0, headDimension % 2 == 0 else {
      throw Self.invalid("Flint attention dimensions must divide evenly with an even rotary head dimension.")
    }
    epsilon = (value["rms_norm_eps"] as? NSNumber)?.floatValue ?? 1e-6
    let rotary = value["rope_parameters"] as? [String: Any]
    ropeTheta = (rotary?["rope_theta"] as? NSNumber)?.floatValue ?? (value["rope_theta"] as? NSNumber)?.floatValue ?? 10_000
    guard (rotary?["rope_type"] as? String ?? "default") == "default" else {
      throw Self.invalid("Flint does not implement this rotary scaling variant.")
    }
    guard epsilon.isFinite, epsilon > 0, ropeTheta.isFinite, ropeTheta > 0 else {
      throw Self.invalid("Flint normalization and rotary parameters must be finite and positive.")
    }
    let types = value["layer_types"] as? [String] ?? []
    guard types.count == hiddenLayers, types.allSatisfy({ ["full_attention", "sliding_attention"].contains($0) }) else {
      throw Self.invalid("Flint layer_types must name full or sliding attention for each of its layers.")
    }
    layerTypes = types
    let noRope = value["no_rope_layer_indices"] as? [Int] ?? []
    let dense = value["mlp_only_layers"] as? [Int] ?? []
    for index in noRope + dense where !(0..<hiddenLayers).contains(index) {
      throw Self.invalid("Flint layer indexes must name existing layers.")
    }
    noRopeLayers = Set(noRope)
    denseLayers = Set(dense)
    guard (value["hidden_act"] as? String ?? "silu") == "silu",
      value["attention_sink"] as? Bool ?? true,
      (value["scoring_func"] as? String ?? "sigmoid") == "sigmoid",
      value["norm_topk_prob"] as? Bool ?? true,
      value["tie_word_embeddings"] as? Bool != true,
      value["attention_bias"] as? Bool != true,
      (value["decoder_sparse_step"] as? Int ?? 1) == 1 else {
      throw Self.invalid("Flint requires SiLU, attention sinks, sigmoid routing with normalized top-k and untied embeddings.")
    }
    let export = value["mlx_export"] as? [String: Any] ?? [:]
    let quantization = value["quantization"] as? [String: Any] ?? [:]
    quantGroupSize = quantization["group_size"] as? Int ?? 64
    quantBits = quantization["bits"] as? Int ?? 4
    embeddingBits = export["embedding_bits"] as? Int ?? 8
    routedExpertBits = export["routed_expert_bits"] as? Int ?? quantBits
    kvKeyBits = value["kv_key_bits"] as? Int ?? 8
    kvValueBits = value["kv_value_bits"] as? Int ?? 8
    kvGroupSize = value["kv_group_size"] as? Int ?? 64
    guard NativeFlintMixedKVCache.supportedBits.contains(kvKeyBits), NativeFlintMixedKVCache.supportedBits.contains(kvValueBits),
      NativeFlintMixedKVCache.supportedGroups.contains(kvGroupSize), headDimension % kvGroupSize == 0 else {
      throw Self.invalid("Flint KV cache quantization needs 4- or 8-bit keys and values and a group of 32, 64 or 128 dividing the head.")
    }
    guard [2, 3, 4].contains(routedExpertBits), routedExpertBits <= quantBits, [4, 8].contains(embeddingBits), quantBits == 4 else {
      throw Self.invalid("Flint supports 4-bit projections, 2-, 3- or 4-bit routed experts and 4- or 8-bit embeddings.")
    }
  }

  private static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_model", message: message) }
}

private final class NativeFlintAttention: Module {
  let config: NativeFlintConfiguration
  let options: NativeFlintRuntimeOptions
  let sliding: Bool
  let rope: RoPE?
  let scale: Float
  @ModuleInfo(key: "q_proj") var query: Linear
  @ModuleInfo(key: "k_proj") var key: Linear
  @ModuleInfo(key: "v_proj") var value: Linear
  @ModuleInfo(key: "o_proj") var output: Linear
  @ModuleInfo(key: "q_norm") var queryNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var keyNorm: RMSNorm
  @ParameterInfo(key: "softmax_offset") var sinks: MLXArray

  init(_ config: NativeFlintConfiguration, layer: Int, options: NativeFlintRuntimeOptions) {
    self.config = config
    self.options = options
    sliding = config.layerTypes[layer] == "sliding_attention"
    scale = pow(Float(config.headDimension), -0.5)
    _query.wrappedValue = Linear(config.hiddenSize, config.attentionHeads * config.headDimension, bias: false)
    _key.wrappedValue = Linear(config.hiddenSize, config.kvHeads * config.headDimension, bias: false)
    _value.wrappedValue = Linear(config.hiddenSize, config.kvHeads * config.headDimension, bias: false)
    _output.wrappedValue = Linear(config.attentionHeads * config.headDimension, config.hiddenSize, bias: false)
    _queryNorm.wrappedValue = RMSNorm(dimensions: config.headDimension, eps: config.epsilon)
    _keyNorm.wrappedValue = RMSNorm(dimensions: config.headDimension, eps: config.epsilon)
    _sinks.wrappedValue = MLXArray.zeros([config.attentionHeads])
    rope = config.noRopeLayers.contains(layer) ? nil
      : RoPE(dimensions: config.headDimension, traditional: false, base: config.ropeTheta)
  }

  func callAsFunction(_ input: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let batch = input.dim(0), length = input.dim(1)
    var queries = queryNorm(query(input).reshaped(batch, length, config.attentionHeads, -1)).transposed(0, 2, 1, 3)
    var keys = keyNorm(key(input).reshaped(batch, length, config.kvHeads, -1)).transposed(0, 2, 1, 3)
    var values = value(input).reshaped(batch, length, config.kvHeads, -1).transposed(0, 2, 1, 3)
    if let view = cache as? NativeFlintTreeCacheView {
      // A draft-tree verify round (row 2125): each row at its own position, the tree mask, the cache read not written.
      // The rows arrive either as one block (`[1, rows]`) or one per batch entry (`[rows, 1]`); attention always sees
      // them as one block of queries.
      if batch > 1 {
        queries = queries.transposed(2, 1, 0, 3)
        keys = keys.transposed(2, 1, 0, 3)
        values = values.transposed(2, 1, 0, 3)
      }
      if let rope {
        queries = view.rotate(rope, queries)
        keys = view.rotate(rope, keys)
      }
      let attended = view.attend(queries: queries, keys: keys, values: values, scale: scale, sinks: sinks)
      return output(attended.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
    }
    if let rope {
      queries = applyRotaryPosition(rope, to: queries, offset: cache?.ropeOffset)
      keys = applyRotaryPosition(rope, to: keys, offset: cache?.ropeOffset)
    }
    let attended: MLXArray
    if NativeFlintModel.rowExactVerify, batch == 1, length > 1, let cache {
      if let mixed = cache as? NativeFlintMixedKVCache {
        attended = attendMixedRowExact(queries: queries, keys: keys, values: values, cache: mixed)
      } else {
        let qParts = MLX.split(queries, parts: length, axis: 2)
        let kParts = MLX.split(keys, parts: length, axis: 2)
        let vParts = MLX.split(values, parts: length, axis: 2)
        let typedSinks = sinks.asType(queries.dtype)
        var rowOutputs: [MLXArray] = []
        rowOutputs.reserveCapacity(length)
        for row in 0..<length {
          let (rowKeys, rowValues) = cache.update(keys: kParts[row], values: vParts[row])
          rowOutputs.append(MLXFast.scaledDotProductAttention(
            queries: qParts[row], keys: rowKeys, values: rowValues,
            scale: scale, mask: .none, sinks: typedSinks, forceFused: false))
        }
        attended = concatenated(rowOutputs, axis: 2)
      }
    } else if let mixed = cache as? NativeFlintMixedKVCache {
      attended = attendMixed(queries: queries, keys: keys, values: values, mask: mask, cache: mixed)
    } else {
      if let cache { (keys, values) = cache.update(keys: keys, values: values) }
      if sliding, options.bandedWindowPrefill, length > max(options.bandBlock, options.bandedMinimumQueries) {
        attended = bandedWindowAttention(queries: queries, keys: keys, values: values)
      } else {
        attended = MLXFast.scaledDotProductAttention(queries: queries, keys: keys, values: values,
          scale: scale, mask: mask, sinks: sinks.asType(queries.dtype),
          forceFused: shouldForceFusedPrefill(queryLength: length))
      }
    }
    return output(attended.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
  }
}

private extension NativeFlintAttention {
  func shouldForceFusedPrefill(queryLength: Int) -> Bool {
    options.matrixUnitPrefill
      && Device.defaultDevice().deviceType == .gpu
      && queryLength > 8
      && NativeFlintRuntimeOptions.matrixUnitPrefillHeadDimensions.contains(config.headDimension)
  }

  /// Prefill attention for a sliding layer without computing key tiles outside the window: each block of `bandBlock` queries
  /// attends only the keys from `window - 1` before its first query to its last, with a small band mask over that range.
  /// `keys` hold every cached key followed by this chunk's, in order; query `j` of the chunk sits at `keys.dim(2) - length + j`.
  func bandedWindowAttention(queries: MLXArray, keys: MLXArray, values: MLXArray) -> MLXArray {
    let length = queries.dim(2), previous = keys.dim(2) - length, window = config.slidingWindow
    var blocks: [MLXArray] = []
    for first in stride(from: 0, to: length, by: options.bandBlock) {
      let last = min(length, first + options.bandBlock)
      let start = max(0, previous + first - (window - 1)), end = previous + last
      let rows = MLXArray(Int32(previous + first) ..< Int32(previous + last)).expandedDimensions(axis: 1)
      let columns = MLXArray(Int32(start) ..< Int32(end)).expandedDimensions(axis: 0)
      let band = (columns .<= rows) .&& (columns .> rows - Int32(window))
      blocks.append(MLXFast.scaledDotProductAttention(
        queries: queries[0..., 0..., first ..< last, 0...], keys: keys[0..., 0..., start ..< end, 0...],
        values: values[0..., 0..., start ..< end, 0...], scale: scale, mask: .array(band), sinks: sinks.asType(queries.dtype),
        forceFused: shouldForceFusedPrefill(queryLength: last - first)))
    }
    return concatenated(blocks, axis: 2)
  }

  /// Attention over the quantized history. A single token reads the quantized words directly through quantized
  /// matrix products with the sink as an extra softmax column; a prefill chunk dequantizes the history once and uses
  /// the fused, memory-bounded kernel (rec does the same: the unfused path would materialize
  /// [heads, chunk, context] float32 scores).
  func attendMixedSingleRow(queries: MLXArray, quantizedKeys: NativeFlintMixedKVCache.Quantized,
    quantizedValues: NativeFlintMixedKVCache.Quantized, cache: NativeFlintMixedKVCache) -> MLXArray {
    let batch = queries.dim(0), heads = config.attentionHeads, groups = config.kvHeads, repeats = heads / groups
    let q = (queries * scale).reshaped(batch, groups, repeats, 1, config.headDimension)
    func expanded(_ array: MLXArray) -> MLXArray { array.expandedDimensions(axis: -3) }
    var scores = quantizedMatmul(q, expanded(quantizedKeys.words), scales: expanded(quantizedKeys.scales),
      biases: expanded(quantizedKeys.biases), transpose: true, groupSize: cache.groupSize, bits: cache.keyBits)
      .asType(.float32)
    let count = scores.dim(-1)
    let sink = broadcast(sinks.asType(.float32).reshaped(1, groups, repeats, 1, 1), to: [batch, groups, repeats, 1, 1])
    scores = concatenated([scores, sink], axis: -1)
    let probabilities = softmax(scores, axis: -1, precise: true)[.ellipsis, ..<count].asType(queries.dtype)
    let output = quantizedMatmul(probabilities, expanded(quantizedValues.words), scales: expanded(quantizedValues.scales),
      biases: expanded(quantizedValues.biases), transpose: false, groupSize: cache.groupSize, bits: cache.valueBits)
    return output.reshaped(batch, heads, 1, config.headDimension)
  }

  /// Row-exact multi-row quantized full-attention verify (row 2205): appends all `R` quantized K/V
  /// rows once, then runs the exact single-row quantized attention formula for each row over its
  /// causal prefix `0 ..< (before + r + 1)`, matching sequential 1-token decode bit-for-bit.
  func attendMixedRowExact(queries: MLXArray, keys: MLXArray, values: MLXArray,
    cache: NativeFlintMixedKVCache) -> MLXArray {
    let before = cache.offset
    let length = queries.dim(2)
    let (quantizedKeys, quantizedValues) = cache.updateMixed(keys: keys, values: values)
    func prefix(_ q: NativeFlintMixedKVCache.Quantized, _ count: Int) -> NativeFlintMixedKVCache.Quantized {
      (q.words[.ellipsis, ..<count, 0...], q.scales[.ellipsis, ..<count, 0...], q.biases[.ellipsis, ..<count, 0...])
    }
    let qParts = MLX.split(queries, parts: length, axis: 2)
    var rowOutputs: [MLXArray] = []
    rowOutputs.reserveCapacity(length)
    for row in 0..<length {
      let visible = before + row + 1
      rowOutputs.append(attendMixedSingleRow(
        queries: qParts[row],
        quantizedKeys: prefix(quantizedKeys, visible),
        quantizedValues: prefix(quantizedValues, visible),
        cache: cache))
    }
    return concatenated(rowOutputs, axis: 2)
  }

  func attendMixed(queries: MLXArray, keys: MLXArray, values: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: NativeFlintMixedKVCache) -> MLXArray {
    let (quantizedKeys, quantizedValues) = cache.updateMixed(keys: keys, values: values)
    guard queries.dim(2) == 1 else {
      let history = cache.dequantizedHistory(dtype: queries.dtype)
      return MLXFast.scaledDotProductAttention(queries: queries, keys: history.keys, values: history.values,
        scale: scale, mask: mask, sinks: sinks.asType(queries.dtype),
        forceFused: shouldForceFusedPrefill(queryLength: queries.dim(2)))
    }
    return attendMixedSingleRow(queries: queries, quantizedKeys: quantizedKeys,
      quantizedValues: quantizedValues, cache: cache)
  }
}

final class NativeFlintDense: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear
  init(dimensions: Int, hidden: Int) {
    _gate.wrappedValue = Linear(dimensions, hidden, bias: false)
    _up.wrappedValue = Linear(dimensions, hidden, bias: false)
    _down.wrappedValue = Linear(hidden, dimensions, bias: false)
  }
  func callAsFunction(_ input: MLXArray) -> MLXArray { down(silu(gate(input)) * up(input)) }
}

/// The router is a plain module, not a Linear: its weight stays unquantized and its bias is optional in the checkpoint.
final class NativeFlintRouter: Module {
  var weight: MLXArray
  @ParameterInfo(key: "expert_bias") var expertBias: MLXArray
  init(_ config: NativeFlintConfiguration) {
    weight = MLXArray.zeros([config.numExperts, config.hiddenSize])
    _expertBias.wrappedValue = MLXArray.zeros([config.numExperts])
  }
  func callAsFunction(_ input: MLXArray) -> MLXArray {
    if NativeFlintModel.rowExactVerify, input.ndim == 3, input.dim(0) == 1, input.dim(1) > 1 {
      // Execute 1-row GEMV per batch slice (`[R, 1, K]`) so router scores match sequential 1-token
      // decode bit-for-bit without BF16 GEMM vs GEMV rounding flips (row 2205).
      return matmul(input.reshaped(input.dim(1), 1, input.dim(2)), weight.T)
        .reshaped(1, input.dim(1), -1)
    }
    return matmul(input, weight.T)
  }
}

final class NativeFlintSparse: Module, UnaryLayer {
  let topK: Int
  /// rec rounds the expert outputs and routing weights to the activation type before the weighted sum. Rapid-MLX traced its own
  /// divergence from an independent reference to that rounding, and on the real weights the rounded sum makes a single-token
  /// step differ from the same position computed in a batch by up to 12x at layer 46, where it flips the router (specs/
  /// orvlet-engine-flint-combine-precision-row-2130.md, orvlet-engine-flint-architecture-row-2036.md). true sums in float32 and
  /// rounds once; it is the default.
  var combineInFloat32 = true
  let gate: NativeFlintRouter
  @ModuleInfo(key: "switch_mlp") var experts: SwitchGLU
  @ModuleInfo(key: "shared_expert") var shared: NativeFlintDense
  init(_ config: NativeFlintConfiguration) {
    topK = config.topK
    gate = NativeFlintRouter(config)
    _experts.wrappedValue = SwitchGLU(inputDims: config.hiddenSize, hiddenDims: config.expertSize, numExperts: config.numExperts)
    _shared.wrappedValue = NativeFlintDense(dimensions: config.hiddenSize, hidden: config.sharedExpertSize)
  }
  /// The six experts and their normalized weights for each token. Routing stays in float32: the checkpoint's
  /// expert-combine weights lose accuracy if rounded earlier. The choice is rec's rule, `argpartition` of the negated
  /// biased scores, which fixes which of several tied experts is kept.
  func route(_ input: MLXArray) -> (indices: MLXArray, weights: MLXArray) {
    let scores = sigmoid(gate(input).asType(.float32))
    let choice = scores + gate.expertBias.asType(.float32)
    let indices = stopGradient(MLX.argPartition(-choice, kth: topK - 1, axis: -1)[.ellipsis, ..<topK])
    var weights = MLX.takeAlong(scores, indices, axis: -1)
    weights = weights / (MLX.sum(weights, axis: -1, keepDims: true) + 1e-20)
    return (indices, weights)
  }

  func callAsFunction(_ input: MLXArray) -> MLXArray {
    let (indices, weights) = route(input)
    let selected = experts(input, indices)
    let routed = combineInFloat32
      ? MLX.sum(selected.asType(.float32) * weights.expandedDimensions(axis: -1), axis: -2).asType(input.dtype)
      : MLX.sum(selected * weights.asType(input.dtype).expandedDimensions(axis: -1), axis: -2)
    return routed + shared(input)
  }
}

private final class NativeFlintLayer: Module {
  @ModuleInfo(key: "self_attn") var attention: NativeFlintAttention
  @ModuleInfo(key: "input_layernorm") var inputNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postNorm: RMSNorm
  let mlp: UnaryLayer
  init(_ config: NativeFlintConfiguration, index: Int, options: NativeFlintRuntimeOptions) {
    _attention.wrappedValue = NativeFlintAttention(config, layer: index, options: options)
    _inputNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.epsilon)
    _postNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.epsilon)
    mlp = config.denseLayers.contains(index)
      ? NativeFlintDense(dimensions: config.hiddenSize, hidden: config.intermediateSize)
      : NativeFlintSparse(config)
  }
  func callAsFunction(_ input: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let residual = input + attention(inputNorm(input), mask: mask, cache: cache)
    return residual + mlp(postNorm(residual))
  }
}

private final class NativeFlintInner: Module {
  let config: NativeFlintConfiguration
  /// Pre-built as a quantized embedding: the checkpoint stores it at its own bit width, which differs from the
  /// 4-bit default the loader would otherwise apply.
  @ModuleInfo(key: "embed_tokens") var embeddings: QuantizedEmbedding
  let layers: [NativeFlintLayer]
  let norm: RMSNorm
  let fullIndex: Int?, slidingIndex: Int?
  /// Test hook: receives the hidden state after each layer (the numerics bisection of row 2036).
  var layerObserver: ((Int, MLXArray) -> Void)?
  let options: NativeFlintRuntimeOptions
  init(_ config: NativeFlintConfiguration, options: NativeFlintRuntimeOptions) {
    self.config = config
    self.options = options
    _embeddings.wrappedValue = QuantizedEmbedding(embeddingCount: config.vocabularySize, dimensions: config.hiddenSize,
      groupSize: config.quantGroupSize, bits: config.embeddingBits)
    layers = (0..<config.hiddenLayers).map { NativeFlintLayer(config, index: $0, options: options) }
    norm = RMSNorm(dimensions: config.hiddenSize, eps: config.epsilon)
    fullIndex = config.layerTypes.firstIndex(of: "full_attention")
    slidingIndex = config.layerTypes.firstIndex(of: "sliding_attention")
  }
  func callAsFunction(_ input: MLXArray, cache: [KVCache]?) -> MLXArray {
    var hidden = embeddings(input)
    let length = hidden.dim(1)
    let skipMasks = NativeFlintModel.rowExactVerify && hidden.dim(0) == 1 && length > 1 && cache != nil
    let full: MLXFast.ScaledDotProductAttentionMaskMode = skipMasks ? .none : (fullIndex.map { index -> MLXFast.ScaledDotProductAttentionMaskMode in
      options.explicitFullMask && length > 1
        ? .array(createCausalMask(n: length, offset: cache?[index].offset ?? 0)) : makeAttentionMask(n: length, cache: cache?[index], windowSize: nil)
    } ?? .none)
    let sliding: MLXFast.ScaledDotProductAttentionMaskMode = skipMasks ? .none : (slidingIndex.map { makeAttentionMask(n: length, cache: cache?[$0], windowSize: config.slidingWindow) } ?? .none)
    for (index, layer) in layers.enumerated() {
      hidden = layer(hidden, mask: config.layerTypes[index] == "full_attention" ? full : sliding, cache: cache?[index])
      layerObserver?(index, hidden)
      if let steering = options.steering {
        steering.note(layer: index, hidden: hidden)
        if steering.steers(layer: index) { hidden = steering.apply(layer: index, hidden: hidden) }
      }
    }
    return norm(hidden)
  }
}

final class NativeFlintModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  /// Row 2205: task-local single-pass row-exact verify scope for DFlash 2 verification blocks.
  /// Keeps router matmuls on 1-row GEMV and attention on per-row causal cache reads while sharing
  /// dense quantized projections in one `MLXRowExactQuantizedLinear` dispatch.
  @TaskLocal static var rowExactVerify = false

  let configuration: NativeFlintConfiguration
  let vocabularySize: Int
  let kvHeads: [Int]
  private let model: NativeFlintInner
  @ModuleInfo(key: "lm_head") var head: Linear
  var loraLayers: [Module] { model.layers }
  var quantizesFullAttentionKV = true
  /// Test hook, see `NativeFlintInner.layerObserver`.
  var layerObserver: ((Int, MLXArray) -> Void)? { get { model.layerObserver } set { model.layerObserver = newValue } }
  /// Test switch: false keeps float16 tensors as they are (the unguarded baseline of row 2235). Product code never clears it.
  var castsHalfPrecisionWeights = true
  /// The experts layer `layer` selects for `input` (`[batch, tokens, hidden]`); nil for a dense layer.
  func routingIndices(layer: Int, input: MLXArray) -> MLXArray? {
    (model.layers[layer].mlp as? NativeFlintSparse)?.route(input).indices
  }

  /// Test switch for the expert-combine precision comparison (row 2130); false is rec's behavior.
  func setExpertCombineInFloat32(_ enabled: Bool) {
    for layer in model.layers { (layer.mlp as? NativeFlintSparse)?.combineInFloat32 = enabled }
  }

  /// Prefill choices; see `NativeFlintRuntimeOptions`.
  let options = NativeFlintRuntimeOptions()
  /// Retained prefill checkpoints (row 2161).
  let checkpoints = NativeFlintPrefixCheckpoints()

  init(_ configuration: NativeFlintConfiguration) {
    self.configuration = configuration
    vocabularySize = configuration.vocabularySize
    kvHeads = Array(repeating: configuration.kvHeads, count: configuration.hiddenLayers)
    model = NativeFlintInner(configuration, options: options)
    _head.wrappedValue = Linear(configuration.hiddenSize, configuration.vocabularySize, bias: false)
  }

  /// The resident decode kernel (row 2040); nil unless `enableMegakernel()` succeeded.
  var megakernel: NativeFlintMegakernel?
  var megakernelSession: (owner: ObjectIdentifier, session: NativeFlintMegakernel.Session)?
  /// Row 2205: while positive, single-token steps take the native path. The DFlash 2 Flint
  /// adapter verifies per row over the MLX caches; kernel steps do not update those caches, so
  /// they must never interleave with the adapter's forwards. Counted, so nested holders restore
  /// in any order. Suspending drops the adopted session: its banks no longer describe the caches
  /// once native steps may have advanced them.
  private(set) var megakernelSuspensions = 0
  var megakernelSuspended: Bool { megakernelSuspensions > 0 }

  func suspendMegakernel() {
    megakernelSuspensions += 1
    megakernelSession = nil
  }

  func resumeMegakernel() {
    megakernelSuspensions = max(0, megakernelSuspensions - 1)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    if megakernel != nil, !megakernelSuspended, inputs.size == 1, let cache, cache.count == configuration.hiddenLayers, let logits = megakernelLogits(token: inputs, cache: cache) {
      return logits
    }
    return head(model(inputs, cache: cache))
  }

  /// Full-attention layers keep their keys and values quantized (rec's mixed-precision cache); sliding layers keep a
  /// 513-token rotating window. `quantizesFullAttentionKV = false` selects ordinary caches for tests that compare against
  /// a bf16-cache reference; product code never clears it.
  func newCache(parameters: GenerateParameters?) throws -> [any KVCache] {
    try configuration.layerTypes.map { kind in
      if kind == "full_attention", quantizesFullAttentionKV {
        return NativeFlintMixedKVCache(groupSize: configuration.kvGroupSize, keyBits: configuration.kvKeyBits,
          valueBits: configuration.kvValueBits)
      }
      return try makeHybridAttentionKVCache(parameters: parameters, slidingWindow: configuration.slidingWindow,
        usesSlidingWindow: kind != "full_attention")
    }
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result = [String: MLXArray]()
    for (key, value) in weights {
      if castsHalfPrecisionWeights, value.dtype == .float16 {
        // Layer 46's expert product reaches about 3e6 against float16's 65,504, so a float16 build would overflow to
        // infinity (specs/orvlet-engine-flint-fp16-row-2235.md). bfloat16 has float32's range: run every
        // half-precision tensor (scales, biases, norms, sinks) as bfloat16 so the activations are bfloat16 too.
        result[key] = key.hasSuffix(".self_attn.softmax_offset") ? value.asType(.float32) : value.asType(.bfloat16)
      } else if key.hasSuffix(".self_attn.softmax_offset") {
        result[key] = value.asType(.float32)
      } else if key.hasSuffix(".weight"), value.dtype == .uint8 {
        // The export packs quantized words as bytes; MLX reads them as 32-bit words.
        result[key] = value.view(dtype: .uint32)
      } else {
        result[key] = value
      }
    }
    for (index, layer) in model.layers.enumerated() where layer.mlp is NativeFlintSparse {
      let name = "model.layers.\(index).mlp.gate.expert_bias"
      if result[name] == nil { result[name] = MLXArray.zeros([configuration.numExperts]) }
    }
    quantizeModulesFromWeights(result)
    return result
  }

  /// The bit width the weights of one quantized module carry: words per row times 32, over the groups per row times the
  /// group size. Nil when the tensors do not describe an affine quantization of this group size.
  static func inferredBits(words: MLXArray, scales: MLXArray, groupSize: Int) -> Int? {
    guard words.ndim >= 2, words.ndim == scales.ndim, words.dim(-1) > 0, scales.dim(-1) > 0,
      Array(words.shape.dropLast()) == Array(scales.shape.dropLast()) else { return nil }
    let numerator = words.dim(-1) * 32, denominator = scales.dim(-1) * groupSize
    guard numerator % denominator == 0 else { return nil }
    return numerator / denominator
  }

  /// The width the published INT4 build gives a module: 8-bit embeddings, `routed_expert_bits` for routed experts and
  /// `quantization.bits` for every other projection, the output layer included.
  func expectedBits(path: String) -> Int {
    if path == "model.embed_tokens" { return configuration.embeddingBits }
    if path.contains(".switch_mlp.") { return configuration.routedExpertBits }
    return configuration.quantBits
  }

  /// Quantizes every module that has packed weights at the width its tensors carry, so the loader's single global bit
  /// width is never applied to a module with another one. A module whose width differs from what the build declares is
  /// left unquantized: loading then stops with that tensor's name in the shape error instead of reading it wrongly.
  private func quantizeModulesFromWeights(_ weights: [String: MLXArray]) {
    let group = configuration.quantGroupSize
    // An empty update is not a no-op for the module tree, so quantize only when some module has packed weights.
    guard weights.keys.contains(where: { $0.hasSuffix(".scales") }) else { return }
    quantize(model: self) { path, _ in
      guard let words = weights["\(path).weight"], words.dtype == .uint32, let scales = weights["\(path).scales"],
        let bits = Self.inferredBits(words: words, scales: scales, groupSize: group), bits == self.expectedBits(path: path)
      else { return nil }
      return (groupSize: group, bits: bits, mode: .affine)
    }
  }
}

/// Flint's chat conventions (specs/orvlet-engine-flint-chat-protocol-row-2038.md). The model writes its own
/// reasoning span first and cannot be told not to, so the protocol is always on.
enum NativeFlintChat {
  /// Delimiter literals stay split so this source never contains a complete assistant reasoning span.
  static let reasoning = ReasoningConfig(
    startDelimiter: "<" + "think" + ">", endDelimiter: "</" + "think" + ">", promptStrategy: .alwaysOn)
  /// The answer starts after the closing delimiter, or goes straight to a tool call.
  static let toolCallFormat = ToolCallFormat.glm4

  /// Protocol markers a tool result must never carry as live syntax (row 2208): result delimiters, the call and
  /// argument tags, reasoning delimiters and every `<|role|>` special token. Their opening `<` is written as `&lt;`,
  /// so a hostile result cannot close its own block, forge a call or open a turn; other text is untouched.
  static func neutralisedResult(_ text: String) -> String {
    guard text.contains("<") else { return text }
    var out = text
    for tag in ["tool_response", "tool_call", "arg_key", "arg_value", "think"] {
      out = out.replacingOccurrences(of: "<" + tag + ">", with: "&lt;" + tag + ">")
        .replacingOccurrences(of: "</" + tag + ">", with: "&lt;/" + tag + ">")
    }
    return out.replacingOccurrences(of: "<|", with: "&lt;|")
  }

  /// An assistant turn's returned reasoning as the checkpoint's template renders `reasoning_content`: a
  /// reasoning span directly before the turn's content. The delimiters are removed from the text itself so a
  /// client cannot close the span early and write instructions outside it.
  static func historyContent(reasoning: String?, content: String) -> String {
    guard let reasoning, !reasoning.isEmpty else { return content }
    let clean = reasoning.replacingOccurrences(of: Self.reasoning.startDelimiter, with: "")
      .replacingOccurrences(of: Self.reasoning.endDelimiter, with: "")
    return Self.reasoning.startDelimiter + clean + Self.reasoning.endDelimiter + content
  }
}

extension NativeFlintModel {
  var toolCallFormat: ToolCallFormat? { NativeFlintChat.toolCallFormat }
  var reasoningConfig: ReasoningConfig? { NativeFlintChat.reasoning }
}
