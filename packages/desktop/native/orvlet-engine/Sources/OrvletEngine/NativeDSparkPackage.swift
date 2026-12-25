// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

// DSpark draft packages for Qwen3 MLX targets (specs/orvlet-engine-dspark-speculation-row1583.md,
// "Checkpoint loader"). The package layout is the published `Qwen3DSparkModel` checkpoint layout
// (DeepSpec, MIT; TorchSpec exports): a block-parallel backbone of Qwen3 decoder layers whose keys and
// values also cover the target's fused hidden states, a vanilla low-rank Markov head and a confidence
// head. Orvlet re-implements the forward from the paper and the checkpoint contract; no code is copied.

/// A DSpark package's `config.json`, validated strictly against the target.
struct NativeDSparkDraftConfiguration: Equatable, Sendable {
  static let architecture = "Qwen3DSparkModel"

  let layers, hiddenSize, attentionHeads, kvHeads, headDim, intermediateSize, vocabularySize: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  /// Proposal rows per block; every row (the anchor's included) proposes one token.
  let blockSize: Int
  let maskTokenID: Int
  let markovRank: Int
  let targetLayerIDs: [Int]
  let targetLayers: Int

  var featureWidth: Int { targetLayerIDs.count * hiddenSize }

  static func isPackage(_ directory: URL) -> Bool {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
    return isDSpark(object)
  }

  static func isDSpark(_ object: [String: Any]) -> Bool {
    (object["architectures"] as? [String])?.contains(where: { $0.lowercased().contains("dspark") }) == true
      || (object["speculators_model_type"] as? String)?.lowercased() == "dspark"
  }

  static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: "This DSpark draft cannot load: \(message).")
  }

  /// `blockSize` is the load's `draftTokens` when the checkpoint does not declare `block_size` (TorchSpec
  /// exports omit it; their model card states the block they were trained with).
  static func parse(_ data: Data, target: NativeDFlashTargetShape, blockSize requested: Int?) throws -> Self {
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw refusal("config.json is not a JSON object")
    }
    if object["speculators_model_type"] != nil {
      throw refusal("speculators-format DSpark exports (reduced draft vocabulary) are not supported; use a Qwen3DSparkModel checkpoint")
    }
    guard (object["architectures"] as? [String]) == [architecture] else {
      throw refusal("architectures must be [\"\(architecture)\"]")
    }
    guard object["model_type"] as? String == "qwen3" else { throw refusal("model_type must be qwen3") }
    func int(_ key: String) throws -> Int {
      guard let value = object[key] as? NSNumber, CFNumberIsFloatType(value) == false else { throw refusal("\(key) is missing or not an integer") }
      return value.intValue
    }
    func number(_ source: [String: Any], _ key: String) throws -> Float {
      guard let value = source[key] as? NSNumber else { throw refusal("\(key) is missing") }
      return value.floatValue
    }
    let layers = try int("num_hidden_layers"), hidden = try int("hidden_size")
    let heads = try int("num_attention_heads"), kvHeads = try int("num_key_value_heads")
    let headDim = (object["head_dim"] as? Int) ?? (heads > 0 ? hidden / heads : 0)
    let intermediate = try int("intermediate_size"), vocabulary = try int("vocab_size")
    let mask = try int("mask_token_id"), rank = try int("markov_rank")
    let targetLayers = try (object["target_num_hidden_layers"] as? Int) ?? int("num_target_layers")
    let declaredBlock = object["block_size"] as? Int
    guard let block = declaredBlock ?? requested else {
      throw refusal("config.json declares no block_size; load it with draftTokens set to the block it was trained with")
    }
    if let declaredBlock, let requested, requested != declaredBlock {
      throw refusal("draftTokens \(requested) differs from the checkpoint's block_size \(declaredBlock)")
    }
    guard let ids = (object["target_layer_ids"] as? [NSNumber])?.map(\.intValue), !ids.isEmpty else {
      throw refusal("target_layer_ids is missing")
    }
    if let draftVocabulary = object["draft_vocab_size"] as? Int, draftVocabulary != vocabulary {
      throw refusal("a reduced draft vocabulary is not supported")
    }
    if let targetHidden = object["target_hidden_size"] as? Int, targetHidden != target.hiddenSize {
      throw refusal("target_hidden_size \(targetHidden) differs from the target's \(target.hiddenSize)")
    }
    let rope = object["rope_parameters"] as? [String: Any]
    guard object["rope_scaling"] == nil || object["rope_scaling"] is NSNull,
      (rope?["rope_type"] as? String ?? "default") == "default" else { throw refusal("only default RoPE is supported") }
    let theta = try number(rope ?? object, "rope_theta")
    let eps = try number(object, "rms_norm_eps")
    guard object["attention_bias"] as? Bool ?? false == false else { throw refusal("attention_bias is not supported") }
    guard object["hidden_act"] as? String ?? "silu" == "silu" else { throw refusal("hidden_act must be silu") }
    guard object["tie_word_embeddings"] as? Bool ?? false == false else { throw refusal("tied draft embeddings are not supported") }
    if let types = object["layer_types"] as? [String] {
      guard types.count == layers, types.allSatisfy({ $0 == "full_attention" }) else {
        throw refusal("every draft layer must be full_attention")
      }
    }
    guard object["use_sliding_window"] as? Bool ?? false == false else { throw refusal("sliding-window drafts are not supported") }
    guard (object["markov_head_type"] as? String ?? "vanilla").lowercased() == "vanilla" else {
      throw refusal("only the vanilla Markov head is supported")
    }
    guard object["enable_confidence_head"] as? Bool == true, object["confidence_head_with_markov"] as? Bool == true else {
      throw refusal("the confidence head must be enabled and read the Markov embedding")
    }
    guard (1 ... 16).contains(block) else { throw refusal("block_size must be from 1 to 16") }
    guard layers > 0, heads > 0, kvHeads > 0, heads % kvHeads == 0, headDim > 0, headDim % 2 == 0, intermediate > 0 else {
      throw refusal("the attention or MLP dimensions are invalid")
    }
    guard rank > 0, rank <= hidden else { throw refusal("markov_rank must be from 1 to hidden_size") }
    guard hidden == target.hiddenSize else { throw refusal("hidden_size \(hidden) differs from the target's \(target.hiddenSize)") }
    guard vocabulary == target.vocabularySize else { throw refusal("vocab_size \(vocabulary) differs from the target's \(target.vocabularySize)") }
    guard targetLayers == target.layers else { throw refusal("the draft was made for a \(targetLayers)-layer target, not \(target.layers)") }
    guard (0 ..< vocabulary).contains(mask) else { throw refusal("mask_token_id is outside the vocabulary") }
    // A layer's output is captured at the next layer's input norm, so the last layer cannot be named.
    guard zip(ids, ids.dropFirst()).allSatisfy({ $0 < $1 }), ids.allSatisfy({ (0 ..< (targetLayers - 1)).contains($0) }) else {
      throw refusal("target_layer_ids must increase and name layers before the target's last")
    }
    return Self(layers: layers, hiddenSize: hidden, attentionHeads: heads, kvHeads: kvHeads, headDim: headDim,
      intermediateSize: intermediate, vocabularySize: vocabulary, rmsNormEps: eps, ropeTheta: theta, blockSize: block,
      maskTokenID: mask, markovRank: rank, targetLayerIDs: ids, targetLayers: targetLayers)
  }

  /// Every tensor of the checkpoint and its exact shape (`lm_head` is the target's and is never stored).
  var expectedShapes: [String: [Int]] {
    var shapes: [String: [Int]] = [:]
    let h = hiddenSize, q = attentionHeads * headDim, kv = kvHeads * headDim
    for layer in 0 ..< layers {
      let p = "layers.\(layer)."
      shapes[p + "input_layernorm.weight"] = [h]
      shapes[p + "post_attention_layernorm.weight"] = [h]
      shapes[p + "self_attn.q_proj.weight"] = [q, h]
      shapes[p + "self_attn.k_proj.weight"] = [kv, h]
      shapes[p + "self_attn.v_proj.weight"] = [kv, h]
      shapes[p + "self_attn.o_proj.weight"] = [h, q]
      shapes[p + "self_attn.q_norm.weight"] = [headDim]
      shapes[p + "self_attn.k_norm.weight"] = [headDim]
      shapes[p + "mlp.gate_proj.weight"] = [intermediateSize, h]
      shapes[p + "mlp.up_proj.weight"] = [intermediateSize, h]
      shapes[p + "mlp.down_proj.weight"] = [h, intermediateSize]
    }
    shapes["embed_tokens.weight"] = [vocabularySize, h]
    shapes["fc.weight"] = [h, featureWidth]
    shapes["hidden_norm.weight"] = [h]
    shapes["norm.weight"] = [h]
    shapes["markov_head.markov_w1.weight"] = [vocabularySize, markovRank]
    shapes["markov_head.markov_w2.weight"] = [vocabularySize, markovRank]
    shapes["confidence_head.proj.weight"] = [1, h + markovRank]
    shapes["confidence_head.proj.bias"] = [1]
    return shapes
  }
}

/// The checkpoint's tensors, checked by name, shape and floating-point storage.
struct NativeDSparkDraftWeights: @unchecked Sendable {
  struct Layer { let qkv, kv, output, gateUp, down: Linear }
  let configuration: NativeDSparkDraftConfiguration
  let arrays: [String: MLXArray]
  let layers: [Layer]
  let fc: Linear
  let head: NativeDSparkHead

  init(arrays: [String: MLXArray], configuration: NativeDSparkDraftConfiguration) throws {
    let expected = configuration.expectedShapes
    if let unknown = Set(arrays.keys).subtracting(expected.keys).sorted().first {
      throw NativeDSparkDraftConfiguration.refusal("unexpected tensor \(unknown)")
    }
    for (name, shape) in expected.sorted(by: { $0.key < $1.key }) {
      guard let array = arrays[name] else { throw NativeDSparkDraftConfiguration.refusal("missing tensor \(name)") }
      guard array.shape == shape else {
        throw NativeDSparkDraftConfiguration.refusal("tensor \(name) has shape \(array.shape), expected \(shape)")
      }
      guard [.bfloat16, .float16, .float32].contains(array.dtype) else {
        throw NativeDSparkDraftConfiguration.refusal("tensor \(name) is not a floating-point tensor")
      }
    }
    func joined(_ names: [String]) -> Linear {
      Linear(weight: names.count == 1 ? arrays[names[0]]! : concatenated(names.map { arrays[$0]! }, axis: 0))
    }
    let q = configuration.attentionHeads * configuration.headDim
    layers = (0 ..< configuration.layers).map { layer in
      let p = "layers.\(layer)."
      let qkv = joined(["q_proj", "k_proj", "v_proj"].map { p + "self_attn." + $0 + ".weight" })
      return Layer(qkv: qkv, kv: Linear(weight: qkv.weight[q...]), output: joined([p + "self_attn.o_proj.weight"]),
        gateUp: joined([p + "mlp.gate_proj.weight", p + "mlp.up_proj.weight"]), down: joined([p + "mlp.down_proj.weight"]))
    }
    fc = Linear(weight: arrays["fc.weight"]!)
    // Vanilla Markov bias B(x, .) = W1[x] W2ᵀ (W2 is stored as the [V, r] weight of a rank-to-vocabulary
    // projection); the confidence head reads [h_k ; W1[x_{k-1}]].
    head = try NativeDSparkHead(w1: arrays["markov_head.markov_w1.weight"]!,
      w2: arrays["markov_head.markov_w2.weight"]!.transposed(1, 0),
      confidenceWeights: arrays["confidence_head.proj.weight"]!.reshaped(-1),
      confidenceBias: arrays["confidence_head.proj.bias"]!.asType(.float32).item(Float.self))
    self.configuration = configuration
    self.arrays = arrays
  }

  subscript(_ name: String) -> MLXArray { arrays[name]! }
  var bytes: Int { arrays.values.reduce(0) { $0 + $1.nbytes } }
  func evaluate() { eval(Array(arrays.values) + layers.flatMap { [$0.qkv.weight, $0.gateUp.weight] }) }
}

/// One request's DSpark backbone state: per-layer context keys and values of every verified position,
/// computed only from committed target features. Each block attends to all of them and to the whole
/// block (no causal mask inside the block), and every block row proposes the token after it.
final class NativeDSparkQwen3Backbone: NativeDSparkBackbone {
  private let weights: NativeDSparkDraftWeights
  private var config: NativeDSparkDraftConfiguration { weights.configuration }
  private var keys: [MLXArray?]
  private var values: [MLXArray?]
  private(set) var contextLength = 0
  /// Rows proposed per block (at most the checkpoint's block).
  let proposalCount: Int

  init(weights: NativeDSparkDraftWeights, proposals: Int? = nil) {
    self.weights = weights
    proposalCount = Swift.max(1, Swift.min(proposals ?? weights.configuration.blockSize, weights.configuration.blockSize))
    keys = Array(repeating: nil, count: weights.configuration.layers)
    values = Array(repeating: nil, count: weights.configuration.layers)
  }

  private var dtype: DType { weights["norm.weight"].dtype }
  private func norm(_ x: MLXArray, _ name: String) -> MLXArray { MLXFast.rmsNorm(x, weight: weights[name], eps: config.rmsNormEps) }
  private func rope(_ x: MLXArray, offset: Int) -> MLXArray {
    MLXFast.RoPE(x, dimensions: config.headDim, traditional: false, base: config.ropeTheta, scale: 1, offset: offset)
  }

  func commit(_ features: MLXArray) throws {
    let rows = features.dim(0)
    guard features.ndim == 2, features.dim(1) == config.featureWidth else {
      throw CoreFailure(code: "provider_failure", message: "DSpark target features have the wrong width.")
    }
    guard rows > 0 else { return }
    let context = norm(weights.fc(features.asType(dtype).reshaped(1, rows, config.featureWidth)), "hidden_norm.weight")
    let kvWidth = config.kvHeads * config.headDim
    var pending: [MLXArray] = []
    for layer in 0 ..< config.layers {
      let kv = weights.layers[layer].kv(context)
      var k = kv[0..., 0..., ..<kvWidth].reshaped(1, rows, config.kvHeads, config.headDim)
      k = rope(norm(k, "layers.\(layer).self_attn.k_norm.weight").transposed(0, 2, 1, 3), offset: contextLength)
      let v = kv[0..., 0..., kvWidth...].reshaped(1, rows, config.kvHeads, config.headDim).transposed(0, 2, 1, 3)
      let allKeys = keys[layer].map { concatenated([$0, k], axis: 2) } ?? k
      let allValues = values[layer].map { concatenated([$0, v], axis: 2) } ?? v
      keys[layer] = allKeys; values[layer] = allValues
      pending += [allKeys, allValues]
    }
    eval(pending)
    contextLength += rows
  }

  /// The block's final hidden rows [1, rows, hidden] for `[anchor, mask...]` at positions n..n+rows-1.
  func blockHidden(anchor: Int, rows: Int) -> MLXArray {
    let n = contextLength
    let q = config.attentionHeads * config.headDim, kvWidth = config.kvHeads * config.headDim
    let ids = [anchor] + Array(repeating: config.maskTokenID, count: rows - 1)
    var h = weights["embed_tokens.weight"].take(MLXArray(ids.map(Int32.init)), axis: 0).reshaped(1, rows, config.hiddenSize)
      .asType(dtype)
    for layer in 0 ..< config.layers {
      let p = "layers.\(layer).", projections = weights.layers[layer]
      let qkv = projections.qkv(norm(h, p + "input_layernorm.weight"))
      var queries = qkv[0..., 0..., ..<q].reshaped(1, rows, config.attentionHeads, config.headDim)
      var k = qkv[0..., 0..., q ..< (q + kvWidth)].reshaped(1, rows, config.kvHeads, config.headDim)
      let v = qkv[0..., 0..., (q + kvWidth)...].reshaped(1, rows, config.kvHeads, config.headDim).transposed(0, 2, 1, 3)
      queries = rope(norm(queries, p + "self_attn.q_norm.weight").transposed(0, 2, 1, 3), offset: n)
      k = rope(norm(k, p + "self_attn.k_norm.weight").transposed(0, 2, 1, 3), offset: n)
      let allKeys = keys[layer].map { concatenated([$0, k], axis: 2) } ?? k
      let allValues = values[layer].map { concatenated([$0, v], axis: 2) } ?? v
      let attended = MLXFast.scaledDotProductAttention(queries: queries, keys: allKeys, values: allValues,
        scale: 1 / Float(config.headDim).squareRoot(), mask: .none)
        .transposed(0, 2, 1, 3).reshaped(1, rows, q)
      h = h + projections.output(attended)
      let gateUp = projections.gateUp(norm(h, p + "post_attention_layernorm.weight")), intermediate = config.intermediateSize
      h = h + projections.down(silu(gateUp[0..., 0..., ..<intermediate]) * gateUp[0..., 0..., intermediate...])
    }
    return norm(h, "norm.weight")
  }

  func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDSparkBlock {
    let final = blockHidden(anchor: anchor, rows: config.blockSize)[0, ..<proposalCount]
    return NativeDSparkBlock(hidden: final, logits: target.head(final).asType(.float32))
  }
}

/// Request-visible DSpark statistics, accumulated by every request on a loaded package.
final class NativeDSparkTelemetry: @unchecked Sendable {
  private let lock = NSLock()
  private var total = NativeDSparkStatistics()
  private var latest: NativeDSparkStatistics?
  private var requests = 0
  func record(_ statistics: NativeDSparkStatistics) {
    lock.withLock { total.merge(statistics); latest = statistics; requests += 1 }
  }
  func summary(blockSize: Int) -> NativeDSparkStatusSummary {
    lock.withLock {
      NativeDSparkStatusSummary(requests: requests, rounds: total.rounds, proposedTokens: total.draftedTokens,
        acceptedTokens: total.acceptedTokens, acceptanceRate: total.acceptanceRate,
        meanAcceptedLength: total.meanAcceptedLength, meanScheduledLength: total.meanScheduledLength,
        meanPredictedAccepted: total.meanPredictedAccepted, tokensPerTargetCall: total.tokensPerTargetCall,
        positionAcceptance: total.positionVerified.indices.map { total.positionAcceptance($0) }, blockSize: blockSize)
    }
  }
  var cumulative: NativeDSparkStatistics { lock.withLock { total } }
  var last: NativeDSparkStatistics? { lock.withLock { latest } }
}

/// A loaded DSpark package beside its Qwen3 target, with memory reserved while it stays loaded.
final class NativeDSparkPackage: @unchecked Sendable {
  let id: String
  let selection: LocalMLXModel
  let weights: NativeDSparkDraftWeights
  let draftTelemetry = NativeDraftTelemetry()
  let statistics = NativeDSparkTelemetry()
  /// The measured step-rate profile, kept current by a running median of served verify steps.
  let estimator: NativeDSparkStepRateEstimator
  let proposals: Int
  private let lease: NativeMemoryLease

  private init(id: String, selection: LocalMLXModel, weights: NativeDSparkDraftWeights, lease: NativeMemoryLease,
    profile: NativeDSparkThroughputProfile, proposals: Int) {
    self.id = id; self.selection = selection; self.weights = weights; self.lease = lease
    estimator = NativeDSparkStepRateEstimator(initial: profile)
    self.proposals = proposals
  }

  var configuration: NativeDSparkDraftConfiguration { weights.configuration }

  static func load(_ draft: LocalMLXModel, id: String, main: LocalMLXModel, core: EngineGovernor,
    draftTokens: Int?) async throws -> NativeDSparkPackage {
    let configuration = try NativeDSparkDraftConfiguration.parse(
      Data(contentsOf: draft.directory.appendingPathComponent("config.json")),
      target: try NativeDFlashDraftPackage.targetShape(main.directory), blockSize: draftTokens)
    let targetConfig = (try? JSONSerialization.jsonObject(with: Data(contentsOf: main.directory.appendingPathComponent("config.json")))
      as? [String: Any]) ?? [:]
    guard targetConfig["model_type"] as? String == "qwen3", main.loader == .language else {
      throw NativeDSparkDraftConfiguration.refusal("DSpark drafts are served for local Qwen3 MLX text targets")
    }
    let perToken = UInt64(configuration.layers * 2 * configuration.kvHeads * configuration.headDim * 2)
    let cacheBytes = perToken * UInt64(max(1, main.contextTokens))
    let lease = try core.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: draft.weightsBytes, cacheBytes: cacheBytes, overheadBytes: 256 << 20),
      job: UUID().uuidString, advice: "Load the model without the DSpark draft, with a shorter context, or free memory first.")
    try Task.checkCancellation()
    let files = try FileManager.default.contentsOfDirectory(at: draft.directory, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "safetensors" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    guard !files.isEmpty else { throw NativeDSparkDraftConfiguration.refusal("the package has no safetensors weights") }
    var arrays: [String: MLXArray] = [:]
    for file in files {
      try Task.checkCancellation()
      for (name, array) in try loadArrays(url: file) {
        guard arrays.updateValue(array, forKey: name) == nil else {
          throw NativeDSparkDraftConfiguration.refusal("tensor \(name) appears in more than one file")
        }
      }
    }
    let weights = try NativeDSparkDraftWeights(arrays: arrays, configuration: configuration)
    weights.evaluate()
    // Until the first measurement, every verify width costs one step (the scheduler then verifies the
    // whole confident prefix); `measure` replaces it with this Mac's step times.
    let flat = try NativeDSparkThroughputProfile(points: [.init(batch: 1, stepsPerSecond: 1)])
    return NativeDSparkPackage(id: id, selection: draft, weights: weights, lease: lease, profile: flat,
      proposals: configuration.blockSize)
  }

  /// The step-rate profile SPS(B) measured on this Mac: target verify forwards of width 1...block+1
  /// after a short context, median of `repeats`. Runs once after load, before any request.
  static func measureProfile(model: any LanguageModel, widths: [Int], context: Int = 256, repeats: Int = 5) throws
    -> NativeDSparkThroughputProfile {
    let cache = try model.newCache(parameters: nil)
    let prompt = MLXArray((0 ..< context).map { Int32(($0 * 7919) % 1000 + 100) }).reshaped(1, context)
    eval(model(LMInput.Text(tokens: prompt), cache: cache, state: nil).logits)
    var points: [NativeDSparkThroughputProfile.Point] = []
    for width in widths {
      var samples: [Double] = []
      for index in 0 ..< (repeats + 1) {
        let tokens = MLXArray((0 ..< width).map { Int32(($0 + index) % 500 + 200) }).reshaped(1, width)
        let start = Date.timeIntervalSinceReferenceDate
        eval(model(LMInput.Text(tokens: tokens), cache: cache, state: nil).logits)
        let seconds = Date.timeIntervalSinceReferenceDate - start
        for layer in cache { _ = layer.trim(width) }
        if index > 0 { samples.append(seconds) }
      }
      let median = samples.sorted()[samples.count / 2]
      points.append(.init(batch: width, stepsPerSecond: 1 / max(median, 1e-6)))
    }
    return try NativeDSparkThroughputProfile(points: points)
  }

  func installMeasuredProfile(_ profile: NativeDSparkThroughputProfile) {
    estimator.reseed(profile)
  }
}
