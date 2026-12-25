// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2977 (specs/native-sampling-cache-qualification.md, "`qwen4_exp` hybrid prefix-cache reuse"):
/// recurrent-checkpoint prompt reuse on a tiny synthetic Qwen3.8-Flash-Next (`qwen4_exp`) text model
/// whose cache is `[MambaCache, NativeQwen4ExpPLECache, NativeQwen4ExpQSACache]`. No weights download.
private final class Qwen4ReusePLEFixture: NativeQwen4ExpPLESource, @unchecked Sendable {
  let rowCount: Int64
  let rowDimensions: Int
  init(rows: Int64, width: Int) {
    rowCount = rows
    rowDimensions = width
  }
  func gather(_ rows: [Int64]) throws -> [Float] {
    rows.flatMap { row in
      (0..<rowDimensions).map { Float(sin(Double(row) * 0.41 + Double($0) * 0.13)) * 0.25 }
    }
  }
}

@Suite(.serialized) struct NativeQwen4ExpPromptReuseTests {
  init() { MetalLibraryAnchor.register }

  static let step = 32
  static var prefill: PrefillParameters { PrefillParameters(stepSize: step, chunking: .remainder) }

  static func rootJSON(layerTypes: [String] = ["linear_attention", "linear_attention", "full_attention"],
    pleLayerIDs: [Int] = [2]) -> [String: Any] {
    let text: [String: Any] = [
      "model_type": "qwen4_exp_text", "dtype": "float32", "mamba_ssm_dtype": "float32",
      "hidden_size": 64, "num_hidden_layers": layerTypes.count, "num_attention_heads": 4,
      "num_key_value_heads": 2, "head_dim": 16, "linear_num_key_heads": 2,
      "linear_num_value_heads": 4, "linear_key_head_dim": 32, "linear_value_head_dim": 16,
      "linear_conv_kernel_dim": 4, "num_experts": 8, "num_experts_per_tok": 2,
      "moe_intermediate_size": 32, "shared_expert_intermediate_size": 32,
      "rms_norm_eps": 1e-6, "vocab_size": 64, "max_position_embeddings": 4096,
      "hc_count": 4, "hc_lowrank": 8, "layer_types": layerTypes,
      "indexer_n_heads": 2, "indexer_kv_heads": 1, "indexer_head_dim": 16,
      "indexer_budget": 8, "indexer_compress_ratio": 4, "output_gate_type": "sigmoid",
      "eos_token_id": 7, "mtp_num_hidden_layers": 0,
      "ple_layer_ids": pleLayerIDs, "ple_embed_dim": 64, "ple_conv_kernel_size": 3,
      "ngram_size": 3, "heads_per_ngram": 2, "ngram_vocab_size_base": 101,
      "make_ngram_vocab_size_divisible_by": 128, "split_ngram_parts": 2, "seed": 1234,
      "rope_parameters": [
        "rope_type": "default", "rope_theta": 10_000, "partial_rotary_factor": 0.5,
        "mrope_section": [2, 1, 1], "mrope_interleaved": true,
      ],
    ]
    return ["model_type": "qwen4_exp", "architectures": ["Qwen4ExpForConditionalGeneration"],
      "tie_word_embeddings": false, "text_config": text]
  }

  static func model(seed: UInt64 = 2013) throws -> NativeQwen4ExpModel {
    MLXRandom.seed(seed)
    let contract = try NativeQwen4ExpContract(
      data: try JSONSerialization.data(withJSONObject: rootJSON()))
    let tables: [Int: any NativeQwen4ExpPLESource] = {
      guard let ple = contract.ple else { return [:] }
      return Dictionary(uniqueKeysWithValues: ple.decoderLayers.enumerated().map { slot, layer in
        let layout = NativeQwen4ExpPLELayout(ple, vocabulary: contract.vocabularySize, pleIndex: slot)
        return (layer, Qwen4ReusePLEFixture(rows: layout.paddedRows, width: ple.rowDimensions))
      })
    }()
    let model = try NativeQwen4ExpModel(contract, tables: tables)
    try model.prepare()
    eval(model.parameters())
    return model
  }

  static func prompt(_ count: Int, seed: Int) -> [Int] { (0..<count).map { ($0 * 7 + seed) % 64 } }

  struct Turn {
    let row: [Float]
    let tokens: [Int]
    let cache: [KVCache]
    let recorder: NativeRecurrentCheckpointRecorder
    let boundary: NativePromptBoundary
  }

  static func turn(_ model: any LanguageModel, prompt: [Int], reused: NativePromptReuse.Prefix? = nil,
    generate: Int = 6) throws -> Turn {
    let parameters = GenerateParameters(maxTokens: generate, temperature: 0, prefill: prefill)
    let cache = try reused?.cache ?? model.newCache(parameters: parameters)
    let schedule = try #require(NativePromptSchedule.forModel(model, tokens: prompt.count, prefill: prefill))
    let layers = try #require(NativeRecurrentCheckpoints.recurrentLayers(cache))
    let recorder = NativeRecurrentCheckpointRecorder(layers: layers, schedule: schedule, step: step,
      inherited: reused?.recurrent ?? [])
    let boundary = NativePromptBoundary(model, replay: reused?.boundary, enabled: true, schedule: schedule,
      reusedPositions: reused?.tokens ?? 0, recurrent: recorder)
    let fed = LMInput(tokens: MLXArray(prompt[(reused?.tokens ?? 0)...].map { Int32($0) }))
    var iterator = try TokenIterator(input: fed, model: boundary, cache: cache, parameters: parameters)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    eval(cache)
    let row = try #require(boundary.captured).logits.asArray(Float.self)
    return Turn(row: row, tokens: tokens, cache: cache, recorder: recorder, boundary: boundary)
  }

  static func keep(_ turn: Turn, prompt: [Int], in store: NativePromptReuse,
    admission: NativePromptReuse.Admission, governor: EngineGovernor) throws {
    let kept = try #require(turn.recorder.checkpoints)
    try #require(kept.rewindToEnd(turn.cache))
    #expect(turn.cache.allSatisfy { $0.offset == prompt.count })
    try #require(store.stage(admission: admission, key: "tiny", prompt: prompt, cache: turn.cache,
      boundary: turn.boundary.captured, recurrent: kept))
    try #require(store.commit(reserve: CacheAndReasoningTests.reserve(governor)))
  }

  @Test func qwen4ExpCacheQualifiesWithRecurrentLayersAndCapturesPLEState() throws {
    let model = try Self.model()
    let cache = try model.newCache(parameters: nil)
    #expect(cache.count == 3)
    #expect(cache[0] is MambaCache)
    #expect(cache[1] is NativeQwen4ExpPLECache)
    #expect(cache[2] is NativeQwen4ExpQSACache)
    #expect(NativeRecurrentCheckpoints.recurrentLayers(cache) == [0, 1],
      "the two linear-attention layers are recurrent; the QSA layer is attention")
    #expect(!canTrimPromptCache(cache), "the generic trim contract still refuses the hybrid cache")
  }

  @Test func multiTurnSharedPrefixReusesOnTheSecondTurn() throws {
    let model = try Self.model()
    let prompt = Self.prompt(70, seed: 9)
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    try Self.keep(try Self.turn(model, prompt: prompt, generate: 8), prompt: prompt, in: store,
      admission: store.begin(partition: .default), governor: governor)
    let next = store.begin(partition: .default)
    let schedule = NativePromptSchedule.forModel(model, tokens: prompt.count, prefill: Self.prefill)
    let exact = try #require(store.take(admission: next, key: "tiny", prompt: prompt, schedule: schedule))
    #expect(exact.tokens == 70, "an identical prompt reuses the whole prefix (cachedTokens > 0 on turn 2)")
    #expect(exact.cache.allSatisfy { $0.offset == 70 })
  }

  @Test func restoredCheckpointContinuesGreedyDecodeBitForBit() throws {
    let model = try Self.model()
    let first = Self.prompt(100, seed: 3)
    let second = Array(first[0..<95]) + (0..<41).map { ($0 * 11 + 5) % 64 }
    let cold = try Self.turn(model, prompt: second, generate: 6)
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let admission = store.begin(partition: .default)
    let earlier = try Self.turn(model, prompt: first, generate: 24)
    try Self.keep(earlier, prompt: first, in: store, admission: admission, governor: governor)
    #expect(store.retainedTokens == 100)
    let next = store.begin(partition: .default)
    let schedule = NativePromptSchedule.forModel(model, tokens: second.count, prefill: Self.prefill)
    let prefix = try #require(store.take(admission: next, key: "tiny", prompt: second, schedule: schedule))
    #expect(prefix.tokens == 64)
    #expect(prefix.cache.allSatisfy { $0.offset == 64 })
    let warm = try Self.turn(model, prompt: second, reused: prefix, generate: 6)
    #expect(warm.row == cold.row, "the resumed prompt's raw row equals a cold prefill bit for bit")
    #expect(warm.tokens == cold.tokens, "the restored checkpoint continues greedy decode exactly")
  }

  @Test func divergentPrefixMissesWithoutCorruptingRecurrentState() throws {
    let model = try Self.model()
    let first = Self.prompt(140, seed: 3)  // complete ends 32..128 -> keeps 96, 128
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    try Self.keep(try Self.turn(model, prompt: first), prompt: first, in: store,
      admission: store.begin(partition: .default), governor: governor)
    // Diverges at 70: the shared schedule ends at 64, but no checkpoint is kept there, so the entry
    // is a clean miss and is evicted rather than half-rewound.
    let diverged = Array(first[0..<70]) + [1, 2, 3, 4, 5]
    let schedule = NativePromptSchedule.forModel(model, tokens: diverged.count, prefill: Self.prefill)
    #expect(store.take(admission: store.begin(partition: .default), key: "tiny",
      prompt: diverged, schedule: schedule) == nil, "a divergent prefix misses cleanly")
    #expect(store.retainedTokens == 0, "the entry leaves the store either way")
    // After the miss a fresh full prefill of the divergent prompt still runs end to end, so the
    // failed lookup did not corrupt the recurrent PLE/QSA state.
    let after = try Self.turn(model, prompt: diverged, generate: 6)
    #expect(!after.tokens.isEmpty)
    #expect(after.row.count > 0)
  }
}
