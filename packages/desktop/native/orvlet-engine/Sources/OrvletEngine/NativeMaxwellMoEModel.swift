// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Port of modeling_maxwell_moe.py, copyright 2026 the Maxwell team (Apache-2.0).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

struct MaxwellMoeConfiguration: Equatable, Sendable {
  let hiddenSize: Int
  let intermediateSize: Int
  let moeIntermediateSize: Int
  let sharedExpertIntermediateSize: Int?
  let hiddenLayers: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let numExperts: Int
  let expertsPerToken: Int
  let vocabSize: Int
  let maxPositionEmbeddings: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  let tieWordEmbeddings: Bool
  let qkLayernorm: Bool
  let mlpOnlyLayers: Set<Int>
  let expertBias: Bool
  let sigmoidRouter: Bool
  let sharedExpertGate: Bool
  let residualStreams: Int
  let sinkhornIterations: Int
  let initialGatingFactor: Float
  let blockSize: Int
  let prefixBlocks: Int
  let localBlocks: Int
  let remoteBlocks: Int
  let queryChunkSize: Int
  let mtpLayers: Int
  let checkpointDType: DType?

  func isDense(_ layer: Int) -> Bool { numExperts == 0 || mlpOnlyLayers.contains(layer) }

  static func decode(from data: Data) throws -> Self {
    do { return try JSONDecoder().decode(Self.self, from: data) }
    catch let error as CoreFailure { throw error }
    catch { throw invalid("Malformed Maxwell config: \(error)") }
  }

  static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}

extension MaxwellMoeConfiguration: Decodable {
  private struct Key: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
  }

  init(from decoder: Decoder) throws {
    let config = try decoder.container(keyedBy: Key.self)
    func read<T: Decodable>(_ name: String, _ fallback: T) throws -> T {
      try config.decodeIfPresent(T.self, forKey: Key(stringValue: name)) ?? fallback
    }
    func quantity(_ name: String, _ fallback: Int, minimum: Int = 1) throws -> Int {
      let value = try read(name, fallback)
      guard (minimum...1_048_576).contains(value) else {
        throw Self.invalid("Maxwell config has invalid \(name).")
      }
      return value
    }
    hiddenSize = try quantity("hidden_size", 2048)
    intermediateSize = try quantity("intermediate_size", 6144)
    moeIntermediateSize = try quantity("moe_intermediate_size", 512)
    let shared = Key(stringValue: "shared_expert_intermediate_size")
    sharedExpertIntermediateSize = try config.contains(shared) && config.decodeNil(forKey: shared)
      ? nil : quantity(shared.stringValue, 1024)
    hiddenLayers = try quantity("num_hidden_layers", 45)
    attentionHeads = try quantity("num_attention_heads", 32)
    kvHeads = try quantity("num_key_value_heads", 4)
    let declaredHeadDim = try quantity("attention_head_size", 128, minimum: 0)
    headDim = declaredHeadDim == 0 ? hiddenSize / attentionHeads : declaredHeadDim
    numExperts = try quantity("num_experts", 256, minimum: 0)
    expertsPerToken = try quantity("num_experts_per_tok", 12, minimum: 0)
    vocabSize = try quantity("vocab_size", 200704)
    maxPositionEmbeddings = try quantity("max_position_embeddings", 524288)
    rmsNormEps = try read("rms_norm_eps", Float(1e-6))
    ropeTheta = try read("rope_theta", Float(20_000_000))
    tieWordEmbeddings = try read("tie_word_embeddings", false)
    qkLayernorm = try read("qk_layernorm", true)
    mlpOnlyLayers = Set(try read("mlp_only_layers", [Int]()))
    sharedExpertGate = try read("use_shared_expert_gate", false)
    expertBias = try read("moe_router_enable_expert_bias", true)
    let scoring = try read("router_score_function", "sigmoid")
    sigmoidRouter = scoring == "sigmoid"

    let enableHyperConnections = try read("enable_hyper_connections", true)
    let streams = try quantity("num_residual_streams", 4)
    residualStreams = enableHyperConnections ? streams : 1
    sinkhornIterations = try quantity("mhc_sinkhorn_iterations", 20)
    initialGatingFactor = try read("mhc_init_gating_factor", Float(0.01))
    blockSize = try quantity("block_sparse_gqa_block_size", 128)
    let prefix = try quantity("block_sparse_gqa_prefix_window_size", 1024)
    let local = try quantity("block_sparse_gqa_local_window_size", 1024)
    prefixBlocks = prefix / blockSize
    localBlocks = local / blockSize
    remoteBlocks = try quantity("block_sparse_gqa_num_remote_blocks", 16)
    queryChunkSize = try quantity("block_sparse_gqa_query_chunk_size", 64)
    mtpLayers = try quantity("mtp_num_layers", 0, minimum: 0)

    switch try read("torch_dtype", try read("dtype", "")) {
    case "bfloat16": checkpointDType = .bfloat16
    case "float32": checkpointDType = .float32
    case "": checkpointDType = nil
    default: throw Self.invalid("Maxwell requires BF16 or FP32 checkpoint weights.")
    }

    let layerFrequency = try read("block_sparse_gqa_layer_freq", Array(repeating: 1, count: hiddenLayers))
    let rotary = Key(stringValue: "rope_scaling")
    let usesDefaultRope = try !config.contains(rotary) || config.decodeNil(forKey: rotary)
    guard try read("model_type", "maxwell_moe") == "maxwell_moe",
      try read("attention_variant", "block_sparse_gqa") == "block_sparse_gqa",
      try read("block_sparse_gqa_group_reduction", "per_group_max") == "per_group_max",
      try read("block_sparse_gqa_indexer_n_heads", 4) == kvHeads,
      try read("block_sparse_gqa_indexer_head_dim", 128) == headDim,
      try read("attention_dropout", Float(0)) == Float(0),
      try read("hidden_act", "silu") == "silu",
      try read("moe_router_dtype", "fp32") == "fp32",
      try !read("use_sliding_window", false),
      !config.allKeys.contains(where: { $0.stringValue.hasPrefix("block_sparse_gqa_compression_") }),
      usesDefaultRope, layerFrequency.count == hiddenLayers, layerFrequency.allSatisfy({ $0 == 1 }),
      headDim > 0, headDim.isMultiple(of: 2), attentionHeads.isMultiple(of: kvHeads),
      prefix.isMultiple(of: blockSize), local.isMultiple(of: blockSize),
      mlpOnlyLayers.allSatisfy({ (0..<hiddenLayers).contains($0) }),
      numExperts == 0 || (1...numExperts).contains(expertsPerToken),
      scoring == "sigmoid" || scoring == "softmax",
      !enableHyperConnections || (2...4).contains(streams),
      rmsNormEps.isFinite, rmsNormEps > 0, ropeTheta.isFinite, ropeTheta > 0, initialGatingFactor.isFinite
    else { throw Self.invalid("Unsupported Maxwell attention, router, rotary or residual-stream configuration.") }
  }
}

final class MaxwellRMSNorm: Module {
  let weight: MLXArray
  private let epsilon: Float

  init(_ width: Int, epsilon: Float) {
    self.weight = MLXArray.ones([width])
    self.epsilon = epsilon
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let input = x.asType(.float32)
    let normalized = input * rsqrt(square(input).mean(axis: -1, keepDims: true) + epsilon)
    return (normalized * weight.asType(.float32)).asType(x.dtype)
  }
}

private func maxwellSilu(_ x: MLXArray) -> MLXArray {
  // PyTorch SiLU rounds the activation once, before the separate gate/up product.
  let input = x.asType(.float32)
  return (input * sigmoid(input)).asType(x.dtype)
}

private final class MaxwellMLP: Module, UnaryLayer {
  let w1: Linear
  let w2: Linear
  let w3: Linear

  init(_ width: Int, _ intermediate: Int) {
    w1 = Linear(width, intermediate, bias: false)
    w2 = Linear(intermediate, width, bias: false)
    w3 = Linear(width, intermediate, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    w2(maxwellSilu(w1(x)) * w3(x))
  }
}

private final class MaxwellMoE: Module, UnaryLayer {
  let gate: Linear
  @ParameterInfo(key: "expert_bias") var expertBias: MLXArray?
  @ModuleInfo(key: "shared_expert") var sharedExpert: MaxwellMLP?
  @ModuleInfo(key: "shared_expert_gate") var sharedGate: Linear?
  let experts: SwitchGLU
  private let topK: Int
  private let useSigmoid: Bool

  init(_ config: MaxwellMoeConfiguration) {
    topK = config.expertsPerToken
    useSigmoid = config.sigmoidRouter
    gate = Linear(config.hiddenSize, config.numExperts, bias: false)
    _expertBias.wrappedValue = config.expertBias ? MLXArray.zeros([config.numExperts]) : nil
    _sharedExpert.wrappedValue = config.sharedExpertIntermediateSize.map { MaxwellMLP(config.hiddenSize, $0) }
    _sharedGate.wrappedValue = config.sharedExpertGate && config.sharedExpertIntermediateSize != nil
      ? Linear(config.hiddenSize, 1, bias: false) : nil
    experts = SwitchGLU(
      inputDims: config.hiddenSize, hiddenDims: config.moeIntermediateSize,
      numExperts: config.numExperts, activation: maxwellSilu)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let logits = matmul(x.asType(.float32), gate.weight.asType(.float32).T)
    let scores = useSigmoid ? sigmoid(logits) : logits
    let ranking = useSigmoid ? expertBias.map { scores + $0.asType(.float32) } ?? scores : scores
    let selected = argSort(-ranking, axis: -1)[.ellipsis, ..<topK]
    let selectedScores = takeAlong(scores, selected, axis: -1)
    let weights = useSigmoid
      ? selectedScores / (selectedScores.sum(axis: -1, keepDims: true) + Float(1e-20))
      : softmax(selectedScores, axis: -1)
    let order = argSort(selected, axis: -1)
    let indices = takeAlong(selected, order, axis: -1)
    let orderedWeights = takeAlong(weights, order, axis: -1)
    let contributions = (experts(x, indices).asType(.float32) * orderedWeights.expandedDimensions(axis: -1))
      .asType(x.dtype)
    // PyTorch index_add_ visits experts in ascending order and rounds every addition.
    var output = contributions[.ellipsis, 0, 0...]
    for index in 1..<topK {
      output = output + contributions[.ellipsis, index, 0...]
    }
    if let sharedExpert {
      let gate = sharedGate.map { sigmoid($0(x).asType(.float32)).asType(x.dtype) }
      let shared = sharedExpert(x)
      output = output + (gate.map { $0 * shared } ?? shared)
    }
    return output
  }
}

private final class MaxwellDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var attention: MaxwellSparseAttention
  @ModuleInfo(key: "input_layernorm") var inputNorm: MaxwellRMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionNorm: MaxwellRMSNorm
  @ModuleInfo(key: "block_sparse_moe") var feedForward: UnaryLayer
  @ModuleInfo(key: "self_attn_hyper_connection") var attentionConnection: MaxwellHyperConnection?
  @ModuleInfo(key: "mlp_hyper_connection") var mlpConnection: MaxwellHyperConnection?

  init(_ config: MaxwellMoeConfiguration, index: Int) {
    _attention.wrappedValue = MaxwellSparseAttention(config)
    _inputNorm.wrappedValue = MaxwellRMSNorm(config.hiddenSize, epsilon: config.rmsNormEps)
    _postAttentionNorm.wrappedValue = MaxwellRMSNorm(config.hiddenSize, epsilon: config.rmsNormEps)
    _feedForward.wrappedValue = config.isDense(index)
      ? MaxwellMLP(config.hiddenSize, config.intermediateSize) : MaxwellMoE(config)
    _attentionConnection.wrappedValue = config.residualStreams > 1 ? MaxwellHyperConnection(config) : nil
    _mlpConnection.wrappedValue = config.residualStreams > 1 ? MaxwellHyperConnection(config) : nil
  }

  func callAsFunction(_ x: MLXArray, positions: MLXArray, rope: MaxwellRotary, cache: KVCache?) -> MLXArray {
    let attended = residual(x, connection: attentionConnection) {
      attention(inputNorm($0), positions: positions, rope: rope, cache: cache)
    }
    return residual(attended, connection: mlpConnection) { feedForward(postAttentionNorm($0)) }
  }

  private func residual(
    _ x: MLXArray, connection: MaxwellHyperConnection?, forward: (MLXArray) -> MLXArray
  ) -> MLXArray {
    guard let connection else { return x + forward(x) }
    let (input, post, mixing) = connection.aggregate(x)
    return connection.mix(forward(input), residual: x, post: post, mixing: mixing)
  }
}

private final class MaxwellBackbone: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  @ModuleInfo(key: "hc_head") var hcHead: MaxwellHCHead?
  let layers: [MaxwellDecoderLayer]
  let norm: MaxwellRMSNorm

  init(_ config: MaxwellMoeConfiguration) {
    _embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    _hcHead.wrappedValue = config.residualStreams > 1 ? MaxwellHCHead(config) : nil
    layers = (0..<config.hiddenLayers).map { MaxwellDecoderLayer(config, index: $0) }
    norm = MaxwellRMSNorm(config.hiddenSize, epsilon: config.rmsNormEps)
  }
}

final class MaxwellMoeModel: Module, LLMModel, KVCacheDimensionProvider {
  let args: MaxwellMoeConfiguration
  let kvHeads: [Int]
  private let model: MaxwellBackbone
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  init(_ args: MaxwellMoeConfiguration) {
    self.args = args
    kvHeads = Array(repeating: args.kvHeads, count: args.hiddenLayers)
    model = MaxwellBackbone(args)
    _lmHead.wrappedValue = args.tieWordEmbeddings ? nil : Linear(args.hiddenSize, args.vocabSize, bias: false)
  }

  var loraLayers: [Module] { model.layers }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var x = model.embedTokens(inputs)
    let offset = cache?.first?.offset ?? 0
    let positions = arange(offset, offset + x.dim(1))
    let rope = MaxwellRotary(args, positions: positions, dtype: x.dtype)
    if args.residualStreams > 1 {
      x = repeated(x.expandedDimensions(axis: -2), count: args.residualStreams, axis: -2)
    }
    for (index, layer) in model.layers.enumerated() {
      x = layer(x, positions: positions, rope: rope, cache: cache?[index])
    }
    if let hcHead = model.hcHead { x = hcHead(x) }
    x = model.norm(x).asType(.float32)
    let weight = lmHead?.weight ?? model.embedTokens.weight
    return matmul(x, weight.asType(.float32).T)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    guard parameters?.kvBits == nil, parameters?.kvScheme == nil,
      (parameters?.kvCache?.strategy ?? .fullPrecision) == .fullPrecision
    else { throw CoreFailure(code: "unavailable_capability", message: "Maxwell requires an unquantized KV cache.") }
    return model.layers.map { _ in KVCacheSimple() }
  }
}
