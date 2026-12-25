// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2181, upper bound: how much of a 100-token follow-up on a 16K cached Qwen3.6-35B-A3B the language-model head can cost.
/// A fused last-row head can save at most the whole head, so a hidden-state-only pass bounds any head trick. Runs only with
/// `ORVLET_ENGINE_TEST_QWEN36_FOLDER` (the local mlx-community Qwen3.6-35B-A3B-4bit folder).
@Suite(.serialized) struct NativeShortFollowUpHeadBoundRow2181Tests {
  init() { MetalLibraryAnchor.register }

  @Test func headCostBoundsAnyLastRowHeadOnTheNamedModel() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN36_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN36_FOLDER"); return
    }
    let selected = try await LocalMLXModel.inspect(URL(fileURLWithPath: path))
    let context = try await LLMModelFactory.shared._load(
      configuration: selected.loadConfiguration.resolved, tokenizerLoader: NativeMLXTokenizerLoader())
    let model = context.model
    guard let module = model as? Module, let languageModel = module.children()["language_model"]?.unwrap() as? Qwen35TextModel else {
      print("skipped: the loaded model exposes no Qwen35TextModel"); return
    }
    let base: [Int32] = (0..<16_384).map { Int32(1000 + ($0 % 30_000)) }
    let pass: [Int32] = (0..<100).map { Int32(40_000 + $0) }
    let cache = try model.newCache(parameters: nil)
    var done = 0
    while done < base.count {
      let end = min(done + 2048, base.count)
      let out = model(LMInput.Text(tokens: MLXArray(Array(base[done..<end]))[.newAxis]), cache: cache, state: nil)
      eval(out.logits, cache.flatMap { $0.state }); done = end
    }
    func time(_ body: ([KVCache]) -> MLXArray) -> Double {
      let copy = cache.map { $0.copy() }
      eval(copy.flatMap { $0.state })
      let started = ContinuousClock.now
      let result = body(copy)
      eval(result, copy.flatMap { $0.state })
      let elapsed = started.duration(to: ContinuousClock.now)
      return Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
    }
    let tokens = MLXArray(pass)[.newAxis]
    let full: ([KVCache]) -> MLXArray = { copy in
      model(LMInput.Text(tokens: tokens), cache: copy, state: nil).logits[0, pass.count - 1]
    }
    // The head alone over the pass's 100 rows: the most a last-row head could save is this minus one row's share.
    guard let head = languageModel.children()["lm_head"]?.unwrap() as? UnaryLayer else {
      print("skipped: the loaded model has no separate lm_head"); return
    }
    let hidden = MLXRandom.normal([1, pass.count, 2048]).asType(.float16)
    eval(hidden)
    let headOnly: ([KVCache]) -> MLXArray = { _ in head(hidden)[0, pass.count - 1] }
    let oneRow = hidden[0..., (-1)..., 0...]
    let headOneRow: ([KVCache]) -> MLXArray = { _ in head(oneRow)[0, 0] }
    _ = time(full); _ = time(headOnly); _ = time(headOneRow)
    var fullTimes: [Double] = [], headlessTimes: [Double] = [], oneRowTimes: [Double] = []
    for _ in 0..<5 { fullTimes.append(time(full)); headlessTimes.append(time(headOnly)); oneRowTimes.append(time(headOneRow)) }
    func median(_ values: [Double]) -> Double { values.sorted()[values.count / 2] }
    let fullMedian = median(fullTimes), headMedian = median(headlessTimes), oneRowMedian = median(oneRowTimes)
    print(String(format: "[row 2181] Qwen3.6-35B-A3B 16K cached + 100-token pass: full %.1f ms, head over 100 rows %.2f ms, head over 1 row %.2f ms, best-case saving %.1f%%",
      fullMedian * 1000, headMedian * 1000, oneRowMedian * 1000, (headMedian - oneRowMedian) / fullMedian * 100))
  }
}
