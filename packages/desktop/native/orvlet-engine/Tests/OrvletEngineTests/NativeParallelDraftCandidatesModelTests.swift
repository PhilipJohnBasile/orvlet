// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Model-backed check for row 1200 (specs/orvlet-engine-parallel-multidraft.md, "Per-row rotary
/// positions"). Each candidate row of the batched draft and target forwards must match a one-row
/// run of the same prefix. This test never downloads models; set ORVLET_ENGINE_TEST_MODEL_HOME to
/// a home folder whose Hugging Face cache already holds the model.
@Suite(.serialized) struct NativeParallelDraftCandidatesModelTests {
  init() { MetalLibraryAnchor.register }

  private static let repository = "mlx-community/Qwen3-0.6B-4bit"
  private static let prompt = "Write one short sentence that explains why the sky looks blue during the day."
  private static let steps = 6
  /// Batched and one-row quantized matmuls may round differently; a wrong rotary position moves
  /// logits by whole units.
  private static let tolerance: Float = 0.25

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

  private func prefilled(_ model: any LanguageModel, _ prompt: [Int32]) throws -> (cache: [KVCache], logits: MLXArray) {
    let cache = try model.newCache(parameters: nil)
    let output = model(LMInput.Text(tokens: MLXArray(prompt)[.newAxis]), cache: cache, state: nil)
    let last = output.logits[0, -1].asType(.float32)
    eval(last, cache.flatMap { $0.state })
    return (cache, last)
  }

  /// Greedy one-row continuation of `prompt + [first]`: the logits after each fed token.
  private func singleRow(_ model: any LanguageModel, _ prompt: [Int32], first: Int32, feeds: Int) throws -> [MLXArray] {
    let cache = try prefilled(model, prompt).cache
    var token = first
    var logits: [MLXArray] = []
    for _ in 0 ..< feeds {
      let output = model(LMInput.Text(tokens: MLXArray([token])[.newAxis]), cache: cache, state: nil)
      let row = output.logits[0, -1].asType(.float32)
      eval(row, cache.flatMap { $0.state })
      logits.append(row)
      token = Int32(argMax(row).item(Int.self))
    }
    return logits
  }

  /// Two-row greedy decode from one expanded cache, one position per forward.
  private func twoRows(_ model: any LanguageModel, _ prompt: [Int32], first: [Int32], feeds: Int,
    forward: (any LanguageModel, LMInput.Text, [KVCache]) -> LMOutput) throws -> [[MLXArray]] {
    let cache = try prefilled(model, prompt).cache
    #expect(NativeParallelDraftCandidateIterator.expandToTwoRows(cache))
    var tokens = first
    var logits: [[MLXArray]] = [[], []]
    for _ in 0 ..< feeds {
      let output = forward(model, LMInput.Text(tokens: MLXArray(tokens, [2, 1])), cache)
      for row in 0 ..< 2 {
        let values = output.logits[row, -1].asType(.float32)
        eval(values)
        logits[row].append(values)
        tokens[row] = Int32(argMax(values).item(Int.self))
      }
      eval(cache.flatMap { $0.state })
    }
    return logits
  }

  private func difference(_ left: MLXArray, _ right: MLXArray) -> Float {
    abs(left - right).max().item(Float.self)
  }

  private func greedy(_ logits: [MLXArray]) -> [Int] { logits.map { argMax($0).item(Int.self) } }

  @Test func secondCandidateDraftStepsMatchAOneRowRunOfTheSamePrefix() async throws {
    guard let context = try await load() else { return }
    let model = context.model
    let prompt = context.tokenizer.encode(text: Self.prompt, addSpecialTokens: true).map(Int32.init)
    let root = try prefilled(model, prompt).logits
    // The iterator's two candidates: the greedy token and the next-best distinct token.
    let ranked = argSort(-root).asArray(Int32.self)
    let first = [ranked[0], ranked[1]]

    let references = try first.map { try singleRow(model, prompt, first: $0, feeds: Self.steps) }
    let fixed = try twoRows(model, prompt, first: first, feeds: Self.steps) {
      NativeParallelDraftCandidateIterator.forwardRows($0, $1, cache: $2)
    }
    for row in 0 ..< 2 {
      let differences = zip(fixed[row], references[row]).map(difference)
      print("row1200 rope: candidate \(row) per-step max |logit difference| \(differences)")
      #expect(differences.allSatisfy { $0 < Self.tolerance }, "candidate \(row) logits diverge from a one-row run")
      #expect(greedy(fixed[row]) == greedy(references[row]), "candidate \(row) proposals diverge from a one-row run")
    }

    // The raw scalar-offset call shows whether the pinned MLX core still has the defect.
    let raw = try twoRows(model, prompt, first: first, feeds: Self.steps) { $0($1, cache: $2, state: nil) }
    let rawSecond = zip(raw[1], references[1]).map(difference)
    if rawSecond.contains(where: { $0 >= Self.tolerance }) {
      print("row1200 rope: the pinned MLX core still mis-rotates later rows of a scalar-offset single-step call; max |logit difference| \(rawSecond)")
    } else {
      print("row1200 rope: notice: the pinned MLX core no longer shows the scalar-offset single-step defect")
    }
    #expect(zip(raw[0], references[0]).map(difference).allSatisfy { $0 < Self.tolerance })
  }

  @Test func batchedTargetVerificationRowsMatchOneRowRuns() async throws {
    guard let context = try await load() else { return }
    let model = context.model
    let prompt = context.tokenizer.encode(text: Self.prompt, addSpecialTokens: true).map(Int32.init)
    let root = try prefilled(model, prompt).logits
    let ranked = argSort(-root).asArray(Int32.self)
    let blocks: [[Int32]] = [[ranked[0], ranked[2], ranked[4]], [ranked[1], ranked[3], ranked[5]]]

    for width in [1, 3] {
      let cache = try prefilled(model, prompt).cache
      #expect(NativeParallelDraftCandidateIterator.expandToTwoRows(cache))
      let rows = blocks.map { Array($0.prefix(width)) }
      let batched = NativeParallelDraftCandidateIterator.forwardRows(
        model, LMInput.Text(tokens: MLXArray(rows.flatMap { $0 }, [2, width])), cache: cache).logits.asType(.float32)
      eval(batched)
      for row in 0 ..< 2 {
        let single = try prefilled(model, prompt).cache
        let reference = model(LMInput.Text(tokens: MLXArray(rows[row])[.newAxis]), cache: single, state: nil)
          .logits[0].asType(.float32)
        let gap = difference(batched[row], reference)
        print("row1200 rope: target width \(width) row \(row) max |logit difference| \(gap)")
        #expect(gap < Self.tolerance, "target row \(row) at width \(width) diverges from a one-row run")
        #expect(argMax(batched[row], axis: -1).asArray(Int.self) == argMax(reference, axis: -1).asArray(Int.self))
      }
    }
  }
}
