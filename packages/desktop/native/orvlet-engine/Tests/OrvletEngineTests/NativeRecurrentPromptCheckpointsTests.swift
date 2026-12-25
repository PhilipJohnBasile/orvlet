// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Qualified hybrid prompt reuse (specs/native-sampling-cache-qualification.md, "Qualified hybrid
/// prompt reuse") on a small random-weight Qwen3.5 text network: three Gated DeltaNet layers with
/// `MambaCache` state and one full-attention layer, float32 activations like the Prism packs.
@Suite(.serialized) struct NativeRecurrentPromptCheckpointsTests {
  init() { MetalLibraryAnchor.register }

  static let step = 32
  static var prefill: PrefillParameters { PrefillParameters(stepSize: step, chunking: .remainder) }

  static func tinyModel() throws -> Qwen35Model {
    MLXRandom.seed(20_261_014)
    let configuration = try JSONDecoder().decode(Qwen35Configuration.self,
      from: NativePrismHadamardTests.data(NativePrismHadamardTests.tinyConfig()))
    let model = Qwen35Model(configuration)
    eval(model)
    return model
  }

  struct Turn {
    let row: [Float]
    let tokens: [Int]
    let cache: [KVCache]
    let recorder: NativeRecurrentCheckpointRecorder
    let boundary: NativePromptBoundary
  }

  /// One request through the production boundary: the reused prefix (if any) is resumed on the fixed
  /// schedule, `generate` greedy tokens follow, and the recorder holds the prompt's checkpoints.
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

  static func prompt(_ count: Int, seed: Int) -> [Int] { (0..<count).map { ($0 * 7 + seed) % 384 } }

  @Test func onlyAttentionPlusMambaLayoutsQualify() throws {
    let model = try Self.tinyModel()
    let cache = try model.newCache(parameters: nil)
    #expect(NativeRecurrentCheckpoints.recurrentLayers(cache) == [0, 1, 2])
    #expect(NativeRecurrentCheckpoints.recurrentLayers([KVCacheSimple(), KVCacheSimple()]) == nil, "no recurrent layer")
    #expect(NativeRecurrentCheckpoints.recurrentLayers([MambaCache(), MambaCache()]) == nil, "no attention layer")
    #expect(NativeRecurrentCheckpoints.recurrentLayers([MambaCache(), QuantizedKVCache(groupSize: 64, bits: 8)]) == nil)
    #expect(NativeRecurrentCheckpoints.recurrentLayers([MambaCache(), RotatingKVCache(maxSize: 64)]) == nil)
    #expect(!canTrimPromptCache(cache), "the generic trim contract still refuses the hybrid cache")
  }

  @Test func aShortConvolutionOnlyLayerIsCapturedAndRestoredExactly() throws {
    // LFM2's conv layer keeps one state array, Gated DeltaNet keeps two; both are exact.
    let caches: [KVCache] = [MambaCache(), KVCacheSimple()]
    let conv = try #require(caches[0] as? MambaCache)
    let attention = try #require(caches[1] as? BaseKVCache)
    let state = MLXArray((0..<12).map { Float($0) / 8 }).reshaped(2, 2, 3)
    conv.state = [state]
    conv.offset = 32
    attention.offset = 32
    #expect(NativeRecurrentCheckpoints.recurrentLayers(caches) == [0])
    let checkpoint = try #require(NativeRecurrentCheckpoints.capture(caches, layers: [0], position: 32))
    #expect(checkpoint.states.count == 1 && checkpoint.states[0].count == 1)
    #expect(checkpoint.states[0][0].asArray(Float.self) == state.asArray(Float.self))
    // Later work replaces both the convolution state and the attention rows; restoring the
    // checkpoint returns the layer's own state and trims attention to the same position.
    conv.state = [MLXArray.zeros([2, 2, 3])]
    conv.offset = 40
    _ = attention.update(keys: MLXArray.zeros([1, 2, 8, 4]), values: MLXArray.zeros([1, 2, 8, 4]))
    #expect(attention.offset == 40)
    #expect(NativeRecurrentCheckpoints.restore(caches, layers: [0], to: checkpoint))
    #expect(conv.state[0].asArray(Float.self) == state.asArray(Float.self))
    #expect(conv.offset == 32 && attention.offset == 32)
  }

  @Test func recorderKeepsTheLastCompleteChunkEndsAndThePromptEnd() throws {
    let model = try Self.tinyModel()
    // 100 tokens at step 32: [32, 32, 32, 3, 1]; complete ends 32, 64, 96; the last two are kept.
    let first = try Self.turn(model, prompt: Self.prompt(100, seed: 3))
    let kept = try #require(first.recorder.checkpoints)
    #expect(kept.chunks.map(\.position) == [64, 96] && kept.end.position == 100)
    #expect(kept.layers == [0, 1, 2])
    let state = try #require(kept.chunks.first?.states.first)
    #expect(state.count == 2 && state[1].dtype == .float32)
    #expect(kept.retainedBytes == UInt64(kept.chunks.reduce(0) { $0 + $1.states.reduce(0) { $0 + $1.reduce(0) { $0 + $1.nbytes } } }))
    #expect(kept.retainedBytes > 0)
    // A prompt within one step has no complete chunk before its end.
    let short = try Self.turn(model, prompt: Self.prompt(20, seed: 5))
    #expect(try #require(short.recorder.checkpoints).chunks.isEmpty)
  }

  @Test func partialReuseResumesAtACheckpointAndEqualsAColdRunBitForBit() throws {
    let model = try Self.tinyModel()
    let first = Self.prompt(100, seed: 3)
    // Shares 95 tokens with the first prompt: the latest shared complete chunk end is 64 (96 > 95).
    let second = Array(first[0..<95]) + (0..<41).map { ($0 * 11 + 5) % 384 }
    let cold = try Self.turn(model, prompt: second)
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let admission = store.begin(partition: .default)
    // 200 generated tokens grow the earlier cache past the cold run's key/value capacity, so the
    // resumed attention reads a trimmed view of a larger buffer.
    let earlier = try Self.turn(model, prompt: first, generate: 200)
    #expect(earlier.tokens.count == 200)
    try Self.keep(earlier, prompt: first, in: store, admission: admission, governor: governor)
    #expect(store.retainedTokens == 100)
    let next = store.begin(partition: .default)
    let schedule = NativePromptSchedule.forModel(model, tokens: second.count, prefill: Self.prefill)
    let prefix = try #require(store.take(admission: next, key: "tiny", prompt: second, schedule: schedule))
    #expect(prefix.tokens == 64 && prefix.boundary == nil)
    #expect(prefix.recurrent.map(\.position) == [64], "a resumed request inherits the checkpoints it resumed through")
    #expect(prefix.cache.allSatisfy { $0.offset == 64 })
    let warm = try Self.turn(model, prompt: second, reused: prefix)
    #expect(warm.row == cold.row, "the resumed prompt's raw row equals a cold prefill bit for bit")
    #expect(warm.tokens == cold.tokens)
    // The warm turn keeps the checkpoint it resumed through (64) plus its own ladder picks: 136
    // tokens -> complete ends 32, 64, 96, 128; Tail-2 and Tail-1 are 96 and 128, and no geometric
    // anchor fits below 128 (specs/native-sampling-cache-qualification.md, Phase 1 ladder).
    let warmKept = try #require(warm.recorder.checkpoints)
    #expect(warmKept.chunks.map(\.position) == [64, 96, 128])
  }

  @Test func identicalPromptReplaysItsRowAndContinuesExactly() throws {
    let model = try Self.tinyModel()
    let prompt = Self.prompt(70, seed: 9)
    let cold = try Self.turn(model, prompt: prompt, generate: 8)
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    try Self.keep(cold, prompt: prompt, in: store, admission: store.begin(partition: .default), governor: governor)
    let next = store.begin(partition: .default)
    let schedule = NativePromptSchedule.forModel(model, tokens: prompt.count, prefill: Self.prefill)
    let exact = try #require(store.take(admission: next, key: "tiny", prompt: prompt, schedule: schedule))
    #expect(exact.tokens == 70 && exact.boundary != nil)
    #expect(exact.recurrent.map(\.position) == [32, 64])
    let replayed = try Self.turn(model, prompt: prompt, reused: exact, generate: 8)
    #expect(replayed.row == cold.row)
    #expect(replayed.tokens == cold.tokens, "the restored prompt-end state continues exactly as the cold run")
    let again = try #require(replayed.recorder.checkpoints)
    #expect(again.chunks.map(\.position) == [32, 64] && again.end.position == 70)
  }

  @Test func aPrefixWithoutACheckpointIsAMissAndOtherPartitionsNeverShare() throws {
    let model = try Self.tinyModel()
    let first = Self.prompt(140, seed: 3)  // complete ends 32..128 -> keeps 96, 128
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    try Self.keep(try Self.turn(model, prompt: first), prompt: first, in: store,
      admission: store.begin(partition: .default), governor: governor)
    // Diverges at 70: the shared schedule ends at 64, but no checkpoint is kept there.
    let diverged = Array(first[0..<70]) + [1, 2, 3, 4, 5]
    let schedule = NativePromptSchedule.forModel(model, tokens: diverged.count, prefill: Self.prefill)
    #expect(store.take(admission: store.begin(partition: .default), key: "tiny", prompt: diverged, schedule: schedule) == nil)
    #expect(store.retainedTokens == 0, "the entry leaves the store either way")
    let other = PromptCachePartition(key: "other", salt: nil)
    try Self.keep(try Self.turn(model, prompt: first), prompt: first, in: store,
      admission: store.begin(partition: .default), governor: governor)
    let full = NativePromptSchedule.forModel(model, tokens: first.count + 3, prefill: Self.prefill)
    #expect(store.take(admission: store.begin(partition: other), key: "tiny", partition: other,
      prompt: first + [1, 2, 3], schedule: full) == nil)
  }

  @Test func checkpointsArePricedAndWiped() throws {
    let model = try Self.tinyModel()
    let prompt = Self.prompt(100, seed: 3)
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let turn = try Self.turn(model, prompt: prompt)
    let kept = try #require(turn.recorder.checkpoints)
    var priced: UInt64 = 0
    try #require(kept.rewindToEnd(turn.cache))
    let admission = store.begin(partition: .default)
    try #require(store.stage(admission: admission, key: "tiny", prompt: prompt, cache: turn.cache,
      boundary: turn.boundary.captured, recurrent: kept))
    try #require(store.commit { tokens, rowBytes in
      priced = rowBytes
      return try CacheAndReasoningTests.reserve(governor)(tokens, rowBytes)
    })
    let row = try #require(turn.boundary.captured)
    #expect(priced == row.bytes + kept.retainedBytes, "the complete-chunk checkpoints are reserved with the row")
    #expect(store.retainsRecurrentCheckpoints(.default))
    let taken = store.takeForWipe(.default)
    let arrays = NativeKVZeroizer.arrays(taken.removed)
    let checkpointArrays = NativeKVZeroizer.arrays(kept.carriers)
    #expect(checkpointArrays.allSatisfy { array in arrays.contains { $0 === array } },
      "a session wipe reaches every checkpoint buffer")
    let zeroed = NativeKVZeroizer.zero(taken.removed, retained: taken.retained)
    #expect(zeroed.arrays == zeroed.removedArrays && zeroed.verifiedArrays == zeroed.arrays, "\(zeroed)")
    #expect(store.retainedTokens == 0)
  }

  @Test func stateTierCompressesDeepRestingCheckpointsByNearly4xWhileKeepingPinAndTailExact() throws {
    MLXRandom.seed(3030)
    func makeCheckpoint(position: Int, pinned: Bool = false) -> NativeRecurrentCheckpoints.Checkpoint {
      let conv = MLXRandom.normal([1, 4, 64]).asType(.bfloat16)
      let recurrent = MLXRandom.normal([1, 16, 128, 128]).asType(.float32) // 1 MiB FP32 GDN state
      eval(conv, recurrent)
      return NativeRecurrentCheckpoints.Checkpoint(position: position, states: [[conv, recurrent]], pinned: pinned)
    }

    let pinnedCP = makeCheckpoint(position: 512, pinned: true)
    let deep1 = makeCheckpoint(position: 1024)
    let deep2 = makeCheckpoint(position: 2048)
    let tail2 = makeCheckpoint(position: 4096)
    let tail1 = makeCheckpoint(position: 4608)
    let endCP = makeCheckpoint(position: 5000)

    let origDeep1 = deep1.states[0][1]
    let origDeep1Bytes = deep1.bytes

    var bundle = NativeRecurrentCheckpoints(
      layers: [0],
      chunks: [pinnedCP, deep1, deep2, tail2, tail1],
      end: endCP,
      structuralPin: 512)

    let saved = bundle.applyStateTiers(recentExactCount: 2)
    #expect(saved > 0)

    // Tier 1: structural pin, Tail-2, Tail-1, and end stay strictly .exact FP32.
    #expect(bundle.chunks[0].tier == .exact && bundle.chunks[0].pinned)
    #expect(bundle.chunks[3].tier == .exact)
    #expect(bundle.chunks[4].tier == .exact)
    #expect(bundle.end.tier == .exact)

    // Tier 2: deep resting ladder checkpoints compress to .int8Resting (~3.88x smaller).
    #expect(bundle.chunks[1].tier == .int8Resting)
    #expect(bundle.chunks[2].tier == .int8Resting)
    let ratio = Double(origDeep1Bytes) / Double(bundle.chunks[1].bytes)
    #expect(ratio >= 3.5, "Resting INT8 checkpoint must achieve >= 3.5x compression vs FP32 (got \(ratio)x)")

    // Transparent restore widens .int8Resting back to FP32 accurately, and carriers include INT8 buffers.
    let mamba = MambaCache()
    mamba.offset = 5000
    let attn = KVCacheSimple()
    _ = attn.update(keys: MLXArray.zeros([1, 1, 5000, 4]), values: MLXArray.zeros([1, 1, 5000, 4]))
    let caches: [KVCache] = [mamba, attn]
    #expect(NativeRecurrentCheckpoints.restore(caches, layers: [0], to: bundle.chunks[1]))
    #expect(mamba.offset == 1024 && attn.offset == 1024)
    #expect(mamba.state.count == 2 && mamba.state[1].dtype == .float32)
    let restored = mamba.state[1]
    eval(restored, origDeep1)
    let relErr = (MLX.mean(MLX.abs(restored - origDeep1)) / (MLX.mean(MLX.abs(origDeep1)) + Float(1e-6))).item(Float.self)
    #expect(relErr < 0.02, "Restored INT8 resting state relative mean error too high: \(relErr)")
    #expect(bundle.carriers.count == 6)
  }
}
