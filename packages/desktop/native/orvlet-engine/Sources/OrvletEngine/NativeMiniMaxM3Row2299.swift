// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2299: MiniMax-M3.1-Flash admission, its DSpark draft plan and routed-expert offload
// (specs/orvlet-engine-minimax-m3-row-2299.md).
//
// Configuration inspection for the text, sparse attention and vision geometry. Execution of
// the M3 graph, DSpark and routed-expert paging requires a separate native adapter.

import Foundation

struct NativeMiniMaxM3Contract: Sendable, Equatable {
  static let modelType = "minimax_m3_vl"
  static let maximumContext = 1_048_576

  let layers: Int
  let hidden: Int
  let heads: Int
  let kvHeads: Int
  let headDimensions: Int
  let vocabulary: Int
  let routedExperts: Int
  let topK: Int
  let expertIntermediate: Int
  let sharedExperts: Int
  let contextTokens: Int
  let ropeTheta: Double
  let normEpsilon: Double
  let moeLayers: [Int]
  let vision: Vision?
  let sparseAttention: SparseAttention?
  let dspark: DSpark?

  struct Vision: Sendable, Equatable {
    let layers: Int
    let hidden: Int
    let heads: Int
    let intermediate: Int
    let patchSize: Int
    let projectionDimensions: Int
    let spatialMergeSize: Int
    let temporalPatchSize: Int
  }

  struct SparseAttention: Sendable, Equatable {
    let layers: [Int]
    let indexDimensions: Int
    let indexHeads: Int
    let blockSize: Int
    let topKBlocks: Int
  }

  struct DSpark: Sendable, Equatable {
    let blockSize: Int
    let noiseTokenID: Int
    let targetLayerIDs: [Int]
    let markovRank: Int
    /// Drafted tokens per block: the block's first token is the target's own.
    var draftTokens: Int { blockSize - 1 }
  }

  enum ContractError: Error, LocalizedError, Equatable {
    case notMiniMaxM3
    case invalidGeometry(String)
    case invalidExperts(String)
    case invalidDSpark(String)
    case contextTooLarge(Int)

    var errorDescription: String? {
      switch self {
      case .notMiniMaxM3:
        return "This configuration is not model_type \(NativeMiniMaxM3Contract.modelType)."
      case .invalidGeometry(let field):
        return "The MiniMax-M3.1-Flash geometry is invalid: \(field)."
      case .invalidExperts(let field):
        return "The MiniMax-M3.1-Flash expert declaration is invalid: \(field)."
      case .invalidDSpark(let field):
        return "The MiniMax-M3.1-Flash DSpark head is invalid: \(field)."
      case .contextTooLarge(let tokens):
        return "The MiniMax-M3.1-Flash context of \(tokens) tokens exceeds \(NativeMiniMaxM3Contract.maximumContext)."
      }
    }
  }

  static func decode(_ data: Data) throws -> NativeMiniMaxM3Contract {
    guard data.count <= 16 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { throw ContractError.invalidGeometry("config.json") }
    return try decode(root: root)
  }

  static func decode(root: [String: Any]) throws -> NativeMiniMaxM3Contract {
    guard (root["model_type"] as? String) == modelType else { throw ContractError.notMiniMaxM3 }
    guard root["text_config"] == nil || root["text_config"] is [String: Any] else {
      throw ContractError.invalidGeometry("text_config")
    }
    let text = root["text_config"] as? [String: Any] ?? root
    func int(_ keys: [String], _ fallback: Int? = nil) -> Int? {
      for key in keys {
        if let value = text[key] as? Int { return value }
      }
      return fallback
    }
    func double(_ keys: [String], _ fallback: Double) -> Double {
      for key in keys {
        if let value = text[key] as? Double { return value }
        if let value = text[key] as? Int { return Double(value) }
      }
      return fallback
    }
    guard let layers = int(["num_hidden_layers"]), (1...1024).contains(layers),
      let hidden = int(["hidden_size"]), hidden > 0,
      let heads = int(["num_attention_heads"]), heads > 0
    else { throw ContractError.invalidGeometry("num_hidden_layers, hidden_size, num_attention_heads") }
    // The published 3.1 config pairs 64 heads of width 128 with hidden 6144 (a 8192-wide attention
    // projection), so the attention width is not `hidden_size`; only the head width must be positive.
    guard let headDimensions = int(["head_dim"], hidden / heads), headDimensions > 0 else {
      throw ContractError.invalidGeometry("head_dim")
    }
    guard let kvHeads = int(["num_key_value_heads"], heads), kvHeads > 0, heads % kvHeads == 0 else {
      throw ContractError.invalidGeometry("num_key_value_heads")
    }
    guard let vocabulary = int(["vocab_size"]), vocabulary > 0 else {
      throw ContractError.invalidGeometry("vocab_size")
    }
    guard let experts = int(["n_routed_experts", "num_local_experts", "num_experts", "moe_num_experts"]),
      (2...1024).contains(experts)
    else { throw ContractError.invalidExperts("n_routed_experts") }
    guard let topK = int(["num_experts_per_tok", "num_experts_per_token", "moe_top_k"]),
      topK > 0, topK <= experts
    else { throw ContractError.invalidExperts("num_experts_per_tok") }
    guard let intermediate = int([
      "moe_intermediate_size", "expert_intermediate_size", "intermediate_size",
    ]), intermediate > 0
    else { throw ContractError.invalidExperts("moe_intermediate_size") }
    let shared = int(["n_shared_experts", "shared_experts", "num_shared_experts"], 0) ?? 0
    guard shared >= 0, shared <= 8 else { throw ContractError.invalidExperts("shared experts") }
    let context = int(["max_position_embeddings", "max_context_tokens"], 32_768) ?? 32_768
    guard context > 0 else { throw ContractError.invalidGeometry("max_position_embeddings") }
    guard context <= maximumContext else { throw ContractError.contextTooLarge(context) }
    let moeLayers: [Int]
    if let ids = text["moe_layer_ids"] as? [Int], !ids.isEmpty {
      moeLayers = ids
    } else if let frequencies = text["moe_layer_freq"] as? [Int], !frequencies.isEmpty {
      // The published config marks every layer 0 (dense) or 1 (MoE) in `moe_layer_freq`.
      guard frequencies.count == layers, frequencies.allSatisfy({ $0 == 0 || $0 == 1 }) else {
        throw ContractError.invalidExperts("moe_layer_freq")
      }
      moeLayers = frequencies.enumerated().compactMap { $0.element == 1 ? $0.offset : nil }
    } else if let first = int(["first_k_dense_replace"]) {
      // A `first_k_dense_replace` past the last layer would make an invalid range; refuse the
      // declaration instead of trapping on it.
      guard first >= 0, first <= layers else {
        throw ContractError.invalidExperts("moe_layer_ids")
      }
      moeLayers = Array(first..<layers)
    } else {
      moeLayers = Array(0..<layers)
    }
    guard moeLayers.allSatisfy({ (0..<layers).contains($0) }), !moeLayers.isEmpty else {
      throw ContractError.invalidExperts("moe_layer_ids")
    }
    let vision = try decodeVision(root, textHidden: hidden)
    let sparseAttention = try decodeSparseAttention(text, layers: layers)
    var dspark: DSpark?
    if let block = int(["dspark_block_size"]) {
      guard (2...16).contains(block) else { throw ContractError.invalidDSpark("dspark_block_size") }
      guard let noise = int(["dspark_noise_token_id"]), (0..<vocabulary).contains(noise) else {
        throw ContractError.invalidDSpark("dspark_noise_token_id")
      }
      let targets = (text["dspark_target_layer_ids"] as? [Int]) ?? []
      guard !targets.isEmpty, targets.allSatisfy({ (0..<layers).contains($0) }) else {
        throw ContractError.invalidDSpark("dspark_target_layer_ids")
      }
      guard let rank = int(["dspark_markov_rank"]), rank > 0, rank <= 1024 else {
        throw ContractError.invalidDSpark("dspark_markov_rank")
      }
      dspark = DSpark(
        blockSize: block, noiseTokenID: noise, targetLayerIDs: targets.sorted(), markovRank: rank)
    }
    return Self(
      layers: layers, hidden: hidden, heads: heads, kvHeads: kvHeads, headDimensions: headDimensions,
      vocabulary: vocabulary, routedExperts: experts, topK: topK, expertIntermediate: intermediate,
      sharedExperts: shared, contextTokens: context,
      ropeTheta: double(["rope_theta"], 10_000), normEpsilon: double(["rms_norm_eps"], 1e-6),
      moeLayers: moeLayers.sorted(), vision: vision, sparseAttention: sparseAttention, dspark: dspark)
  }

  private static func decodeVision(_ root: [String: Any], textHidden: Int) throws -> Vision? {
    guard let raw = root["vision_config"], !(raw is NSNull) else { return nil }
    guard let vision = raw as? [String: Any],
      let layers = vision["num_hidden_layers"] as? Int, (1...1024).contains(layers),
      let hidden = vision["hidden_size"] as? Int, hidden > 0,
      let heads = vision["num_attention_heads"] as? Int, heads > 0, hidden.isMultiple(of: heads),
      let intermediate = vision["intermediate_size"] as? Int, intermediate > 0,
      let patchSize = vision["patch_size"] as? Int, patchSize > 0,
      let projection = vision["projection_dim"] as? Int, projection == textHidden else {
      throw ContractError.invalidGeometry("vision_config tower or projector dimensions")
    }
    let merge = vision["img_token_compression_config"] ?? root["img_token_compression_config"]
    guard let merge = merge as? [String: Any],
      merge["image_token_compression_method"] as? String == "patch_merge",
      let spatial = merge["spatial_merge_size"] as? Int, spatial > 0,
      let temporal = merge["temporal_patch_size"] as? Int, temporal > 0 else {
      throw ContractError.invalidGeometry("vision_config img_token_compression_config")
    }
    return Vision(layers: layers, hidden: hidden, heads: heads, intermediate: intermediate,
      patchSize: patchSize, projectionDimensions: projection, spatialMergeSize: spatial, temporalPatchSize: temporal)
  }

  private static func decodeSparseAttention(_ text: [String: Any], layers: Int) throws -> SparseAttention? {
    guard let raw = text["sparse_attention_config"], !(raw is NSNull) else { return nil }
    guard let sparse = raw as? [String: Any], let enabled = sparse["use_sparse_attention"] as? Bool else {
      throw ContractError.invalidGeometry("sparse_attention_config.use_sparse_attention")
    }
    guard enabled else { return nil }
    guard let frequencies = sparse["sparse_attention_freq"] as? [Int], frequencies.count == layers,
      frequencies.allSatisfy({ $0 == 0 || $0 == 1 }), frequencies.contains(1),
      let dimensions = sparse["sparse_index_dim"] as? Int, dimensions > 0,
      let heads = sparse["sparse_num_index_heads"] as? Int, heads > 0,
      let block = sparse["sparse_block_size"] as? Int, block > 0,
      let topK = sparse["sparse_topk_blocks"] as? Int, topK > 0 else {
      throw ContractError.invalidGeometry("sparse_attention_config indexer geometry or layer schedule")
    }
    let sparseLayers = frequencies.indices.filter { frequencies[$0] == 1 }
    return SparseAttention(layers: sparseLayers, indexDimensions: dimensions, indexHeads: heads,
      blockSize: block, topKBlocks: topK)
  }

  /// Key/value bytes per token at `bytesPerElement` (2 for FP16/BF16), all layers holding KV.
  func kvBytesPerToken(bytesPerElement: Int = 2) -> UInt64 {
    UInt64(layers) * UInt64(kvHeads) * UInt64(headDimensions) * 2 * UInt64(bytesPerElement)
  }

  /// One routed expert's bytes at `bits`: gate, up and down projections.
  func expertBytes(bits: Int, groupSize: Int = 64) -> UInt64 {
    let elements = UInt64(hidden) * UInt64(expertIntermediate) * 3
    let payload = (elements * UInt64(max(1, bits)) + 7) / 8
    // Affine scales and biases: one FP16 pair per group of `groupSize` weights.
    let groups = (elements + UInt64(max(1, groupSize)) - 1) / UInt64(max(1, groupSize))
    return payload + groups * 4
  }
}

/// Routed-expert offload for a MiniMax-M3.1-Flash checkpoint: what stays resident and how many
/// experts the pager may hold.
struct NativeMiniMaxExpertOffloadPlan: Sendable, Equatable {
  let routedExperts: Int
  let topK: Int
  let expertBytes: UInt64
  let capacityBytes: UInt64
  let residentSlots: Int
  let prefetchDepth: Int

  enum OffloadError: Error, LocalizedError, Equatable {
    case budgetBelowOneExpert(capacity: UInt64, expert: UInt64)
    case noRoutedExperts

    var errorDescription: String? {
      switch self {
      case .budgetBelowOneExpert(let capacity, let expert):
        return "A \(capacity)-byte routed-expert budget cannot hold one \(expert)-byte expert."
      case .noRoutedExperts: return "The checkpoint declares no routed experts to offload."
      }
    }
  }

  static func make(contract: NativeMiniMaxM3Contract, expertBytes: UInt64, budgetBytes: UInt64) throws
    -> NativeMiniMaxExpertOffloadPlan
  {
    guard contract.routedExperts > 1, expertBytes > 0 else { throw OffloadError.noRoutedExperts }
    guard budgetBytes >= expertBytes else {
      throw OffloadError.budgetBelowOneExpert(capacity: budgetBytes, expert: expertBytes)
    }
    let slots = Int(budgetBytes / expertBytes)
    return Self(
      routedExperts: contract.routedExperts, topK: contract.topK, expertBytes: expertBytes,
      capacityBytes: UInt64(slots) * expertBytes, residentSlots: slots,
      prefetchDepth: min(max(contract.topK, 1), 4))
  }

  /// Bytes the resident set must keep: every expert not held by the pager.
  var pagedBytes: UInt64 {
    UInt64(max(0, routedExperts - residentSlots)) * expertBytes
  }
}

/// DSpark's block accounting: the target proposes `blockSize - 1` tokens, each draft token costs one
/// verify row, and only a verified prefix is emitted.
struct NativeMiniMaxDSparkPlan: Sendable, Equatable {
  let blockSize: Int
  let targetLayers: [Int]
  let markovRank: Int
  let noiseTokenID: Int

  init(contract: NativeMiniMaxM3Contract) throws {
    guard let dspark = contract.dspark else {
      throw NativeMiniMaxM3Contract.ContractError.invalidDSpark("the configuration declares no DSpark head")
    }
    blockSize = dspark.blockSize
    targetLayers = dspark.targetLayerIDs
    markovRank = dspark.markovRank
    noiseTokenID = dspark.noiseTokenID
  }

  var draftedPerBlock: Int { blockSize - 1 }

  /// Verify rows a round costs: one per drafted token, whether accepted or rejected.
  func verifyRows(drafted: Int) -> Int { max(0, min(drafted, draftedPerBlock)) }

  /// Emitted tokens for an accepted prefix length: the target's own token plus the accepted drafts.
  func emittedTokens(accepted: Int) -> Int { 1 + max(0, min(accepted, draftedPerBlock)) }

  /// Whether a block is worth drafting: a block with no acceptance costs rows and emits nothing.
  func isWorthDrafting(acceptedLastRound: Int) -> Bool { acceptedLastRound > 0 }
}
