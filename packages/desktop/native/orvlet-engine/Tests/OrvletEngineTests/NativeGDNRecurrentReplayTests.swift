// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// The Gated DeltaNet-only rollback (specs/orvlet-engine-bonsai-speculative-decoding.md, "Recurrent
/// rollback") on the tiny synthetic Qwen3.5 hybrid of `NativeDFlashTests`; no weights are downloaded.
@Suite(.serialized) struct NativeGDNRecurrentReplayTests {
  init() { MetalLibraryAnchor.register }

  static func maximumGap(_ a: MLXArray, _ b: MLXArray) -> Float {
    abs(a.asType(.float32) - b.asType(.float32)).max().item(Float.self)
  }

  /// Verify a 4-row block, keep k rows by replaying only the recurrence, and compare every cache
  /// entry with the stock rollback (restore the snapshot and re-run the kept rows through the model).
  @Test func replayRebuildsTheStateAWholeModelReplayWouldReach() throws {
    let model = try NativeDFlashTests.hybridModel()
    let prompt = (0 ..< 13).map { ($0 * 5 + 2) % 60 }
    let block = [9, 40, 3, 17]
    for kept in [1, 2, 3] {
      let fast = try model.newCache(parameters: nil)
      let replaying = try NativeDFlashMLXTarget(model: model, cache: fast, layerIDs: [0, 1], recurrentReplay: true)
      #expect(replaying.replaysRecurrenceOnly)
      _ = try replaying.forward(prompt)
      _ = try replaying.forward(block)
      try replaying.rollback(keeping: kept)

      let slow = try model.newCache(parameters: nil)
      let stock = try NativeDFlashMLXTarget(model: model, cache: slow, layerIDs: [0, 1], recurrentReplay: false)
      #expect(!stock.replaysRecurrenceOnly)
      _ = try stock.forward(prompt)
      _ = try stock.forward(block)
      try stock.rollback(keeping: kept)

      #expect(replaying.offset == prompt.count + kept && stock.offset == prompt.count + kept)
      for (index, (a, b)) in zip(fast, slow).enumerated() {
        #expect(a.offset == b.offset, "kept \(kept) layer \(index) offset")
        #expect(a.state.count == b.state.count)
        for (x, y) in zip(a.state, b.state) {
          #expect(x.shape == y.shape, "kept \(kept) layer \(index) shape")
          guard x.shape == y.shape else { continue }
          let scale = Swift.max(abs(y.asType(.float32)).max().item(Float.self), 1e-6)
          let gap = Self.maximumGap(x, y) / scale
          // The recurrence is replayed with the forward's own inputs and operations; attention keeps
          // the batched verify rows where the stock path recomputes them, so only accumulation order
          // separates the two.
          print("GDN replay kept \(kept) layer \(index) relative gap \(gap)")
          #expect(gap < 1e-4, "kept \(kept) layer \(index) relative gap \(gap)")
        }
      }
    }
  }

  /// Greedy DFlash output with the replay rollback equals plain greedy decoding, with forced
  /// rejections at every position, and the caches end at the state plain decoding reaches.
  @Test func greedyOutputIsUnchangedWithReplayRollback() throws {
    let model = try NativeDFlashTests.hybridModel()
    let prompt = (0 ..< 13).map { ($0 * 5 + 2) % 60 }
    let count = 22
    let (expected, plainCache) = try NativeDFlashTests.plainHybrid(model, prompt: prompt, count: count)
    for proposals in [1, 2, 3] {
      let cache = try model.newCache(parameters: nil)
      let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [0, 1], recurrentReplay: true)
      let drafter = ReplayScriptedDrafter(sequence: prompt + expected)
      var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: drafter, temperature: 0,
        seed: 1, maxTokens: count, prefillChunk: 5, maximumProposals: proposals)
      var produced: [Int] = []
      while let token = iterator.next() { produced.append(token) }
      #expect(produced == expected, "proposals \(proposals)")
      let telemetry = try #require(iterator.speculativeDecodingTelemetry)
      #expect(telemetry.rejectedDraftTokenCount > 0 || proposals == 1)
      // Never more than `proposals` drafted tokens per round.
      #expect(telemetry.draftTokenCount <= telemetry.roundCount * proposals)
      NativeDFlashTests.expectSameState(cache, plainCache, "replay proposals \(proposals)")
    }
    // The installed captures leave ordinary decoding unchanged.
    #expect(try NativeDFlashTests.plainHybrid(model, prompt: prompt, count: count).tokens == expected)
  }

  /// Captures record nothing outside a recording forward, and a single-row forward is never recorded.
  @Test func capturesRecordOnlyMultiRowForwardsWithASink() throws {
    let model = try NativeDFlashTests.hybridModel()
    let installed = try #require(try NativeGDNRecurrentReplay.install(model: model))
    #expect(installed.replay.layers.map(\.index) == [0, 2])
    let again = try #require(try NativeGDNRecurrentReplay.install(model: model))
    #expect(!again.replaced)
    let cache = try model.newCache(parameters: nil)
    let sink = NativeGDNCaptureSink()
    _ = NativeGDNCapture.$sink.withValue(sink) { model(MLXArray([Int32(3), 4, 5], [1, 3]), cache: cache) }
    #expect(installed.replay.complete(sink, rows: 3))
    let single = NativeGDNCaptureSink()
    _ = NativeGDNCapture.$sink.withValue(single) { model(MLXArray([Int32(6)], [1, 1]), cache: cache) }
    #expect(single.convInputs.isEmpty && single.a.isEmpty && single.b.isEmpty)
  }

  /// `draftTokens` for a DFlash 2 package: 1 to `block_size - 1`, nil for the whole block.
  @Test func dflashProposalCountIsValidatedAgainstTheBlock() throws {
    let configuration = try NativeDFlashDraftConfiguration.parse(NativeDFlashTests.draftConfig(),
      target: NativeDFlashTests.targetShape)
    #expect(configuration.blockSize == 4)
    #expect(try NativeDFlashDraftPackage.proposals(nil, configuration: configuration) == 3)
    #expect(try NativeDFlashDraftPackage.proposals(1, configuration: configuration) == 1)
    #expect(try NativeDFlashDraftPackage.proposals(3, configuration: configuration) == 3)
    for refused in [0, 4, 8] {
      #expect(throws: CoreFailure.self) { try NativeDFlashDraftPackage.proposals(refused, configuration: configuration) }
    }
    // The iterator refuses a count outside its drafter's block as well.
    let model = try NativeDFlashTests.hybridModel()
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [0, 1])
    #expect(throws: CoreFailure.self) {
      _ = try NativeDFlashIterator(prompt: [1, 2, 3], target: target, drafter: ReplayScriptedDrafter(sequence: []),
        temperature: 0, seed: 1, maxTokens: 4, maximumProposals: 4)
    }
  }

  /// A DFlash 2 package is inspected as a draft-only checkpoint (files, size, content identity), and a
  /// folder that is not a package is refused by that inspection.
  @Test func draftPackageInspectionRecordsFilesAndIdentity() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("dflash-package-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try NativeDFlashTests.draftConfig().write(to: folder.appendingPathComponent("config.json"))
    try MLX.save(arrays: ["norm.weight": MLXArray.ones([32])], url: folder.appendingPathComponent("model.safetensors"))
    let selection = try await LocalMLXModel.inspectDraftPackage(folder)
    #expect(selection.files.map(\.name) == ["config.json", "model.safetensors"])
    #expect(selection.weightsBytes == selection.files.first { $0.name == "model.safetensors" }?.size)
    #expect(selection.identity.count == 64)
    #expect(try await LocalMLXModel.inspectDraftPackage(folder).identity == selection.identity)
    try selection.validate()

    let plain = FileManager.default.temporaryDirectory.appendingPathComponent("not-a-package-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: plain) }
    try Data(NativeDFlashTests.targetConfig.utf8).write(to: plain.appendingPathComponent("config.json"))
    try MLX.save(arrays: ["w": MLXArray.ones([4])], url: plain.appendingPathComponent("model.safetensors"))
    await #expect(throws: CoreFailure.self) { _ = try await LocalMLXModel.inspectDraftPackage(plain) }
  }

  /// Row 2014: a quantized `in_proj_a` is captured like a plain one (the wrapper runs the same
  /// quantized matrix product), so the replay installs and the rollback stays recurrence-only.
  /// Before row 2014 this layout was refused; this test now pins the shipped contract.
  @Test func quantizedInputProjectionsAreCaptured() throws {
    let model = try NativeDFlashTests.hybridModel()
    // Quantized per GDN module: under the pinned MLX Swift 0.32.3, `update(modules:)` throws (and
    // `quantize`'s `try!` traps the whole test process) when a quantize filter selects modules in
    // only some entries of the `layers` array, as `in_proj_a` exists only in the linear layers.
    for (path, module) in model.namedModules() where path.hasSuffix("linear_attn") {
      quantize(model: module, groupSize: 32, bits: 4, mode: .affine,
        filter: { path, module in path.contains("in_proj_a") && module is Linear })
    }
    #expect(model.namedModules().contains { path, module in path.hasSuffix("in_proj_a") && module is QuantizedLinear })
    #expect(try NativeGDNRecurrentReplay.install(model: model) != nil)
    #expect(model.namedModules().contains { path, module in
      path.hasSuffix("in_proj_a") && module is NativeGDNCaptureQuantizedLinear })
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [0, 1],
      recurrentReplay: true)
    #expect(target.replaysRecurrenceOnly)
  }
}

/// A draft that knows the target's greedy sequence and is wrong at a cycling position each round.
private final class ReplayScriptedDrafter: NativeDFlashDrafter {
  let blockSize = 4
  private(set) var contextLength = 0
  private let sequence: [Int]
  private var round = 0
  init(sequence: [Int]) { self.sequence = sequence }
  func commit(_ features: MLXArray) throws { contextLength += features.dim(0) }
  func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
    let wrong = round % 4
    round += 1
    let candidates = (0 ..< 3).map { position -> [Int] in
      let index = contextLength + 1 + position
      let right = index < sequence.count ? sequence[index] : 0
      let other = (right + 1) % 63
      return position == wrong ? [other, right] : [right, other]
    }
    return NativeDFlashProposalScores(candidates: candidates, unary: Array(repeating: [1, 0], count: 3),
      edges: [[[0, 0]], [[0, 0], [0, 0]], [[0, 0], [0, 0]]])
  }
}
