// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2299 (specs/orvlet-engine-minimax-m3-row-2299.md): MiniMax-M3.1-Flash admission, DSpark block
// accounting and routed-expert offload. Foundation only; no weights.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct NativeMiniMaxM3Row2299Tests {
  static func config(_ edit: (inout [String: Any]) -> Void = { _ in }) -> Data {
    var text: [String: Any] = [
      "num_hidden_layers": 62, "hidden_size": 6144, "num_attention_heads": 48,
      "num_key_value_heads": 8, "head_dim": 128, "vocab_size": 200_064,
      "n_routed_experts": 128, "num_experts_per_tok": 8, "moe_intermediate_size": 2048,
      "n_shared_experts": 1, "max_position_embeddings": 1_048_576,
      "first_k_dense_replace": 1, "rope_theta": 1_000_000, "rms_norm_eps": 1e-6,
      "dspark_block_size": 6, "dspark_noise_token_id": 7,
      "dspark_target_layer_ids": [3, 9, 15], "dspark_markov_rank": 64,
    ]
    edit(&text)
    return try! JSONSerialization.data(withJSONObject: ["model_type": "minimax_m3_vl", "text_config": text])
  }

  @Test func theContractDecodesTheGeometryAndTheDSparkHead() throws {
    let contract = try NativeMiniMaxM3Contract.decode(Self.config())
    #expect(contract.layers == 62)
    #expect(contract.routedExperts == 128 && contract.topK == 8)
    #expect(contract.contextTokens == 1_048_576)
    #expect(contract.moeLayers.first == 1 && contract.moeLayers.count == 61)
    #expect(contract.kvBytesPerToken() == 62 * 8 * 128 * 2 * 2)
    let dspark = try #require(contract.dspark)
    #expect(dspark.blockSize == 6 && dspark.draftTokens == 5)
    #expect(dspark.targetLayerIDs == [3, 9, 15] && dspark.markovRank == 64)
  }

  @Test func invalidDeclarationsRefuseBeforeAllocation() {
    let cases: [(String, (inout [String: Any]) -> Void)] = [
      ("heads", { $0["num_attention_heads"] = 47 }),
      ("kv heads", { $0["num_key_value_heads"] = 7 }),
      ("top-k", { $0["num_experts_per_tok"] = 129 }),
      ("experts", { $0["n_routed_experts"] = 1 }),
      ("context", { $0["max_position_embeddings"] = 1_048_577 }),
      ("moe layers", { $0["first_k_dense_replace"] = 63 }),
      ("dspark block", { $0["dspark_block_size"] = 1 }),
      ("dspark noise", { $0["dspark_noise_token_id"] = 200_064 }),
      ("dspark targets", { $0["dspark_target_layer_ids"] = [3, 99] }),
      ("dspark rank", { $0["dspark_markov_rank"] = 0 }),
    ]
    for (name, edit) in cases {
      #expect(throws: NativeMiniMaxM3Contract.ContractError.self, "\(name) refuses") {
        try NativeMiniMaxM3Contract.decode(Self.config(edit))
      }
    }
    #expect(throws: NativeMiniMaxM3Contract.ContractError.notMiniMaxM3) {
      try NativeMiniMaxM3Contract.decode(
        Data(#"{"model_type":"minimax_m2","text_config":{}}"#.utf8))
    }
  }

  @Test func publishedSparseAndVisionGeometryIsReadFromTheNestedBlocks() throws {
    let data = Self.config {
      $0["num_hidden_layers"] = 60
      $0["num_attention_heads"] = 64
      $0["num_key_value_heads"] = 4
      $0["dspark_block_size"] = nil
      $0["sparse_attention_config"] = [
        "use_sparse_attention": true, "sparse_index_dim": 128, "sparse_num_index_heads": 4,
        "sparse_topk_blocks": 16, "sparse_block_size": 128, "sparse_attention_freq": Array(repeating: 1, count: 60),
      ] as [String: Any]
    }
    var root = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    var vision: [String: Any] = [
      "num_hidden_layers": 32, "hidden_size": 1280, "num_attention_heads": 16,
      "intermediate_size": 5120, "patch_size": 14, "projection_dim": 6144,
      "img_token_compression_config": [
        "image_token_compression_method": "patch_merge", "spatial_merge_size": 2, "temporal_patch_size": 2,
      ] as [String: Any],
    ]
    root["vision_config"] = vision
    let contract = try NativeMiniMaxM3Contract.decode(root: root)
    #expect(contract.vision?.projectionDimensions == contract.hidden)
    #expect(contract.vision?.patchSize == 14 && contract.vision?.temporalPatchSize == 2)
    #expect(contract.sparseAttention?.layers == Array(0..<60))
    #expect(contract.sparseAttention?.topKBlocks == 16)
    #expect(contract.dspark == nil)

    vision["projection_dim"] = 1280
    root["vision_config"] = vision
    #expect(throws: NativeMiniMaxM3Contract.ContractError.invalidGeometry("vision_config tower or projector dimensions")) {
      try NativeMiniMaxM3Contract.decode(root: root)
    }
  }

  @Test func expertBytesArePricedFromTheGeometryAndBitWidth() throws {
    let contract = try NativeMiniMaxM3Contract.decode(Self.config())
    let four = contract.expertBytes(bits: 4)
    let two = contract.expertBytes(bits: 2)
    #expect(four > two && two > 0)
    // 3 × 6144 × 2048 weights: 4-bit payload 18,874,368 bytes plus 4 bytes per 64-weight group.
    #expect(four == (3 * 6144 * 2048 * 4 + 7) / 8 + (3 * 6144 * 2048 + 63) / 64 * 4)
  }

  @Test func theOffloadPlanKeepsWhatItCanAndPagesTheRest() throws {
    let contract = try NativeMiniMaxM3Contract.decode(Self.config())
    let expert = contract.expertBytes(bits: 4)
    let plan = try NativeMiniMaxExpertOffloadPlan.make(
      contract: contract, expertBytes: expert, budgetBytes: expert * 10)
    #expect(plan.residentSlots == 10)
    #expect(plan.capacityBytes == expert * 10)
    #expect(plan.pagedBytes == expert * 118)
    #expect(plan.prefetchDepth == 4)
    #expect(throws: NativeMiniMaxExpertOffloadPlan.OffloadError.budgetBelowOneExpert(
      capacity: expert - 1, expert: expert)) {
      try NativeMiniMaxExpertOffloadPlan.make(
        contract: contract, expertBytes: expert, budgetBytes: expert - 1)
    }
  }

  @Test func dsparkBlocksAccountEveryDraftAsOneVerifyRow() throws {
    let contract = try NativeMiniMaxM3Contract.decode(Self.config())
    let plan = try NativeMiniMaxDSparkPlan(contract: contract)
    #expect(plan.draftedPerBlock == 5)
    #expect(plan.verifyRows(drafted: 5) == 5)
    #expect(plan.verifyRows(drafted: 9) == 5, "a block never drafts past its size")
    #expect(plan.emittedTokens(accepted: 3) == 4)
    #expect(plan.emittedTokens(accepted: 5) == 6)
    #expect(!plan.isWorthDrafting(acceptedLastRound: 0))
    let noSpark = try NativeMiniMaxM3Contract.decode(Self.config { $0["dspark_block_size"] = nil })
    #expect(throws: NativeMiniMaxM3Contract.ContractError.self) {
      try NativeMiniMaxDSparkPlan(contract: noSpark)
    }
  }
}
