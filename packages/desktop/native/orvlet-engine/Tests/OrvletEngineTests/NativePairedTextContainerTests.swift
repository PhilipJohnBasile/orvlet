// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2978 (specs/native-sampling-cache-qualification.md, "Qualified hybrid prompt
/// reuse"): which vision loads pair a text container, which requests it serves, and what
/// ends pairing. The real-weights gate (a reused reply byte-identical to the same route's
/// no-reuse reply on Qwen3.8-27B-4bit) is the receipt in
/// docs/parity-workstreams/receipts/q4-engine-2978.
@Suite struct NativePairedTextContainerTests {
  static func facts(loader: NativeModelLoader = .vision, qualifiedHybrid: Bool = true,
    promptReuseEnabled: Bool = true, slots: Int = 1, hasAdapter: Bool = false,
    hasDraft: Bool = false, paged: Bool = false,
    compiledGraphs: Bool = false, hasGPULayers: Bool = false, hasSteeringFile: Bool = false,
    streamingExperts: Bool = false) -> NativePairedTextContainer.LoadFacts {
    .init(loader: loader, qualifiedHybrid: qualifiedHybrid,
      promptReuseEnabled: promptReuseEnabled, slots: slots, hasAdapter: hasAdapter,
      hasDraft: hasDraft, paged: paged,
      compiledGraphs: compiledGraphs, hasGPULayers: hasGPULayers,
      hasSteeringFile: hasSteeringFile, streamingExperts: streamingExperts)
  }

  @Test func plainQualifiedVisionLoadPairs() {
    #expect(NativePairedTextContainer.applies(Self.facts()))
  }

  @Test func onlyVisionLoadsOfQualifiedFamiliesPair() {
    #expect(!NativePairedTextContainer.applies(Self.facts(loader: .language)))
    #expect(!NativePairedTextContainer.applies(Self.facts(loader: .gguf)))
    #expect(!NativePairedTextContainer.applies(Self.facts(qualifiedHybrid: false)))
    #expect(!NativePairedTextContainer.applies(Self.facts(promptReuseEnabled: false)))
  }

  @Test func anythingThatChangesTheRouteOrWeightsRefusesPairing() {
    #expect(!NativePairedTextContainer.applies(Self.facts(slots: 2)))
    #expect(!NativePairedTextContainer.applies(Self.facts(hasAdapter: true)))
    #expect(!NativePairedTextContainer.applies(Self.facts(hasDraft: true)))
    #expect(!NativePairedTextContainer.applies(Self.facts(paged: true)))
    #expect(!NativePairedTextContainer.applies(Self.facts(compiledGraphs: true)))
    #expect(!NativePairedTextContainer.applies(Self.facts(hasGPULayers: true)))
    #expect(!NativePairedTextContainer.applies(Self.facts(hasSteeringFile: true)))
    #expect(!NativePairedTextContainer.applies(Self.facts(streamingExperts: true)))
  }

  @Test func onlyMediaFreeChatTurnsAreServedByTheTextContainer() {
    #expect(NativePairedTextContainer.serves(hasImages: false, hasVideo: false,
      hasAudio: false, raw: false, qualification: false))
    #expect(!NativePairedTextContainer.serves(hasImages: true, hasVideo: false,
      hasAudio: false, raw: false, qualification: false))
    #expect(!NativePairedTextContainer.serves(hasImages: false, hasVideo: true,
      hasAudio: false, raw: false, qualification: false))
    #expect(!NativePairedTextContainer.serves(hasImages: false, hasVideo: false,
      hasAudio: true, raw: false, qualification: false))
    #expect(!NativePairedTextContainer.serves(hasImages: false, hasVideo: false,
      hasAudio: false, raw: true, qualification: false))
    #expect(!NativePairedTextContainer.serves(hasImages: false, hasVideo: false,
      hasAudio: false, raw: false, qualification: true))
  }

  @Test func residentAdditionsEndPairing() {
    #expect(!NativePairedTextContainer.invalidated(hasAdapter: false, hasDraft: false,
      hasMTP: false, paged: false))
    #expect(NativePairedTextContainer.invalidated(hasAdapter: true, hasDraft: false,
      hasMTP: false, paged: false))
    #expect(NativePairedTextContainer.invalidated(hasAdapter: false, hasDraft: true,
      hasMTP: false, paged: false))
    #expect(NativePairedTextContainer.invalidated(hasAdapter: false, hasDraft: false,
      hasMTP: true, paged: false))
    #expect(NativePairedTextContainer.invalidated(hasAdapter: false, hasDraft: false,
      hasMTP: false, paged: true))
  }

  /// The cross-container guard is the full reuse key: `NativePromptReuse.take` rewinds an
  /// entry only when `entry.key == key`, so the paired key must never equal the ordinary
  /// key the vision route looks up.
  @Test func pairedKeyNeverEqualsTheVisionRouteKey() {
    let base = "model/upstream/chunk:2048/fixed-boundary-v4"
    #expect(base + NativePairedTextContainer.keySuffix != base)
    #expect(!(base + NativePairedTextContainer.keySuffix).isEmpty)
  }
}
