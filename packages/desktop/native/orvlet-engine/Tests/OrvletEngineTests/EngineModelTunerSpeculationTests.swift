// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Speculative modes in the model tuner (specs/engine-model-tuning.md, "Speculative modes").
@Suite struct EngineModelTunerSpeculationTests {
  typealias T = EngineModelTuner

  @Test func promptLookupDepthsEnterTheSpaceOnlyForAPlainMLXModel() {
    let plain = T.space(.init(supportsPromptLookup: true)).first { $0.id == "promptLookup" }
    #expect(plain?.alternatives.map(\.promptLookupTokens) == [0, 2, 8])
    #expect(plain?.alternatives.allSatisfy { $0.flintKernel == nil } == true)
    #expect(T.space(.init()).allSatisfy { $0.id != "promptLookup" })
    #expect(T.space(.init(format: .gguf, supportsPromptLookup: true)).allSatisfy { $0.id != "promptLookup" })
  }

  @Test func flintMeasuresTheNativePathWithLookupAgainstTheKernel() {
    let knob = T.space(.init(supportsPromptLookup: true, hasFlintKernel: true)).first { $0.id == "promptLookup" }
    #expect(knob?.alternatives.map(\.promptLookupTokens) == [2, 4, 8])
    #expect(knob?.alternatives.allSatisfy { $0.flintKernel == false } == true)
    #expect(T.merged(.init(promptLookupTokens: 4, flintKernel: false), .init(compiledGraphs: true)) == .init(compiledGraphs: true, promptLookupTokens: 4, flintKernel: false))
    #expect(T.merged(.init(promptLookupTokens: 4), .init(promptLookupTokens: 8)) == nil)
  }

  @Test func aDraftModelEntersTheSpaceForAPlainModelAndExcludesOtherSpeculation() {
    let knob = T.space(.init(supportsPromptLookup: true, drafters: ["a/small", "a/tiny"])).first { $0.id == "draftModel" }
    #expect(knob?.alternatives.map(\.draftTokens) == [2, 4, 2, 4])
    #expect(knob?.alternatives.first?.draftModel == "a/small")
    #expect(T.space(.init(supportsPromptLookup: true, hasFlintKernel: true, drafters: ["a/small"])).allSatisfy { $0.id != "draftModel" })
    #expect(T.merged(.init(draftModel: "a/small", draftTokens: 4), .init(promptLookupTokens: 4)) == nil)
    #expect(T.merged(.init(draftModel: "a/small", draftTokens: 4), .init(compiledGraphs: true))?.draftModel == "a/small")
    let applied = T.Knobs(draftModel: "a/small", draftTokens: 4).applied(to: NativeLoadProfile())
    #expect(applied.draftModel == "a/small" && applied.draftTokens == 4)
    #expect(T.Knobs(draftModel: "a/small", draftTokens: 4).summary == "draft small × 4")
  }

  @Test func speculativeKnobsAreSearchedBeforeTheRest() {
    let ids = T.space(.init(supportsPromptLookup: true, drafters: ["a/small"])).map(\.id)
    #expect(ids.first == "promptLookup" && ids.firstIndex(of: "draftModel")! < ids.firstIndex(of: "prefillChunk")!)
  }

  @Test func knobsApplyAndSummariseTheSpeculativeFields() {
    let knobs = T.Knobs(promptLookupTokens: 8, flintKernel: false)
    let profile = knobs.applied(to: NativeLoadProfile())
    #expect(profile.promptLookupTokens == 8 && profile.flintKernel == false)
    #expect(knobs.summary == "prompt lookup 8 tokens, Flint kernel off")
    #expect(T.Knobs(promptLookupTokens: 0).summary == "prompt lookup off")
    // A caller's explicit setting wins over a saved profile.
    var explicit = NativeLoadProfile(); explicit.promptLookupTokens = 2
    #expect(knobs.filling(defaultsOf: explicit).promptLookupTokens == 2)
    #expect(!knobs.isDefault)
  }

  @Test func theScoreCountsTheCopyHeavyAndOpenAnswers() {
    func measurement(edit: Double, chat: Double) -> T.Measurement {
      var m = T.Measurement(shortPrefillTokensPerSecond: 1_000, shortDecodeTokensPerSecond: 100, longPrefillTokensPerSecond: 800,
        longDecodeTokensPerSecond: 50, tokens: [[1]])
      m.editDecodeTokensPerSecond = edit; m.chatDecodeTokensPerSecond = chat
      return m
    }
    // Lookup that triples the copy-heavy rate and costs 5 % on the open one wins; one that only costs loses.
    let base = T.score(measurement(edit: 100, chat: 100), goal: .fastest)
    #expect(T.score(measurement(edit: 300, chat: 95), goal: .fastest) > base)
    #expect(T.score(measurement(edit: 100, chat: 95), goal: .fastest) < base)
    // The long-context goal ranks on the 16K part alone.
    #expect(T.score(measurement(edit: 300, chat: 95), goal: .longestContext) == T.score(measurement(edit: 1, chat: 1), goal: .longestContext))
  }

  @Test func aProfileSavedBeforeSpeculativeModesStillDecodes() throws {
    let json = #"{"shortDecodeTokensPerSecond":10,"tokens":[[1]]}"#
    let decoded = try JSONDecoder().decode(T.Measurement.self, from: Data(json.utf8))
    #expect(decoded.editDecodeTokensPerSecond == nil && decoded.chatDecodeTokensPerSecond == nil)
    let loaded = try JSONDecoder().decode(NativeLoadProfile.self, from: Data(#"{"prefillChunk":256}"#.utf8))
    #expect(loaded.promptLookupTokens == nil && loaded.flintKernel == nil)
  }
}
