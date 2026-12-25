// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// DRY sampling's penalty arithmetic, request parsing and presets (specs/orvlet-engine-runtime-parity.md,
/// "DRY sampling"). Real MLX and GGUF generation is exercised in RuntimeParityModelTests.
struct DRYSamplingTests {
  init() { MetalLibraryAnchor.register }

  @Test func theProcessorPenalizesOnlyTheRepeatingTokenAndReadsSampledTokensLate() throws {
    let settings = try #require(NativeDRYSettings({ var s = LocalSampling(); s.dryMultiplier = 1; return s }()))
    var processor = DRYLogitProcessor(settings: settings, breakers: [], history: [1, 2, 3, 1, 2])
    let logits = MLXArray.zeros([1, 10], type: Float.self)
    let first = processor.process(logits: logits).asArray(Float.self)
    #expect(first[3] == -1, "the token that would extend the repeat")
    #expect(first.enumerated().filter { $0.offset != 3 }.allSatisfy { $0.element == 0 }, "no other token is touched")
    processor.didSample(token: MLXArray(Int32(3)))
    let second = processor.process(logits: logits).asArray(Float.self)
    #expect(abs(second[1] + 1.75) < 1e-5, "the sampled token joins the history: [1, 2, 3] repeats, 1 would extend it")
    let copy = processor.copy()
    processor.didSample(token: MLXArray(Int32(9)))
    #expect(copy.history.all() == [1, 2, 3, 1, 2, 3], "a copy does not see later tokens")
  }

  @Test func penaltiesTargetTheTokenThatWouldExtendARepeat() {
    let m = 0.8, base = 1.75
    #expect(NativeDRYSettings.penalties(history: [1, 2, 3, 1, 2], multiplier: m, base: base, allowedLength: 2, lastN: -1,
      breakers: []) == [3: m])
    // A longer repeat is penalized more: base^(length - allowed).
    let longer = NativeDRYSettings.penalties(history: [5, 1, 2, 3, 5, 1, 2], multiplier: m, base: base, allowedLength: 2,
      lastN: -1, breakers: [])
    #expect(abs((longer[3] ?? 0) - m * base) < 1e-9)
    #expect(NativeDRYSettings.penalties(history: [1, 2, 3, 1, 2], multiplier: m, base: base, allowedLength: 3, lastN: -1,
      breakers: []).isEmpty, "a repeat shorter than the allowed length is free")
    #expect(NativeDRYSettings.penalties(history: [1, 2, 3, 1, 2], multiplier: m, base: base, allowedLength: 2, lastN: -1,
      breakers: [2]).isEmpty, "a match never crosses a breaker")
    #expect(NativeDRYSettings.penalties(history: [1, 2, 3, 9, 9, 1, 2], multiplier: m, base: base, allowedLength: 2, lastN: 3,
      breakers: []).isEmpty, "only the window is searched")
    #expect(NativeDRYSettings.penalties(history: [1, 2, 3, 1, 2], multiplier: 0, base: base, allowedLength: 2, lastN: -1,
      breakers: []).isEmpty)
    let huge = NativeDRYSettings.penalties(history: Array(repeating: 7, count: 4000), multiplier: 1, base: 10, allowedLength: 2,
      lastN: -1, breakers: [])
    #expect((huge[7] ?? 0).isFinite && (huge[7] ?? 0) <= 1e9 + 1, "the exponent is capped")
    #expect(NativeDRYSettings.zArray([1, 1, 2, 1, 1]) == [5, 1, 0, 2, 1])
  }

  @Test func requestsPresetsAndDefaults() throws {
    func parse(_ extra: [String: Any]) throws -> LocalSampling {
      var body: [String: Any] = ["messages": [["role": "user", "content": "hi"]]]
      for (key, value) in extra { body[key] = value }
      return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false).inference.sampling
    }
    let sampling = try parse(["dry_multiplier": 0.8, "dry_base": 2, "dry_allowed_length": 3, "dry_penalty_last_n": 256,
      "dry_sequence_breakers": ["\n", "."]])
    let settings = try #require(NativeDRYSettings(sampling))
    #expect(settings.multiplier == 0.8 && settings.base == 2 && settings.allowedLength == 3 && settings.penaltyLastN == 256)
    #expect(settings.breakers == ["\n", "."])
    let defaults = try #require(NativeDRYSettings(try parse(["dry_multiplier": 1])))
    #expect(defaults.base == 1.75 && defaults.allowedLength == 2 && defaults.penaltyLastN == -1 && defaults.breakers == ["\n", ":", "\"", "*"])
    #expect(NativeDRYSettings(try parse([:])) == nil, "off by default")
    #expect(NativeDRYSettings(try parse(["dry_multiplier": 1, "dry_penalty_last_n": 0])) == nil, "a window of 0 is off")
    for bad: [String: Any] in [["dry_multiplier": -1], ["dry_base": 0.5], ["dry_allowed_length": 1.5], ["dry_penalty_last_n": -2],
      ["dry_sequence_breakers": [""]], ["dry_sequence_breakers": "x"], ["dry_sequence_breakers": Array(repeating: "a", count: 17)]] {
      #expect(throws: LocalAPIInputError.self, "\(bad)") { _ = try parse(bad) }
    }
    let gguf = NativeAPIGeneration.ggufSampling(sampling)
    #expect(gguf["dry_multiplier"] as? Double == 0.8)
    #expect(gguf["dry_sequence_breakers"] as? [String] == ["\n", "."])
    #expect(NativeAPIGeneration.ggufSampling(LocalSampling())["dry_multiplier"] == nil)

    var preset = EngineModelPreset(model: "m")
    preset.dryMultiplier = 0.5; preset.dryAllowedLength = 4
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "p")], tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: nil, temperature: nil)
    let applied = EnginePresetTable([preset], modelIDs: ["m"]).applying(model: "m", alias: nil, to: request)
    #expect(applied.sampling.dryMultiplier == 0.5 && applied.sampling.dryAllowedLength == 4)
    var bad = EngineModelPreset(model: "m", alias: "x")
    bad.dryBase = 0.2
    #expect(bad.problem != nil)
  }
}
