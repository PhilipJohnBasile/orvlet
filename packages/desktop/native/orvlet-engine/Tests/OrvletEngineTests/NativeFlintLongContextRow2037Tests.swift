// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Flint long context with mixed KV caches (specs/orvlet-engine-flint-long-context-row-2037.md). The cache and
/// arithmetic tests run anywhere. The real-checkpoint tests are opt-in and never download anything:
/// `ORVLET_ENGINE_TEST_FLINT_FOLDER` is the 4-bit folder; `ORVLET_ENGINE_TEST_FLINT_LONG_TOKENS` (for example 252000)
/// also runs the long-context measurement, and `ORVLET_ENGINE_TEST_FLINT_RECEIPT` names the JSON file it writes.
@Suite(.serialized) struct NativeFlintLongContextRow2037Tests {
  init() { MetalLibraryAnchor.register }

  static var environment: [String: String] { ProcessInfo.processInfo.environment }

  // MARK: Cache

  private func random(_ steps: Int, heads: Int = 2, dim: Int = 64, seed: UInt64) -> MLXArray {
    MLXRandom.seed(seed)
    return MLXRandom.normal([1, heads, steps, dim]).asType(.bfloat16)
  }

  @Test func appendedKeysAndValuesDequantizeWithinTheirBitWidthsError() {
    for (keyBits, valueBits) in [(8, 8), (8, 4), (4, 8)] {
      let cache = NativeFlintMixedKVCache(groupSize: 64, keyBits: keyBits, valueBits: valueBits)
      var allKeys: [MLXArray] = [], allValues: [MLXArray] = []
      for (index, steps) in [5, 1, 1, 300, 1].enumerated() {
        let k = random(steps, seed: UInt64(index)), v = random(steps, seed: UInt64(index + 100))
        allKeys.append(k); allValues.append(v)
        _ = cache.updateMixed(keys: k, values: v)
      }
      #expect(cache.offset == 308)
      let history = cache.dequantizedHistory(dtype: .bfloat16)
      let keys = concatenated(allKeys, axis: 2), values = concatenated(allValues, axis: 2)
      #expect(history.keys.shape == [1, 2, 308, 64] && history.values.shape == [1, 2, 308, 64])
      // Affine error is at most half a step of the group's range (about 8 for normal data), plus bfloat16 rounding of
      // the dequantized value. Each width's bound is far below the next width down's error.
      func bound(_ bits: Int) -> Float { 8 / Float((1 << bits) - 1) + 0.0625 }
      let keyError = abs(history.keys.asType(.float32) - keys.asType(.float32)).max().item(Float.self)
      let valueError = abs(history.values.asType(.float32) - values.asType(.float32)).max().item(Float.self)
      #expect(keyError < bound(keyBits), "keys \(keyBits)-bit error \(keyError)")
      #expect(valueError < bound(valueBits), "values \(valueBits)-bit error \(valueError)")
    }
  }

  @Test func growthKeepsEarlierRowsAndTrimmingLetsLaterTokensOverwrite() {
    let cache = NativeFlintMixedKVCache(groupSize: 64, keyBits: 8, valueBits: 8)
    let first = random(3000, seed: 1), second = random(2000, seed: 2)
    _ = cache.updateMixed(keys: first, values: first)
    let before = cache.dequantizedHistory(dtype: .bfloat16).keys[0..., 0..., ..<3000, 0...]
    _ = cache.updateMixed(keys: second, values: second)
    #expect(cache.offset == 5000)
    let after = cache.dequantizedHistory(dtype: .bfloat16).keys
    #expect(after.dim(2) == 5000)
    #expect(allClose(before, after[0..., 0..., ..<3000, 0...], rtol: 0, atol: 0).item(Bool.self), "growth must not change stored rows")
    #expect(cache.trim(2500) == 2500 && cache.offset == 2500)
    let third = random(10, seed: 3)
    _ = cache.updateMixed(keys: third, values: third)
    let rebuilt = cache.dequantizedHistory(dtype: .bfloat16).keys
    #expect(rebuilt.dim(2) == 2510)
    #expect(allClose(rebuilt[0..., 0..., ..<2500, 0...], after[0..., 0..., ..<2500, 0...], rtol: 0, atol: 0).item(Bool.self))
    #expect(abs(rebuilt[0..., 0..., 2500..., 0...].asType(.float32) - third.asType(.float32)).max().item(Float.self) < 0.05)
    #expect(cache.trim(100_000) == 2510 && cache.offset == 0)
  }

  @Test func aCopyIsIndependentAndStateRoundTrips() {
    let cache = NativeFlintMixedKVCache(groupSize: 64, keyBits: 8, valueBits: 4)
    let k = random(40, seed: 5), v = random(40, seed: 6)
    _ = cache.updateMixed(keys: k, values: v)
    let copy = cache.copy() as! NativeFlintMixedKVCache
    #expect(copy.offset == 40 && copy.metaState == cache.metaState)
    let extra = random(5, seed: 7)
    _ = cache.updateMixed(keys: extra, values: extra)
    #expect(cache.offset == 45 && copy.offset == 40, "appending to the original leaves the copy alone")
    #expect(copy.dequantizedHistory(dtype: .bfloat16).keys.dim(2) == 40)
    let restored = NativeFlintMixedKVCache(groupSize: 64, keyBits: 8, valueBits: 4)
    restored.state = copy.state
    restored.metaState = copy.metaState
    #expect(allClose(restored.dequantizedHistory(dtype: .bfloat16).values, copy.dequantizedHistory(dtype: .bfloat16).values, rtol: 0, atol: 0).item(Bool.self))
    #expect(NativeFlintMixedKVCache(groupSize: 64, keyBits: 8, valueBits: 4).state.isEmpty)
  }

  @Test func theStoredArraysCostWhatTheGeometrySays() {
    let cache = NativeFlintMixedKVCache(groupSize: 64, keyBits: 8, valueBits: 8)
    _ = cache.updateMixed(keys: random(1000, heads: 4, dim: 128, seed: 8), values: random(1000, heads: 4, dim: 128, seed: 9))
    let stored = cache.state.reduce(0) { $0 + $1.nbytes }
    let expected = 1000 * NativeFlintMixedKVCache.bytesPerToken(kvHeads: 4, headDim: 128, groupSize: 64, keyBits: 8, valueBits: 8)
    #expect(stored == expected, "\(stored) bytes stored for 1000 tokens, expected \(expected)")
  }

  // MARK: Geometry

  static var flintConfig: [String: Any] {
    var types: [String] = []
    let full: Set<Int> = [0, 1, 5, 9, 13, 17, 21, 25, 29, 33, 37, 41, 45, 48]
    for index in 0..<49 { types.append(full.contains(index) ? "full_attention" : "sliding_attention") }
    return ["model_type": "flint", "hidden_size": 2048, "num_hidden_layers": 49, "num_attention_heads": 32,
      "num_key_value_heads": 4, "head_dim": 128, "max_position_embeddings": 262_144, "sliding_window": 513,
      "layer_types": types, "kv_key_bits": 8, "kv_value_bits": 8, "kv_group_size": 64]
  }

  @Test func geometryPricesFlintsFullLayersAtTheirCacheWidthWhateverTheLoadSettingSays() throws {
    let geometry = try KVCacheGeometry(config: Self.flintConfig)
    #expect(geometry.fullAttentionLayers == 14 && geometry.slidingLayers == 35 && geometry.slidingWindow == 513)
    #expect(geometry.fixedFullAttentionKV == [8, 8, 64])
    #expect(geometry.kvBytesPerToken == 14 * 2 * 2 * 4 * 128, "the 16-bit figure stays the shape product")
    let cost = geometry.cost(.float16)
    // 14 layers x 4 heads x (136 B key + 136 B value) = 15,232 B, plus one layer's dequantized history (2,048 B).
    #expect(cost.bytesPerToken == 14 * 4 * 2 * (128 + 2 * 2 * 2) + 2 * 2 * 4 * 128)
    #expect(geometry.cost(.int4) == cost && geometry.cost(.int8) == cost)
    #expect(!geometry.supports(.int8) && !geometry.supports(.int4), "a load setting cannot quantize the cache again")
    let tokens: UInt64 = 252_000
    let total = cost.bytesPerToken * tokens + cost.windowBytesPerToken * UInt64(cost.windowTokens) + cost.fixedBytes
    #expect(total < 5 << 30, "252K tokens of Flint cache should cost under 5 GiB, got \(total)")
  }

  @Test func configurationValidatesTheCacheQuantization() throws {
    let base = NativeFlintArchitectureRow2036Tests.config(["head_dim": 64])
    func data(_ changes: [String: Any]) throws -> Data { try JSONSerialization.data(withJSONObject: base.merging(changes) { _, new in new }) }
    let ok = try NativeFlintConfiguration(data: data(["kv_key_bits": 8, "kv_value_bits": 4, "kv_group_size": 64]))
    #expect(ok.kvKeyBits == 8 && ok.kvValueBits == 4 && ok.kvGroupSize == 64)
    let defaulted = try NativeFlintConfiguration(data: data([:]))
    #expect(defaulted.kvKeyBits == 8 && defaulted.kvValueBits == 8 && defaulted.kvGroupSize == 64)
    for changes: [String: Any] in [["kv_key_bits": 3], ["kv_value_bits": 16], ["kv_group_size": 48], ["kv_group_size": 128]] {
      #expect(throws: CoreFailure.self) { _ = try NativeFlintConfiguration(data: data(changes)) }
    }
  }

  // MARK: Model arithmetic

  @Test func aSmallRandomModelDecodesAlmostIdenticallyOnMixedAndOrdinaryCaches() throws {
    MLXRandom.seed(42)
    let data = try NativeFlintArchitectureRow2036Tests.data(["head_dim": 64, "hidden_size": 128, "num_attention_heads": 4,
      "num_key_value_heads": 2, "vocab_size": 256, "num_hidden_layers": 4, "sliding_window": 6,
      "kv_group_size": 64, "moe_intermediate_size": 32, "shared_expert_intermediate_size": 32, "intermediate_size": 64])
    let model = NativeFlintModel(try NativeFlintConfiguration(data: data))
    var randomized: [String: MLXArray] = [:]
    for (key, value) in model.parameters().flattened() {
      guard !key.hasPrefix("model.embed_tokens") else { randomized[key] = value; continue }
      let scale: Float = key.hasSuffix("norm.weight") ? 0 : (key.hasSuffix("gate.weight") ? 0.8 : 0.12)
      randomized[key] = value + MLXRandom.normal(value.shape) * scale
    }
    try model.update(parameters: ModuleParameters.unflattened(randomized), verify: [])
    eval(model)
    let prompt = MLXArray((0..<24).map { Int32(($0 * 37 + 5) % 256) })[.newAxis, .ellipsis]
    func run(quantized: Bool) throws -> [MLXArray] {
      model.quantizesFullAttentionKV = quantized
      let cache = try model.newCache(parameters: nil)
      #expect(quantized == (cache[0] is NativeFlintMixedKVCache))
      var outputs = [model(prompt, cache: cache)[0, -1]]
      for token in [17, 99, 3, 201, 64] {
        outputs.append(model(MLXArray([Int32(token)])[.newAxis, .ellipsis], cache: cache)[0, -1])
      }
      return outputs
    }
    let plain = try run(quantized: false), mixed = try run(quantized: true)
    for (index, pair) in zip(plain, mixed).enumerated() {
      let scale = abs(pair.0).max().item(Float.self)
      let difference = abs(pair.0 - pair.1).max().item(Float.self)
      #expect(difference <= 0.05 * scale + 1e-3, "step \(index): difference \(difference) against scale \(scale)")
    }
  }

  // MARK: Real checkpoint

  static var folder: String? { environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] }
  static var longTokens: Int? { environment["ORVLET_ENGINE_TEST_FLINT_LONG_TOKENS"].flatMap(Int.init) }

  /// Teacher-forced agreement with rec's bf16-cache greedy tokens, on mixed 8-bit caches. The 8-bit cache adds a
  /// second source of noise to the bf16 model, so the bar is the spread rec itself shows when only its prefill
  /// chunking changes (94 % overall, 80 % per prompt; specs/orvlet-engine-flint-architecture-row-2036.md).
  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func mixedCachesKeepGreedyAgreementWithRecsReference() async throws {
    let directory = URL(fileURLWithPath: try #require(Self.folder))
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/flint-greedy-reference.row2036.json")
    let root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: Any])
    let cases = try #require(root["cases"] as? [[String: Any]])
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    var agreed = 0, total = 0
    var lines: [String] = []
    for item in cases {
      let ids = try #require(item["inputIds"] as? [Int])
      let expected = try #require(item["greedy"] as? [Int])
      let produced: [Int] = try await container.perform { context in
        let model = try #require(context.model as? NativeFlintModel)
        model.quantizesFullAttentionKV = true
        let cache = try model.newCache(parameters: nil)
        #expect(cache.contains { $0 is NativeFlintMixedKVCache })
        var logits = model(LMInput.Text(tokens: MLXArray(ids.map(Int32.init))[.newAxis, .ellipsis]), cache: cache, state: nil).logits
        var out: [Int] = []
        for token in expected {
          out.append(argMax(logits[0, -1], axis: -1).item(Int.self))
          logits = model(LMInput.Text(tokens: MLXArray([Int32(token)])[.newAxis, .ellipsis]), cache: cache, state: nil).logits
        }
        return out
      }
      let matches = zip(produced, expected).filter { $0 == $1 }.count
      agreed += matches; total += expected.count
      lines.append("\(matches)/\(expected.count)")
      #expect(Double(matches) >= 0.8 * Double(expected.count), "\(lines)")
    }
    print("FLINT_MIXED_PARITY \(agreed)/\(total) per prompt \(lines)")
    #expect(Double(agreed) >= 0.94 * Double(total))
  }

  /// The Engine's admission arithmetic for the real checkpoint: the whole 262,144-token window fits, and a load
  /// setting that would quantize the cache again is not offered.
  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func theEngineAdmitsTheFullWindowAndPricesItAtTheMixedCacheWidth() async throws {
    let directory = URL(fileURLWithPath: try #require(Self.folder))
    let config = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: directory.appendingPathComponent("config.json"))) as? [String: Any])
    let geometry = try KVCacheGeometry(config: config)
    #expect(geometry.trainedContextTokens == 262_144)
    let cost = geometry.cost(.float16)
    let window: UInt64 = 262_144
    let cache = cost.bytesPerToken * window + cost.windowBytesPerToken * UInt64(cost.windowTokens) + cost.fixedBytes
    let weights = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.fileSizeKey])
      .filter { $0.pathExtension == "safetensors" }.reduce(UInt64(0)) { $0 + UInt64((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
    print("FLINT_ADMISSION weights=\(weights) cache=\(cache) total=\(weights + cache)")
    #expect(weights + cache < 48 << 30, "weights and a full window of cache must be under 48 GiB")
  }

  /// A prompt of `ORVLET_ENGINE_TEST_FLINT_LONG_TOKENS` tokens (for example 252000) is prefilled in chunks on the
  /// mixed caches, a fact stated near its start is asked for, and the peak memory is recorded.
  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil && NativeFlintLongContextRow2037Tests.longTokens != nil), .flintCheckpoint)
  func aFullWindowPromptRunsUnder48GiB() async throws {
    let directory = URL(fileURLWithPath: try #require(Self.folder))
    let target = try #require(Self.longTokens)
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let chunk = 2048
    let receiptData: Data = try await container.perform { context in
      let code = "ember-4417-quartz"
      let needle = "Note for the record: the vault access code is \(code). Remember it.\n\n"
      let paragraph = (0..<20).map { "Entry \($0): the harbour log lists crates, tides and weather for day \($0 * 7 + 3), with nothing unusual to report." }
        .joined(separator: " ") + "\n"
      let question = "\n\nWhat is the vault access code mentioned at the very start? Answer with the code only."
      let paragraphTokens = context.tokenizer.encode(text: paragraph, addSpecialTokens: false)
      let needleTokens = context.tokenizer.encode(text: needle, addSpecialTokens: false)
      let questionTokens = context.tokenizer.encode(text: question, addSpecialTokens: false)
      // Chat frame from the checkpoint's own template, with the user turn replaced by token ids.
      let marker = "@@BODY@@"
      let framed = try await context.processor.prepare(input: UserInput(chat: [.user(marker)]))
      let framedIDs = framed.text.tokens.asArray(Int.self)
      let markerIDs = context.tokenizer.encode(text: marker, addSpecialTokens: false)
      let at = try #require(framedIDs.firstIndex(of: markerIDs[0]), "marker not found in the rendered prompt")
      let head = Array(framedIDs[..<at]), tail = Array(framedIDs[(at + markerIDs.count)...])
      var body = needleTokens
      while head.count + body.count + paragraphTokens.count + questionTokens.count + tail.count <= target { body += paragraphTokens }
      let prompt = head + body + questionTokens + tail
      let model = try #require(context.model as? NativeFlintModel)
      model.quantizesFullAttentionKV = true
      let cache = try model.newCache(parameters: nil)
      Memory.peakMemory = 0
      Memory.clearCache()
      let start = Date()
      var logits = MLXArray(0)
      var position = 0
      var milestones: [[String: Any]] = []
      while position < prompt.count {
        let end = min(prompt.count, position + chunk)
        logits = model(LMInput.Text(tokens: MLXArray(prompt[position..<end].map(Int32.init))[.newAxis, .ellipsis]), cache: cache, state: nil).logits
        eval(logits)
        eval(cache.flatMap { $0.innerState() })
        position = end
        if position % (chunk * 16) == 0 || position == prompt.count {
          milestones.append(["tokens": position, "seconds": Date().timeIntervalSince(start), "activeBytes": Memory.activeMemory, "peakBytes": Memory.peakMemory])
        }
        Memory.clearCache()
      }
      let prefillSeconds = Date().timeIntervalSince(start)
      var out: [Int] = []
      let decodeStart = Date()
      let decodeLimit = Self.environment["ORVLET_ENGINE_TEST_FLINT_LONG_DECODE"].flatMap(Int.init) ?? 48
      for _ in 0..<decodeLimit {
        let next = argMax(logits[0, -1], axis: -1).item(Int.self)
        if [150001, 150003, 150005, 150018].contains(next) { break }
        out.append(next)
        logits = model(LMInput.Text(tokens: MLXArray([Int32(next)])[.newAxis, .ellipsis]), cache: cache, state: nil).logits
        eval(logits)
      }
      let decodeSeconds = Date().timeIntervalSince(decodeStart)
      let answer = context.tokenizer.decode(tokenIds: out, skipSpecialTokens: false)
      let kvBytes = cache.reduce(0) { $0 + $1.innerState().reduce(0) { $0 + $1.nbytes } }
      let result: [String: Any] = ["promptTokens": prompt.count, "chunk": chunk, "prefillSeconds": prefillSeconds,
        "prefillTokensPerSecond": Double(prompt.count) / prefillSeconds, "decodeTokens": out.count, "decodeSeconds": decodeSeconds,
        "peakBytes": Memory.peakMemory, "activeBytesAfter": Memory.activeMemory, "cacheBytes": kvBytes,
        "answer": answer, "answerContainsCode": answer.contains(code), "milestones": milestones, "needleCode": code]
      return try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
    }
    let receipt = try #require(try JSONSerialization.jsonObject(with: receiptData) as? [String: Any])
    print("FLINT_LONG \(receipt.filter { $0.key != "milestones" })")
    if let path = Self.environment["ORVLET_ENGINE_TEST_FLINT_RECEIPT"] {
      try receiptData.write(to: URL(fileURLWithPath: path))
    }
    let peak = try #require(receipt["peakBytes"] as? Int)
    #expect(peak < 48 << 30, "peak \(peak) bytes at \(receipt["promptTokens"] ?? 0) tokens")
    #expect((receipt["promptTokens"] as? Int ?? 0) >= target - 2048)
  }
}
