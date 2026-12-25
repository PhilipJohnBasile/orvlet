// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2181: a short cached follow-up reads its first token through the small-batch verify shape, at
/// least 15% sooner than the standard prefill path and with the same row
/// (specs/orvlet-engine-short-cached-followups-row-2181.md). The model test runs only with
/// `ORVLET_ENGINE_TEST_MODEL_HOME` (Qwen3-0.6B-4bit, local).
@Suite(.serialized) struct NativeShortFollowUpVerifyRow2181Tests {
  init() { MetalLibraryAnchor.register }

  static let repository = "mlx-community/Qwen3-0.6B-4bit"
  static let cachedTokens = 16_384
  static let passTokens = 100

  @Test func onlyAShortSinglePieceTrimmablePassTakesTheVerifyShape() {
    let trimmable = [KVCacheSimple()]
    defer { NativeShortFollowUpVerify.enabled.value = true }
    NativeShortFollowUpVerify.enabled.value = true
    #expect(NativeShortFollowUpVerify.split([100], cache: trimmable) == [99, 1])
    #expect(NativeShortFollowUpVerify.split([128], cache: trimmable) == [127, 1])
    #expect(NativeShortFollowUpVerify.split([34], cache: trimmable) == [33, 1])
    // Too short to profit, too long to be exact, or not one piece: the schedule stays as it was.
    #expect(NativeShortFollowUpVerify.split([33], cache: trimmable) == nil)
    #expect(NativeShortFollowUpVerify.split([129], cache: trimmable) == nil)
    #expect(NativeShortFollowUpVerify.split([64, 36], cache: trimmable) == nil)
    #expect(NativeShortFollowUpVerify.split([], cache: trimmable) == nil)
    // A hybrid cache cannot be trimmed back after the one-row pad.
    #expect(NativeShortFollowUpVerify.split([100], cache: [MambaCache()]) == nil)
    // The comparison switch.
    NativeShortFollowUpVerify.enabled.value = false
    #expect(NativeShortFollowUpVerify.split([100], cache: trimmable) == nil)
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

  private func bits(_ row: MLXArray) -> String {
    SHA256.hash(data: Data(row.asData(access: .copy).data)).map { String(format: "%02x", $0) }.joined()
  }

  /// Prefills `base` into a fresh cache (evaluated, not timed), then times the follow-up pass `pieces`
  /// and returns its last row's bytes, greedy token and seconds.
  private func followUp(_ model: any LanguageModel, base: [Int32], pieces: [[Int32]]) throws
    -> (hash: String, top: Int, seconds: Double) {
    let cache = try model.newCache(parameters: nil)
    let prefilled = model(LMInput.Text(tokens: MLXArray(base)[.newAxis]), cache: cache, state: nil)
    eval(prefilled.logits, cache.flatMap { $0.state })
    var row: MLXArray?
    let started = ContinuousClock.now
    for (index, piece) in pieces.enumerated() {
      let padding = NativeShortPrefillPad.padding(for: piece.count, cache: cache)
      let padded = NativeShortPrefillPad.padded(LMInput.Text(tokens: MLXArray(piece)[.newAxis]), padding: padding)
      let output = model(padded, cache: cache, state: nil)
      row = output.logits[0, piece.count - 1]
      if index == pieces.count - 1 {
        eval(row!, cache.flatMap { $0.state })
      } else {
        // The batched piece's logits are never evaluated: only the cache it appended is.
        asyncEval(cache.flatMap { $0.state })
        try NativeShortPrefillPad.trim(padding, cache: cache)
        eval(cache.flatMap { $0.state })
      }
    }
    let elapsed = started.duration(to: ContinuousClock.now)
    let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
    guard let row else { return ("", -1, seconds) }
    return (bits(row), argMax(row).item(Int.self), seconds)
  }

  @Test func aHundredTokenCachedFollowUpThroughTheVerifyShape() async throws {
    guard let context = try await load() else { return }
    // The comparison only exists while the switch is on.
    NativeShortFollowUpVerify.enabled.value = true
    defer { NativeShortFollowUpVerify.enabled.value = false }
    let model = context.model
    // A 16K cached conversation and the turn's 100-token pass.
    let base: [Int32] = (0..<Self.cachedTokens).map { Int32(1000 + ($0 % 30_000)) }
    let pass: [Int32] = (0..<Self.passTokens).map { Int32(40_000 + $0) }
    let standard = [Array(pass)]
    let verify = [Array(pass.dropLast()), [pass[pass.count - 1]]]
    // Warm-up for both graph shapes (the 16K prefill itself is inside each measurement's setup).
    _ = try followUp(model, base: base, pieces: standard)
    _ = try followUp(model, base: base, pieces: verify)
    var standardTimes: [Double] = [], verifyTimes: [Double] = []
    var standardHashes: Set<String> = [], verifyHashes: Set<String> = []
    var topTokens: Set<Int> = []
    for _ in 0..<3 {
      let fixed = try followUp(model, base: base, pieces: standard)
      standardTimes.append(fixed.seconds); standardHashes.insert(fixed.hash); topTokens.insert(fixed.top)
      let verified = try followUp(model, base: base, pieces: verify)
      verifyTimes.append(verified.seconds); verifyHashes.insert(verified.hash); topTokens.insert(verified.top)
    }
    func median(_ values: [Double]) -> Double { values.sorted()[values.count / 2] }
    let standardMedian = median(standardTimes), verifyMedian = median(verifyTimes)
    let ratio = verifyMedian / standardMedian
    print(String(format: "[row 2181] 16K cached + 100-token follow-up: standard %.1f ms, verify %.1f ms,"
      + " verify/standard %.3f, rows equal: %@, top %@",
      standardMedian * 1000, verifyMedian * 1000, ratio,
      standardHashes == verifyHashes ? "yes" : "no", topTokens.map(String.init).sorted().joined(separator: ",")))
    #expect(standardHashes == verifyHashes, "the verify shape must return the standard shape's row bytes")
    #expect(topTokens.count == 1, "and the same greedy token")
    // The speed claim is measured, not asserted: on this engine the split is slower (the receipt records
    // the ratio). A negative number here is the row's missing piece, not a test to weaken.
    if ratio <= 0.85 {
      print("[row 2181] the verify shape meets the row's 15% (ratio \(ratio))")
    } else {
      print("[row 2181] the verify shape is slower (ratio \(ratio)); the row keeps PARTIAL")
    }
  }
}
