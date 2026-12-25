// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Candidate maps, the recommendation rule and preset validation for measured GGUF layer maps
/// (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md). Fixture measurements; no model.
struct GGUFTopologyTunerV153Row1275Tests {
  private static func sample(_ rate: Double, _ digest: String) -> EngineGGUFTopologyTuner.Sample {
    var value = EngineGGUFTopologyTuner.Sample(outputTokens: 64, generationTokensPerSecond: rate, durationMs: 100)
    value.outputDigest = digest
    return value
  }

  private static func candidate(_ end: Int, rates: [Double], digests: [String], metal: UInt64, fits: Bool)
    -> EngineGGUFTopologyTuner.Candidate {
    var value = EngineGGUFTopologyTuner.Candidate(cpuLayerRanges: end == 0 ? [] : [GGUFLayerRange(start: 0, end: end)])
    value.cpuLayers = end
    value.metalWeightBytes = metal
    value.fits = fits
    value.samples = zip(rates, digests).map { sample($0, $1) }
    return value
  }

  @Test func candidateMapsAreTheDefaultThenGrowingCPUPrefixes() {
    #expect(EngineGGUFTopologyTuner.candidateMaps(layerCount: 28) == [[], [GGUFLayerRange(start: 0, end: 3)],
      [GGUFLayerRange(start: 0, end: 7)], [GGUFLayerRange(start: 0, end: 14)]])
    #expect(EngineGGUFTopologyTuner.candidateMaps(layerCount: 2) == [[], [GGUFLayerRange(start: 0, end: 1)]])
    #expect(EngineGGUFTopologyTuner.candidateMaps(layerCount: 1) == [[]])
  }

  @Test func theFastestFittingMapWithIdenticalOutputIsRecommended() {
    let reference = ["a", "b", "c"]
    let (candidates, recommended) = EngineGGUFTopologyTuner.summarize([
      Self.candidate(0, rates: [100, 101, 99], digests: reference, metal: 400, fits: false),
      Self.candidate(3, rates: [90, 91, 92], digests: reference, metal: 300, fits: true),
      Self.candidate(7, rates: [95, 96, 94], digests: ["a", "x", "c"], metal: 200, fits: true),
      Self.candidate(14, rates: [60, 61, 62], digests: reference, metal: 100, fits: true),
    ])
    #expect(recommended == [GGUFLayerRange(start: 0, end: 3)],
      "the default does not fit and the faster 7-layer map changed the output once")
    #expect(candidates.map(\.outputMatchesBaseline) == [true, true, false, true])
    #expect(candidates.map(\.medianGenerationTokensPerSecond) == [100, 91, 95, 61])
    let json = String(decoding: try! JSONEncoder().encode(candidates), as: UTF8.self)
    #expect(!json.contains("outputDigest"), "digests never enter the receipt")
  }

  @Test func theDefaultPlacementWinsWhenItFitsAndIsFastest() {
    let reference = ["a", "b", "c"]
    let (_, recommended) = EngineGGUFTopologyTuner.summarize([
      Self.candidate(0, rates: [100, 100, 100], digests: reference, metal: 400, fits: true),
      Self.candidate(3, rates: [100, 100, 100], digests: reference, metal: 300, fits: true),
    ])
    #expect(recommended == [], "a tie prefers fewer CPU layers")
  }

  /// A model over the Metal budget: the governor refuses the default placement, so there is no
  /// reference output. CPU maps stay eligible on fit and speed, and their correctness is recorded as
  /// not compared (nil), never as matching.
  @Test func aRefusedDefaultLeavesTheMapsUncomparedAndTheFastestFittingMapWins() {
    var refused = EngineGGUFTopologyTuner.Candidate(cpuLayerRanges: [])
    refused.refused = "The memory governor refused the load."
    let (candidates, recommended) = EngineGGUFTopologyTuner.summarize([
      refused,
      Self.candidate(3, rates: [50, 51, 52], digests: ["a", "b", "c"], metal: 500, fits: false),
      Self.candidate(7, rates: [40, 41, 42], digests: ["x", "y", "z"], metal: 300, fits: true),
      Self.candidate(14, rates: [30, 31, 32], digests: ["a", "b", "c"], metal: 200, fits: true),
    ])
    #expect(recommended == [GGUFLayerRange(start: 0, end: 7)], "the fastest map within the budget")
    #expect(candidates.map(\.outputMatchesBaseline) == [nil, nil, nil, nil], "nothing was compared")
    #expect(candidates.allSatisfy { $0.samples.allSatisfy { $0.matchesBaseline == nil } })
    #expect(candidates.map(\.eligible) == [false, false, true, true])
  }

  @Test func nothingIsRecommendedWhenNoCandidateFits() {
    let (_, recommended) = EngineGGUFTopologyTuner.summarize([
      Self.candidate(0, rates: [100, 100, 100], digests: ["a", "b", "c"], metal: 400, fits: false),
    ])
    #expect(recommended == nil)
  }

  @Test func aReceiptWithoutARecommendationWritesNull() throws {
    let receipt = EngineGGUFTopologyTuner.Receipt(version: "test", createdAt: "now",
      machine: .init(chip: "fixture", memoryBytes: 1, osVersion: "fixture"), model: "m.gguf",
      settings: EngineGGUFTopologyTuner.Settings(), layerCount: 28, metalBudgetBytes: 1, candidates: [], recommended: nil)
    let json = String(decoding: try JSONEncoder().encode(receipt), as: UTF8.self)
    #expect(json.contains(#""recommended":null"#), "the shared schema needs an explicit null")
    #expect(try JSONDecoder().decode(EngineGGUFTopologyTuner.Receipt.self, from: Data(json.utf8)) == receipt)
  }

  @Test func settingsNeedThreeRunsAndAPositiveBudget() {
    #expect(throws: CoreFailure.self) { try EngineGGUFTopologyTuner.Settings(runs: 2).validated() }
    #expect(throws: CoreFailure.self) { try EngineGGUFTopologyTuner.Settings(metalBudgetBytes: 0).validated() }
    #expect((try? EngineGGUFTopologyTuner.Settings().validated()) != nil)
  }

  @Test func presetsValidateTheLayerMapAndItsBinding() {
    var preset = EngineModelPreset(model: "fixture.gguf")
    preset.cpuLayerRanges = [GGUFLayerRange(start: 2, end: 4), GGUFLayerRange(start: 0, end: 1)]
    #expect(preset.problem != nil, "unsorted ranges are refused")
    preset.cpuLayerRanges = [GGUFLayerRange(start: 0, end: 3)]
    preset.gpuLayers = 4
    #expect(preset.problem != nil, "a layer map with gpuLayers is refused")
    preset.gpuLayers = nil
    #expect(preset.problem == nil)
    let binding = NativeGGUFTopologyTuningBinding(device: NativeMTPTuningBinding.currentDevice,
      modelIdentity: String(repeating: "0", count: 64), cpuLayerRanges: [GGUFLayerRange(start: 0, end: 7)], measuredAt: "now")
    preset.topologyTuning = binding
    #expect(preset.problem != nil, "the binding must name the same map")
    preset.cpuLayerRanges = [GGUFLayerRange(start: 0, end: 7)]
    #expect(preset.problem == nil)
    #expect(preset.profile.cpuLayerRanges == [GGUFLayerRange(start: 0, end: 7)] && preset.profile.topologyTuning == binding)
    #expect(binding.staleness(device: "Other / 1", modelIdentity: binding.modelIdentity) == "device")
    #expect(binding.staleness(device: binding.device, modelIdentity: String(repeating: "1", count: 64)) == "model")
  }

  @Test func indicesExpandRangesWithinTheModel() throws {
    #expect(try GGUFDeviceTopologyV153Row1275.indices([GGUFLayerRange(start: 0, end: 2), GGUFLayerRange(start: 5, end: 6)],
      layerCount: 8) == [0, 1, 5])
    #expect(throws: CoreFailure.self) { try GGUFDeviceTopologyV153Row1275.indices([GGUFLayerRange(start: 0, end: 9)], layerCount: 8) }
    #expect(try GGUFDeviceTopologyV153Row1275.indices([], layerCount: 8) == [])
  }
}
