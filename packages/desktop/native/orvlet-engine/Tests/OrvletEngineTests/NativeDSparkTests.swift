// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// DSpark speculation (specs/orvlet-engine-dspark-speculation-row1583.md) with tiny synthetic models.
@Suite(.serialized) struct NativeDSparkTests {
  init() { MetalLibraryAnchor.register }

  /// A backbone whose proposals follow a known continuation, with a deliberate wrong token at some
  /// positions, so acceptance is neither zero nor total. Vocabulary 64, hidden 4.
  final class ScriptedBackbone: NativeDSparkBackbone {
    let promptCount: Int, expected: [Int], proposalCount: Int
    private(set) var contextLength = 0
    private(set) var proposals = 0
    init(promptCount: Int, expected: [Int], proposalCount: Int) {
      self.promptCount = promptCount; self.expected = expected; self.proposalCount = proposalCount
    }
    func commit(_ features: MLXArray) throws { contextLength += features.dim(0) }
    func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDSparkBlock {
      proposals += 1
      let index = Swift.max(0, contextLength - promptCount)  // anchor is expected[index]
      var rows: [Float] = []
      for k in 0 ..< proposalCount {
        var token = index + 1 + k < expected.count ? expected[index + 1 + k] : 0
        if (index + k) % 3 == 2 { token = (token + 7) % 64 }
        var row = [Float](repeating: 0, count: 64)
        row[token] = 10
        rows += row
      }
      return NativeDSparkBlock(hidden: MLXArray.zeros([proposalCount, 4]), logits: MLXArray(rows, [proposalCount, 64]))
    }
  }

  static func head(confidence: Float = 2.0, calibration: NativeDSparkCalibration = .init()) throws -> NativeDSparkHead {
    try NativeDSparkHead(w1: MLXArray.zeros([64, 4]), w2: MLXArray.zeros([4, 64]),
      confidenceWeights: MLXArray.zeros([8]), confidenceBias: confidence, calibration: calibration)
  }

  static let flatProfile = try! NativeDSparkThroughputProfile(points: [.init(batch: 1, stepsPerSecond: 100)])

  // MARK: Equivalence

  @Test func greedyOutputEqualsPlainDecodingAndReportsStatistics() throws {
    let model = try NativeDFlashTests.targetModel()
    let prompt = (0 ..< 20).map { ($0 * 7 + 3) % 60 }
    let count = 30
    let expected = try NativeDFlashTests.plainGreedy(model, prompt: prompt, count: count + 8)
    let cache = try model.newCache(parameters: nil)
    let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [0, 2])
    let backbone = ScriptedBackbone(promptCount: prompt.count, expected: expected, proposalCount: 4)
    var iterator = try NativeDSparkIterator(prompt: prompt, target: target, backbone: backbone,
      head: Self.head(), profile: Self.flatProfile, maxTokens: count, prefillChunk: 7)
    var produced: [Int] = []
    while let token = iterator.next() { produced.append(token) }
    #expect(produced == Array(expected.prefix(count)))
    let stats = iterator.statistics
    #expect(stats.rounds > 0)
    #expect(stats.acceptedTokens > 0)
    #expect(stats.acceptedTokens < stats.draftedTokens)
    #expect(stats.tokensPerTargetCall > 1)
    #expect(stats.emittedTokens == produced.count - 1)  // the prompt-boundary token is not a round
    #expect(stats.acceptedLengthHistogram.values.reduce(0, +) == stats.rounds)
    #expect(stats.positionAcceptance(0) >= stats.positionAcceptance(3) || stats.positionVerified[3] == 0)
    let telemetry = try #require(iterator.speculativeDecodingTelemetry)
    #expect(telemetry.acceptedDraftTokenCount == stats.acceptedTokens)
    #expect(telemetry.rejectedDraftTokenCount == stats.draftedTokens - stats.acceptedTokens)
    // Verified positions only: target and backbone agree and hold everything but the pending token.
    #expect(iterator.targetOffset == iterator.backboneContextLength)
    #expect(iterator.targetOffset == prompt.count + produced.count - 1)
  }

  @Test func randomDraftStillMatchesPlainDecodingWithRealDFlashBackbone() throws {
    let model = try NativeDFlashTests.targetModel()
    let prompt = (0 ..< 12).map { ($0 * 5 + 1) % 60 }
    let expected = try NativeDFlashTests.plainGreedy(model, prompt: prompt, count: 16)
    let configuration = try NativeDFlashDraftConfiguration.parse(NativeDFlashTests.draftConfig(), target: NativeDFlashTests.targetShape)
    let weights = try NativeDFlashDraftWeights(arrays: NativeDFlashTests.randomWeights(configuration, seed: 5), configuration: configuration)
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: configuration.targetLayerIDs)
    let backbone = NativeDSparkDFlashBackbone(runtime: NativeDFlashDraftRuntime(weights: weights))
    MLXRandom.seed(9)
    let head = try NativeDSparkHead(w1: MLXRandom.normal([64, 8]) * 0.1, w2: MLXRandom.normal([8, 64]) * 0.1,
      confidenceWeights: MLXRandom.normal([32 + 8]) * 0.1, confidenceBias: 0.5)
    var iterator = try NativeDSparkIterator(prompt: prompt, target: target, backbone: backbone, head: head,
      profile: Self.flatProfile, maxTokens: 16)
    var produced: [Int] = []
    while let token = iterator.next() { produced.append(token) }
    #expect(produced == expected)
    #expect(iterator.statistics.draftedTokens > 0)
    #expect(iterator.targetOffset == iterator.backboneContextLength)
  }

  @Test func cancelledRequestStopsWithoutEmitting() async throws {
    let model = try NativeDFlashTests.targetModel()
    let box = NativeUncheckedBox(value: model)
    let task = Task { () -> Int? in
      let model = box.value
      let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [0, 2])
      let backbone = ScriptedBackbone(promptCount: 3, expected: [1, 2, 3, 4, 5], proposalCount: 3)
      var iterator = try NativeDSparkIterator(prompt: [1, 2, 3], target: target, backbone: backbone,
        head: Self.head(), profile: Self.flatProfile, maxTokens: 8)
      withUnsafeCurrentTask { $0?.cancel() }
      return iterator.next()
    }
    #expect(try await task.value == nil)
  }

  // MARK: Scheduler

  @Test func schedulerFollowsThroughputProfile() throws {
    let survival: [Float] = [0.9, 0.8, 0.6, 0.3, 0.1]
    // Flat profile: every extra token only adds expected acceptance, so everything is admitted.
    #expect(NativeDSparkScheduler.lengths(survivals: [survival], profile: Self.flatProfile) == [5])
    // Steps per second halve between batch 1 and batch 3: tokens past the break-even are not verified.
    let steep = try NativeDSparkThroughputProfile(points: [.init(batch: 1, stepsPerSecond: 100), .init(batch: 6, stepsPerSecond: 30)])
    let chosen = NativeDSparkScheduler.lengths(survivals: [survival], profile: steep)[0]
    #expect(chosen > 0 && chosen < 5)
    // The decision maximizes Theta over prefix lengths for this unimodal profile.
    func theta(_ l: Int) -> Double {
      (1 + survival.prefix(l).reduce(0) { $0 + Double($1) }) * steep.stepsPerSecond(batch: 1 + l)
    }
    let best = (0 ... 5).max { theta($0) < theta($1) }!
    #expect(chosen == best)
  }

  @Test func schedulerAllocatesAcrossRequestsByDescendingSurvival() throws {
    let steep = try NativeDSparkThroughputProfile(points: [.init(batch: 2, stepsPerSecond: 100), .init(batch: 10, stepsPerSecond: 40)])
    let lengths = NativeDSparkScheduler.lengths(survivals: [[0.95, 0.9, 0.85], [0.4, 0.2, 0.1]], profile: steep)
    #expect(lengths[0] >= lengths[1])
    #expect(lengths[0] > 0)
    // Lengths are prefixes: never longer than the supplied rows.
    #expect(lengths[0] <= 3 && lengths[1] <= 3)
  }

  @Test func survivalIsCumulativeAndCalibrationScalesConfidence() throws {
    #expect(NativeDSparkHead.survival([0.5, 0.5, 1]) == [0.5, 0.25, 0.25])
    let plain = try Self.head(confidence: 1)
    let softened = try Self.head(confidence: 1, calibration: .init(temperatures: [4]))
    let block = NativeDSparkBlock(hidden: MLXArray.zeros([2, 4]), logits: MLXArray.zeros([2, 64]))
    let a = try plain.draft(anchor: 0, block: block, count: 2).confidence
    let b = try softened.draft(anchor: 0, block: block, count: 2).confidence
    #expect(b[0] < a[0] && b[0] > 0.5)
    #expect(a[0] == b[1] || abs(a[1] - b[1]) < 1e-6)
  }

  @Test func markovBiasChangesTheBlockTokens() throws {
    var w2 = [Float](repeating: 0, count: 4 * 64)
    w2[5] = 5  // rank row 0, token 5
    var w1 = [Float](repeating: 0, count: 64 * 4)
    w1[9 * 4] = 1  // previous token 9 selects rank row 0
    let head = try NativeDSparkHead(w1: MLXArray(w1, [64, 4]), w2: MLXArray(w2, [4, 64]),
      confidenceWeights: MLXArray.zeros([8]))
    var logits = [Float](repeating: 0, count: 64)
    logits[3] = 1
    let block = NativeDSparkBlock(hidden: MLXArray.zeros([1, 4]), logits: MLXArray(logits, [1, 64]))
    #expect(try head.draft(anchor: 0, block: block, count: 1).tokens == [3])
    #expect(try head.draft(anchor: 9, block: block, count: 1).tokens == [5])
  }

  @Test func invalidProfileAndHeadAreRefused() {
    #expect(throws: CoreFailure.self) { try NativeDSparkThroughputProfile(points: []) }
    #expect(throws: CoreFailure.self) {
      try NativeDSparkHead(w1: MLXArray.zeros([64, 4]), w2: MLXArray.zeros([3, 64]), confidenceWeights: MLXArray.zeros([8]))
    }
  }
}
