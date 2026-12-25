// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Contract tests for the hybrid MoE manifest (specs/orvlet-engine-hybrid-moe-lookaside.md).

import Foundation
import Testing
@testable import OrvletEngine

@Suite("Hybrid MoE manifest")
struct NativeHybridMoEManifestTests {
  /// Real Mistral-Large-4 tensor-name shapes, trimmed to two layers and four experts.
  static let names = [
    "layers.0.feed_forward.w1.weight",
    "layers.1.gate.weight",
    "layers.1.shared_experts.w1.weight",
    "layers.1.experts.0.w1.weight",
    "layers.1.experts.1.w1.weight",
    "layers.1.experts.2.w1.weight",
    "layers.1.experts.3.w1.weight",
    "layers.2.gate.weight",
    "layers.2.experts.0.w1.weight",
    "layers.2.experts.1.w1.weight",
    "layers.2.experts.2.w1.weight",
    "layers.2.experts.3.w1.weight",
    "mtp_dspark.autoregressive_head.output.weight",
  ]

  static func manifest(
    kept: String = "[0,2]",
    topK: Int = 2,
    perLayer: String = "null",
    source: String? = nil,
    overrides: String = "[]"
  ) -> Data {
    let sourceField = source.map { "\"sourceSHA256\": \"\($0)\"," } ?? ""
    return Data("""
    {"version":1,"totalExperts":4,"keptExperts":\(kept),"perLayerKeptExperts":\(perLayer),
     "renormalizeRouter":true,"topK":\(topK),"sharedExperts":1,
     "quantization":{"default":{"bits":2,"groupSize":64},"overrides":\(overrides)},
     \(sourceField)"baseArch":"mistral_large4"}
    """.utf8)
  }

  @Test func acceptsAValidManifestAndGathersTheRouter() throws {
    let manifest = try NativeHybridMoEManifest.load(data: Self.manifest(), tensorNames: Self.names)
    #expect(manifest.keptExperts == [0, 2])
    #expect(manifest.keptExperts(for: 1) == [0, 2])
    #expect(try manifest.gatheredRouterLogits([10, 20, 30, 40], layer: 1) == [10, 30])
    let probabilities = try manifest.routerProbabilities([0, 0, 0, 100], layer: 2)
    // Softmax over the kept experts only: 100 is dropped, so both kept logits tie at 0.5.
    #expect(probabilities.count == 2)
    #expect(abs(probabilities[0] - 0.5) < 1e-6)
    #expect(abs(probabilities[1] - 0.5) < 1e-6)
  }

  @Test func perLayerKeptExpertsOverrideTheUniformList() throws {
    let manifest = try NativeHybridMoEManifest.load(
      data: Self.manifest(perLayer: "{\"2\":[1,3]}"), tensorNames: Self.names)
    #expect(manifest.keptExperts(for: 1) == [0, 2])
    #expect(manifest.keptExperts(for: 2) == [1, 3])
    #expect(try manifest.gatheredRouterLogits([1, 2, 3, 4], layer: 2) == [2, 4])
  }

  @Test func refusesUnsortedDuplicatedOrOutOfRangeExperts() {
    #expect(throws: NativeHybridMoEManifest.ManifestError.keptExpertsNotSortedUnique) {
      try NativeHybridMoEManifest.load(data: Self.manifest(kept: "[2,0]"), tensorNames: Self.names)
    }
    #expect(throws: NativeHybridMoEManifest.ManifestError.keptExpertsNotSortedUnique) {
      try NativeHybridMoEManifest.load(data: Self.manifest(kept: "[0,0]"), tensorNames: Self.names)
    }
    #expect(throws: NativeHybridMoEManifest.ManifestError.keptExpertOutOfRange(4)) {
      try NativeHybridMoEManifest.load(data: Self.manifest(kept: "[0,4]"), tensorNames: Self.names)
    }
    #expect(throws: NativeHybridMoEManifest.ManifestError.emptyKeptExperts) {
      try NativeHybridMoEManifest.load(data: Self.manifest(kept: "[]", topK: 1), tensorNames: Self.names)
    }
  }

  @Test func refusesTopKAboveTheKeptSet() {
    #expect(throws: NativeHybridMoEManifest.ManifestError.topKExceedsKeptExperts(topK: 3, kept: 2)) {
      try NativeHybridMoEManifest.load(data: Self.manifest(topK: 3), tensorNames: Self.names)
    }
  }

  @Test func refusesAManifestWhoseKeptExpertIsMissingFromTheCheckpoint() {
    // Keep expert 3, but the fixture's layer 1 only ships experts 0...3 — remove 3 from names.
    let names = Self.names.filter { $0 != "layers.1.experts.3.w1.weight" }
    #expect(throws: NativeHybridMoEManifest.ManifestError.layerExpertMismatch(layer: 1, missing: [3])) {
      try NativeHybridMoEManifest.load(data: Self.manifest(kept: "[0,3]"), tensorNames: names)
    }
  }

  @Test func refusesAnExpertCountThatDisagreesWithTheCheckpoint() {
    #expect(throws: NativeHybridMoEManifest.ManifestError.expertCountMismatch(declared: 4, found: 5)) {
      let names = Self.names + ["layers.1.experts.4.w1.weight"]
      try NativeHybridMoEManifest.load(data: Self.manifest(), tensorNames: names)
    }
  }

  @Test func refusesAnUnmatchedQuantizationOverride() {
    #expect(throws: NativeHybridMoEManifest.ManifestError.unmatchedQuantizationOverride("*vision_tower*")) {
      try NativeHybridMoEManifest.load(
        data: Self.manifest(overrides: "[{\"pattern\":\"*vision_tower*\",\"bits\":4}]"),
        tensorNames: Self.names)
    }
    #expect(throws: NativeHybridMoEManifest.ManifestError.invalidQuantizationBits(0)) {
      try NativeHybridMoEManifest.load(
        data: Self.manifest(overrides: "[{\"pattern\":\"*gate*\",\"bits\":0}]"),
        tensorNames: Self.names)
    }
  }

  @Test func refusesASourceIndexMismatch() throws {
    #expect(throws: NativeHybridMoEManifest.ManifestError.sourceMismatch(
      declared: String(repeating: "a", count: 64), actual: String(repeating: "b", count: 64))) {
      try NativeHybridMoEManifest.load(
        data: Self.manifest(source: String(repeating: "a", count: 64)),
        tensorNames: Self.names,
        sourceIndexSHA256: String(repeating: "b", count: 64))
    }
    let matching = try NativeHybridMoEManifest.load(
      data: Self.manifest(source: String(repeating: "a", count: 64)),
      tensorNames: Self.names,
      sourceIndexSHA256: String(repeating: "a", count: 64))
    #expect(matching.sourceSHA256?.count == 64)
  }

  @Test func quantizationOverridesUseFirstMatchAndDefaultOtherwise() throws {
    let manifest = try NativeHybridMoEManifest.load(
      data: Self.manifest(overrides: "[{\"pattern\":\"*shared_experts*\",\"bits\":4},{\"pattern\":\"*gate*\",\"bits\":8}]"),
      tensorNames: Self.names)
    #expect(manifest.quantizationStep(for: "layers.1.shared_experts.w1.weight")?.bits == 4)
    #expect(manifest.quantizationStep(for: "layers.1.gate.weight")?.bits == 8)
    #expect(manifest.quantizationStep(for: "layers.1.experts.0.w1.weight")?.bits == 2)
    #expect(manifest.quantizationStep(for: "mtp_dspark.autoregressive_head.output.weight")?.bits == 2)
  }

  @Test func globMatchesTensorNames() {
    #expect(NativeHybridMoEManifest.glob("*experts*", matches: "layers.1.experts.0.w1.weight"))
    #expect(NativeHybridMoEManifest.glob("layers.?.gate.weight", matches: "layers.1.gate.weight"))
    #expect(!NativeHybridMoEManifest.glob("layers.?.gate.weight", matches: "layers.10.gate.weight"))
    #expect(NativeHybridMoEManifest.glob("layers.*.gate.weight", matches: "layers.10.gate.weight"))
    #expect(!NativeHybridMoEManifest.glob("*vision*", matches: "layers.1.gate.weight"))
  }
}
