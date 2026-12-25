// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2767 (specs/self-learning-residency-row-2767.md): the engine records which routed experts,
// layers and prompt-prefix snapshots a model's own workloads use, derives from those counts what to
// keep resident, read ahead and pre-warm, and applies that plan only after a frozen-state A/B
// (row 2763's gate) has shown a gain. This file is the pure part: the durable profile, the plan and
// the per-load session. It holds counts and opaque snapshot file names only, never prompt text or
// token ids, and nothing leaves the Mac.

import CryptoKit
import Foundation

enum NativeLearnedResidency {
  /// `ORVLET_ENGINE_LEARNED_RESIDENCY=0` turns recording and application off (measurement and
  /// troubleshooting); every load then behaves exactly as before this row.
  static var enabled: Bool { ProcessInfo.processInfo.environment["ORVLET_ENGINE_LEARNED_RESIDENCY"] != "0" }
  /// True during internal post-load verification (`verifyLoaded`), knob A/Bs, and canary probes so
  /// synthetic health/tuning turns never pollute a user session's residency counts.
  @TaskLocal static var suppressRecording = false

  /// A plan needs at least this many recorded sessions and this many one-token routed calls.
  static let minimumSessions = 2
  static let minimumDecodeCalls = 256
  /// An expert is kept only when it was used at least this often (measured reuse, not one touch).
  static let minimumReuse = 2
  /// Share of a pool's spare slots (all but one whole layer) the plan pins; the rest stays ordinary
  /// cache, so a workload that moves on is still served.
  static let pinFraction = 0.75
  /// Counts are halved when the trace passes this many one-token calls, so old workloads fade.
  static let agingDecodeCalls = 4_000_000
  static let promptBucketTokens = 256
  static let maximumPrefixes = 32
  static let prewarmedPrefixes = 4

  struct Prefix: Codable, Equatable, Sendable {
    var restores = 0
    var tokens = 0
    var lastUsed = ""
  }

  /// The decision of the frozen-state A/B for one plan.
  struct Adoption: Codable, Equatable, Sendable {
    var verdict: EngineSelfTuning.Verdict
    var planID: String
    var at: String
    var reason: String
    var gainPercent: Double?
    var noisePercent: Double
    var currentTokensPerSecond: Double?
    var learnedTokensPerSecond: Double?
    var currentMissesPerToken: Double?
    var learnedMissesPerToken: Double?
    var pinnedExperts: Int
    /// The profile's one-token calls when the decision was made.
    var decodeCallsAtDecision: Int
  }

  /// What one model's workloads used on this chip. Counts only.
  struct Profile: Codable, Equatable, Sendable {
    static let currentVersion = 1
    var version = Profile.currentVersion
    var sessions = 0
    /// Routed one-token (decode) calls, summed over layers, and routed prompt calls.
    var decodeCalls = 0
    var prefillCalls = 0
    /// layer -> expert -> one-token uses.
    var uses: [Int: [Int: Int]] = [:]
    var layerCalls: [Int: Int] = [:]
    var layerMisses: [Int: Int] = [:]
    var readAheadFetched = 0
    var readAheadUsed = 0
    var bytesRead: UInt64 = 0
    /// Prompt length bucket (256 tokens) -> requests.
    var promptLengths: [Int: Int] = [:]
    /// Cold prompt-cache snapshot file name -> restores. The name is already an opaque digest.
    var prefixes: [String: Prefix] = [:]
    var capacitySlots = 0
    var updatedAt = ""
    var adoption: Adoption?

    var decodeMisses: Int { layerMisses.values.reduce(0, +) }
    var distinctExperts: Int { uses.values.reduce(0) { $0 + $1.count } }

    /// This profile with one finished session folded in. A session without a one-token call and
    /// without a prefix restore changes nothing.
    func folding(_ counts: SessionCounts, readAheadFetched fetched: Int, readAheadUsed used: Int, bytesRead read: UInt64,
      capacitySlots slots: Int, at: String) -> Profile {
      guard counts.decodeCalls > 0 || !counts.prefixes.isEmpty else { return self }
      var next = self
      next.sessions += 1
      next.decodeCalls += counts.decodeCalls
      next.prefillCalls += counts.prefillCalls
      for (layer, experts) in counts.uses {
        for (expert, count) in experts { next.uses[layer, default: [:]][expert, default: 0] += count }
      }
      for (layer, count) in counts.layerCalls { next.layerCalls[layer, default: 0] += count }
      for (layer, count) in counts.layerMisses { next.layerMisses[layer, default: 0] += count }
      next.readAheadFetched += max(0, fetched)
      next.readAheadUsed += max(0, used)
      next.bytesRead &+= read
      for (bucket, count) in counts.promptLengths { next.promptLengths[bucket, default: 0] += count }
      for (file, use) in counts.prefixes {
        var entry = next.prefixes[file] ?? Prefix()
        entry.restores += use.restores
        entry.tokens = max(entry.tokens, use.tokens)
        entry.lastUsed = max(entry.lastUsed, use.lastUsed)
        next.prefixes[file] = entry
      }
      if next.prefixes.count > NativeLearnedResidency.maximumPrefixes {
        let kept = next.prefixes.sorted { ($0.value.restores, $0.value.lastUsed, $0.key) > ($1.value.restores, $1.value.lastUsed, $1.key) }
          .prefix(NativeLearnedResidency.maximumPrefixes)
        next.prefixes = Dictionary(uniqueKeysWithValues: kept.map { ($0.key, $0.value) })
      }
      if slots > 0 { next.capacitySlots = slots }
      next.updatedAt = at
      return next.decodeCalls > NativeLearnedResidency.agingDecodeCalls ? next.aged() : next
    }

    /// Every count halved (zeros dropped): recent workloads then outweigh old ones.
    func aged() -> Profile {
      var next = self
      next.decodeCalls /= 2
      next.prefillCalls /= 2
      next.uses = uses.compactMapValues { experts in
        let halved = experts.compactMapValues { $0 / 2 > 0 ? $0 / 2 : nil }
        return halved.isEmpty ? nil : halved
      }
      next.layerCalls = layerCalls.compactMapValues { $0 / 2 > 0 ? $0 / 2 : nil }
      next.layerMisses = layerMisses.compactMapValues { $0 / 2 > 0 ? $0 / 2 : nil }
      next.readAheadFetched /= 2
      next.readAheadUsed /= 2
      next.promptLengths = promptLengths.compactMapValues { $0 / 2 > 0 ? $0 / 2 : nil }
      return next
    }
  }

  /// One load's counts, folded into the profile when the model unloads.
  struct SessionCounts: Equatable, Sendable {
    var decodeCalls = 0
    var prefillCalls = 0
    var uses: [Int: [Int: Int]] = [:]
    var layerCalls: [Int: Int] = [:]
    var layerMisses: [Int: Int] = [:]
    var promptLengths: [Int: Int] = [:]
    var prefixes: [String: Prefix] = [:]
  }

  /// One slot pool as the plan sees it: its layers, its slots and the experts of one layer.
  struct Group: Equatable, Sendable {
    var layers: [Int]
    var slots: Int
    var layerExperts: Int
  }

  /// What the profile says to do. Deterministic: the same profile and pools give the same plan.
  struct Plan: Codable, Equatable, Sendable {
    var id: String
    /// layer -> experts that stay resident, hottest first.
    var pins: [Int: [Int]]
    /// layer -> the next experts by measured reuse: they skip probation when they are read.
    var hot: [Int: [Int]]
    /// Streamed layers a one-token call reads ahead.
    var prefetchDepth: Int
    /// Cold prompt-cache snapshots to read into the file cache at load.
    var prefixFiles: [String]

    var pinnedExperts: Int { pins.values.reduce(0) { $0 + $1.count } }
    var hotExperts: Int { hot.values.reduce(0) { $0 + $1.count } }
    var isEmpty: Bool { pinnedExperts == 0 && hotExperts == 0 && prefixFiles.isEmpty && prefetchDepth == 1 }
  }

  /// The plan for `profile` on pools `groups`, or nil while the trace is too short to learn from.
  ///
  /// Keep: within each pool, the (layer, expert) pairs with the highest measured one-token reuse fill
  /// `pinFraction` of the pool's spare slots (all but one whole layer, which a prompt sweep needs).
  /// Pins are ranked across the pool's layers together, so a layer whose routing is concentrated
  /// takes few slots and a layer that spreads takes more. Ties break on layer, then expert id.
  /// Evict: pinned experts are never evicted; the next tier (the rest of the spare slots) enters the
  /// cache as decode-hot instead of probation; everything else keeps the scan-resistant order.
  /// Read ahead: one layer, or more when earlier read-ahead was accurate and misses remained.
  static func plan(profile: Profile, groups: [Group]) -> Plan? {
    guard profile.sessions >= minimumSessions else { return nil }
    var pins: [Int: [Int]] = [:]
    var hot: [Int: [Int]] = [:]
    if profile.decodeCalls >= minimumDecodeCalls {
      for group in groups {
        let spare = group.slots - group.layerExperts
        guard spare > 0, !group.layers.isEmpty else { continue }
        let members = Set(group.layers)
        var ranked: [(layer: Int, expert: Int, uses: Int)] = []
        for (layer, experts) in profile.uses where members.contains(layer) {
          for (expert, count) in experts where count >= minimumReuse { ranked.append((layer, expert, count)) }
        }
        ranked.sort { ($1.uses, $0.layer, $0.expert) < ($0.uses, $1.layer, $1.expert) }
        let pinBudget = Int((Double(spare) * pinFraction).rounded(.down))
        for item in ranked.prefix(pinBudget) { pins[item.layer, default: []].append(item.expert) }
        for item in ranked.dropFirst(pinBudget).prefix(spare - pinBudget) { hot[item.layer, default: []].append(item.expert) }
      }
    }
    var depth = 1
    if profile.readAheadFetched >= 256, profile.decodeCalls > 0 {
      let precision = Double(profile.readAheadUsed) / Double(profile.readAheadFetched)
      let missesPerCall = Double(profile.decodeMisses) / Double(profile.decodeCalls)
      if precision >= 0.6, missesPerCall > 0.5 { depth = 2 }
      if precision >= 0.8, missesPerCall > 1.0 { depth = 3 }
    }
    let prefixFiles = profile.prefixes.filter { $0.value.restores >= minimumReuse }
      .sorted { ($0.value.restores, $0.value.lastUsed, $1.key) > ($1.value.restores, $1.value.lastUsed, $0.key) }
      .prefix(prewarmedPrefixes).map(\.key)
    var plan = Plan(id: "", pins: pins, hot: hot, prefetchDepth: depth, prefixFiles: Array(prefixFiles))
    guard !plan.isEmpty else { return nil }
    plan.id = identifier(of: plan)
    return plan
  }

  /// A short stable id of a plan's content (not of its own id field).
  static func identifier(of plan: Plan) -> String {
    var text = "depth=\(plan.prefetchDepth);"
    for layer in plan.pins.keys.sorted() { text += "p\(layer):" + plan.pins[layer]!.map(String.init).joined(separator: ",") + ";" }
    for layer in plan.hot.keys.sorted() { text += "h\(layer):" + plan.hot[layer]!.map(String.init).joined(separator: ",") + ";" }
    text += "x:" + plan.prefixFiles.joined(separator: ",")
    return String(SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined().prefix(16))
  }

  /// `<state dir>/residency/<sha256(chip | model identity)>.json`, private to the user.
  struct Store: Sendable {
    let directory: URL
    let chip: String

    init(stateDirectory: String, chip: String) {
      directory = URL(fileURLWithPath: stateDirectory, isDirectory: true).appendingPathComponent("residency", isDirectory: true)
      self.chip = chip
    }

    func url(identity: String) -> URL {
      let digest = SHA256.hash(data: Data("\(chip)|\(identity)".utf8)).map { String(format: "%02x", $0) }.joined()
      return directory.appendingPathComponent(digest + ".json")
    }

    /// The saved profile, or nil when none exists or the file is unreadable or from another version.
    func load(identity: String) -> Profile? {
      guard let data = try? Data(contentsOf: url(identity: identity)), data.count <= 16 << 20,
        let profile = try? JSONDecoder().decode(Profile.self, from: data), profile.version == Profile.currentVersion
      else { return nil }
      return profile
    }

    func save(_ profile: Profile, identity: String) throws {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys]
      let file = url(identity: identity)
      try encoder.encode(profile).write(to: file, options: .atomic)
      try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    }

    func remove(identity: String) {
      try? FileManager.default.removeItem(at: url(identity: identity))
    }
  }

  /// Whether a load applies the plan: the adopted decision, or what an A/B arm forces.
  enum Arm: Sendable, Equatable { case automatic, current, learned }

  /// One load of one model: the profile it started from, whether its plan applies, and this load's
  /// counts. Thread-safe; the expert store calls it from routed calls.
  final class Session: @unchecked Sendable {
    let identity: String
    /// The profile as it was when the model loaded; this load's own counts never change its plan.
    let profile: Profile?
    let applies: Bool
    private let store: Store?
    private let recordsOnFinish: Bool
    private let lock = NSLock()
    private var counts = SessionCounts()
    private var appliedPlan: Plan?
    /// The store's cumulative counters at the previous fold: each fold adds only what is new.
    private var foldedFetched = 0, foldedUsed = 0
    private var foldedBytes: UInt64 = 0
    private var folds = 0

    init(identity: String, store: Store?, arm: Arm = .automatic, recordsOnFinish: Bool = true) {
      self.identity = identity
      self.store = store
      self.recordsOnFinish = recordsOnFinish
      profile = store?.load(identity: identity)
      switch arm {
      case .current: applies = false
      case .learned: applies = profile != nil
      case .automatic: applies = profile?.adoption?.verdict == .adopted
      }
    }

    /// The plan this load applies on `groups`, or nil (not adopted, too little data, or forced off).
    /// An adopted plan is re-derived from the current profile, so it follows the workload; the A/B
    /// that adopted it measured the same rule.
    func plan(groups: [Group]) -> Plan? {
      guard applies, let profile, let plan = NativeLearnedResidency.plan(profile: profile, groups: groups) else { return nil }
      lock.withLock { appliedPlan = plan }
      return plan
    }

    /// The plan the profile would give on `groups`, applied or not (status and the A/B gate).
    func candidatePlan(groups: [Group]) -> Plan? {
      profile.flatMap { NativeLearnedResidency.plan(profile: $0, groups: groups) }
    }

    var applied: Plan? { lock.withLock { appliedPlan } }
    var snapshot: SessionCounts { lock.withLock { counts } }

    /// One routed call: its layer, its token count, its distinct experts and how many were read.
    func record(layer: Int, tokens: Int, experts: [UInt32], misses: Int) {
      guard !NativeLearnedResidency.suppressRecording else { return }
      lock.withLock {
        guard tokens == 1 else { counts.prefillCalls += 1; return }
        counts.decodeCalls += 1
        counts.layerCalls[layer, default: 0] += 1
        if misses > 0 { counts.layerMisses[layer, default: 0] += misses }
        for expert in experts { counts.uses[layer, default: [:]][Int(expert), default: 0] += 1 }
      }
    }

    func notePrompt(tokens: Int) {
      guard !NativeLearnedResidency.suppressRecording, tokens > 0 else { return }
      lock.withLock { counts.promptLengths[tokens / NativeLearnedResidency.promptBucketTokens, default: 0] += 1 }
    }

    /// A cold prompt-cache snapshot this model restored. `file` is the store's digest file name.
    func notePrefix(file: String, tokens: Int, at: String) {
      guard !NativeLearnedResidency.suppressRecording, !file.isEmpty, file.utf8.count <= 200, !file.contains("/") else { return }
      lock.withLock {
        var entry = counts.prefixes[file] ?? Prefix()
        entry.restores += 1
        entry.tokens = max(entry.tokens, tokens)
        entry.lastUsed = at
        counts.prefixes[file] = entry
      }
    }

    /// Folds what this load recorded since the previous fold into the profile and saves it. The
    /// counters are the expert store's cumulative ones; only their growth is added. Called when
    /// the model unloads and before an A/B reads the profile. Only the first fold of a load counts
    /// it as a session, so a fold before an A/B never inflates the session count.
    @discardableResult
    func fold(readAheadFetched: Int, readAheadUsed: Int, bytesRead: UInt64, capacitySlots: Int, at: String) -> Profile? {
      let taken: (counts: SessionCounts, fetched: Int, used: Int, bytes: UInt64) = lock.withLock {
        let taken = (counts, max(0, readAheadFetched - foldedFetched), max(0, readAheadUsed - foldedUsed),
          bytesRead >= foldedBytes ? bytesRead - foldedBytes : 0)
        counts = SessionCounts()
        foldedFetched = max(foldedFetched, readAheadFetched)
        foldedUsed = max(foldedUsed, readAheadUsed)
        foldedBytes = max(foldedBytes, bytesRead)
        return taken
      }
      guard recordsOnFinish, let store else { return nil }
      // Re-read: an A/B may have written its decision while this load ran.
      let base = store.load(identity: identity) ?? Profile()
      var next = base.folding(taken.counts, readAheadFetched: taken.fetched, readAheadUsed: taken.used,
        bytesRead: taken.bytes, capacitySlots: capacitySlots, at: at)
      guard next != base else { return base }
      let first = lock.withLock { () -> Bool in
        defer { folds += 1 }
        return folds == 0
      }
      if !first { next.sessions = base.sessions }
      try? store.save(next, identity: identity)
      return next
    }
  }

  /// The engine process's learned-residency state: where profiles live, the sessions of loaded
  /// models, and the arm an A/B forces for the next load.
  final class Registry: @unchecked Sendable {
    static let shared = Registry()
    private let lock = NSLock()
    private var store: Store?
    private var sessions: [String: Session] = [:]
    private var arm = Arm.automatic

    /// Called once by the host with its state folder; without one nothing is recorded or applied.
    func configure(stateDirectory: String?, chip: String) {
      lock.withLock {
        store = stateDirectory.flatMap { $0.isEmpty ? nil : Store(stateDirectory: $0, chip: chip) }
      }
    }

    var profileStore: Store? { lock.withLock { store } }

    /// The arm the next loads use. An A/B sets `.current` or `.learned` around each arm's load; such
    /// loads are not folded into the profile, so the frozen prompts never teach the plan they test.
    func setArm(_ next: Arm) { lock.withLock { arm = next } }

    /// Starts recording one load. Nil when learning is off or the engine has no state folder.
    func begin(identity: String) -> Session? {
      guard NativeLearnedResidency.enabled else { return nil }
      return lock.withLock { () -> Session? in
        guard let store else { return nil }
        let session = Session(identity: identity, store: store, arm: arm, recordsOnFinish: arm == .automatic)
        sessions[identity] = session
        return session
      }
    }

    func session(identity: String) -> Session? { lock.withLock { sessions[identity] } }

    /// A cold prompt-cache snapshot restored for a loaded model: its opaque file name and length.
    func notePrefix(identity: String, file: String, tokens: Int) {
      session(identity: identity)?.notePrefix(file: file, tokens: tokens, at: NativeLearnedResidency.timestamp())
    }

    func end(_ session: Session) {
      lock.withLock { if sessions[session.identity] === session { sessions[session.identity] = nil } }
    }
  }

  static func timestamp(_ date: Date = Date()) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.string(from: date)
  }
}
