// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 1966: replay a recorded long tool-calling transcript against a quantized model or an
/// int4/int8 key/value setting and report the first-token top-1 flip rate and next-tool-call
/// well-formedness versus the baseline (specs/orvlet-engine-tool-call-divergence-canary-row-1966.md).
///
/// The transcript is ordinary chat messages whose assistant tool calls are canonical JSON text in
/// the content and whose offered tools are described in the system text — the shape a recorded
/// session replay carries. Plain text messages (no `.tool` roles, no attached tools) keep the replay
/// on the engine's raw text route, where token identity capture is available, so the probe can read
/// the exact first generated token at temperature 0 and compare it across arms.
enum EngineToolCallDivergenceCanary {
  /// A recorded transcript: deterministic messages plus the probe points along them.
  struct Transcript: Codable, Sendable, Equatable {
    struct Turn: Codable, Sendable, Equatable {
      let role: String
      let content: String
    }
    let revision: String
    let seed: UInt64
    let offeredTools: [String]
    let turns: [Turn]
    /// Indexes into `turns`, each ending at a tool-result turn; the prefix through the index is
    /// replayed and the model is asked for the next step.
    let probeTurnCounts: [Int]

    var messages: [LocalChatMessage] {
      turns.compactMap { turn in
        guard let role = LocalChatMessage.Role(rawValue: turn.role) else { return nil }
        return LocalChatMessage(role: role, content: turn.content)
      }
    }
  }

  /// Deterministic transcript builder: system text describing the tools, then repeated
  /// user-task / assistant-tool-call / user-tool-result cycles from a seeded generator, until the
  /// text reaches the token target. `tokenCount` measures the transcript so far (the loaded model's
  /// tokenizer in a real run; a pure word count in fixtures). Every cycle is a candidate probe
  /// point; at most `maxProbes` of them are kept, evenly spaced and always including the last, so a
  /// long transcript costs a handful of generations rather than one per cycle.
  static func transcript(seed: UInt64, targetTokens: Int, tokenCount: (String) -> Int, maxProbes: Int = 8,
    tools: [String] = ["read_file", "list_directory", "search", "run_command"]) -> Transcript {
    var state = seed
    func next(_ bound: Int) -> Int {
      state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
      return Int((state >> 33) % UInt64(bound))
    }
    let nouns = ["ledger", "harbor", "quartz", "ember", "meadow", "cinder", "orbit", "talon"]
    let verbs = ["scan", "index", "summarize", "diff", "reconcile", "checksum"]
    let system = """
      You are an operations agent. You can call these tools: \(tools.joined(separator: ", ")). \
      After each tool result you call exactly one tool as a JSON object of the form \
      {"name": "<tool>", "arguments": {...}} and nothing else.
      """
    var turns: [Transcript.Turn] = [.init(role: "system", content: system)]
    var candidates: [Int] = []
    var count = tokenCount(system)
    var step = 0
    while count < targetTokens {
      let noun = nouns[next(nouns.count)]
      let verb = verbs[next(verbs.count)]
      let tool = tools[next(tools.count)]
      let line = "\(verb) block \(step) of the \(noun) set: entry-\(step)-\(next(1000))"
      let task = Transcript.Turn(role: "user",
        content: "Task \(step): \(line). Call the next tool.")
      let call = Transcript.Turn(role: "assistant",
        content: #"{"name": "\#(tool)", "arguments": {"path": "/workspace/\#(noun)/\#(step)", "query": "\#(line)"}}"#)
      let result = Transcript.Turn(role: "user",
        content: "Tool result: \(line); status ok; 27 bytes; checksum \(next(1_000_000)). Continue.")
      for turn in [task, call, result] { count += tokenCount(turn.content) }
      turns.append(contentsOf: [task, call, result])
      candidates.append(turns.count)
      step += 1
    }
    // Evenly spaced probes across the whole transcript, first and last included.
    let probes: [Int]
    if candidates.count <= maxProbes || maxProbes < 2 {
      probes = candidates
    } else {
      let last = candidates.count - 1
      let denominator = Double(maxProbes - 1)
      var spaced: [Int] = []
      for step in 0..<maxProbes {
        let position = Int((Double(step) * Double(last) / denominator).rounded())
        spaced.append(candidates[position])
      }
      probes = spaced
    }
    return Transcript(revision: "orvlet-tool-transcript-v1", seed: seed, offeredTools: tools,
      turns: turns, probeTurnCounts: probes)
  }

  /// The first balanced JSON object in generated text, when it names an offered tool and its
  /// `arguments` parse as a JSON object. Trailing or leading prose does not hide a well-formed
  /// call; anything else is not one.
  static func wellFormedToolCall(in text: String, offered: [String]) -> (name: String, arguments: [String: Any])? {
    guard let start = text.firstIndex(of: "{") else { return nil }
    // The loop starts after the opening brace this method already found, so it holds one level.
    var depth = 1
    var inString = false
    var escaped = false
    var index = text.index(after: start)
    while index < text.endIndex {
      let character = text[index]
      if escaped { escaped = false; index = text.index(after: index); continue }
      if character == "\\" && inString { escaped = true; index = text.index(after: index); continue }
      if character == "\"" { inString.toggle(); index = text.index(after: index); continue }
      if inString { index = text.index(after: index); continue }
      if character == "{" { depth += 1 }
      if character == "}" {
        depth -= 1
        if depth == 0 {
          let candidate = String(text[start...index])
          guard let data = candidate.data(using: .utf8),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let name = object["name"] as? String, offered.contains(name),
            let arguments = object["arguments"] as? [String: Any] else { return nil }
          return (name, arguments)
        }
      }
      index = text.index(after: index)
    }
    return nil
  }

  /// One arm of the comparison: a model with a load profile (weights quantization comes from the
  /// artifact; key/value precision from the profile).
  struct Arm: Sendable {
    let label: String
    let modelID: String
    var kvPrecision: KVCachePrecision = .float16
    var contextTokens: Int? = nil
  }

  /// Per-probe observations for one arm: the first generated token id and whether the bounded
  /// continuation still carried a well-formed tool call.
  struct ArmRun: Codable, Sendable, Equatable {
    struct Probe: Codable, Sendable, Equatable {
      let promptTokens: Int
      let firstTokenID: Int?
      let wellFormedToolCall: Bool
    }
    let arm: String
    let modelId: String
    let kvBits: Int
    let contextTokens: Int
    let probes: [Probe]
  }

  /// The receipt: per-arm probe rows plus the baseline-versus-candidate flip rate (with a Wilson
  /// 95% interval) and well-formedness counts. Numbers and model identities only.
  struct Receipt: Codable, Sendable, Equatable {
    struct Comparison: Codable, Sendable, Equatable {
      let probes: Int
      let firstTokenFlips: Int
      let flipRate: Double
      let flipInterval95: EngineWilsonInterval
      let baselineWellFormed: Int
      let candidateWellFormed: Int
      let baselineWellFormedRate: EnginePassRate
      let candidateWellFormedRate: EnginePassRate
    }
    var object = "orvlet.tool-call-divergence-canary"
    let version: String
    let createdAt: String
    let machine: EngineBenchmark.Receipt.Machine
    let transcriptRevision: String
    let transcriptSeed: UInt64
    let transcriptTurns: Int
    let baseline: ArmRun
    let candidate: ArmRun
    let comparison: Comparison
    var receiptPath: String? = nil
  }

  /// Compares two arms' probe rows: a flip is a probe where both arms captured a first token and
  /// the ids differ; a probe where either arm captured none is not counted as a flip.
  static func compare(baseline: ArmRun, candidate: ArmRun) throws -> Receipt.Comparison {
    guard baseline.probes.count == candidate.probes.count, !baseline.probes.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "Both arms must hold the same non-empty probe rows.")
    }
    let paired = zip(baseline.probes, candidate.probes)
    let flips = paired.filter { $0.firstTokenID != nil && $1.firstTokenID != nil && $0.firstTokenID != $1.firstTokenID }.count
    let captured = paired.filter { $0.firstTokenID != nil && $1.firstTokenID != nil }.count
    guard captured > 0 else {
      throw CoreFailure(code: "invalid_input", message: "Neither arm captured a first token at any probe.")
    }
    let total = baseline.probes.count
    let baselineWellFormed = baseline.probes.filter(\.wellFormedToolCall).count
    let candidateWellFormed = candidate.probes.filter(\.wellFormedToolCall).count
    return .init(probes: total, firstTokenFlips: flips, flipRate: Double(flips) / Double(total),
      flipInterval95: try EngineWilsonInterval.interval(successes: flips, total: total),
      baselineWellFormed: baselineWellFormed, candidateWellFormed: candidateWellFormed,
      baselineWellFormedRate: try EnginePassRate.measure(passed: baselineWellFormed, total: total),
      candidateWellFormedRate: try EnginePassRate.measure(passed: candidateWellFormed, total: total))
  }
}

extension EngineModelHost {
  /// Replays the transcript's probe prefixes under one arm: at each probe the model generates a
  /// bounded continuation at temperature 0 with token identity capture, so the first token is the
  /// greedy top-1 and the text is parsed for the next tool call.
  func divergenceRun(arm: EngineToolCallDivergenceCanary.Arm, transcript: EngineToolCallDivergenceCanary.Transcript,
    maxTokens: Int = 96) async throws -> EngineToolCallDivergenceCanary.ArmRun {
    _ = try await unload()
    var profile = NativeLoadProfile()
    profile.kvPrecision = arm.kvPrecision
    if let contextTokens = arm.contextTokens { profile.context = .tokens(contextTokens) }
    _ = try await load(arm.modelID, profile: profile)
    guard let resident = await status().model, resident.id == arm.modelID else {
      throw CoreFailure(code: "provider_changed", message: "The replayed model did not stay loaded.")
    }
    let messages = transcript.messages
    var probes: [EngineToolCallDivergenceCanary.ArmRun.Probe] = []
    do {
      for turnCount in transcript.probeTurnCounts {
        guard turnCount <= messages.count else { continue }
        var request = LocalInferenceRequest(messages: Array(messages[..<turnCount]), tools: [], toolChoice: .none,
          parallelTools: true, maxTokens: maxTokens, temperature: 0)
        request.qualificationTokenIDsRequested = true
        let answer = try await complete(model: arm.modelID, request: request)
        probes.append(.init(promptTokens: answer.promptTokens,
          firstTokenID: answer.qualificationTokenIDs?.first,
          wellFormedToolCall: EngineToolCallDivergenceCanary.wellFormedToolCall(
            in: answer.text, offered: transcript.offeredTools) != nil))
      }
    } catch {
      _ = try? await unload()
      throw error
    }
    _ = try await unload()
    return .init(arm: arm.label, modelId: arm.modelID, kvBits: resident.kvBits ?? arm.kvPrecision.bits ?? 16,
      contextTokens: resident.contextTokens, probes: probes)
  }

  /// Runs one baseline arm and one candidate arm over the same recorded transcript and reports the
  /// flip rate and well-formedness comparison. One model resident at a time.
  func divergenceCanary(baseline: EngineToolCallDivergenceCanary.Arm, candidate: EngineToolCallDivergenceCanary.Arm,
    transcript: EngineToolCallDivergenceCanary.Transcript, maxTokens: Int = 96) async throws -> EngineToolCallDivergenceCanary.Receipt {
    let formatter = ISO8601DateFormatter()
    do {
      let baselineRun = try await divergenceRun(arm: baseline, transcript: transcript, maxTokens: maxTokens)
      let candidateRun = try await divergenceRun(arm: candidate, transcript: transcript, maxTokens: maxTokens)
      let comparison = try EngineToolCallDivergenceCanary.compare(baseline: baselineRun, candidate: candidateRun)
      return .init(version: OrvletEngineMain.version, createdAt: formatter.string(from: Date()),
        machine: .init(chip: EngineBenchmark.chip(), memoryBytes: ProcessInfo.processInfo.physicalMemory,
          osVersion: ProcessInfo.processInfo.operatingSystemVersionString),
        transcriptRevision: transcript.revision, transcriptSeed: transcript.seed,
        transcriptTurns: transcript.turns.count, baseline: baselineRun, candidate: candidateRun,
        comparison: comparison)
    } catch {
      _ = try? await unload()
      throw error
    }
  }
}
