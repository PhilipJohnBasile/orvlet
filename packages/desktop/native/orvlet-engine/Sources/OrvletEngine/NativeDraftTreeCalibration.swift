// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// The Calibrate action of the draft-tree planner (specs/orvlet-engine-dynamic-draft-trees.md):
/// times the target's tree forward and the head's tree step on this Mac through the same code
/// paths decoding uses, on synthetic token rows.
enum NativeDraftTreeCalibration {
  struct Settings: Sendable, Equatable {
    var contexts = [256, 2048]
    var verifyWidths = [1, 2, 4, 8, 12, 16, 24, 32, 48, 64]
    var draftWidths = [1, 2, 4, 8]
    var repeats = 3

    func validated() throws -> Settings {
      guard contexts.count == 2, contexts[0] >= 1, contexts[0] < contexts[1], contexts[1] <= 32_768,
        verifyWidths.first == 1, draftWidths.first == 1, verifyWidths.count <= 32, draftWidths.count <= 16,
        zip(verifyWidths, verifyWidths.dropFirst()).allSatisfy({ $0 < $1 }), verifyWidths.last! <= 128,
        zip(draftWidths, draftWidths.dropFirst()).allSatisfy({ $0 < $1 }), draftWidths.last! <= 32,
        (1 ... 9).contains(repeats)
      else { throw CoreFailure(code: "invalid_input", message: "The draft-tree calibration settings are out of range.") }
      return self
    }
  }

  /// Measures both tables. `vocabulary` bounds the synthetic token ids.
  static func measure(model: any LanguageModel, drafter: any NativeDraftTreeHead, vocabulary: Int, settings: Settings,
    targetIdentity: String, headIdentity: String, chip: String, engineVersion: String) throws -> NativeDraftTreeCostTable {
    let settings = try settings.validated()
    var generator = SplitMix(seed: 0x0d7a_f7ee)
    func tokens(_ count: Int) -> [Int32] { (0 ..< count).map { _ in Int32(generator.next() % UInt64(max(2, vocabulary))) } }
    var verify: [[Double]] = [], draft: [[Double]] = []
    for context in settings.contexts {
      try Task.checkCancellation()
      let rawCache = try model.newCache(parameters: nil)
      let plainCache = NativeDraftTreeTarget.plainCaches(rawCache)
      let freshHybrid = plainCache == nil ? NativeDraftTreeTarget.freshHybridCaches(rawCache) : nil
      guard plainCache != nil || freshHybrid != nil else {
        throw CoreFailure(code: "unavailable_capability",
          message: "Draft trees need a plain or hybrid (attention + Gated-DeltaNet) cache.")
      }
      var filled = 0
      while filled < context {
        let count = min(512, context - filled)
        let logits = model(MLXArray(tokens(count))[.newAxis, 0...], cache: rawCache)
        eval(logits)
        filled += count
      }
      let populatedHybrid = freshHybrid != nil ? NativeDraftTreeTarget.hybridCaches(rawCache) : nil
      if freshHybrid != nil, populatedHybrid == nil {
        throw CoreFailure(code: "unavailable_capability",
          message: "The hybrid target did not populate Gated-DeltaNet state during calibration.")
      }
      var row: [Double] = []
      for width in settings.verifyWidths {
        try Task.checkCancellation()
        let layout = chain(tokens(width - 1))
        let root = tokens(1)[0]
        if let plainCache {
          row.append(try median(repeats: settings.repeats) {
            _ = try NativeDraftTreeTarget.verify(model: model, cache: plainCache, root: root, layout: layout)
            for layer in plainCache { layer.trim(width) }
          })
        } else if let populatedHybrid {
          row.append(try median(repeats: settings.repeats) {
            _ = try NativeDraftTreeTarget.verify(model: model, cache: populatedHybrid, root: root, layout: layout,
              auxiliaryLayers: drafter.treeAuxiliaryLayers)
            try NativeDraftTreeTarget.compact(populatedHybrid, layout: layout, keep: [])
          })
        }
      }
      verify.append(row)

      var state = drafter.makeState(parameters: nil)
      let hiddenSize = drafter.treeHiddenSize
      let dtype = drafter.treeDType
      _ = drafter.treeStep(tokens: tokens(context), hidden: MLXRandom.normal([1, context, hiddenSize]).asType(dtype),
        positions: (0 ..< context).map { Int32($0) },
        mask: NativeDraftTreeTarget.mask(cacheLength: 0, ancestors: causal(context), slots: context), state: &state)
      eval(state.cache[0].innerState())
      state.proposalAppended = 0
      var draftRow: [Double] = []
      for width in settings.draftWidths {
        try Task.checkCancellation()
        let hidden = MLXRandom.normal([1, width, hiddenSize]).asType(dtype)
        let ids = tokens(width)
        let mask = NativeDraftTreeTarget.mask(cacheLength: context, ancestors: identity(width), slots: width)
        draftRow.append(try median(repeats: settings.repeats) {
          let output = drafter.treeStep(tokens: ids, hidden: hidden, positions: Array(repeating: Int32(context), count: width),
            mask: mask, state: &state)
          _ = drafter.topCandidates(after: output, k: NativeDraftTreePlanner.Bounds().childrenPerNode)
          state.cache[0].trim(width)
          state.proposalAppended = 0
        })
      }
      draft.append(draftRow)
    }
    return try NativeDraftTreeCostTable(version: NativeDraftTreeCostTable.currentVersion, chip: chip,
      targetIdentity: targetIdentity, headIdentity: headIdentity, contexts: settings.contexts,
      verifyWidths: settings.verifyWidths, verifyMilliseconds: verify, draftWidths: settings.draftWidths,
      draftMilliseconds: draft, measuredAt: Date().timeIntervalSince1970, engineVersion: engineVersion).validated()
  }

  /// A chain layout: each node the child of the previous one.
  static func chain(_ tokens: [Int32]) -> NativeDraftTree.Layout {
    var tree = NativeDraftTree()
    var parent: Int?
    for token in tokens { parent = tree.add(token: token, parent: parent, logProbability: -0.01) ?? parent }
    return tree.layout(count: tree.nodes.count)
  }

  private static func causal(_ size: Int) -> [Bool] {
    (0 ..< size * size).map { $0 % size <= $0 / size }
  }

  private static func identity(_ size: Int) -> [Bool] {
    (0 ..< size * size).map { $0 % size == $0 / size }
  }

  /// One warm-up, then the median of `repeats` timed runs, in milliseconds.
  private static func median(repeats: Int, _ body: () throws -> Void) throws -> Double {
    try body()
    var samples: [Double] = []
    for _ in 0 ..< repeats {
      let start = ContinuousClock.now
      try body()
      let parts = start.duration(to: .now).components
      samples.append(Double(parts.seconds) * 1_000 + Double(parts.attoseconds) / 1e15)
    }
    return samples.sorted()[samples.count / 2]
  }

  private struct SplitMix {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
      state &+= 0x9E37_79B9_7F4A_7C15
      var z = state
      z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
      z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
      return z ^ (z >> 31)
    }
  }
}

/// Saved cost tables, one JSON file per (target, head, chip, version) key under
/// `{stateDirectory}/draft-tree-costs/`.
struct NativeDraftTreeCostStore: Sendable {
  static let folderName = "draft-tree-costs"
  let directory: URL

  init(stateDirectory: URL) {
    directory = stateDirectory.appendingPathComponent(Self.folderName, isDirectory: true)
  }

  func url(for key: String) -> URL { directory.appendingPathComponent(key + ".json") }

  /// The saved table for exactly this pair and chip, or nil (missing, unreadable, malformed, or
  /// measured for something else).
  func load(target: String, head: String, chip: String) -> NativeDraftTreeCostTable? {
    let key = NativeDraftTreeCostTable.key(target: target, head: head, chip: chip)
    guard let data = try? Data(contentsOf: url(for: key)), data.count <= 1 << 20,
      let table = try? JSONDecoder().decode(NativeDraftTreeCostTable.self, from: data).validated(),
      table.targetIdentity == target, table.headIdentity == head, table.chip == chip
    else { return nil }
    return table
  }

  @discardableResult
  func save(_ table: NativeDraftTreeCostTable) throws -> URL {
    let table = try table.validated()
    let manager = FileManager.default
    try manager.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let destination = url(for: table.key)
    try encoder.encode(table).write(to: destination, options: [.atomic])
    try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: destination.path)
    return destination
  }
}

/// The Calibrate action's answer: the measured table and where it was saved.
struct NativeDraftTreeCalibrationReceipt: Codable, Sendable, Equatable {
  var model: String
  var table: NativeDraftTreeCostTable
  var savedPath: String?
  var seconds: Double
}
