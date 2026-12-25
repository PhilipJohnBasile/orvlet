// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 2156: a `full_attention` DFlash 2 draft keeps every committed context row and stays
/// lossless. The released Nanbeige package is the first such draft; the synthetic model here
/// exercises the mask and retention rules without weights.
struct NativeDFlashFullAttentionRow2156Tests {
  init() { MetalLibraryAnchor.register }

  private static func fullAttentionConfig() -> Data {
    NativeDFlashTests.draftConfig { object in
      object["layer_types"] = ["full_attention", "full_attention"]
      object["sliding_window"] = nil
      object["use_sliding_window"] = false
    }
  }

  @Test func aFullAttentionDraftKeepsEveryCommittedRowAndStaysLossless() throws {
    let configuration = try NativeDFlashDraftConfiguration.parse(
      Self.fullAttentionConfig(), target: NativeDFlashTests.targetShape)
    #expect(configuration.slidingWindow == nil)
    #expect(configuration.proposals == 3)

    let model = try NativeDFlashTests.targetModel()
    let prompt = (0 ..< 20).map { ($0 * 7 + 3) % 60 }
    let count = 12
    let expected = try NativeDFlashTests.plainGreedy(model, prompt: prompt, count: count)
    let weights = try NativeDFlashDraftWeights(
      arrays: NativeDFlashTests.randomWeights(configuration, seed: 2156), configuration: configuration)
    let cache = try model.newCache(parameters: nil)
    let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: configuration.targetLayerIDs)
    let drafter = NativeDFlashDraftRuntime(weights: weights)
    var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: drafter, temperature: 0,
      seed: 1, maxTokens: count, prefillChunk: 7)
    var produced: [Int] = []
    while let token = iterator.next() { produced.append(token) }

    #expect(produced == expected)
    #expect(iterator.targetOffset == drafter.contextLength)
    // Every verified row stays in the draft context; nothing is trimmed to a window.
    #expect(drafter.retainedContext == prompt.count + produced.count - 1)
  }
}
