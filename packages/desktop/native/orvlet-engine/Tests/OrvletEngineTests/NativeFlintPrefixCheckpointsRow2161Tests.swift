// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Multi-checkpoint prefix cache for the sliding-window Flint (specs/orvlet-engine-flint-prefix-checkpoints-row-2161.md).
/// Small-model tests run anywhere; the real-weight timing is opt-in (`ORVLET_ENGINE_TEST_FLINT_FOLDER`).
@Suite(.serialized) struct NativeFlintPrefixCheckpointsRow2161Tests {
  init() { MetalLibraryAnchor.register }

  /// The logits of the first generated position after a prefill through the model's own `prepare`.
  static func firstLogits(_ model: NativeFlintModel, tokens: [Int32], step: Int = 8) throws -> (logits: MLXArray, seconds: Double) {
    let start = Date()
    let cache = try model.newCache(parameters: nil)
    let prepared = try model.prepare(LMInput(tokens: MLXArray(tokens)), cache: cache, state: nil, prefill: PrefillParameters(stepSize: step))
    guard case .tokens(let rest) = prepared else { throw CoreFailure(code: "test", message: "expected remaining tokens") }
    let logits = model(rest.tokens.reshaped(1, -1), cache: cache)[0, -1].asType(.float32)
    eval(logits)
    return (logits, Date().timeIntervalSince(start))
  }

  @Test func aPromptSharingOnlyItsFirstPartResumesFromACheckpointAndMatchesAColdPrefill() throws {
    let model = try NativeFlintPrefillRows2176And2179Tests.smallModel()
    model.checkpoints.interval = 16
    let shared = (0..<70).map { Int32(($0 * 37 + 11) % 250 + 3) }
    let first = shared + (0..<30).map { Int32(($0 * 91 + 5) % 250 + 3) }
    let second = shared + (0..<25).map { Int32(($0 * 53 + 17) % 250 + 3) }
    _ = try Self.firstLogits(model, tokens: first)
    #expect(model.checkpoints.status.count == 6, "checkpoints at 16, 32, 48, 64, 80 and 96")
    let resumed = try Self.firstLogits(model, tokens: second)
    #expect(model.checkpoints.status.hits == 1)
    model.checkpoints.clear()
    let cold = try Self.firstLogits(model, tokens: second)
    let difference = abs(resumed.logits - cold.logits).max().item(Float.self)
    #expect(difference <= 1e-4, "resumed prefill must equal the cold one: \(difference)")
  }

  @Test func oneDifferentTokenBeforeACheckpointRulesItOut() throws {
    let model = try NativeFlintPrefillRows2176And2179Tests.smallModel()
    model.checkpoints.interval = 16
    let base = (0..<64).map { Int32(($0 * 37 + 11) % 250 + 3) }
    _ = try Self.firstLogits(model, tokens: base)
    var changed = base
    changed[40] = changed[40] % 250 + 1
    let found = model.checkpoints.longest(keys: model.checkpoints.prefixKeys(changed, upTo: 63))
    #expect(found?.position == 32, "the 48-token checkpoint covers the changed token and must not match")
    _ = try Self.firstLogits(model, tokens: changed)
    #expect(model.checkpoints.status.hits == 2)
  }

  @Test func theStoreKeepsAtMostItsCountAndMemoryCapAndSaysSo() throws {
    let model = try NativeFlintPrefillRows2176And2179Tests.smallModel()
    model.checkpoints.interval = 8
    model.checkpoints.maximumCheckpoints = 3
    let tokens = (0..<80).map { Int32(($0 * 29 + 7) % 250 + 3) }
    _ = try Self.firstLogits(model, tokens: tokens)
    var status = model.checkpoints.status
    #expect(status.count == 3 && status.maximumCheckpoints == 3)
    model.checkpoints.clear()
    model.checkpoints.maximumCheckpoints = 64
    model.checkpoints.memoryCapBytes = 1
    _ = try Self.firstLogits(model, tokens: tokens)
    status = model.checkpoints.status
    #expect(status.count == 0 && status.bytes == 0 && status.capBytes == 1, "a checkpoint larger than the cap is not kept")
    model.checkpoints.memoryCapBytes = NativeFlintPrefixCheckpoints.defaultMemoryCapBytes
    model.checkpoints.enabled = false
    _ = try Self.firstLogits(model, tokens: tokens)
    #expect(model.checkpoints.status.count == 0, "disabled stores nothing")
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func aNewSessionSharingNineteenKTokensGetsItsFirstTokenAtLeastTwiceAsFast() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let (summary, ratio, relative, sameTop): (String, Double, Float, Bool) = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      let filler = NativeFlintPrefillRows2176And2179Tests.prompt(context, tokens: 19_000)
      let tailA = context.tokenizer.encode(text: String(repeating: "Session A asks about the lighthouse keeper's log. ", count: 90), addSpecialTokens: false).prefix(1_200).map(Int32.init)
      let tailB = context.tokenizer.encode(text: String(repeating: "Session B wants a summary of the harbour schedule. ", count: 90), addSpecialTokens: false).prefix(1_000).map(Int32.init)
      let sessionA = filler + tailA, sessionB = filler + tailB
      model.checkpoints.clear()
      _ = try Self.firstLogits(model, tokens: sessionA, step: 512)       // session A fills the store
      let stored = model.checkpoints.status
      let warm = try Self.firstLogits(model, tokens: sessionB, step: 512) // session B resumes at 18,432
      let hitsAfterWarm = model.checkpoints.status.hits
      model.checkpoints.clear()
      let cold = try Self.firstLogits(model, tokens: sessionB, step: 512) // the same prompt cold
      let relative = (abs(warm.logits - cold.logits).max() / (abs(cold.logits).max() + 1e-6)).item(Float.self)
      let sameTop = argMax(warm.logits, axis: -1).item(Int.self) == argMax(cold.logits, axis: -1).item(Int.self)
      return ("session A stored \(stored.count) checkpoints (\(stored.bytes) bytes, cap \(stored.capBytes)); hits after B \(hitsAfterWarm); cold first token \(String(format: "%.2f", cold.seconds)) s, resumed \(String(format: "%.2f", warm.seconds)) s",
        cold.seconds / warm.seconds, relative, sameTop)
    }
    print("FLINT_CHECKPOINTS \(summary); speedup \(ratio); logits relative difference \(relative); same top token \(sameTop)")
    #expect(ratio >= 2, "first token must arrive at least twice as soon: \(summary)")
    #expect(sameTop && relative < 0.05, "resumed logits differ by \(relative)")
  }
}
