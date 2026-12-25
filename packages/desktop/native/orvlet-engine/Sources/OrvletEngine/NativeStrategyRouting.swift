// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2766 (specs/orvlet-engine-strategy-bandit.md): the engine-side half of the per-request strategy
/// bandit. It names the exact decoding strategies a request can take on the loaded model, reads the opt-in
/// settings, persists the learned state locally with asynchronous I/O, and appends an opt-in local trace.
/// Every strategy named here verifies each drafted token with the target, so a choice changes speed only.
enum NativeStrategyRouting {
  static let plain = "plain"
  static let mtp = "mtp"
  static let mtpDepthOne = "mtp-d1"
  static let treeWide = "tree-w7"
  static let treeNarrow = "tree-w3"
  static let dflash = "dflash"
  static let draftBatch = "draft-batch"
  static let draft = "draft"
  static let promptLookup = "promptLookup"
  static let batched = "batched"
  static let batchedMTP = "batched-mtp"

  enum TreeSelection: Sendable, Equatable {
    case automatic
    case chainOnly
    case maxNodes(Int)
  }

  /// What the loaded model and this request allow. Computed by the engine from its own admission rules.
  struct Facts: Sendable, Equatable {
    var mtpServes = false
    var mtpDepth = 0
    var mtpSupportedDepths: [Int] = []
    var treeServes = false
    var dflashServes = false
    var draftServes = false
    var draftBatchServes = false
    var promptLookupServes = false
    var batchSlotsServe = false
    var concurrentBatchActive = false
  }

  /// Strategies in the static prior order (the first untried one is tried first).
  /// Contexts over 8K prompt tokens lead with `plain` and `promptLookup` (row 1723 prior) so the first
  /// pull avoids full-prompt neural drafter prefill; parallel MLX loads offer only batch-driver arms so
  /// streams arriving mid-turn always join `MLXDecodeBatchDriver`.
  static func available(_ facts: Facts, length: NativeStrategyBandit.LengthBucket = .upTo1K) -> [String] {
    if facts.batchSlotsServe || facts.concurrentBatchActive {
      guard facts.batchSlotsServe else { return [] }
      var shared: [String] = []
      if facts.mtpServes { shared.append(batchedMTP) }
      shared.append(batched)
      if length == .over8K, shared.count > 1 { return [batched, batchedMTP] }
      return shared
    }
    var names: [String] = []
    if facts.treeServes {
      names.append(treeWide)
      names.append(treeNarrow)
    }
    if facts.mtpServes { names.append(mtp) }
    if facts.dflashServes { names.append(dflash) }
    if facts.draftBatchServes { names.append(draftBatch) }
    if facts.draftServes { names.append(draft) }
    names.append(plain)
    if facts.promptLookupServes { names.append(promptLookup) }
    if facts.mtpServes, facts.mtpDepth != 1, facts.mtpSupportedDepths.contains(1) { names.append(mtpDepthOne) }
    if length == .over8K {
      let head = [plain] + (names.contains(promptLookup) ? [promptLookup] : [])
      return head + names.filter { !head.contains($0) }
    }
    return names
  }

  /// MTP depth, adaptiveness, and tree-width selection for a routed (or unrouted nil) strategy.
  static func mtpRoute(for strategy: String?) -> (depth: Int?, adaptsDepth: Bool, tree: TreeSelection) {
    switch strategy {
    case nil: (nil, true, .automatic)
    case treeWide: (nil, false, .maxNodes(7))
    case treeNarrow: (nil, false, .maxNodes(3))
    case mtpDepthOne: (1, false, .chainOnly)
    default: (nil, true, .chainOnly)
    }
  }

  /// `nil` depth keeps the loaded pair's own adaptive depth.
  static func mtpDepth(for strategy: String) -> (depth: Int?, adaptsDepth: Bool) {
    let route = mtpRoute(for: strategy)
    return (route.depth, route.adaptsDepth)
  }

  /// Whether the chosen strategy executes through `MLXDecodeBatchDriver`.
  static func usesBatchDriver(strategy: String?, mlxBatched: Bool) -> Bool {
    guard let strategy else { return mlxBatched }
    return strategy == batched || strategy == batchedMTP
  }

  struct Settings: Sendable, Equatable {
    /// Default-on when a durable `Store` (`stateDirectory`) is present; `ORVLET_STRATEGY_BANDIT=1` / `0` overrides.
    var learns = false
    /// `ORVLET_STRATEGY_FIXED=<name>`: always take this strategy when it is available (A/B arms); no learning.
    var fixed: String?
    var explorationWeight = NativeStrategyBandit.defaultExplorationWeight
    var tracePath: String?

    var active: Bool { learns || fixed != nil }

    init(environment: [String: String] = ProcessInfo.processInfo.environment, hasStore: Bool = false) {
      let name = environment["ORVLET_STRATEGY_FIXED"]?.trimmingCharacters(in: .whitespaces)
      let fixedName = (name?.isEmpty ?? true) ? nil : name
      fixed = fixedName
      let flag = environment["ORVLET_STRATEGY_BANDIT"]?.trimmingCharacters(in: .whitespaces)
      if flag == "1" {
        learns = fixedName == nil
      } else if flag == "0" {
        learns = false
      } else {
        learns = hasStore && fixedName == nil
      }
      if let text = environment["ORVLET_STRATEGY_EXPLORATION"], let value = Double(text), value.isFinite, value >= 0 {
        explorationWeight = value
      }
      if let path = environment["ORVLET_STRATEGY_TRACE"], path.hasPrefix("/") { tracePath = path }
    }
  }

  /// `fixed` wins when available; otherwise the bandit (when learning) chooses; otherwise nil = default routing.
  static func choose(settings: Settings, context: NativeStrategyBandit.Context, available: [String],
    bandit: inout NativeStrategyBandit) -> String? {
    if let fixed = settings.fixed { return available.contains(fixed) ? fixed : nil }
    guard settings.learns else { return nil }
    return bandit.choose(context: context, available: available)
  }

  /// A request shorter than this has a rate dominated by fixed start-up cost (first-shape compile, prefill),
  /// not by the strategy, so it is routed and traced but never filed as a reward (spec "Contract").
  static let minimumRewardTokens = 16

  /// End-to-end decode rate of a finished request, prefill included (spec "Contract").
  static func reward(outputTokens: Int, seconds: Double) -> Double? {
    guard outputTokens >= minimumRewardTokens, seconds.isFinite, seconds > 0 else { return nil }
    return Double(outputTokens) / seconds
  }

  /// The persisted state: one small JSON file per model identity under the engine state directory.
  actor Store {
    private let directory: URL
    init(stateDirectory: URL) { directory = stateDirectory.appendingPathComponent("strategy-bandit", isDirectory: true) }

    func url(for identity: String) -> URL {
      let safe = String(identity.unicodeScalars.map { scalar -> Character in
        CharacterSet.alphanumerics.contains(scalar) || "-._".unicodeScalars.contains(scalar) ? Character(scalar) : "_"
      }.prefix(160))
      return directory.appendingPathComponent(safe + ".json")
    }

    func load(identity: String) -> Data? { try? Data(contentsOf: url(for: identity)) }

    func save(_ data: Data, identity: String) {
      do {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try data.write(to: url(for: identity), options: [.atomic])
      } catch {
        // State is an optimisation: a write failure never fails a request.
      }
    }
  }

  /// Opt-in local JSONL of each routed request (no prompt text): context, strategy, tokens, seconds, rate.
  actor Trace {
    static let shared = Trace()
    func append(path: String, line: String) {
      let url = URL(fileURLWithPath: path)
      try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      if !FileManager.default.fileExists(atPath: path) {
        FileManager.default.createFile(atPath: path, contents: nil, attributes: [.posixPermissions: 0o600])
      }
      guard let handle = try? FileHandle(forWritingTo: url) else { return }
      defer { try? handle.close() }
      _ = try? handle.seekToEnd()
      try? handle.write(contentsOf: Data((line + "\n").utf8))
    }
  }

  static func traceLine(context: NativeStrategyBandit.Context, strategy: String, outputTokens: Int,
    promptTokens: Int, seconds: Double) -> String {
    let object: [String: Any] = ["context": context.key, "strategy": strategy, "output_tokens": outputTokens,
      "prompt_tokens": promptTokens, "seconds": (seconds * 1000).rounded() / 1000,
      "tokens_per_second": ((Double(outputTokens) / max(seconds, 1e-9)) * 100).rounded() / 100]
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
    return String(decoding: data, as: UTF8.self)
  }
}
