// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// A Qwen3.5-family MTP head drafting through the DFlash 2 loop for a target without its own head
/// (specs/orvlet-engine-bonsai-speculative-decoding.md, "Borrowed MTP head"), on the tiny synthetic
/// hybrid of `NativeDFlashTests` and a random one-layer head; no weights are downloaded.
@Suite(.serialized) struct NativeMTPChainDrafterTests {
  init() { MetalLibraryAnchor.register }

  static func head(seed: UInt64) throws -> Qwen35MTPDraftModel {
    var config = try #require(try JSONSerialization.jsonObject(with: Data(NativeDFlashTests.hybridConfig.utf8)) as? [String: Any])
    config["mtp_num_hidden_layers"] = 1
    MLXRandom.seed(seed)
    let head = Qwen35MTPDraftModel(try JSONDecoder().decode(Qwen35TextConfiguration.self,
      from: JSONSerialization.data(withJSONObject: config)))
    eval(head.parameters())
    return head
  }

  /// Greedy output with the head's chained proposals equals plain greedy decoding, and the caches end
  /// where plain decoding leaves them, at one and at three proposals per round.
  @Test func chainedProposalsKeepGreedyOutput() throws {
    let model = try NativeDFlashTests.hybridModel()
    let prompt = (0 ..< 13).map { ($0 * 5 + 2) % 60 }
    let count = 22
    let (expected, plainCache) = try NativeDFlashTests.plainHybrid(model, prompt: prompt, count: count)
    let head = try Self.head(seed: 9)
    for proposals in [1, 3] {
      let cache = try model.newCache(parameters: nil)
      let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [], recurrentReplay: true,
        finalHidden: true)
      let drafter = NativeMTPChainDrafter(head: head, target: model, proposals: proposals)
      var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: drafter, temperature: 0,
        seed: 1, maxTokens: count, prefillChunk: 5, maximumProposals: proposals)
      var produced: [Int] = []
      while let token = iterator.next() { produced.append(token) }
      #expect(produced == expected, "proposals \(proposals)")
      let telemetry = try #require(iterator.speculativeDecodingTelemetry)
      #expect(telemetry.roundCount > 0)
      #expect(telemetry.draftTokenCount <= telemetry.roundCount * proposals)
      #expect(iterator.targetOffset == iterator.draftContextLength)
      NativeDFlashTests.expectSameState(cache, plainCache, "mtp proposals \(proposals)")
    }
  }

  /// The target exposes its final post-norm hidden rows, for one row and for several.
  @Test func finalHiddenFeaturesCoverEveryForwardRow() throws {
    let model = try NativeDFlashTests.hybridModel()
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [],
      finalHidden: true)
    let prefill = try target.forward([3, 4, 5, 6])
    #expect(prefill.features?.shape == [4, 32])
    let single = try target.forward([7])
    #expect(single.features?.shape == [1, 32])
    #expect(throws: CoreFailure.self) {
      _ = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [0], finalHidden: true)
    }
  }

  /// `draftTokens` for a borrowed head: 1 to 7, three by default.
  @Test func headProposalCountIsChecked() throws {
    #expect(try NativeMTPHeadDraft.proposals(nil) == 3)
    #expect(try NativeMTPHeadDraft.proposals(1) == 1)
    #expect(try NativeMTPHeadDraft.proposals(7) == 7)
    for refused in [0, 8] {
      #expect(throws: CoreFailure.self) { try NativeMTPHeadDraft.proposals(refused) }
    }
  }
}
