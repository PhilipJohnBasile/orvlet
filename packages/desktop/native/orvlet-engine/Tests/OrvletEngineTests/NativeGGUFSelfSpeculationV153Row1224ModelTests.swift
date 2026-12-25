// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// GGUF self-speculation (row 1224) and GGUF target-native MTP (row 1114) through the production
/// request bridge (`NativeAPIGeneration.generate(model:)` → `lab_gguf_generate_chat`) on GGUF files
/// already on this Mac. Opt-in: `ORVLET_ENGINE_TEST_MODEL_HOME` names a folder holding (links to) the
/// models, either as a flat folder or in its Hugging Face cache (`TestModelHomeFiles`); each test looks
/// for its file by name and skips without it, or fails when `ORVLET_ENGINE_TEST_REQUIRE_MODELS=1`.
/// Nothing is downloaded.
///
/// Measurements are printed as one `[row1224-measure]` JSON line per run: output tokens, prompt and
/// decode milliseconds, decode tokens per second, and the bridge's proposed/accepted counts. No prompt
/// or generated text is printed.
@Suite(.serialized) struct NativeGGUFSelfSpeculationV153Row1224ModelTests {
  init() { MetalLibraryAnchor.register }

  static let attentionModels = ["Llama-3.2-1B-Instruct-Q4_K_M.gguf", "Qwen3-0.6B-Q8_0.gguf"]
  static let mtpModel = "Qwen3.5-4B-UD-Q4_K_XL.gguf"
  static let contextTokens = 4096
  /// The first MTP depth whose verification batch (depth + 1 rows) reaches llama.cpp's small-batch
  /// Metal matmul for K-quant weights; shallower depths verify with the one-row kernel.
  static let mtpKernelSwitchDepth = 3
  /// Largest log-probability difference (nats) along a shared prefix at the exact depths. Their 2–3 row
  /// batches still round slightly differently from one row (measured up to 8.3e-4 nats on Qwen3.5 4B
  /// UD-Q4_K_XL); the emitted tokens must nevertheless be identical.
  static let exactDepthBound = 0.005
  /// Largest difference attributed to the 4-row kernel's reduction order at depth 3 (measured up to
  /// 0.116 nats on the same model).
  static let kernelRoundingBound = 0.25

  @Test func targetVerificationPreservesGreedyOutputForNgramStrategies() async throws {
    var tested = 0
    for name in Self.attentionModels {
      guard let selected = try await Self.model(named: name, reportsMissing: false) else { continue }
      tested += 1
      let model = try await Self.load(selected, mtp: false)
      let prompt = EngineBenchmark.prompt(tokens: 600, nonce: "row1224 " + name, task: "copy")
      let baseline = try await Self.run(model, prompt: prompt, mode: nil, label: "\(name) plain")
      for strategy in NativeGGUFSelfSpeculation.Strategy.allCases {
        let candidate = try await Self.run(model, prompt: prompt, mode: .ngram(strategy), label: "\(name) \(strategy.rawValue)")
        #expect(candidate.text == baseline.text, "\(name) \(strategy.rawValue) emits only target-verified greedy tokens")
        #expect(candidate.outputTokens == baseline.outputTokens, "\(strategy.rawValue) keeps the target output limit")
        let usage = try #require(candidate.speculation)
        #expect(usage.method == strategy.rawValue)
        #expect(usage.accepted <= usage.proposed)
        #expect(usage.headCalls == 0, "n-gram strategies run no model of their own")
      }
      // A repeated text is exactly what a lookup strategy can propose: the simple lookup must find it.
      let simple = try await Self.run(model, prompt: prompt, mode: .ngram(.ngramSimple), label: "\(name) simple-recheck")
      #expect((simple.speculation?.accepted ?? 0) > 0, "\(name): the target accepted proposals from the repeated text")
    }
    if tested == 0 { TestModelHomeFiles.missing("no attention GGUF fixture under ORVLET_ENGINE_TEST_MODEL_HOME") }
  }

  @Test func unsupportedStrategiesFailClosedInTheBridge() async throws {
    guard let selected = try await Self.firstModel(Self.attentionModels) else { return }
    let model = try await Self.load(selected, mtp: false)
    do {
      _ = try await Self.raw(model, sampling: ["self_speculative": ["type": "early-exit", "max_tokens": 4]])
      Issue.record("An unsupported strategy must fail instead of being silently ignored.")
    } catch {
      #expect(LocalModelServer.message(for: error).contains("self_speculative.type"))
    }
    do {
      _ = try await Self.raw(model, sampling: ["self_speculative": ["type": "draft-mtp", "max_tokens": 1]])
      Issue.record("draft-mtp on a model loaded without MTP layers must fail closed.")
    } catch {
      #expect(LocalModelServer.message(for: error).contains("MTP"))
    }
  }

  @Test func outputLimitsStopsToolsAndLogprobsKeepTheirMeaning() async throws {
    guard let selected = try await Self.firstModel(Self.attentionModels) else { return }
    let model = try await Self.load(selected, mtp: false)
    // The heading joins the text: with it on a line of its own, Llama 3.2 1B (llama.cpp 07fc586e)
    // repeats only the heading (6 tokens), and a 7-token limit would never be reached.
    let prompt = EngineBenchmark.prompt(tokens: 400, nonce: "row1224 limits", task: "copy")
      .replacingOccurrences(of: "row1224 limits.\n", with: "row1224 limits. ")
    let mode = NativeGGUFSelfSpeculation.Mode.ngram(.ngramSimple)
    // Output limit: exactly the plain answer's first tokens, never a proposal past the limit.
    for limit in [1, 2, 7] {
      let plain = try await Self.run(model, prompt: prompt, mode: nil, maxTokens: limit, label: "limit \(limit) plain")
      #expect(plain.outputTokens == limit, "the plain answer must reach the limit for the check to mean anything")
      let fast = try await Self.run(model, prompt: prompt, mode: mode, maxTokens: limit, label: "limit \(limit) ngram")
      #expect(fast.outputTokens == limit)
      #expect(fast.text == plain.text)
      #expect(fast.finishReason == "length")
    }
    // Stop sequence: the same cut as ordinary decoding.
    let full = try await Self.run(model, prompt: prompt, mode: nil, label: "stop reference")
    let words = full.text.split(separator: " ")
    if words.count > 6 {
      let stop = String(words[5])
      let plain = try await Self.run(model, prompt: prompt, mode: nil, stop: [stop], label: "stop plain")
      let fast = try await Self.run(model, prompt: prompt, mode: mode, stop: [stop], label: "stop ngram")
      #expect(fast.text == plain.text)
      #expect(fast.finishReason == "stop")
    }
    // Log-probabilities: one entry per emitted token, as ordinary decoding reports.
    let plainLog = try await Self.run(model, prompt: prompt, mode: nil, maxTokens: 24, logprobs: 2, label: "logprobs plain")
    let fastLog = try await Self.run(model, prompt: prompt, mode: mode, maxTokens: 24, logprobs: 2, label: "logprobs ngram")
    #expect(fastLog.text == plainLog.text)
    #expect(fastLog.logprobs?.count == plainLog.logprobs?.count)
    #expect(fastLog.logprobs?.count == fastLog.outputTokens)
    // A tool turn parses the same calls.
    let tool = LocalToolDefinition(name: "lookup_city", description: "Look up a city's population.",
      parameters: Data(#"{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}"#.utf8))
    let toolPrompt = "Use the lookup_city tool to find the population of Lisbon. Call the tool now."
    let plainTool = try await Self.run(model, prompt: toolPrompt, mode: nil, maxTokens: 96, tools: [tool], label: "tool plain")
    let fastTool = try await Self.run(model, prompt: toolPrompt, mode: mode, maxTokens: 96, tools: [tool], label: "tool ngram")
    #expect(fastTool.text == plainTool.text)
    #expect(fastTool.toolCalls.map(\.name) == plainTool.toolCalls.map(\.name))
    #expect(fastTool.toolCalls.map(\.arguments) == plainTool.toolCalls.map(\.arguments))
  }

  @Test func cancellationDiscardsProposalsAndTheNextRequestIsUnaffected() async throws {
    guard let selected = try await Self.firstModel(Self.attentionModels) else { return }
    let model = try await Self.load(selected, mtp: false)
    let prompt = EngineBenchmark.prompt(tokens: 600, nonce: "row1224 cancel", task: "copy")
    let mode = NativeGGUFSelfSpeculation.Mode.ngram(.ngramMapK)
    let reference = try await Self.run(model, prompt: prompt, mode: mode, label: "cancel reference")
    let snapshots = Counter()
    let task = Task {
      try await Self.run(model, prompt: prompt, mode: mode, maxTokens: 400, label: "cancelled", onSnapshot: { _ in
        await snapshots.increment()
      })
    }
    while await snapshots.value < 3 { try await Task.sleep(nanoseconds: 2_000_000) }
    task.cancel()
    await #expect(throws: CancellationError.self) { _ = try await task.value }
    let after = try await Self.run(model, prompt: prompt, mode: mode, label: "after cancel")
    #expect(after.text == reference.text, "a cancelled request leaves no proposal state behind")
  }

  /// Row 1114: the Qwen3.5 4B GGUF carries one `nextn` MTP layer. Loaded with it, each depth's
  /// candidates are verified by the target; greedy output is compared with ordinary decoding of the
  /// same load, and the bridge's counts show proposals per verification round.
  @Test func ggufMTPHeadProposesCandidatesTheTargetVerifies() async throws {
    guard let selected = try await Self.model(named: Self.mtpModel) else { return }
    #expect(selected.gguf?.draftLayers == 1)
    let model = try await Self.load(selected, mtp: true)
    #expect(model.declaredMTPLayers == 1)
    #expect(model.loadedMTPLayers == 1)
    #expect(model.isRecurrent, "Qwen3.5 is a hybrid gated-delta-net model; rollback uses state snapshots")
    let prompts = [
      "Explain in five sentences how a refrigerator keeps food cold.",
      EngineBenchmark.prompt(tokens: 300, nonce: "row1114 mtp", task: "summarize"),
    ]
    for (index, prompt) in prompts.enumerated() {
      let baseline = try await Self.run(model, prompt: prompt, mode: nil, logprobs: 2, label: "mtp prompt\(index) plain")
      for depth in 1...3 {
        let candidate = try await Self.run(model, prompt: prompt, mode: .mtp(depth: depth), logprobs: 2,
          label: "mtp prompt\(index) depth\(depth)")
        let usage = try #require(candidate.speculation)
        #expect(usage.method == "draft-mtp")
        #expect(usage.rounds > 0 && usage.proposed > 0, "the MTP head proposed candidates")
        #expect(usage.proposed <= usage.rounds * depth, "never more than the depth per round")
        #expect(usage.headCalls == usage.rounds)
        #expect(usage.accepted <= usage.proposed)
        #expect(usage.targetCalls < candidate.outputTokens, "accepted candidates save target decode calls")
        let split = Self.divergence(baseline, candidate)
        Self.recordParity(label: "mtp prompt\(index) depth\(depth)", same: candidate.text == baseline.text)
        Self.recordDivergence(label: "mtp prompt\(index) depth\(depth)", split)
        if depth < Self.mtpKernelSwitchDepth {
          #expect(candidate.text == baseline.text, "depth \(depth) output equals ordinary decoding of the same load")
          #expect(candidate.outputTokens == baseline.outputTokens)
          #expect(split.maximumSharedDelta < Self.exactDepthBound)
        } else {
          // A 4-row verification batch runs the K-quant weights through llama.cpp's small-batch Metal
          // matmul (ggml-metal-ops.cpp: Q4_K…Q6_K use mul_mv_ext for 4–8 rows), whose reduction order
          // differs from the one-row kernel. Output may then differ only where the target's two best
          // tokens are within that rounding, never by a wrong rollback.
          #expect(split.maximumSharedDelta < Self.kernelRoundingBound)
          if let gap = split.plainTopTwoGap { #expect(gap < Self.kernelRoundingBound, "greedy output splits only at a near tie") }
        }
      }
    }
    // A model without MTP layers loaded through the same path never runs the MTP head.
    if let plain = try await Self.firstModel(Self.attentionModels) {
      let other = try await Self.load(plain, mtp: true)
      #expect(other.declaredMTPLayers == 0)
      #expect(other.loadedMTPLayers == 0)
    }
  }

  /// Row 1114: sampled requests. The verifier samples every verified position with the request's own
  /// sampler and accepts a candidate only when it equals that sample, so the emitted sequence is drawn
  /// from the target's distribution. With the same seed the sampler draws once per emitted token in
  /// both modes, so each seeded MTP output is compared with ordinary decoding of the same seed, and the
  /// pooled first-token frequencies over all seeds are compared as a distribution.
  @Test func ggufMTPSampledOutputMatchesTheTargetDistribution() async throws {
    guard let selected = try await Self.model(named: Self.mtpModel) else {
      print("skipped: \(Self.mtpModel) is not under ORVLET_ENGINE_TEST_MODEL_HOME"); return
    }
    let model = try await Self.load(selected, mtp: true)
    let prompt = "Write one short sentence about a cat."
    let seeds: [UInt64] = Array(1...24)
    var firstWords: [String: [String: Int]] = [:]
    var identical: [String: Int] = [:]
    var rejected = 0
    var maximumDelta: [String: Double] = [:]
    for seed in seeds {
      var sampling = LocalSampling()
      sampling.seed = seed
      sampling.topK = 40
      sampling.topP = 0.95
      let baseline = try await Self.run(model, prompt: prompt, mode: nil, maxTokens: 48, logprobs: 1, temperature: 1.0,
        sampling: sampling, label: "mtp sampled seed\(seed) plain")
      firstWords["plain", default: [:]][Self.firstWord(baseline.text), default: 0] += 1
      for depth in 1...3 {
        let candidate = try await Self.run(model, prompt: prompt, mode: .mtp(depth: depth), maxTokens: 48,
          logprobs: 1, temperature: 1.0, sampling: sampling, label: "mtp sampled seed\(seed) depth\(depth)")
        let split = Self.divergence(baseline, candidate)
        maximumDelta["depth\(depth)"] = max(maximumDelta["depth\(depth)"] ?? 0, split.maximumSharedDelta)
        let usage = try #require(candidate.speculation)
        #expect(usage.method == "draft-mtp")
        #expect(usage.accepted <= usage.proposed)
        rejected += usage.proposed - usage.accepted
        firstWords["depth\(depth)", default: [:]][Self.firstWord(candidate.text), default: 0] += 1
        if candidate.text == baseline.text { identical["depth\(depth)", default: 0] += 1 }
      }
    }
    #expect(rejected > 0, "sampled runs exercised rejected candidates")
    let summary: [String: Any] = ["seeds": seeds.count, "identicalToPlainBySeed": identical,
      "rejectedCandidates": rejected, "firstWordCounts": firstWords, "maximumSharedPrefixLogprobDelta": maximumDelta]
    let data = try JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys])
    print("[row1114-sampled] " + String(decoding: data, as: UTF8.self))
    for depth in 1...3 {
      #expect(firstWords["depth\(depth)"] == firstWords["plain"])
      if depth < Self.mtpKernelSwitchDepth {
        #expect(identical["depth\(depth)"] == seeds.count,
          "depth \(depth): every seeded sampled output equals ordinary decoding with that seed")
        #expect((maximumDelta["depth\(depth)"] ?? .infinity) < Self.exactDepthBound)
      } else {
        // Same seed, same sampler; the target's probabilities differ only by the 4-row kernel's rounding.
        #expect((maximumDelta["depth\(depth)"] ?? .infinity) < Self.kernelRoundingBound)
      }
    }
  }

  /// Row 1114: measured decode throughput of the same load with and without its MTP head, warm,
  /// greedy, three repetitions per mode; the median of each is printed.
  @Test func ggufMTPDecodeThroughputIsMeasuredAgainstOrdinaryDecoding() async throws {
    guard let selected = try await Self.model(named: Self.mtpModel) else {
      print("skipped: \(Self.mtpModel) is not under ORVLET_ENGINE_TEST_MODEL_HOME"); return
    }
    let model = try await Self.load(selected, mtp: true)
    let prompt = "List the planets of the solar system in order, with one sentence about each."
    _ = try await Self.run(model, prompt: prompt, mode: nil, maxTokens: 16, label: "mtp throughput warmup")
    var medians: [String: Double] = [:]
    var acceptance: [String: Double] = [:]
    for (name, mode) in [("plain", nil), ("depth1", .mtp(depth: 1)), ("depth2", .mtp(depth: 2)),
      ("depth3", .mtp(depth: 3))] as [(String, NativeGGUFSelfSpeculation.Mode?)] {
      var rates: [Double] = []
      for repetition in 1...3 {
        let result = try await Self.run(model, prompt: prompt, mode: mode, maxTokens: 256,
          label: "mtp throughput \(name) rep\(repetition)")
        #expect(result.outputTokens > 64)
        rates.append(result.decodeTokensPerSecond)
        if let usage = result.speculation, usage.proposed > 0 {
          acceptance[name] = Double(usage.accepted) / Double(usage.proposed)
        }
      }
      medians[name] = rates.sorted()[1]
    }
    let data = try JSONSerialization.data(withJSONObject: ["medianDecodeTokensPerSecond": medians,
      "lastAcceptance": acceptance], options: [.sortedKeys])
    print("[row1114-throughput] " + String(decoding: data, as: UTF8.self))
    for name in ["plain", "depth1", "depth2", "depth3"] { #expect((medians[name] ?? 0) > 0) }
  }

  struct Divergence {
    /// Leading output tokens both runs share.
    let sharedTokens: Int
    let identical: Bool
    /// Largest |Δ log-probability| of the chosen token over the shared prefix (same context in both runs).
    let maximumSharedDelta: Double
    /// Ordinary decoding's best-minus-second log-probability where the runs first differ, if they do.
    let plainTopTwoGap: Double?
  }

  static func divergence(_ plain: Result, _ candidate: Result) -> Divergence {
    let a = plain.logprobs ?? [], b = candidate.logprobs ?? []
    var shared = 0
    while shared < min(a.count, b.count) && a[shared].bytes == b[shared].bytes { shared += 1 }
    let delta = (0..<shared).map { abs(a[$0].logprob - b[$0].logprob) }.max() ?? 0
    var gap: Double?
    if shared < a.count && shared < b.count && a[shared].top.count >= 2 {
      gap = a[shared].top[0].logprob - a[shared].top[1].logprob
    }
    return Divergence(sharedTokens: shared, identical: plain.text == candidate.text && a.count == b.count,
      maximumSharedDelta: delta, plainTopTwoGap: gap)
  }

  static func recordDivergence(label: String, _ split: Divergence) {
    let line: [String: Any] = ["label": label, "sharedTokens": split.sharedTokens, "identical": split.identical,
      "maximumSharedDelta": split.maximumSharedDelta, "plainTopTwoGapAtSplit": split.plainTopTwoGap ?? NSNull()]
    let data = (try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys])) ?? Data()
    print("[row1114-divergence] " + String(decoding: data, as: UTF8.self))
  }

  static func firstWord(_ text: String) -> String {
    String(text.split(whereSeparator: { $0.isWhitespace }).first ?? "")
  }

  // MARK: Helpers

  struct Result {
    let text: String
    let outputTokens: Int
    let finishReason: String
    let toolCalls: [LocalToolCall]
    let logprobs: [LocalTokenLogprob]?
    let speculation: NativeGGUFSelfSpeculation.Usage?
    let decodeTokensPerSecond: Double
  }

  static func run(_ model: NativeGGUFModel, prompt: String, mode: NativeGGUFSelfSpeculation.Mode?, maxTokens: Int = 128,
    stop: [String] = [], logprobs: Int? = nil, tools: [LocalToolDefinition] = [], temperature: Double = 0,
    sampling: LocalSampling = LocalSampling(), label: String,
    onSnapshot: @escaping @Sendable (String) async -> Void = { _ in }) async throws -> Result {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: tools,
      toolChoice: tools.isEmpty ? .none : .auto, parallelTools: false, maxTokens: maxTokens, temperature: temperature)
    request.sampling = sampling
    request.stop = stop
    request.logprobs = logprobs
    let observed = LockedBox<NativeGGUFSelfSpeculation.Usage?>(nil)
    let started = ContinuousClock.now
    let prefilled = LockedBox<ContinuousClock.Instant?>(nil)
    let completion = try await NativeAPIGeneration.generate(model: model, request: request, contextLimit: contextTokens,
      speculation: mode, onSpeculation: { observed.value = $0 },
      onPromptProgress: { progress in if progress.processed >= progress.total { prefilled.value = .now } },
      onSnapshot: onSnapshot)
    let finished = ContinuousClock.now
    let prefillEnd = prefilled.value ?? started
    func milliseconds(_ duration: Duration) -> Double {
      Double(duration.components.seconds) * 1_000 + Double(duration.components.attoseconds) / 1e15
    }
    let decodeMs = milliseconds(prefillEnd.duration(to: finished))
    var line: [String: Any] = ["label": label, "outputTokens": completion.outputTokens, "promptTokens": completion.promptTokens,
      "prefillMs": milliseconds(started.duration(to: prefillEnd)), "decodeMs": decodeMs,
      "decodeTokensPerSecond": decodeMs > 0 ? Double(completion.outputTokens) * 1_000 / decodeMs : 0]
    if let usage = observed.value {
      line["method"] = usage.method ?? "none"
      line["rounds"] = usage.rounds; line["proposed"] = usage.proposed; line["accepted"] = usage.accepted
      line["targetCalls"] = usage.targetCalls; line["headCalls"] = usage.headCalls
    }
    let data = try JSONSerialization.data(withJSONObject: line, options: [.sortedKeys])
    print("[row1224-measure] " + String(decoding: data, as: UTF8.self))
    return Result(text: completion.text, outputTokens: completion.outputTokens, finishReason: completion.finishReason,
      toolCalls: completion.toolCalls, logprobs: completion.logprobs, speculation: observed.value,
      decodeTokensPerSecond: decodeMs > 0 ? Double(completion.outputTokens) * 1_000 / decodeMs : 0)
  }

  static func recordParity(label: String, same: Bool) {
    print("[row1224-parity] {\"label\":\"\(label)\",\"identicalToPlain\":\(same)}")
  }

  /// A raw bridge request with explicit sampling options (for malformed-configuration checks).
  static func raw(_ model: NativeGGUFModel, sampling: [String: Any]) async throws -> String {
    let body: [String: Any] = ["messages": [["role": "user", "content": "Say hello."]], "tools": [], "tool_choice": "none",
      "sampling": sampling]
    let request = String(decoding: try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]), as: UTF8.self)
    let result = try await model.generateChat(request: request, contextTokens: 1024, maximumTokens: 8, temperature: 0,
      onSnapshot: { _ in })
    return String(decoding: result.json, as: UTF8.self)
  }

  static func load(_ selected: LocalMLXModel, mtp: Bool) async throws -> NativeGGUFModel {
    let governor = EngineGovernor(observeSystem: false)
    let lease = try governor.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: selected.weightsBytes, overheadBytes: UInt64(512) << 20),
      job: "row-1224-fixture")
    return try await NativeGGUFModel.load(selected, lease: lease, loadMTP: mtp)
  }

  static func firstModel(_ names: [String]) async throws -> LocalMLXModel? {
    for name in names { if let model = try await model(named: name, reportsMissing: false) { return model } }
    TestModelHomeFiles.missing("no GGUF fixture named \(names.joined(separator: " or ")) under ORVLET_ENGINE_TEST_MODEL_HOME")
    return nil
  }

  /// The named GGUF under the test home: a flat folder of links or its Hugging Face cache.
  static func model(named name: String, reportsMissing: Bool = true) async throws -> LocalMLXModel? {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      if reportsMissing { TestModelHomeFiles.missing("set ORVLET_ENGINE_TEST_MODEL_HOME") }
      return nil
    }
    for url in try TestModelHomeFiles.ggufFiles(in: URL(fileURLWithPath: home)) where url.lastPathComponent == name {
      return try await LocalMLXModel.inspect(url)
    }
    if reportsMissing { TestModelHomeFiles.missing("\(name) is not under ORVLET_ENGINE_TEST_MODEL_HOME") }
    return nil
  }
}

private actor Counter {
  private(set) var value = 0
  func increment() { value += 1 }
}
