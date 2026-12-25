// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2225, hybrid targets: is a multi-row forward over a Gated-DeltaNet model row-for-row equal to decoding the same tokens one at a
/// time from the same cache state? That equality is what makes a speculative verify block token-identical to plain decoding.
/// Env-gated, never downloads: ORVLET_ROW2225_HYBRID_FOLDER=<installed Qwen3.5/3.6/3.8 MLX folder>.
struct NativeHybridRowExactnessRow2225Tests {
  private func log(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print("[row2225-hybrid] " + String(decoding: data, as: UTF8.self))
  }

  /// Logits `[rows, vocab]` as Float for the last `rows` positions of a forward over `tokens`.
  /// `verifyBlock` marks the forward as a speculative verify block (row 2166): its Gated-DeltaNet
  /// recurrence then runs one step at a time, as the DFlash 2 verify does.
  private func forward(_ model: any LanguageModel, _ cache: [KVCache], _ tokens: [Int32], rowExactAttention: Bool = false,
    verifyBlock: Bool = false) -> [[Float]] {
    let used = rowExactAttention ? NativeRowExactAttentionCache.wrapping(cache) : cache
    let output = OrvletGatedDeltaKernel.$sequentialSteps.withValue(verifyBlock ? true : nil) {
      model(LMInput.Text(tokens: MLXArray(tokens)[.newAxis]), cache: used, state: nil).logits
    }
    eval(output)
    let values = output.asType(.float32)[0].asArray(Float.self)
    let vocabulary = values.count / tokens.count
    return (0 ..< tokens.count).map { Array(values[$0 * vocabulary ..< ($0 + 1) * vocabulary]) }
  }

  @Test func multiRowForwardMatchesOneRowDecodingOnAHybridTarget() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2225_HYBRID_FOLDER"] else {
      print("skipped: set ORVLET_ROW2225_HYBRID_FOLDER to an installed hybrid (Gated-DeltaNet) MLX folder")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = context.model
    let tokenizer = context.tokenizer
    // ORVLET_ROW2225_ROW_EXACT=<rows>: take the quantized projections over with the row-exact kernel (row 678) before comparing.
    var installReceipt: [String: Any] = ["installed": false]
    if let raw = ProcessInfo.processInfo.environment["ORVLET_ROW2225_ROW_EXACT"], let rows = Int(raw) {
      let receipt = try MLXRowExactQuantizedMatvec.install(on: model, rows: rows, maximumRows: rows)
      installReceipt = ["installed": receipt != nil, "rows": rows, "layers": receipt?.layers ?? 0, "unsupported": receipt?.unsupported ?? -1]
    }
    let prompt = tokenizer.encode(text: "def lru_cache(maxsize):\n    \"\"\"Return a decorator that caches results using a least recently used policy.\"\"\"\n    cache = {}\n    order = []\n", addSpecialTokens: false).map(Int32.init)
    // A realistic block: the model's own greedy continuation, found one row at a time.
    let seedCache = try model.newCache(parameters: nil)
    var last = forward(model, seedCache, prompt).last!
    var block: [Int32] = []
    for _ in 0 ..< 16 {
      let next = Int32(last.indices.max(by: { last[$0] < last[$1] })!)
      block.append(next)
      last = forward(model, seedCache, [next])[0]
    }

    func freshCache() throws -> [KVCache] {
      let cache = try model.newCache(parameters: nil)
      _ = forward(model, cache, prompt)
      return cache
    }
    // Reference: every block token one at a time from the prompt's cache state.
    let referenceCache = try freshCache()
    let reference = block.map { forward(model, referenceCache, [$0])[0] }

    var summary: [[String: Any]] = []
    let rowExactAttention = ProcessInfo.processInfo.environment["ORVLET_ROW2225_ROW_EXACT_ATTENTION"] == "1"
    for width in [2, 4, 5, 6, 8, 12, 16] {
      let cache = try freshCache()
      let rows = forward(model, cache, Array(block[0 ..< width]), rowExactAttention: rowExactAttention && width > 1)
      var bitwise = 0, argmaxMatches = 0, worst: Float = 0, firstDifference = -1
      for index in 0 ..< width {
        let a = rows[index], b = reference[index]
        let equal = a == b
        if equal { bitwise += 1 } else if firstDifference < 0 { firstDifference = index }
        let argmaxA = a.indices.max(by: { a[$0] < a[$1] })!, argmaxB = b.indices.max(by: { b[$0] < b[$1] })!
        if argmaxA == argmaxB { argmaxMatches += 1 }
        worst = max(worst, zip(a, b).map { abs($0 - $1) }.max() ?? 0)
      }
      // The same block as the verify runs it: recurrence one step at a time.
      let verifyCache = try freshCache()
      let verifyRows = forward(model, verifyCache, Array(block[0 ..< width]), rowExactAttention: rowExactAttention && width > 1,
        verifyBlock: true)
      let verifyBitwise = (0 ..< width).filter { verifyRows[$0] == reference[$0] }.count
      summary.append(["width": width, "rows": width, "bitwiseEqualRows": bitwise, "argmaxEqualRows": argmaxMatches,
        "firstDifferingRow": firstDifference, "maxAbsLogitDifference": Double(worst),
        "verifyBlockBitwiseEqualRows": verifyBitwise])
    }
    // One token through the general (non-compiled) path, which the row-exact view forces: does it equal the compiled one-token decode?
    var generalOneRow: [String: Any] = [:]
    do {
      let compiledCache = try freshCache(), generalCache = try freshCache()
      var equal = 0, worstOne: Float = 0
      for token in block[0 ..< 8] {
        let a = forward(model, compiledCache, [token])[0]
        let b = forward(model, generalCache, [token], rowExactAttention: true)[0]
        if a == b { equal += 1 }
        worstOne = max(worstOne, zip(a, b).map { abs($0 - $1) }.max() ?? 0)
      }
      generalOneRow = ["tokens": 8, "bitwiseEqual": equal, "maxAbsLogitDifference": Double(worstOne)]
    }
    log(["check": "hybridMultiRowVsOneRow", "generalOneRow": generalOneRow, "rowExact": installReceipt, "rowExactAttention": ProcessInfo.processInfo.environment["ORVLET_ROW2225_ROW_EXACT_ATTENTION"] == "1", "model": selection.identity, "promptTokens": prompt.count, "widths": summary])
  }
  /// Row 2166: does the way a prompt is cut into forwards change the cache? Plain decoding
  /// forwards a prompt as chunks plus a final one-token step; the DFlash 2 route keeps the last
  /// prompt token inside a multi-row forward. A measurement of that difference, not a gate.
  @Test func promptSplitAgainstOneForwardOnAHybridTarget() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2225_HYBRID_FOLDER"] else {
      print("skipped: set ORVLET_ROW2225_HYBRID_FOLDER to an installed hybrid (Gated-DeltaNet) MLX folder")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = context.model
    let text = String(repeating: "The lock guards the ordered dictionary so that concurrent readers never see a half-moved key. ", count: 4)
    let prompt = Array(context.tokenizer.encode(text: text, addSpecialTokens: false).map(Int32.init).prefix(65))

    func state(_ cache: [KVCache]) -> [[MLXArray]] {
      let values = cache.map { $0.state }
      eval(values.flatMap { $0 })
      return values
    }
    // Plain: every token but the last in one forward, then the last as a one-token step.
    let split = try model.newCache(parameters: nil)
    _ = forward(model, split, Array(prompt.dropLast()))
    let splitLast = forward(model, split, [prompt.last!])[0]
    // One forward over the whole prompt.
    let whole = try model.newCache(parameters: nil)
    let wholeLast = forward(model, whole, prompt).last!

    var recurrentLayers = 0, recurrentEqual = 0, attentionLayers = 0, attentionEqual = 0
    for (index, (left, right)) in zip(state(split), state(whole)).enumerated() {
      let equal = left.count == right.count && zip(left, right).allSatisfy {
        $0.shape == $1.shape && arrayEqual($0.asType(.float32), $1.asType(.float32)).item(Bool.self)
      }
      if type(of: split[index]) == MambaCache.self {
        recurrentLayers += 1
        if equal { recurrentEqual += 1 }
      } else {
        attentionLayers += 1
        if equal { attentionEqual += 1 }
      }
    }
    log(["check": "promptSplit", "model": selection.identity, "promptTokens": prompt.count,
      "lastRowLogitsEqual": splitLast == wholeLast,
      "maxAbsLogitDifference": Double(zip(splitLast, wholeLast).map { abs($0 - $1) }.max() ?? 0),
      "recurrentLayers": recurrentLayers, "recurrentLayersEqual": recurrentEqual,
      "attentionLayers": attentionLayers, "attentionLayersEqual": attentionEqual])
  }
}
