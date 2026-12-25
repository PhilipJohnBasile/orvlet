// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2269 (specs/orvlet-engine-math-accuracy-row-2269.md): a frozen 100-problem MATH-style
/// subset graded through the engine with a load-time speed feature off and on, failing when the
/// graded accuracy moves by more than the run-to-run spread the same configuration shows. The
/// fixture, the grader and the verdict rule are pure and tested without weights; the real run needs
/// `ORVLET_ENGINE_TEST_MODEL_HOME` and is executed on the gpu lane, one configuration at a time.
@Suite(.serialized) struct EngineMathAccuracyRow2269Tests {
  init() { MetalLibraryAnchor.register }

  static var fixturePath: String {
    URL(fileURLWithPath: #filePath).deletingLastPathComponent() // Tests/OrvletEngineTests
      .deletingLastPathComponent() // Tests
      .deletingLastPathComponent() // package root
      .appendingPathComponent("fixtures/math-accuracy/math-100.json").path
  }

  @Test func theFrozenFixtureCarriesOneHundredGradedProblemsAndNamesTheMissingDataset() throws {
    let fixture = try EngineMathAccuracy.fixture(path: Self.fixturePath)
    #expect(fixture.problems.count == 100, "row 2269 grades a frozen 100-problem subset")
    #expect(Set(fixture.problems.map(\.id)).count == 100, "every problem id is distinct")
    #expect(fixture.problems.allSatisfy { !$0.problem.isEmpty && !$0.answer.isEmpty },
      "every problem carries a statement and a gold answer")
    #expect(Set(fixture.problems.map(\.category)).count >= 8, "the subset spans eight categories")
    // The receipt's missing download, recorded in the fixture rather than in prose alone.
    #expect(fixture.standInFor.dataset == "HuggingFaceH4/MATH-500", "\(fixture.standInFor.dataset)")
    #expect(fixture.standInFor.reason.contains("Hugging Face cache"), "\(fixture.standInFor.reason)")
    #expect(fixture.instruction.lowercased().contains("answer:"), "the instruction tells the model how to claim")
    // Every gold answer is answerable by the grader's own rules: it parses or it is a plain token.
    for problem in fixture.problems {
      let graded = EngineMathAccuracy.graded(response: "so the result is clear\nAnswer: \(problem.answer)", gold: problem.answer)
      #expect(graded, "\(problem.id) gold answer \(problem.answer) must grade true against itself")
    }
  }

  @Test func theGraderReadsBoxedAnswersAnswerLinesAndEquivalentSpellings() {
    #expect(EngineMathAccuracy.claimedAnswer("Work… \\boxed{42}") == "42")
    #expect(EngineMathAccuracy.claimedAnswer("Answer: 42") == "42")
    #expect(EngineMathAccuracy.claimedAnswer("answer: 42\nbecause two is even") == "42")
    #expect(EngineMathAccuracy.claimedAnswer("no claim at all") == nil)
    #expect(EngineMathAccuracy.graded(response: "so it is \\boxed{42}", gold: "42"))
    #expect(EngineMathAccuracy.graded(response: "Answer: 0.5", gold: "1/2"), "1/2 and 0.5 are one value")
    #expect(EngineMathAccuracy.graded(response: "Answer: 1/2", gold: "0.5"))
    #expect(EngineMathAccuracy.graded(response: "Answer: $1,000", gold: "1000"), "separators are not content")
    #expect(EngineMathAccuracy.graded(response: "Answer: 25%", gold: "25"), "a percent sign is not content")
    #expect(EngineMathAccuracy.graded(response: "Answer: \\frac{1}{2}", gold: "1/2"), "\\frac survives")
    #expect(EngineMathAccuracy.graded(response: "Answer: \\text{7.5}", gold: "7.5"))
    #expect(!EngineMathAccuracy.graded(response: "Answer: 41", gold: "42"), "a wrong claim grades wrong")
    #expect(!EngineMathAccuracy.graded(response: "I could not work it out", gold: "42"), "no claim grades wrong")
    #expect(!EngineMathAccuracy.graded(response: "Answer: 1/2", gold: "1/3"), "close fractions are not equal")
    // The last claim wins: a model that corrects itself is graded on the correction it ends with.
    #expect(EngineMathAccuracy.claimedAnswer("Answer: 3\nAh, correct: \\boxed{5}") == "5")
  }

  @Test func theVerdictFailsOnlyBeyondTheMeasuredRunToRunSpread() throws {
    let stable = try EngineMathAccuracy.verdict(baseline: [0.4, 0.4, 0.4], feature: 0.4)
    #expect(stable.spread < 1e-9 && stable.delta < 1e-9 && stable.withinSpread,
      "identical runs leave no spread and no delta: \(stable.summary)")
    let regression = try EngineMathAccuracy.verdict(baseline: [0.4, 0.4, 0.4], feature: 0.3)
    #expect(regression.spread < 1e-9 && abs(regression.delta - 0.1) < 1e-9 && !regression.withinSpread,
      "no measured spread means any movement is a failure: \(regression.summary)")
    // A movement inside what the same configuration shows run to run is noise, not a regression.
    let noisy = try EngineMathAccuracy.verdict(baseline: [0.4, 0.5], feature: 0.5)
    #expect(abs(noisy.spread - 0.1) < 1e-9 && abs(noisy.delta - 0.05) < 1e-9 && noisy.withinSpread,
      "the noise floor absorbs a movement inside it: \(noisy.summary)")
    let beyond = try EngineMathAccuracy.verdict(baseline: [0.5, 0.4, 0.5], feature: 0.2)
    #expect(!beyond.withinSpread, "a drop past the measured spread fails")
    // One run cannot measure a spread, and the check says so instead of inventing one.
    #expect(throws: CoreFailure.self) { try EngineMathAccuracy.verdict(baseline: [0.4], feature: 0.4) }
    let fixture = try EngineMathAccuracy.fixture(path: Self.fixturePath)
    #expect(EngineMathAccuracy.accuracy(responses: [
      (id: "a", text: "Answer: 1", gold: "1"), (id: "b", text: "Answer: 2", gold: "1"),
    ], fixture: fixture) == 0.5, "accuracy is the graded share, not a guess")
  }

  /// Real weights (Qwen3-0.6B-4bit, `lane.sh gpu k5c`, one configuration at a time): the frozen
  /// subset with prompt-lookup speculation off three times — the measured run-to-run spread — then
  /// on once. The engine documents that load setting as one greedy output cannot change by, so the
  /// check is exactly the gate that claim needs: any movement the spread does not cover fails.
  @Test func theFrozenSubsetKeepsTheSpeculativeLoadSettingInsideTheRunToRunSpread() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return
    }
    let fixture = try EngineMathAccuracy.fixture(path: Self.fixturePath)
    var options = EngineOptions()
    options.home = home
    options.modelsDirectory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".orvlet/models").path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models(refresh: true).first(where: { $0.kind == "chat" && $0.id.contains("Qwen3-0.6B-4bit") })?.id else {
      print("skipped: Qwen3-0.6B-4bit is not in the test home"); await host.shutdown(); return
    }

    func pass(name: String, promptLookupTokens: Int) async throws -> (correct: Int, seconds: Double) {
      var profile = NativeLoadProfile(kvPrecision: .float16, context: .tokens(16_384), prefillChunk: 256)
      profile.promptLookupTokens = promptLookupTokens
      _ = try await host.load(model, profile: profile)
      let started = Date()
      var correct = 0
      for problem in fixture.problems {
        let prompt = "\(fixture.instruction)\n\n\(problem.problem)"
        let completion = try await host.complete(model: model,
          messages: [.init(role: .user, content: prompt)], maxTokens: 128, temperature: 0)
        if EngineMathAccuracy.graded(response: completion.text, gold: problem.answer) { correct += 1 }
      }
      let seconds = Date().timeIntervalSince(started)
      print("[row 2269] \(name): \(correct)/\(fixture.problems.count) correct "
        + "(\(String(format: "%.1f", Double(correct) / Double(fixture.problems.count) * 100))%) in "
        + "\(String(format: "%.1f", seconds)) s")
      return (correct, seconds)
    }

    var baseline: [Double] = []
    for run in 1...3 {
      let result = try await pass(name: "pass \(run), prompt lookup off", promptLookupTokens: 0)
      baseline.append(Double(result.correct) / Double(fixture.problems.count))
    }
    let feature = try await pass(name: "pass 4, prompt lookup on", promptLookupTokens: 4)
    let verdict = try EngineMathAccuracy.verdict(baseline: baseline,
      feature: Double(feature.correct) / Double(fixture.problems.count))
    print("[row 2269] \(verdict.summary)")
    await host.shutdown()
    #expect(verdict.withinSpread,
      "prompt-lookup speculation moved graded accuracy beyond the measured run-to-run spread: \(verdict.summary)")
  }
}
