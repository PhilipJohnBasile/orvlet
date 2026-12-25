// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

struct Raon1MiniConfiguration: Decodable, Sendable {
  struct RDA: Decodable, Sendable {
    let heads: Int
    let headDimension: Int
    let convolution: Int
    let fullRankGate: Bool
    let gateLowerBound: Float
    let mlaLayers: [Int]
    let rdaLayers: [Int]

    enum CodingKeys: String, CodingKey {
      case heads = "num_heads", headDimension = "head_dim", convolution = "conv_kernel_size"
      case fullRankGate = "full_rank_gate", gateLowerBound = "gate_lower_bound"
      case mlaLayers = "mla_layers", rdaLayers = "rda_layers"
    }
  }

  let modelType: String
  let hiddenSize: Int
  let layers: Int
  let streams: Int
  let context: Int
  let qRank: Int
  let kvRank: Int
  let extraKeyWidth: Int
  let noPE: Bool
  let outputGate: Bool
  let activation: String
  let beta: Float
  let linearBeta: Float
  let denseLayers: Int
  let moeFrequency: Int
  let experts: Int
  let topK: Int
  let sharedExperts: Int
  let router: String
  let renormalize: Bool
  let rda: RDA
  let steering: Raon1MiniActivationSteering

  enum CodingKeys: String, CodingKey {
    case modelType = "model_type", hiddenSize = "hidden_size", layers = "num_hidden_layers"
    case streams = "raon_mhc_streams", context = "max_position_embeddings"
    case qRank = "q_lora_rank", kvRank = "kv_lora_rank", extraKeyWidth = "qk_rope_head_dim"
    case noPE = "mla_use_nope", outputGate = "mla_use_output_gate"
    case activation = "hidden_act", beta = "activation_situ_beta", linearBeta = "activation_situ_linear_beta"
    case denseLayers = "first_k_dense_replace", moeFrequency = "moe_layer_freq"
    case experts = "num_experts", topK = "num_experts_per_token", sharedExperts = "num_shared_experts"
    case router = "moe_router_activation_func", renormalize = "moe_renormalize"
    case rda = "rda_config", steering = "reasoning_effort_steering"
  }

  static func load(_ data: Data) throws -> Self {
    let config = try JSONDecoder().decode(Self.self, from: data)
    let mla = config.rda.mlaLayers
    let rda = config.rda.rdaLayers
    let schedule = mla + rda
    guard config.modelType == "raon1_mini", config.streams == 4,
      config.hiddenSize == 2_560, config.layers == 25, config.context == 262_144,
      config.qRank == 576, config.kvRank == 512, config.extraKeyWidth == 64,
      config.noPE, config.outputGate, config.activation == "situ", config.beta == 4, config.linearBeta == 25,
      config.denseLayers == 1, config.moeFrequency == 1, config.experts == 128, config.topK == 6,
      config.sharedExperts == 1, config.router == "sigmoid", config.renormalize,
      config.rda.heads == 40, config.rda.headDimension == 128, config.rda.convolution == 4,
      config.rda.fullRankGate, config.rda.gateLowerBound == -5,
      mla == [4, 8, 12, 16, 20, 24, 25], schedule.sorted() == Array(1...config.layers),
      config.steering.layers.allSatisfy({ (config.denseLayers..<config.layers).contains($0) })
    else { throw raonInvalid("Unsupported Raon-1 Mini architecture or layer schedule.") }
    return config
  }

  var compressedKVBytesPerToken: Int { rda.mlaLayers.count * (kvRank + extraKeyWidth) * 2 }

  var fixedRecurrentBytes: Int {
    let state = rda.heads * rda.headDimension * rda.headDimension * 4
    let history = 3 * rda.heads * rda.headDimension * (rda.convolution - 1) * 2
    return rda.rdaLayers.count * (state + history)
  }

  func cacheBytes(tokens: Int) throws -> UInt64 {
    guard (1...context).contains(tokens) else { throw raonInvalid("Raon-1 Mini context is outside the supported range.") }
    return UInt64(compressedKVBytesPerToken) * UInt64(tokens) + UInt64(fixedRecurrentBytes)
  }
}

struct Raon1MiniActivationSteering: Decodable, Sendable {
  /// Authoritative thinking-off steering strength from KRAFTON's pinned `modeling_raon1_mini.py`
  /// (`NO_THINKING_ALPHA = 0.1`) and `README.md` when `config.json`'s `none` entry is `0` or omitted.
  static let noThinkingAlpha: Float = 0.1

  enum Effort: String, CaseIterable, Sendable {
    case none, low, medium, high, xhigh, max
  }

  let layers: [Int]
  let defaultEffort: Effort
  private let alpha: [String: Float]

  enum CodingKeys: String, CodingKey { case layers, alpha, defaultEffort = "default" }

  init(from decoder: any Decoder) throws {
    let fields = try decoder.container(keyedBy: CodingKeys.self)
    layers = try fields.decode([Int].self, forKey: .layers)
    let rawDefault = try fields.decode(String.self, forKey: .defaultEffort)
    guard let effort = Effort(rawValue: rawDefault), effort != .none else {
      throw raonInvalid("Raon steering needs a supported default effort.")
    }
    defaultEffort = effort
    var alphas = try fields.decode([String: Float].self, forKey: .alpha)
    if alphas["none"] == nil { alphas["none"] = 0 }
    guard Set(alphas.keys) == Set(Effort.allCases.map(\.rawValue)),
      alphas.values.allSatisfy({ $0.isFinite && (0...1).contains($0) }),
      !layers.isEmpty, Set(layers).count == layers.count, layers.allSatisfy({ $0 >= 0 })
    else { throw raonInvalid("Raon steering has invalid coefficients or layer IDs.") }
    alpha = alphas
  }

  /// Parse request effort once and carry the returned value through the forward.
  /// Matches KRAFTON's pinned `modeling_raon1_mini.py`: `"none"` uses `alpha["none"]` when above 0,
  /// else `noThinkingAlpha` (0.1); `"max"` is 0.0 (unsteered).
  func coefficient(for requested: String?) throws -> Float {
    let key = (requested ?? defaultEffort.rawValue).lowercased()
    guard let value = alpha[key] else {
      throw raonInvalid("Unknown Raon reasoning effort.")
    }
    if key == Effort.none.rawValue {
      return value > 0 ? value : Self.noThinkingAlpha
    }
    return value
  }

  func apply(_ branch: MLXArray, direction: MLXArray, at layer: Int, alpha: Float) throws -> MLXArray {
    guard layers.contains(layer), alpha != 0 else { return branch }
    guard branch.ndim > 0, direction.shape == [branch.dim(-1)], alpha.isFinite, (0...1).contains(alpha) else {
      throw raonInvalid("Raon steering direction or coefficient is invalid.")
    }
    return (branch.asType(.float32) + direction.asType(.float32) * alpha).asType(branch.dtype)
  }
}

enum SiTUActivation {
  static func apply(gate: MLXArray, value: MLXArray, beta: Float = 4, linearBeta: Float = 25) -> MLXArray {
    let g = gate.asType(.float32)
    let v = value.asType(.float32)
    return ((beta * tanh(g / beta) * sigmoid(g)) * (linearBeta * tanh(v / linearBeta))).asType(value.dtype)
  }
}

enum Raon1MiniRDALayer {
  /// One post-convolution step, with prepared q/k/v at [heads, width] and V-first state [heads, V, K].
  static func step(query: MLXArray, key: MLXArray, value: MLXArray, memory: MLXArray,
    logDecay: MLXArray, beta: MLXArray, delta: MLXArray
  ) throws -> (output: MLXArray, memory: MLXArray) {
    guard key.ndim == 2, value.ndim == 2, query.shape == key.shape, logDecay.shape == key.shape,
      key.dim(0) == value.dim(0), beta.shape == [key.dim(0)], delta.shape == beta.shape,
      memory.shape == [key.dim(0), value.dim(1), key.dim(1)] else {
      throw raonInvalid("Raon RDA step received incompatible head or state shapes.")
    }
    let k = key.asType(.float32).expandedDimensions(axis: -2)
    let q = query.asType(.float32).expandedDimensions(axis: -2)
    let logits = beta.asType(.float32)
    let erase = sigmoid(logits).expandedDimensions(axis: -1)
    let write = sigmoid(logits + delta.asType(.float32)).expandedDimensions(axis: -1)
    let decayed = memory.asType(.float32) * exp(logDecay.asType(.float32)).expandedDimensions(axis: -2)
    let predicted = sum(decayed * k, axis: -1)
    let correction = write * value.asType(.float32) - erase * predicted
    let next = decayed + correction.expandedDimensions(axis: -1) * k
    return (sum(next * q, axis: -1).asType(value.dtype), next)
  }
}

enum Raon1MiniGatedMLA {
  /// One absorbed-MLA head over its available prefix. `query` has already absorbed the KV
  /// up-projection. The extra key channel is scored independently without rotary encoding.
  static func forward(query: MLXArray, extraQuery: MLXArray, latent: MLXArray, extraKey: MLXArray,
    unembed: MLXArray, gate: MLXArray, scale: Float
  ) throws -> MLXArray {
    guard query.ndim == 2, query.dim(0) == 1, extraQuery.ndim == 2, extraQuery.dim(0) == 1,
      latent.ndim == 2, extraKey.ndim == 2, latent.dim(0) > 0, latent.dim(0) == extraKey.dim(0),
      query.dim(1) == latent.dim(1), extraQuery.dim(1) == extraKey.dim(1),
      unembed.ndim == 2, unembed.dim(0) == latent.dim(1),
      gate.shape == [1, unembed.dim(1)], scale.isFinite, scale > 0
    else { throw raonInvalid("Raon MLA step received incompatible latent, extra-key or gate shapes.") }
    let scores = matmul(query, latent.transposed()) + matmul(extraQuery, extraKey.transposed())
    let context = matmul(matmul(softmax(scores * scale, axis: -1, precise: true), latent), unembed)
    return context * sigmoid(gate)
  }
}

struct Raon1MiniDFlash2TapContract: Sendable {
  struct Tap {
    let layer: Int
    /// [batch, tokens, streams, hidden]
    let features: MLXArray
  }

  let layers: [Int]
  let hidden: Int
  let featureWidth: Int
  let window: Int
  let ropeTheta: Float
  let streams = 4

  init(configuration: Data, target: Raon1MiniConfiguration) throws {
    struct Draft: Decodable {
      struct Features: Decodable {
        let target_layer_ids: [Int]
        let target_embedding_size: Int
        let target_streams_per_layer: Int
        let target_feature_size: Int
        let swa_window_size: Int
        let use_swa: Bool
      }
      struct Rope: Decodable {
        let rope_theta: Float
        let rope_type: String
      }
      let architectures: [String]
      let dflash_config: Features
      let rope_parameters: Rope
    }
    let draft = try JSONDecoder().decode(Draft.self, from: configuration)
    let config = draft.dflash_config
    guard draft.architectures.contains("DFlash2DraftModel"), config.target_layer_ids == [1, 6, 11, 16, 21],
      config.target_embedding_size == target.hiddenSize, config.target_streams_per_layer == target.streams,
      config.target_feature_size == 51_200, config.use_swa, (1...target.context).contains(config.swa_window_size),
      draft.rope_parameters.rope_type == "default", draft.rope_parameters.rope_theta.isFinite,
      draft.rope_parameters.rope_theta > 1
    else { throw raonInvalid("The Raon draft has unsupported taps, sliding window or RoPE.") }
    layers = config.target_layer_ids
    hidden = target.hiddenSize
    featureWidth = config.target_feature_size
    window = config.swa_window_size
    ropeTheta = draft.rope_parameters.rope_theta
  }

  func packedFeatures(_ taps: [Tap]) throws -> MLXArray {
    guard taps.map(\.layer) == layers, let first = taps.first?.features, first.ndim == 4,
      first.dim(2) == streams, first.dim(3) == hidden,
      taps.allSatisfy({ $0.features.shape == first.shape && $0.features.dtype == first.dtype }) else {
      throw raonInvalid("Raon DFlash2 expects ordered four-stream taps and the declared feature projection.")
    }
    let retained = min(first.dim(1), window)
    guard retained > 0 else { throw raonInvalid("Raon DFlash2 has no committed context features.") }
    let tail = (first.dim(1) - retained)..<first.dim(1)
    let flat = taps.map { $0.features[0..., tail, 0..., 0...].reshaped([first.dim(0), retained, streams * hidden]) }
    return concatenated(flat, axis: -1)
  }

  func project(_ taps: [Tap], weight: MLXArray) throws -> MLXArray {
    guard weight.shape == [hidden, featureWidth] else {
      throw raonInvalid("Raon DFlash2 projection has an incompatible weight shape.")
    }
    return matmul(try packedFeatures(taps), weight.transposed())
  }

  func rotateDraft(_ input: MLXArray, position: Int) throws -> MLXArray {
    guard input.ndim >= 3, input.dim(-1) > 0, input.dim(-1).isMultiple(of: 2),
      (0...Int(Int32.max)).contains(position) else {
      throw raonInvalid("Raon DFlash2 RoPE received invalid dimensions or position.")
    }
    return MLXFast.RoPE(input, dimensions: input.dim(-1), traditional: false, base: ropeTheta, scale: 1, offset: position)
  }
}

/// Small algorithm fixture with explicit tensors and no checkpoint loading.
enum NativeRaon1MiniModel {
  static func syntheticCPUForward() throws -> MLXArray {
    try Device.withDefaultDevice(.cpu) {
      let row = MLXArray([Float(1), 0], [1, 2])
      let zeros = MLXArray.zeros([1, 2], dtype: .float32)
      let rda = try Raon1MiniRDALayer.step(query: row, key: row, value: row,
        memory: MLXArray.zeros([1, 2, 2], dtype: .float32), logDecay: zeros,
        beta: MLXArray([Float(0)]), delta: MLXArray([Float(0)]))
      let mla = try Raon1MiniGatedMLA.forward(query: row, extraQuery: zeros, latent: row, extraKey: zeros,
        unembed: MLXArray([Float(1), 0, 0, 1], [2, 2]), gate: zeros, scale: 0.5)
      let result = SiTUActivation.apply(gate: rda.output, value: mla)
      eval(result)
      return result
    }
  }
}

private func raonInvalid(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_model", message: message)
}
