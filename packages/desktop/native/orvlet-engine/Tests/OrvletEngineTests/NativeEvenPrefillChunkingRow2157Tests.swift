// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2157: a prompt just over a chunk multiple is cut into equal chunks and 4K-plus prefill of such
/// a prompt is no slower than the fixed split (specs/orvlet-engine-even-prefill-chunking-row-2157.md).
/// The timing test runs only with `ORVLET_ENGINE_TEST_MODEL_HOME` (Qwen3-0.6B-4bit, local).
@Suite(.serialized) struct NativeEvenPrefillChunkingRow2157Tests {
  init() { MetalLibraryAnchor.register }

  static let repository = "mlx-community/Qwen3-0.6B-4bit"
  static let step = 2048

  @Test func theTailIsCutEvenlyOnlyWhenItPays() {
    #expect(NativeEvenPrefillChunks.chunks(tokens: 4129, step: Self.step) == [2065, 2064])
    #expect(NativeEvenPrefillChunks.chunks(tokens: 8199, step: Self.step) == [2048, 2048, 2052, 2051])
    #expect(NativeEvenPrefillChunks.chunks(tokens: 4097, step: Self.step) == [2049, 2048])
    #expect(NativeEvenPrefillChunks.chunks(tokens: 6145, step: Self.step) == [2048, 2049, 2048])
    // Nothing to do: a whole multiple, one chunk, or a stub of half a chunk or more.
    #expect(NativeEvenPrefillChunks.chunks(tokens: 4096, step: Self.step) == nil)
    #expect(NativeEvenPrefillChunks.chunks(tokens: 2048, step: Self.step) == nil)
    #expect(NativeEvenPrefillChunks.chunks(tokens: 3072, step: Self.step) == nil)
    #expect(NativeEvenPrefillChunks.chunks(tokens: 3100, step: Self.step) == nil)
    #expect(NativeEvenPrefillChunks.chunks(tokens: 0, step: Self.step) == nil)
    // Every plan we produce keeps its chunks within the growth bound and sums to the prompt.
    for tokens in [2050, 3000, 4130, 5000, 8200, 16_300, 32_700] {
      guard let chunks = NativeEvenPrefillChunks.chunks(tokens: tokens - 1, step: Self.step) else { continue }
      #expect(chunks.reduce(0, +) == tokens - 1, "\(tokens)")
      #expect(chunks.allSatisfy { $0 <= Self.step + Self.step / 4 }, "\(tokens): \(chunks)")
    }
  }

  @Test func theScheduleKeepsTheReservedLogitsForwardAndTheFixedEdges() {
    let fixed = NativePromptSchedule.standard(tokens: 4130, prefill: .init(stepSize: Self.step, chunking: .remainder),
      reservesFinalToken: true)
    #expect(fixed?.chunks == [2048, 2048, 33, 1])
    let even = NativePromptSchedule.standard(tokens: 4130, prefill: .init(stepSize: Self.step, chunking: .remainder),
      reservesFinalToken: true, evenTail: true)
    #expect(even?.chunks == [2065, 2064, 1], "4,130 tokens as 2,065 + 2,064 plus the reserved logits token")
    #expect(even?.tokens == 4130)

    // Leading fixed chunks are never moved, so a kept prefix on the fixed grid still shares them.
    let long = NativePromptSchedule.standard(tokens: 6500, prefill: .init(stepSize: Self.step, chunking: .remainder),
      reservesFinalToken: true, evenTail: true)
    #expect(long?.chunks == [2048, 2226, 2225, 1])
    guard let old = NativePromptSchedule.standard(tokens: 6300, prefill: .init(stepSize: Self.step, chunking: .remainder),
      reservesFinalToken: true), let shared = long else {
      Issue.record("no schedules"); return
    }
    #expect(shared.sharedPrefix(with: old, maximum: Int.max) >= 2048,
      "the first full chunk stays on the fixed grid")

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

  /// One full prefill of `tokens` through the engine's boundary on `chunks`; returns the seconds it took
  /// (the logits are evaluated, so the measurement covers the prefill, not just graph building).
  private func prefillSeconds(_ model: any LanguageModel, tokens: [Int32], chunks: [Int]) throws -> Double {
    guard let schedule = NativePromptSchedule(chunks) else { throw CoreFailure(code: "invalid_input", message: "bad plan") }
    let cache = try model.newCache(parameters: nil)
    let boundary = NativePromptBoundary(model, schedule: schedule)
    let started = ContinuousClock.now
    let result = try boundary.prepare(LMInput(tokens: MLXArray(tokens)), cache: cache, state: nil,
      prefill: .init(stepSize: Self.step, chunking: .remainder))
    guard case .logits(let output) = result else { throw CoreFailure(code: "provider_failure", message: "no logits") }
    eval(output.logits, cache.flatMap { $0.state })
    let elapsed = started.duration(to: ContinuousClock.now)
    return Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
  }

  @Test func aFourThousandTokenPrefillIsNoSlowerWithEvenChunks() async throws {
    guard let context = try await load() else { return }
    let promptTokens: [Int32] = (0..<4130).map { Int32(1000 + ($0 % 30_000)) }
    let fixed = NativePromptSchedule.standard(tokens: 4130, prefill: .init(stepSize: Self.step, chunking: .remainder),
      reservesFinalToken: true)
    let even = NativePromptSchedule.standard(tokens: 4130, prefill: .init(stepSize: Self.step, chunking: .remainder),
      reservesFinalToken: true, evenTail: true)
    guard let fixed, let even else { Issue.record("no schedule"); return }
    let model = context.model
    // Reuse keeps the fixed schedule; only a cold miss may re-cut the tail.
    let chunked: PrefillParameters = .init(stepSize: Self.step, chunking: .remainder)
    #expect(NativePromptSchedule.prefill(fixed, model: model, tokens: 4130, parameters: chunked, reused: false)?.chunks
      == [2065, 2064, 1], "a cold prefill uses the even tail")
    #expect(NativePromptSchedule.prefill(fixed, model: model, tokens: 4130, parameters: chunked, reused: true)?.chunks
      == [2048, 2048, 33, 1], "a resumed prefix keeps the schedule it was looked up with")
    // Two warm-up rounds each (kernel specialisation, GPU clock): the measurement is the median of
    // the five alternating rounds after them.
    for _ in 0..<2 {
      _ = try prefillSeconds(model, tokens: promptTokens, chunks: fixed.chunks)
      _ = try prefillSeconds(model, tokens: promptTokens, chunks: even.chunks)
    }
    var fixedTimes: [Double] = [], evenTimes: [Double] = []
    for _ in 0..<5 {
      fixedTimes.append(try prefillSeconds(model, tokens: promptTokens, chunks: fixed.chunks))
      evenTimes.append(try prefillSeconds(model, tokens: promptTokens, chunks: even.chunks))
    }
    func median(_ values: [Double]) -> Double { values.sorted()[values.count / 2] }
    let fixedMedian = median(fixedTimes), evenMedian = median(evenTimes)
    let ratio = evenMedian / fixedMedian
    print(String(format: "[row 2157] 4,130-token prefill %@ %d+%d+1: %.1f ms; %@ %d+%d+1: %.1f ms; even/fixed %.3f",
      "fixed", fixed.chunks[0], fixed.chunks[1], fixedMedian * 1000,
      "even", even.chunks[0], even.chunks[1], evenMedian * 1000, ratio))
    #expect(ratio <= 1.05,
      "the even split must not be slower than the fixed one (fixed \(fixedMedian * 1000) ms, even \(evenMedian * 1000) ms)")
  }
}
