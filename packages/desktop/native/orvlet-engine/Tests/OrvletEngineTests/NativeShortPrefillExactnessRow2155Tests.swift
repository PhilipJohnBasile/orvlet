// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2155: prefill passes of 128 tokens or fewer give bit-identical logits however they are split,
/// so a cached-turn follow-up stays identical to a single cold prefill
/// (specs/orvlet-engine-short-prefill-exactness-row-2155.md). The model test runs only with
/// `ORVLET_ENGINE_TEST_MODEL_HOME` (Qwen3-0.6B-4bit, local).
@Suite(.serialized) struct NativeShortPrefillExactnessRow2155Tests {
  init() { MetalLibraryAnchor.register }

  static let repository = "mlx-community/Qwen3-0.6B-4bit"

  @Test func admissionRefusesAnythingLongerThanTheExactnessBound() {
    for tokens in [1, 2, 8, 64, 127, 128] {
      let splits = NativeShortPrefillExactness.canonicalSplits(tokens: tokens)
      #expect(!splits.isEmpty)
      for split in splits {
        #expect(NativeShortPrefillExactness.admits(tokens: tokens, split: split), "\(tokens) as \(split)")
        #expect(split.reduce(0, +) == tokens)
      }
    }
    #expect(NativeShortPrefillExactness.canonicalSplits(tokens: 128)
      == [[128], [64, 64], [32, 32, 32, 32]])
    #expect(NativeShortPrefillExactness.canonicalSplits(tokens: 7)
      == [[7], [4, 3], [2, 2, 2, 1], [1, 1, 1, 1, 1, 1, 1]])
    #expect(NativeShortPrefillExactness.canonicalSplits(tokens: 0).isEmpty)
    #expect(NativeShortPrefillExactness.canonicalSplits(tokens: 129).isEmpty)

    #expect(NativeShortPrefillExactness.admits(tokens: 100, split: [64, 36]))
    #expect(NativeShortPrefillExactness.admits(tokens: 128, split: [128]))
    #expect(!NativeShortPrefillExactness.admits(tokens: 129, split: [129]), "129 tokens leave the bound")
    #expect(!NativeShortPrefillExactness.admits(tokens: 129, split: [128, 1]),
      "a 129-token pass is never admitted, however it is split")
    #expect(!NativeShortPrefillExactness.admits(tokens: 100, split: [64, 35]),
      "the pieces must sum to the pass")
    #expect(!NativeShortPrefillExactness.admits(tokens: 100, split: [100, 0]),
      "an empty piece is not a forward")
    #expect(!NativeShortPrefillExactness.admits(tokens: 0, split: []))
    #expect(NativeShortPrefillExactness.singlePass(tokens: 100) == [100])
    #expect(NativeShortPrefillExactness.singlePass(tokens: 129) == nil)
  }

  private func load() async throws -> ModelContext? {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.repository)")
      return nil
    }
    let folder = URL(fileURLWithPath: home)
      .appendingPathComponent(".cache/huggingface/hub/models--" + Self.repository.replacingOccurrences(of: "/", with: "--"))
    guard let snapshot = HubModelFiles.snapshot(in: folder), HubModelFiles.complete(snapshot) else {
      print("skipped: \(Self.repository) must already exist in the local Hugging Face cache")
      return nil
    }
    let selected = try await LocalMLXModel.inspect(snapshot)
    return try await LLMModelFactory.shared._load(
      configuration: selected.loadConfiguration.resolved, tokenizerLoader: NativeMLXTokenizerLoader())
  }

  /// Appends `pieces` to `cache` in one forward per piece and returns the raw last row of the final
  /// forward, as float16 bytes.
  private func forward(_ model: any LanguageModel, cache: [KVCache], pieces: [[Int32]]) throws -> (row: [UInt8], top: Int) {
    var last: MLXArray?
    for piece in pieces {
      let output = model(LMInput.Text(tokens: MLXArray(piece)[.newAxis]), cache: cache.isEmpty ? nil : cache, state: nil)
      last = output.logits[0, -1]
      eval(last!, cache.flatMap { $0.state })
    }
    guard let last else { return ([], -1) }
    let top = argMax(last).item(Int.self)
    return (Array(last.asData(access: .copy).data), top)
  }

  /// The engine's own short-prefill path: `NativePromptBoundary` forwards `tokens` in `chunks` and
  /// returns the raw last row of its final forward.
  private func boundaryRow(_ model: any LanguageModel, cache: [KVCache], tokens: [Int32], chunks: [Int]) throws
    -> (row: [UInt8], top: Int) {
    guard let schedule = NativePromptSchedule(chunks) else { return ([], -1) }
    let boundary = NativePromptBoundary(model, schedule: schedule)
    let result = try boundary.prepare(LMInput(tokens: MLXArray(tokens)), cache: cache, state: nil,
      prefill: .init(stepSize: 2048, chunking: .remainder))
    guard case .logits(let output) = result, output.logits.ndim == 3, output.logits.dim(1) > 0 else {
      return ([], -1)
    }
    let row = output.logits[0, -1]
    eval(row, cache.flatMap { $0.state })
    return (Array(row.asData(access: .copy).data), argMax(row).item(Int.self))
  }

  private func bits(_ row: [UInt8]) -> String {
    SHA256.hash(data: Data(row)).map { String(format: "%02x", $0) }.joined()
  }

  @Test func theShapeStableFloorIsTheSmallestPieceThatDoesNotMoveTheRow() {
    // Measured on Qwen3-0.6B-4bit (spec): pieces of 33 rows or more reproduce the reference row.
    #expect(NativeShortPrefillPad.shapeStableRows == 33)
    #expect(NativeShortPrefillPad.padding(for: 32, cache: [KVCacheSimple()]) == 1)
    #expect(NativeShortPrefillPad.padding(for: 1, cache: [KVCacheSimple()]) == 32)
    #expect(NativeShortPrefillPad.padding(for: 33, cache: [KVCacheSimple()]) == 0)
    // Only a trimmable cache is padded.
    #expect(NativeShortPrefillPad.padding(for: 1, cache: [MambaCache()]) == 0)
  }

  @Test func shortFollowUpsAreBitIdenticalHoweverThePassIsSplit() async throws {
    guard let context = try await load() else { return }
    let prefixTokens: [Int32] = (0..<64).map { Int32(1000 + $0) }
    let passTokens: [Int32] = (0..<100).map { Int32(5000 + $0) }
    let all = prefixTokens + passTokens
    // Every canonical split plus the shapes the pinned runtime used to round apart: a piece of 32 or
    // fewer rows, and a one-token tail.
    let splits = NativeShortPrefillExactness.canonicalSplits(tokens: passTokens.count)
      + [[64, 36], [33, 33, 34], [99, 1], [1, 99], [10, 10, 10, 10, 10, 10, 10, 10, 10, 10]]
    struct Run: Sendable { let hashes: [String]; let tops: [Int] }
    let run: Run = try {
      let model = context.model
      func freshCache() throws -> [KVCache] { try model.newCache(parameters: nil) }
      var hashes: [String] = [], tops: [Int] = []
      // The reference: the whole 164-token conversation in one cold forward.
      let cold = try boundaryRow(model, cache: try freshCache(), tokens: all, chunks: [all.count])
      hashes.append(bits(cold.row)); tops.append(cold.top)
      // The cached follow-up: the prefix is already in the cache, the 100-token pass is split.
      for split in splits {
        let cache = try freshCache()
        _ = try forward(model, cache: cache, pieces: [prefixTokens])
        let followUp = try boundaryRow(model, cache: cache, tokens: passTokens, chunks: split)
        hashes.append(bits(followUp.row)); tops.append(followUp.top)
      }
      return Run(hashes: hashes, tops: tops)
    }()
    let unique = Set(run.hashes)
    #expect(unique.count == 1,
      "every split of a 100-token pass must reproduce the cold row bit for bit; got \(run.hashes)")
    #expect(Set(run.tops).count == 1, "the greedy token must not move with the split: \(run.tops)")
    let summary = unique.count == 1 ? "bit-identical" : "\(unique.count) distinct rows"
    print("[row 2155] 164-token cold forward vs 64-token prefix + 100-token pass in \(splits.count) splits:"
      + " \(summary) (\(run.hashes.first ?? "-")) top \(run.tops.first ?? -1), splits \(splits)")
  }
}
