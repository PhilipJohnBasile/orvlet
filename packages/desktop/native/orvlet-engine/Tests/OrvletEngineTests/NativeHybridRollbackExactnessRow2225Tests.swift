// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2225, hybrid targets: after a verify block and a partial-acceptance rollback, is the target's cache bit-identical to the cache plain
/// decoding holds after decoding the kept tokens one at a time, and does the next token's logits row agree?
/// Env-gated, never downloads: ORVLET_ROW2225_HYBRID_FOLDER=<installed Qwen3.5/3.6/3.8 MLX folder>, ORVLET_ROW2225_TAP_LAYERS=<comma ids>.
struct NativeHybridRollbackExactnessRow2225Tests {
  private func log(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print("[row2225-rollback] " + String(decoding: data, as: UTF8.self))
  }

  private func logits(_ model: any LanguageModel, _ cache: [KVCache], _ tokens: [Int32]) -> [Float] {
    let output = model(LMInput.Text(tokens: MLXArray(tokens)[.newAxis]), cache: cache, state: nil).logits[0, -1]
    eval(output)
    return output.asType(.float32).asArray(Float.self)
  }

  /// Every cache layer's state arrays as host floats, in layer order, with its kind.
  private func snapshot(_ cache: [KVCache]) -> [(kind: String, arrays: [[Float]])] {
    cache.map { layer in
      let states = layer.state
      eval(states)
      let kind = layer is MambaCache ? "gdn" : "attention"
      // Attention state is `[keys, values]` possibly longer than the offset (preallocated); compare the live prefix.
      let arrays: [[Float]] = states.map { array in
        var live = array
        if kind == "attention", array.ndim == 4, layer.offset < array.dim(2) { live = array[0..., 0..., 0 ..< layer.offset, 0...] }
        return live.asType(.float32).asArray(Float.self)
      }
      return (kind, arrays)
    }
  }

  @Test func rollbackLeavesTheCachePlainDecodingWouldHold() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2225_HYBRID_FOLDER"],
      let taps = ProcessInfo.processInfo.environment["ORVLET_ROW2225_TAP_LAYERS"] else {
      print("skipped: set ORVLET_ROW2225_HYBRID_FOLDER and ORVLET_ROW2225_TAP_LAYERS")
      return
    }
    let layerIDs = taps.split(separator: ",").compactMap { Int($0) }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = context.model
    let prompt = context.tokenizer.encode(text: "def lru_cache(maxsize):\n    \"\"\"Return a decorator that caches results using a least recently used policy.\"\"\"\n    cache = {}\n    order = []\n", addSpecialTokens: false).map(Int32.init)

    // The model's own greedy continuation, one token at a time.
    let seed = try model.newCache(parameters: nil)
    var last = logits(model, seed, prompt)
    var block: [Int32] = []
    for _ in 0 ..< 9 {
      let next = Int32(last.indices.max(by: { last[$0] < last[$1] })!)
      block.append(next)
      last = logits(model, seed, [next])
    }

    let kept = [1, 2, 3, 5, 7]
    // Reference first (before any capture hook replaces a module): prompt, then `k` single-token decodes, then the next token's logits.
    var reference: [Int: (state: [(kind: String, arrays: [[Float]])], next: [Float])] = [:]
    for k in kept {
      let cache = try model.newCache(parameters: nil)
      _ = logits(model, cache, prompt)
      for token in block[0 ..< k] { _ = logits(model, cache, [token]) }
      let state = snapshot(cache)
      reference[k] = (state, logits(model, cache, [block[k]]))
    }

    // Prompt prefill on the pristine model (fused input projections, no capture hooks): the state plain decoding starts from.
    let pristineCache = try model.newCache(parameters: nil)
    let pristineLast = logits(model, pristineCache, prompt)
    let pristineState = snapshot(pristineCache)

    var rows: [[String: Any]] = []
    var hooked: [String: Any] = [:]
    for k in kept {
      let cache = try model.newCache(parameters: nil)
      _ = logits(model, cache, prompt)
      let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: layerIDs)
      if hooked.isEmpty {
        // The same prompt prefill, now through the model the DFlash adapter has hooked (capture modules in place, fused projections invalidated).
        let fresh = try model.newCache(parameters: nil)
        let lastLogits = logits(model, fresh, prompt)
        let freshState = snapshot(fresh)
        var attentionMax: Float = 0, gdnMax: Float = 0
        for (mine, theirs) in zip(freshState, pristineState) {
          for (x, y) in zip(mine.arrays, theirs.arrays) {
            let worst = x.count == y.count ? (zip(x, y).map { abs($0 - $1) }.max() ?? 0) : .infinity
            if mine.kind == "gdn" { gdnMax = max(gdnMax, worst) } else { attentionMax = max(attentionMax, worst) }
          }
        }
        hooked = ["lastLogitsBitwise": lastLogits == pristineLast,
          "lastLogitsMaxDiff": Double(zip(lastLogits, pristineLast).map { abs($0 - $1) }.max() ?? 0),
          "attentionMaxDiff": Double(attentionMax), "gdnMaxDiff": Double(gdnMax)]
      }
      _ = try target.forward(block.prefix(8).map(Int.init))
      try target.rollback(keeping: k)
      let state = snapshot(cache)
      let expected = reference[k]!
      var attentionEqual = true, gdnEqual = true, attentionMax: Float = 0, gdnMax: Float = 0
      for (mine, theirs) in zip(state, expected.state) {
        for (a, b) in zip(mine.arrays, theirs.arrays) {
          let worst = a.count == b.count ? (zip(a, b).map { abs($0 - $1) }.max() ?? 0) : .infinity
          if mine.kind == "gdn" { gdnMax = max(gdnMax, worst); if a != b { gdnEqual = false } }
          else { attentionMax = max(attentionMax, worst); if a != b { attentionEqual = false } }
        }
      }
      let next = logits(model, cache, [block[k]])
      let nextWorst = zip(next, expected.next).map { abs($0 - $1) }.max() ?? 0
      rows.append(["kept": k, "attentionBitwise": attentionEqual, "attentionMaxDiff": Double(attentionMax),
        "gdnBitwise": gdnEqual, "gdnMaxDiff": Double(gdnMax), "nextLogitsBitwise": next == expected.next,
        "nextLogitsMaxDiff": Double(nextWorst)])
    }
    log(["check": "rollbackVsSequential", "promptPrefillHookedVsPristine": hooked, "model": selection.identity, "promptTokens": prompt.count, "rows": rows])
  }
}
