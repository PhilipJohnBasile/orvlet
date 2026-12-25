// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2531 (specs/native-recurrent-state-bf16-row2531.md): with the setting on, a hybrid prompt's recurrent-state
/// checkpoints are kept as bfloat16, half the bytes, and a resumed request stays within tolerance of float32. Runs on
/// the small random-weight Qwen3.5 network the hybrid prompt-reuse suite uses (float32 state).
@Suite(.serialized) struct NativeRecurrentStateBF16Row2531Tests {
  init() { MetalLibraryAnchor.register }

  private func keptCheckpoints(halfSize: Bool, model: Qwen35Model, prompt: [Int]) throws -> (NativeRecurrentCheckpoints, NativeRecurrentPromptCheckpointsTests.Turn) {
    NativeRecurrentCheckpoints.halfSizeState.value = halfSize
    defer { NativeRecurrentCheckpoints.halfSizeState.value = false }
    let turn = try NativeRecurrentPromptCheckpointsTests.turn(model, prompt: prompt)
    return (try #require(turn.recorder.checkpoints), turn)
  }

  @Test func theSettingHalvesTheBytesAHybridCheckpointHolds() throws {
    let model = try NativeRecurrentPromptCheckpointsTests.tinyModel()
    let prompt = NativeRecurrentPromptCheckpointsTests.prompt(100, seed: 3)
    let (full, _) = try keptCheckpoints(halfSize: false, model: model, prompt: prompt)
    let (half, _) = try keptCheckpoints(halfSize: true, model: model, prompt: prompt)
    #expect(full.retainedBytes > 0)
    #expect(half.retainedBytes * 2 == full.retainedBytes, "bfloat16 holds exactly half of float32: \(half.retainedBytes) vs \(full.retainedBytes)")
    let endFull = full.end.bytes, endHalf = half.end.bytes
    #expect(endHalf * 2 == endFull)
    #expect(half.end.states.flatMap { $0 }.allSatisfy { $0.dtype == .bfloat16 })
    #expect(full.end.states.flatMap { $0 }.allSatisfy { $0.dtype == .float32 })
    print("[row 2531] chunk checkpoints \(full.retainedBytes) -> \(half.retainedBytes) bytes; end checkpoint \(endFull) -> \(endHalf) bytes")
  }

  @Test func aRestoredStateIsWidenedBackAndStaysWithinToleranceOfFloat32() throws {
    let model = try NativeRecurrentPromptCheckpointsTests.tinyModel()
    let prompt = NativeRecurrentPromptCheckpointsTests.prompt(100, seed: 3)
    let (kept, turn) = try keptCheckpoints(halfSize: true, model: model, prompt: prompt)
    let (reference, _) = try keptCheckpoints(halfSize: false, model: model, prompt: prompt)
    #expect(kept.rewindToEnd(turn.cache))
    let layers = try #require(NativeRecurrentCheckpoints.recurrentLayers(turn.cache))
    var worst: Float = 0
    for (slot, index) in layers.enumerated() {
      let layer = try #require(turn.cache[index] as? MambaCache)
      let restored = layer.state
      #expect(restored.allSatisfy { $0.dtype == .float32 }, "restored state is widened to the layer's own dtype")
      for (array, exact) in zip(restored, reference.end.states[slot]) {
        let a = array.asArray(Float.self), b = exact.asArray(Float.self)
        let scale = max(b.map { abs($0) }.max() ?? 0, 1e-6)
        worst = max(worst, zip(a, b).map { abs($0 - $1) / scale }.max() ?? 0)
      }
    }
    print("[row 2531] worst restored-state error relative to the largest value: \(worst)")
    #expect(worst < 0.01, "bfloat16 keeps about 3 significant digits")
  }

  @Test func aResumedRequestStaysWithinToleranceOfAColdRun() throws {
    let model = try NativeRecurrentPromptCheckpointsTests.tinyModel()
    let first = NativeRecurrentPromptCheckpointsTests.prompt(100, seed: 3)
    let second = Array(first[0..<95]) + (0..<41).map { ($0 * 11 + 5) % 384 }
    let cold = try NativeRecurrentPromptCheckpointsTests.turn(model, prompt: second)
    NativeRecurrentCheckpoints.halfSizeState.value = true
    defer { NativeRecurrentCheckpoints.halfSizeState.value = false }
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let admission = store.begin(partition: .default)
    let earlier = try NativeRecurrentPromptCheckpointsTests.turn(model, prompt: first)
    try NativeRecurrentPromptCheckpointsTests.keep(earlier, prompt: first, in: store, admission: admission, governor: governor)
    let next = store.begin(partition: .default)
    let schedule = NativePromptSchedule.forModel(model, tokens: second.count, prefill: NativeRecurrentPromptCheckpointsTests.prefill)
    let prefix = try #require(store.take(admission: next, key: "tiny", prompt: second, schedule: schedule))
    #expect(prefix.tokens == 64)
    let warm = try NativeRecurrentPromptCheckpointsTests.turn(model, prompt: second, reused: prefix)
    let scale = max(cold.row.map { abs($0) }.max() ?? 0, 1e-6)
    let worst = zip(warm.row, cold.row).map { abs($0 - $1) / scale }.max() ?? 0
    print("[row 2531] resumed vs cold logits: worst relative error \(worst); equal tokens: \(warm.tokens == cold.tokens)")
    #expect(worst < 0.05)
    #expect(warm.row.firstIndex(of: warm.row.max() ?? 0) == cold.row.firstIndex(of: cold.row.max() ?? 0), "the top token is unchanged")
  }
}
