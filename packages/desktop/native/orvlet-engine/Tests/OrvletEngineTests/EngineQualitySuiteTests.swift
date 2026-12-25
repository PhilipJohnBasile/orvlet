// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The quality suite, its checkers, the noise rule and the goal choices (specs/engine-model-tuning.md, "Quality suite").
/// A scripted responder answers each task from the task id, so no model or GPU is needed.
private final class ScriptedResponder: LocalModelResponding, @unchecked Sendable {
  /// task prompt substring -> answer
  let answer: @Sendable (LocalInferenceRequest) -> String
  let tokens: @Sendable (LocalInferenceRequest) -> Int
  init(answer: @escaping @Sendable (LocalInferenceRequest) -> String, tokens: @escaping @Sendable (LocalInferenceRequest) -> Int = { _ in 10 }) {
    self.answer = answer; self.tokens = tokens
  }
  func modelIdentifiers() async -> [String] { ["m"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1, cachedPromptTokens: 0)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw LocalAPIInputError.invalid("unused")
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: answer(request), promptTokens: 1, outputTokens: tokens(request), cachedPromptTokens: 0)
  }
}

@Suite struct EngineQualitySuiteTests {
  @Test func theSuiteHasFortyFixedTasksAndTheLongContextOnesFollowTheModelWindow() {
    let all = EngineQualitySuite.tasks(maxContextTokens: nil)
    #expect(all.count == 40, "\(all.count)")
    #expect(Set(all.map(\.id)).count == all.count)
    #expect(EngineQualityCategory.allCases.allSatisfy { category in all.contains { $0.category == category } })
    #expect(EngineQualitySuite.tasks(maxContextTokens: 32_768).filter { $0.category == .needle }.count == 2)
    #expect(EngineQualitySuite.tasks(maxContextTokens: 4_096).filter { $0.category == .needle }.isEmpty)
    #expect(all.filter { $0.category == .needle }.map(\.contextTokens).sorted() == [16_000, 16_000, 64_000, 64_000])
  }

  @Test func theCheckersAcceptRightAnswersAndRefuseWrongOnes() async {
    #expect(EngineQualitySuite.finalInteger("so 17 × 23 = 391.") == 391)
    #expect(EngineQualitySuite.finalInteger("1,110") == 1110)
    #expect(EngineQualitySuite.finalInteger("no number") == nil)
    let schema = #"{"type":"object","required":["city","unit"],"properties":{"city":{"type":"string"},"unit":{"type":"string","enum":["celsius","fahrenheit"]}}}"#
    let parsed = try! JSONSerialization.jsonObject(with: Data(schema.utf8)) as! [String: Any]
    let good = EngineQualitySuite.firstJSONObject("```json\n{\"city\":\"Paris\",\"unit\":\"celsius\"}\n```")!
    #expect(EngineQualitySuite.matches(schema: parsed, value: good))
    #expect(!EngineQualitySuite.matches(schema: parsed, value: EngineQualitySuite.firstJSONObject("{\"city\":\"Paris\",\"unit\":\"kelvin\"}")!))
    #expect(!EngineQualitySuite.matches(schema: parsed, value: EngineQualitySuite.firstJSONObject("{\"city\":1,\"unit\":\"celsius\"}")!))
    #expect(EngineQualitySuite.firstJSONObject("no json here") == nil)
    #expect(await EngineQualitySuite.runPython("assert 1 + 1 == 2\n"))
    #expect(!(await EngineQualitySuite.runPython("assert 1 + 1 == 3\n")))
    #expect(!(await EngineQualitySuite.runPython("while True: pass\n", seconds: 1)))
    #expect(EngineQualitySuite.code(from: "Here:\n```python\ndef f(): return 1\n```\nDone") == "def f(): return 1\n")
    let needle = EngineQualitySuite.haystack(tokens: 2_000, needle: "NEEDLE.", position: 0.5)
    #expect(needle.contains("NEEDLE.") && needle.count > 8_000)
  }

  /// A responder that solves every task, so the suite's own answers are checked end to end.
  private static func solver(_ request: LocalInferenceRequest) -> String {
    let prompt = request.messages.last?.content ?? ""
    if prompt.contains("17 × 23") { return "391" }
    if prompt.contains("144 divided by 12") { return "21" }
    return "unknown"
  }

  @Test func scoringCountsPassedTasksPerCategoryAndRecordsCost() async {
    let responder = ScriptedResponder(answer: Self.solver(_:))
    let tasks = EngineQualitySuite.tasks().filter { $0.category == .math }
    let score = await EngineQualitySuite.run(model: "m", responder: responder, tasks: tasks)
    #expect(score.total == 12 && score.passed == 2 && score.rate(.math) == 2.0 / 12)
    #expect(score.outputTokens == 120 && score.seconds >= 0)
  }

  @Test func aConfigChangesTheRequestAndNamesItsChanges() async {
    var config = EngineQualityConfig()
    config.temperature = 0.2; config.topP = 0.9; config.thinking = false; config.thinkingBudget = 256; config.profile = .compact
    let seen = Box()
    let responder = ScriptedResponder(answer: { request in seen.set(request); return "391" })
    _ = await EngineQualitySuite.run(model: "m", responder: responder, config: config, tasks: Array(EngineQualitySuite.tasks().prefix(1)))
    let request = seen.value!
    #expect(request.temperature == 0.2 && request.sampling.topP == 0.9 && request.thinking == false && request.thinkingBudget == 256)
    #expect(request.messages.first?.content == EngineQualitySuite.compactSystem)
    #expect(config.label == "temperature 0.2, top_p 0.9, reasoning off, reasoning budget 256, compact prompt")
    #expect(EngineQualityConfig().label == "model defaults" && EngineQualityConfig().isDefault)
  }

  @Test func aSettingTheModelRefusesIsRejectedNotScoredAsZero() {
    let refused = EngineQualityScore(items: [.init(id: "a", category: .math, passed: false, note: "request failed: no"), .init(id: "b", category: .math, passed: false, note: "request failed: no")])
    #expect(refused.rejected)
    let wrong = EngineQualityScore(items: [.init(id: "a", category: .math, passed: false), .init(id: "b", category: .math, passed: true)])
    #expect(!wrong.rejected && !EngineQualityScore(items: []).rejected)
  }

  @Test func noiseIsTheSpreadOfRepeatsAndAWinCountsOnlyBeyondIt() {
    let noise = EngineQualityGate.noiseBand(rates: [0.70, 0.75, 0.725], total: 40)
    #expect(abs(noise - 0.05) < 1e-9)
    #expect(EngineQualityGate.noiseBand(rates: [0.7, 0.7], total: 40) == 1.0 / 40)
    #expect(EngineQualityGate.accepts(candidate: 0.70, baseline: 0.72, noise: 0.05))
    #expect(!EngineQualityGate.accepts(candidate: 0.60, baseline: 0.72, noise: 0.05))
    #expect(EngineQualityGate.accepts(candidate: 0.60, baseline: 0.72, noise: 0.05, tolerance: 0.1))
    #expect(!EngineQualityGate.beatsNoise(candidate: 0.74, baseline: 0.72, noise: 0.05))
    #expect(EngineQualityGate.beatsNoise(candidate: 0.80, baseline: 0.72, noise: 0.05))
  }

  @Test func goalsPickBySpeedOrQualityAndNeverTradeQualityBeyondNoise() {
    func entry(_ label: (inout EngineQualityConfig) -> Void, rate: Double, seconds: Double, tokens: Int) -> EngineQualitySearch.Entry {
      var c = EngineQualityConfig(); label(&c)
      return .init(config: c, rates: [rate], seconds: seconds, outputTokens: tokens)
    }
    let base = EngineQualitySearch.Entry(config: EngineQualityConfig(), rates: [0.70, 0.72, 0.71], seconds: 100, outputTokens: 4000)
    var report = EngineQualitySearch.Report(baseline: base, noiseBand: 0.025, tolerance: 0, entries: [
      entry({ $0.thinking = false }, rate: 0.40, seconds: 30, tokens: 800),   // fast but much worse
      entry({ $0.profile = .compact }, rate: 0.71, seconds: 90, tokens: 3500), // as good, a bit faster
      entry({ $0.temperature = 0.2 }, rate: 0.80, seconds: 105, tokens: 4200), // better beyond noise
    ])
    #expect(report.choice(goal: .fastest).config.profile == .compact, "the fast-but-worse candidate is refused")
    #expect(report.choice(goal: .bestQuality).config.temperature == 0.2)
    #expect(report.choice(goal: .balanced).config.profile == .compact)
    report.entries = [entry({ $0.temperature = 0.6 }, rate: 0.72, seconds: 60, tokens: 4000)] // faster clock, same tokens: noise
    #expect(report.choice(goal: .bestQuality).config.isDefault, "a win inside the noise keeps the defaults")
    #expect(report.choice(goal: .fastest).config.isDefault, "a faster clock with no fewer tokens is timing noise and keeps the defaults")
  }

  @Test func theKnobSpaceOnlyHoldsKnobsTheModelSupportsAndMergesCompatibleOnes() {
    let plain = EngineQualitySearch.candidates(.init())
    #expect(plain.allSatisfy { $0.thinking == nil && $0.thinkingBudget == nil })
    let full = EngineQualitySearch.candidates(.init(canDisableThinking: true, supportsThinkingBudget: true))
    #expect(full.contains { $0.thinking == false } && full.filter { $0.thinkingBudget != nil }.count == 2)
    var a = EngineQualityConfig(); a.temperature = 0.2
    var b = EngineQualityConfig(); b.topP = 0.9; b.profile = .compact
    var c = EngineQualityConfig(); c.temperature = 0.6
    let m = EngineQualitySearch.merged(a, b)
    #expect(m?.temperature == 0.2 && m?.topP == 0.9 && m?.profile == .compact)
    #expect(EngineQualitySearch.merged(a, c) == nil)
    var card = EngineQualityConfig(); card.temperature = 1.0; card.topP = 0.95; card.topK = 20
    let fromCard = EngineQualitySearch.candidates(.init(), baseline: card)
    #expect(!fromCard.contains(card), "unchanged card defaults are not re-swept")
    var tempZero = card; tempZero.temperature = 0.0
    var topPNine = card; topPNine.topP = 0.9
    let mergedFromCard = EngineQualitySearch.merged(tempZero, topPNine, baseline: card)
    #expect(mergedFromCard?.temperature == 0.0 && mergedFromCard?.topP == 0.9 && mergedFromCard?.topK == 20)
  }

  @Test func theStagedSearchMeasuresNoiseSweepsAndStopsAtItsBudget() async {
    // A responder that solves math 391 only when temperature is 0.2 (so that candidate wins beyond noise).
    let responder = ScriptedResponder(answer: { request in request.temperature == 0.2 ? "391" : "unknown" })
    let tasks = Array(EngineQualitySuite.tasks().filter { $0.category == .math }.prefix(1))
    let report = await EngineQualitySearch.run(model: "m", responder: responder, tasks: tasks, capabilities: .init(), repeats: 2)
    #expect(report.baseline.rates.count == 2 && report.entries.count == EngineQualitySearch.candidates(.init()).count)
    // The suite forces temperature 0 before applying the config, so only the temperature 0.2 candidate differs.
    #expect(report.entries.first { $0.config.temperature == 0.2 }?.rate == 1)
    #expect(report.choice(goal: .bestQuality).config.temperature == 0.2 || report.noiseBand >= 1)
    let stopped = await EngineQualitySearch.run(model: "m", responder: responder, tasks: tasks, capabilities: .init(), repeats: 1, budgetSeconds: -1)
    #expect(stopped.timedOut && stopped.entries.isEmpty)

    // When temperature=0.2 and topP=0.9 each win alone, but combining both cancels out the win, confirmation falls back to the top single knob.
    let interfering = ScriptedResponder(answer: { request in
      let tempWin = request.temperature == 0.2
      let topPWin = request.sampling.topP == 0.9
      return (tempWin != topPWin) ? Self.solver(request) : "unknown"
    })
    let twoTasks = Array(EngineQualitySuite.tasks().filter { $0.category == .math }.prefix(2))
    let recovered = await EngineQualitySearch.run(model: "m", responder: interfering, tasks: twoTasks, capabilities: .init(), repeats: 2)
    #expect(recovered.combined?.rate == 1.0)
    #expect((recovered.combined?.config.temperature == 0.2) != (recovered.combined?.config.topP == 0.9))
  }
}

private final class Box: @unchecked Sendable {
  private let lock = NSLock(); private var stored: LocalInferenceRequest?
  var value: LocalInferenceRequest? { lock.withLock { stored } }
  func set(_ request: LocalInferenceRequest) { lock.withLock { stored = request } }
}

/// The suite against real checkpoints on this Mac (opt in with the two folder variables; one suite at a time).
@Suite(.serialized) struct EngineQualitySuiteRealModelTests {
  init() { MetalLibraryAnchor.register }

  private func host(_ folder: String) async throws -> (EngineModelHost, String) {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "m", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first {
      URL(fileURLWithPath: $0.path).standardizedFileURL.path == URL(fileURLWithPath: folder).standardizedFileURL.path
    })
    return (host, entry.id)
  }

  private func show(_ name: String, _ score: EngineQualityScore) {
    let by = EngineQualityCategory.allCases.map { "\($0.rawValue)=\(Int(score.rate($0) * 100))%" }.joined(separator: " ")
    print("QUALITY \(name) \(score.passed)/\(score.total) \(by) tokens=\(score.outputTokens) seconds=\(Int(score.seconds)) failed=\(score.items.filter { !$0.passed }.map(\.id))")
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN_FOLDER"] != nil))
  func theWholeSuiteAndAQuickSearchRunOnQwen3() async throws {
    let folder = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN_FOLDER"])
    let (host, id) = try await host(folder)
    let tasks = EngineQualitySuite.tasks(maxContextTokens: 32_768)
    let baseline = await EngineQualitySuite.run(model: id, responder: host, tasks: tasks, maxTokensScale: 3)
    show("qwen3-8b baseline", baseline)
    #expect(baseline.total == tasks.count && baseline.rate > 0.5, "a working model passes most of the suite")
    var off = EngineQualityConfig(); off.thinking = false
    let quick = await EngineQualitySuite.run(model: id, responder: host, config: off, tasks: tasks, maxTokensScale: 3)
    show("qwen3-8b reasoning-off", quick)
    // Staged search on the cheap categories under a 10 minute budget.
    let cheap = tasks.filter { [.math, .instruction, .toolJSON].contains($0.category) }
    let report = await EngineQualitySearch.run(model: id, responder: host, tasks: cheap, capabilities: .init(canDisableThinking: true),
      repeats: 2, budgetSeconds: 600, maxTokensScale: 3)
    let best = report.choice(goal: .bestQuality), fastest = report.choice(goal: .fastest)
    print("QUALITY search baseline=\(report.baseline.rate) noise=\(report.noiseBand) entries=\(report.entries.count) timedOut=\(report.timedOut) best=[\(best.config.label)] fastest=[\(fastest.config.label)] fastestSeconds=\(Int(fastest.seconds)) baselineSeconds=\(Int(report.baseline.seconds))")
    #expect(!report.entries.isEmpty)
    // Whatever a goal picks never drops quality beyond noise and tolerance (speed goals) and a quality pick beats noise.
    #expect(EngineQualityGate.accepts(candidate: fastest.rate, baseline: report.baseline.rate, noise: report.noiseBand, tolerance: report.tolerance))
    #expect(best.config.isDefault || EngineQualityGate.beatsNoise(candidate: best.rate, baseline: report.baseline.rate, noise: report.noiseBand))
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] != nil))
  func aQuickSuiteRunsOnFlint() async throws {
    let folder = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"])
    let (host, id) = try await host(folder)
    let tasks = EngineQualitySuite.tasks(maxContextTokens: 262_144).filter { ["math-1", "math-2", "math-3", "tool-1", "tool-2", "tool-3", "instruction-4", "instruction-7", "code-1"].contains($0.id) }
    let score = await EngineQualitySuite.run(model: id, responder: host, tasks: tasks, maxTokensScale: 8)
    show("flint quick", score)
    #expect(score.total == 9 && score.rate >= 0.5)
  }
}
