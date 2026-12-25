// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

enum NativeLongTailLLMRegistry {
  enum Family: String, CaseIterable, Sendable {
    case internlm3, minicpm3, telechat3, youtu_llm, klear, afm7, mellum, exaone, olmo
    case nemotron, nemotron_nas, dbrx, phi3small, phixtral, talkie, xing4_0, hrm_text, k2_horizon, raon1_mini
  }

  enum Decoder: Equatable, Sendable {
    case groupedQuery, latentAttention, routedExperts, explicitSchedule, raon
  }

  struct Descriptor: Equatable, Sendable {
    let family: Family
    let sharedDecoder: Decoder
  }

  static func descriptor(for modelType: String) -> Descriptor? {
    guard let family = Family(rawValue: modelType) else { return nil }
    let decoder: Decoder
    switch family {
    case .internlm3, .exaone, .olmo, .nemotron, .phi3small, .talkie: decoder = .groupedQuery
    case .minicpm3, .youtu_llm: decoder = .latentAttention
    case .dbrx, .mellum, .phixtral: decoder = .routedExperts
    case .telechat3, .klear, .afm7, .nemotron_nas, .xing4_0, .hrm_text, .k2_horizon: decoder = .explicitSchedule
    case .raon1_mini: decoder = .raon
    }
    return Descriptor(family: family, sharedDecoder: decoder)
  }

  struct Configuration: Decodable, Sendable {
    let modelType: String
    let hidden: Int
    let layers: Int
    let context: Int
    let vocabulary: Int
    let heads: Int
    let kvHeads: Int?
    let headDimension: Int?
    let latentRank: Int?
    let extraKeyWidth: Int?
    let experts: Int?
    let topK: Int?

    enum CodingKeys: String, CodingKey {
      case modelType = "model_type", hidden = "hidden_size", layers = "num_hidden_layers"
      case context = "max_position_embeddings", vocabulary = "vocab_size"
      case heads = "num_attention_heads", kvHeads = "num_key_value_heads", headDimension = "head_dim"
      case latentRank = "kv_lora_rank", extraKeyWidth = "qk_rope_head_dim"
      case experts = "num_experts", topK = "num_experts_per_tok"
    }

    static func loadNormalized(_ data: Data) throws -> Self {
      let config = try JSONDecoder().decode(Self.self, from: data)
      guard let descriptor = descriptor(for: config.modelType), descriptor.sharedDecoder != .raon,
        config.hidden > 0, (1...4096).contains(config.layers), config.context > 0,
        config.vocabulary > 0, config.heads > 0, (1...config.heads).contains(config.kvHeads ?? config.heads),
        config.heads.isMultiple(of: config.kvHeads ?? config.heads),
        config.headDimension.map({ $0 > 0 }) ?? config.hidden.isMultiple(of: config.heads)
      else { throw invalid("Unsupported long-tail decoder configuration.") }
      if descriptor.sharedDecoder == .latentAttention {
        guard let rank = config.latentRank, rank > 0, let extra = config.extraKeyWidth, extra > 0 else {
          throw invalid("The latent decoder needs both cache lane dimensions.")
        }
      }
      if descriptor.sharedDecoder == .routedExperts {
        guard let experts = config.experts, let topK = config.topK, experts > 0, (1...experts).contains(topK) else {
          throw invalid("The expert decoder needs a valid expert count and top-k.")
        }
      }
      return config
    }

    /// The normalized shape is an input to the adapter. Architecture-specific external schemas
    /// (for example DBRX's nested configs) must be translated by the checkpoint adapter.
    func cacheGeometry() throws -> [LayerCache] {
      switch NativeLongTailLLMRegistry.descriptor(for: modelType)?.sharedDecoder {
      case .groupedQuery, .routedExperts:
        let width = headDimension ?? hidden / heads
        return Array(repeating: .attention(heads: kvHeads ?? heads, key: width, value: width), count: layers)
      case .latentAttention:
        guard let latentRank, let extraKeyWidth else { throw invalid("The latent cache width is missing.") }
        return Array(repeating: .latent(rank: latentRank, extraKey: extraKeyWidth), count: layers)
      default:
        throw invalid("This long-tail architecture requires an explicit cache adapter.")
      }
    }
  }

  enum LayerCache: Equatable, Sendable {
    case attention(heads: Int, key: Int, value: Int)
    case latent(rank: Int, extraKey: Int)
    case recurrent(stateBytes: UInt64, historyBytes: UInt64)
    case none
  }

  struct MemoryFit: Equatable, Sendable {
    let variableKVBytes: UInt64
    let fixedRecurrentBytes: UInt64
    let totalBytes: UInt64
  }

  /// The schedule covers every logical cache slot, including repeated invocations where applicable.
  static func price(schedule: [LayerCache], slots: Int, tokens: Int, scalarBytes: Int) throws -> MemoryFit {
    guard slots > 0, schedule.count == slots, tokens > 0, [1, 2, 4].contains(scalarBytes) else {
      throw invalid("The cache schedule, context or scalar width is invalid.")
    }
    var kv: UInt64 = 0
    var fixed: UInt64 = 0
    for layer in schedule {
      switch layer {
      case let .attention(heads, key, value):
        guard heads > 0, key > 0, value > 0 else { throw invalid("Invalid attention cache geometry.") }
        let width = try add(UInt64(key), UInt64(value))
        kv = try add(kv, LocalMLXModel.checkedProduct([UInt64(heads), width, UInt64(scalarBytes), UInt64(tokens)]))
      case let .latent(rank, extraKey):
        guard rank > 0, extraKey >= 0 else { throw invalid("Invalid latent cache geometry.") }
        let width = try add(UInt64(rank), UInt64(extraKey))
        kv = try add(kv, LocalMLXModel.checkedProduct([width, UInt64(scalarBytes), UInt64(tokens)]))
      case let .recurrent(state, history):
        guard state > 0 else { throw invalid("A recurrent cache slot needs state bytes.") }
        fixed = try add(fixed, add(state, history))
      case .none:
        break
      }
    }
    return MemoryFit(variableKVBytes: kv, fixedRecurrentBytes: fixed, totalBytes: try add(kv, fixed))
  }

  /// Validate architecture-adapter output against its exact parameter manifest. Aliases are
  /// explicitly provided by the adapter so a generic sanitizer cannot erase required weights.
  static func sanitize(shapes: [String: [Int]], aliases: [String: String],
    expected: [String: [Int]]
  ) throws -> [String: String] {
    guard !expected.isEmpty, expected.values.allSatisfy({ !$0.isEmpty && $0.allSatisfy { $0 > 0 } }) else {
      throw invalid("A long-tail parameter manifest must declare positive shapes.")
    }
    var output: [String: String] = [:]
    for (source, shape) in shapes {
      let destination = aliases[source] ?? source
      guard expected[destination] == shape, output.updateValue(source, forKey: destination) == nil else {
        throw invalid("A long-tail tensor has an unknown key, incompatible shape or ambiguous alias.")
      }
    }
    guard output.count == expected.count else { throw invalid("A long-tail checkpoint is missing required tensors.") }
    return output
  }

  private static func add(_ a: UInt64, _ b: UInt64) throws -> UInt64 {
    let (result, overflow) = a.addingReportingOverflow(b)
    guard !overflow else { throw invalid("Long-tail cache geometry overflowed.") }
    return result
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}

/// Shared, small decoder primitives for a single-token fixture with an explicitly supplied prefix.
enum NativeLongTailDecoder {
  case groupedQuery(key: MLXArray, value: MLXArray)
  case latent(cache: MLXArray, up: MLXArray)
  case mixture(key: MLXArray, value: MLXArray, router: MLXArray, experts: [MLXArray], topK: Int)

  func forward(_ input: MLXArray) throws -> MLXArray {
    guard input.ndim == 2, input.dim(0) == 1, input.dim(1) > 0 else { throw Self.invalid }
    switch self {
    case let .groupedQuery(key, value):
      return input + (try Self.attention(input, key: key, value: value))
    case let .latent(cache, up):
      guard cache.ndim == 2, up.shape == [cache.dim(1), input.dim(1)] else { throw Self.invalid }
      let storage = matmul(cache, up)
      return input + (try Self.attention(input, key: storage, value: storage))
    case let .mixture(key, value, router, experts, topK):
      let width = input.dim(1)
      guard !experts.isEmpty, (1...experts.count).contains(topK),
        router.shape == [width, experts.count], experts.allSatisfy({ $0.shape == [width, width] })
      else { throw Self.invalid }
      let attended = input + (try Self.attention(input, key: key, value: value))
      let logits = matmul(attended, router)
      let selected = argSort(-logits, axis: -1)[0, 0..<topK]
      let probabilities = softmax(logits[0].take(selected, axis: 0), axis: 0)
      let outputs = concatenated(experts.map { matmul(attended, $0) }, axis: 0)
      return attended + matmul(probabilities.expandedDimensions(axis: 0), outputs.take(selected, axis: 0))
    }
  }

  private static func attention(_ query: MLXArray, key: MLXArray, value: MLXArray) throws -> MLXArray {
    guard key.ndim == 2, key.dim(0) > 0, key.dim(1) == query.dim(1), key.shape == value.shape else {
      throw invalid
    }
    let scores = matmul(query, key.transposed()) / sqrt(Float(query.dim(1)))
    return matmul(softmax(scores, axis: -1), value)
  }

  private static var invalid: CoreFailure {
    CoreFailure(code: "invalid_input", message: "Shared decoder fixture received incompatible parameter shapes.")
  }
}
