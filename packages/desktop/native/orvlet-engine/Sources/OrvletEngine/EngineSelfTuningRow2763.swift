// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2763 (specs/self-tuning-engine-row2763.md): changes to engine settings are adopted only when a frozen-state
// A/B on the same prompts shows identical output and a speed gain beyond noise, and are rolled back when a later
// canary run regresses. This file is pure logic plus a history file; the host supplies the reload and the runs.
// The ideas (frozen state, output-hash gate, interleaved repeats) are ported from an earlier engine project's A/B
// scripts; no code is copied.
import CryptoKit
import Foundation

enum EngineSelfTuning {
  /// The frozen part of an A/B: both arms run exactly these prompts with this seed, greedy decoding.
  struct Frozen: Codable, Equatable, Sendable {
    var promptSetID: String
    var seed: UInt64
    var repeats: Int
  }

  /// One arm: the output of each prompt (token ids, in prompt order) and one speed sample per repeat.
  struct Arm: Codable, Equatable, Sendable {
    var outputs: [[Int]]
    var tokensPerSecond: [Double]

    /// SHA-256 over the length-prefixed token ids of every prompt, so [1,2],[3] and [1],[2,3] differ.
    var outputHash: String {
      var bytes = Data()
      for tokens in outputs {
        withUnsafeBytes(of: UInt64(tokens.count).littleEndian) { bytes.append(contentsOf: $0) }
        for token in tokens { withUnsafeBytes(of: Int64(token).littleEndian) { bytes.append(contentsOf: $0) } }
      }
      return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    }

    var medianSpeed: Double? { EngineModelTuner.median(tokensPerSecond) }
  }

  /// Adopt only when the hashes match and the median gain beats both the minimum gain and the measured noise.
  struct Policy: Codable, Equatable, Sendable {
    var minimumGain = 0.03
    var minimumRepeats = 3
    /// A canary run regresses when its median speed is more than this fraction below the adopted measurement,
    /// beyond the canary's own noise.
    var canaryTolerance = 0.05
  }

  enum Verdict: String, Codable, Sendable { case adopted, rejected, rolledBack }

  enum Reason: String, Codable, Sendable {
    case outputsDiffer = "Output changed: the hash of the generated tokens differs from the current setting."
    case belowNoise = "The speed gain is not larger than the measured noise."
    case belowMinimumGain = "The speed gain is smaller than the minimum gain."
    case slower = "The candidate was not faster."
    case tooFewRepeats = "Too few repeats to separate a gain from noise."
    case wonAB = "Same output hash and a faster median, beyond noise."
    case canaryRegressed = "A later canary run was slower than the adopted measurement beyond noise."
  }

  struct Decision: Equatable, Sendable {
    var verdict: Verdict
    var reason: Reason
    var gain: Double?
    var noise: Double
  }

  /// Frozen-state A/B decision for `candidate` against `current`.
  static func decide(current: Arm, candidate: Arm, policy: Policy = Policy()) -> Decision {
    let noise = max(EngineModelTuner.noiseBand(current.tokensPerSecond), EngineModelTuner.noiseBand(candidate.tokensPerSecond))
    guard current.outputHash == candidate.outputHash else { return Decision(verdict: .rejected, reason: .outputsDiffer, gain: nil, noise: noise) }
    guard current.tokensPerSecond.count >= policy.minimumRepeats, candidate.tokensPerSecond.count >= policy.minimumRepeats,
      let base = current.medianSpeed, let next = candidate.medianSpeed, base > 0 else {
      return Decision(verdict: .rejected, reason: .tooFewRepeats, gain: nil, noise: noise)
    }
    let gain = next / base - 1
    if gain <= 0 { return Decision(verdict: .rejected, reason: .slower, gain: gain, noise: noise) }
    if gain < policy.minimumGain { return Decision(verdict: .rejected, reason: .belowMinimumGain, gain: gain, noise: noise) }
    if gain <= noise { return Decision(verdict: .rejected, reason: .belowNoise, gain: gain, noise: noise) }
    return Decision(verdict: .adopted, reason: .wonAB, gain: gain, noise: noise)
  }

  /// Canary: re-run the adopted setting later. It regresses when its output hash changed, or when its median speed
  /// fell below the adopted median by more than the tolerance and the combined noise.
  static func canaryRegressed(adopted: Arm, canary: Arm, policy: Policy = Policy()) -> Bool {
    if adopted.outputHash != canary.outputHash { return true }
    guard let base = adopted.medianSpeed, let now = canary.medianSpeed, base > 0 else { return false }
    let noise = max(EngineModelTuner.noiseBand(adopted.tokensPerSecond), EngineModelTuner.noiseBand(canary.tokensPerSecond))
    let drop = 1 - now / base
    return drop > policy.canaryTolerance && drop > noise
  }

  // MARK: History

  /// A candidate the host can measure without inventing settings. The raw value is the wire value the app sends.
  enum Candidate: String, Codable, CaseIterable, Sendable {
    case compiledGraphs = "compiled-graphs"
    case promptLookup = "prompt-lookup"
    case mtp = "mtp"
    case nativePath = "native-path"
    case mlock
    /// Row 2767: the learned expert residency plan against the plain expert cache (same settings).
    case learnedResidency = "learned-residency"
  }

  struct Entry: Codable, Equatable, Sendable {
    var id: String
    /// ISO 8601 UTC, so the wire and the file agree.
    var at: String
    var knobs: EngineModelTuner.Knobs
    var verdict: Verdict
    var reason: String
    var gainPercent: Double?
    var noisePercent: Double
    var currentHash: String
    var candidateHash: String
    var promptSetID: String
    /// The adopted arm's own measurements, so a later canary compares against what was adopted rather than a
    /// fresh guess. Absent for rejected and rolled-back entries and for entries written before this field.
    var arm: Arm? = nil
    /// Row 2767: the learned residency plan an A/B of `learned-residency` measured.
    var learnedResidencyPlan: String? = nil
  }

  /// Settings in force: the last adopted entry that was not rolled back afterwards, laid on `base` (the setting
  /// before any A/B ran, normally the staged tuner's saved pick). Defaults when no history exists.
  static func inForce(_ entries: [Entry], base: EngineModelTuner.Knobs = EngineModelTuner.Knobs()) -> EngineModelTuner.Knobs {
    var active = base
    var stack: [EngineModelTuner.Knobs] = []
    for entry in entries {
      switch entry.verdict {
      case .adopted: stack.append(active); active = entry.knobs
      case .rolledBack: active = stack.popLast() ?? base
      case .rejected: break
      }
    }
    return active
  }

  /// The top un-rolled-back adopted entry currently on the history stack, or nil when every adoption was rolled back.
  static func activeAdopted(_ entries: [Entry]) -> Entry? {
    var stack: [Entry] = []
    for entry in entries {
      switch entry.verdict {
      case .adopted: stack.append(entry)
      case .rolledBack: _ = stack.popLast()
      case .rejected: break
      }
    }
    return stack.last
  }

  static func entry(id: String, at: String, knobs: EngineModelTuner.Knobs, decision: Decision, current: Arm, candidate: Arm, frozen: Frozen) -> Entry {
    Entry(id: id, at: at, knobs: knobs, verdict: decision.verdict, reason: decision.reason.rawValue,
      gainPercent: decision.gain.map { ($0 * 1_000).rounded() / 10 }, noisePercent: (decision.noise * 1_000).rounded() / 10,
      currentHash: current.outputHash, candidateHash: candidate.outputHash, promptSetID: frozen.promptSetID,
      arm: decision.verdict == .adopted ? candidate : nil)
  }

  /// A rollback entry for the adopted `entry`, written when its canary regressed.
  static func rollback(of adopted: Entry, id: String, at: String, canary: Arm) -> Entry {
    Entry(id: id, at: at, knobs: adopted.knobs, verdict: .rolledBack, reason: Reason.canaryRegressed.rawValue, gainPercent: nil,
      noisePercent: 0, currentHash: adopted.candidateHash, candidateHash: canary.outputHash, promptSetID: adopted.promptSetID,
      learnedResidencyPlan: adopted.learnedResidencyPlan)
  }

  /// History file `<state dir>/tuning/history-<sha256 of model identity>.json`, newest last, capped at 200 entries.
  struct HistoryStore: Sendable {
    static let cap = 200
    let directory: URL
    init(stateDirectory: String) { directory = URL(fileURLWithPath: stateDirectory, isDirectory: true).appendingPathComponent("tuning", isDirectory: true) }

    func url(modelIdentity: String) -> URL {
      directory.appendingPathComponent("history-" + SHA256.hash(data: Data(modelIdentity.utf8)).map { String(format: "%02x", $0) }.joined() + ".json")
    }

    func load(modelIdentity: String) -> [Entry] {
      guard let data = try? Data(contentsOf: url(modelIdentity: modelIdentity)) else { return [] }
      let decoder = JSONDecoder()
      return (try? decoder.decode([Entry].self, from: data)) ?? []
    }

    func append(_ entry: Entry, modelIdentity: String) throws {
      var entries = load(modelIdentity: modelIdentity)
      entries.append(entry)
      if entries.count > Self.cap { entries.removeFirst(entries.count - Self.cap) }
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
      try encoder.encode(entries).write(to: url(modelIdentity: modelIdentity), options: .atomic)
    }
  }

  // MARK: Real user workload capture & automatic scheduling

  /// True while an internal tuning, A/B, canary, or quality-suite probe is running so `prepareTurn` never
  /// cancels its own job and `complete`/`stream` never record probe prompts into the user workload.
  @TaskLocal static var isInternalProbe = false

  /// Test overrides for deterministic swift-testing coverage without mutating process environment.
  static let autoIdleDelayOverride = LockedBox<Duration?>(nil)
  static let autoCanaryIntervalOverride = LockedBox<Duration?>(nil)
  static let autoMinimumTurnsOverride = LockedBox<Int?>(nil)

  /// Quiet idle time before an automatic A/B or canary may start; nil when `<= 0` turns automatic runs off.
  static func autoIdleDelay(environment: [String: String] = ProcessInfo.processInfo.environment) -> Duration? {
    if let override = autoIdleDelayOverride.value {
      return override > .zero ? override : nil
    }
    if let raw = environment["ORVLET_ENGINE_AUTO_SELFTUNE_IDLE_SECONDS"]?.trimmingCharacters(in: .whitespacesAndNewlines),
      let seconds = Double(raw) {
      return seconds > 0 ? .milliseconds(Int64((seconds * 1_000).rounded())) : nil
    }
    return .seconds(45)
  }

  /// Minimum elapsed time since adoption or the previous canary check before an automatic canary runs.
  static func autoCanaryInterval(environment: [String: String] = ProcessInfo.processInfo.environment) -> Duration {
    if let override = autoCanaryIntervalOverride.value { return override }
    if let raw = environment["ORVLET_ENGINE_AUTO_SELFTUNE_CANARY_SECONDS"]?.trimmingCharacters(in: .whitespacesAndNewlines),
      let seconds = Double(raw), seconds >= 0 {
      return .milliseconds(Int64((seconds * 1_000).rounded()))
    }
    return .seconds(300)
  }

  /// Distinct captured user turns required before an automatic A/B freezes a workload.
  static func autoMinimumTurns(environment: [String: String] = ProcessInfo.processInfo.environment) -> Int {
    if let override = autoMinimumTurnsOverride.value { return max(1, override) }
    if let raw = environment["ORVLET_ENGINE_AUTO_SELFTUNE_MIN_TURNS"]?.trimmingCharacters(in: .whitespacesAndNewlines),
      let count = Int(raw), count >= 1 {
      return count
    }
    return 2
  }

  struct CapturedMessage: Codable, Equatable, Sendable {
    var role: String
    var content: String
    var reasoning: String? = nil

    init(role: String, content: String, reasoning: String? = nil) {
      self.role = role
      self.content = content
      self.reasoning = reasoning
    }

    init?(from message: LocalChatMessage) {
      guard message.images.isEmpty, message.videos.isEmpty, message.audios.isEmpty,
        message.toolCalls.isEmpty, message.toolCallID == nil else { return nil }
      self.role = message.role.rawValue
      self.content = message.content
      self.reasoning = message.reasoning
    }

    var localMessage: LocalChatMessage {
      var message = LocalChatMessage(role: LocalChatMessage.Role(rawValue: role) ?? .user, content: content)
      message.reasoning = reasoning
      return message
    }
  }

  struct CapturedTurn: Codable, Equatable, Sendable {
    static let outputRange = 32...96
    static let maxMessageBytes = 32_768

    var messages: [CapturedMessage]
    var maxTokens: Int

    init(messages: [CapturedMessage], maxTokens: Int = 96) {
      self.messages = messages
      self.maxTokens = min(max(maxTokens, Self.outputRange.lowerBound), Self.outputRange.upperBound)
    }

    init(prompt: String, maxTokens: Int = 96) {
      self.init(messages: [CapturedMessage(role: "user", content: prompt)], maxTokens: maxTokens)
    }

    init?(messages: [LocalChatMessage], maxTokens: Int) {
      guard !messages.isEmpty else { return nil }
      var converted: [CapturedMessage] = []
      converted.reserveCapacity(messages.count)
      var totalBytes = 0
      var hasNonEmptyUser = false
      for item in messages {
        guard let captured = CapturedMessage(from: item) else { return nil }
        totalBytes += captured.content.utf8.count + (captured.reasoning?.utf8.count ?? 0)
        guard totalBytes <= Self.maxMessageBytes else { return nil }
        if item.role == .user, !item.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          hasNonEmptyUser = true
        }
        converted.append(captured)
      }
      guard hasNonEmptyUser else { return nil }
      self.init(messages: converted, maxTokens: maxTokens)
    }

    var localMessages: [LocalChatMessage] { messages.map(\.localMessage) }
  }

  struct PromptSet: Codable, Equatable, Sendable {
    var id: String
    var turns: [CapturedTurn]
  }

  struct HistoryView: Codable, Equatable, Sendable {
    var entries: [Entry]
    var inForce: EngineModelTuner.Knobs
    var liveProfile: NativeLoadProfile
    var callerProfile: NativeLoadProfile
    var capturedTurns: Int
  }

  /// Ring buffer of recent real user turns (`workload-<sha256>.json`) and immutable frozen prompt sets
  /// (`promptset-<id>.json`) so `tuneCanary` replays the exact user workload measured at adoption time.
  struct WorkloadStore: Sendable {
    static let cap = 4
    let directory: URL

    init(stateDirectory: String) {
      directory = URL(fileURLWithPath: stateDirectory, isDirectory: true).appendingPathComponent("tuning", isDirectory: true)
    }

    func workloadURL(modelIdentity: String) -> URL {
      let digest = SHA256.hash(data: Data(modelIdentity.utf8)).map { String(format: "%02x", $0) }.joined()
      return directory.appendingPathComponent("workload-\(digest).json")
    }

    func promptSetURL(id: String) -> URL? {
      guard !id.isEmpty, id.count <= 128,
        id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
      return directory.appendingPathComponent("promptset-\(id).json")
    }

    func loadTurns(modelIdentity: String) -> [CapturedTurn] {
      guard let data = try? Data(contentsOf: workloadURL(modelIdentity: modelIdentity)) else { return [] }
      return (try? JSONDecoder().decode([CapturedTurn].self, from: data)) ?? []
    }

    func record(_ turn: CapturedTurn, modelIdentity: String) throws {
      var turns = loadTurns(modelIdentity: modelIdentity).filter { $0.messages != turn.messages }
      turns.append(turn)
      if turns.count > Self.cap { turns.removeFirst(turns.count - Self.cap) }
      try writePrivateJSON(turns, to: workloadURL(modelIdentity: modelIdentity))
    }

    func freeze(modelIdentity: String) throws -> PromptSet? {
      let turns = loadTurns(modelIdentity: modelIdentity)
      guard !turns.isEmpty else { return nil }
      let canonical = JSONEncoder()
      canonical.outputFormatting = [.sortedKeys]
      let bytes = try canonical.encode(turns)
      let digest = SHA256.hash(data: bytes).prefix(8).map { String(format: "%02x", $0) }.joined()
      let set = PromptSet(id: "user-workload-\(digest)", turns: turns)
      if let target = promptSetURL(id: set.id) {
        try writePrivateJSON(set, to: target)
      }
      return set
    }

    func loadPromptSet(id: String) -> PromptSet? {
      guard let target = promptSetURL(id: id), let data = try? Data(contentsOf: target) else { return nil }
      return try? JSONDecoder().decode(PromptSet.self, from: data)
    }

    private func writePrivateJSON<T: Encodable>(_ value: T, to target: URL) throws {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
      try encoder.encode(value).write(to: target, options: .atomic)
      try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
    }
  }
}

