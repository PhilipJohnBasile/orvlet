// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// LiLiCorr drafting for Nemotron targets (row 2147,
/// specs/orvlet-engine-lilicorr-row-2147.md).
///
/// LiLiCorr is NVIDIA's block drafter for the Nemotron 3.5 family: a capture hook records hidden
/// states at chosen target layers, a small head turns them into up to `latticeWidth` token
/// candidates per slot, the candidates form a lattice of chains, and the target verifies only as
/// many rows as the recent acceptance rate justifies. Every emitted token still comes from the
/// target's own greedy step, so a draft can only change how many tokens one verify forward
/// returns, never which tokens.
///
/// This type is the Foundation-only half: configuration, capture plan, lattice construction,
/// dynamic verify depth and acceptance accounting. The Metal head and the capture hooks are the
/// real-weight half and are not built here.
enum NativeLiLiCorr {
  /// The drafter package's `lilicorr_config`, validated strictly.
  struct Configuration: Sendable, Equatable {
    /// Candidates kept per slot (the head's top-k).
    let latticeWidth: Int
    /// Upper bound on chains one verify forward may consider.
    let maximumCandidates: Int
    let minimumVerifyDepth: Int
    let maximumVerifyDepth: Int
    /// How many recent steps the acceptance estimate uses.
    let historyWindow: Int
    /// Target layers whose hidden states the capture records.
    let captureLayers: [Int]
    /// Grouped-convolution geometry of the head.
    let convolutionGroups: Int
    let convolutionKernel: Int
    let targetLayers: Int

    static let key = "lilicorr_config"
    static let widths = 1 ... 16

    static func parse(_ object: [String: Any], targetLayers: Int) throws -> Self {
      guard let section = object[key] as? [String: Any] else {
        throw refusal("lilicorr_config is missing; this is not a LiLiCorr drafter package")
      }
      func integer(_ name: String, minimum: Int) throws -> Int {
        guard let number = section[name] as? NSNumber else { throw refusal("lilicorr_config.\(name) is missing") }
        let value = number.intValue
        guard value >= minimum else { throw refusal("lilicorr_config.\(name) is \(value); at least \(minimum) is required") }
        return value
      }
      let width = try integer("lattice_width", minimum: 1)
      guard widths.contains(width) else {
        throw refusal("lattice_width \(width) is outside 1...16")
      }
      let maximum = try integer("max_candidates", minimum: width)
      let minimumDepth = try integer("min_verify_depth", minimum: 1)
      let maximumDepth = try integer("max_verify_depth", minimum: minimumDepth)
      guard maximumDepth <= 16 else { throw refusal("max_verify_depth \(maximumDepth) exceeds a 16-row verify block") }
      let window = try integer("acceptance_window", minimum: 2)
      let layers = (section["capture_layers"] as? [NSNumber])?.map(\.intValue) ?? []
      guard !layers.isEmpty else { throw refusal("lilicorr_config.capture_layers is empty") }
      guard layers.allSatisfy({ $0 >= 0 && $0 < targetLayers }) else {
        throw refusal("lilicorr_config.capture_layers \(layers) do not all fall in the target's \(targetLayers) layers")
      }
      guard Set(layers).count == layers.count, layers == layers.sorted() else {
        throw refusal("lilicorr_config.capture_layers must be sorted and unique")
      }
      let config = Self(
        latticeWidth: width, maximumCandidates: maximum,
        minimumVerifyDepth: minimumDepth, maximumVerifyDepth: maximumDepth,
        historyWindow: window, captureLayers: layers,
        convolutionGroups: try integer("conv_group_size", minimum: 1),
        convolutionKernel: try integer("conv_kernel", minimum: 1),
        targetLayers: targetLayers)
      guard config.maximumCandidates <= 1 << 16 else {
        throw refusal("max_candidates \(config.maximumCandidates) is beyond the supported lattice")
      }
      return config
    }

    /// One hidden state per capture layer must line up with the target it verifies.
    var capturePlan: CapturePlan {
      CapturePlan(layerIDs: captureLayers, featureWidth: captureLayers.count, groupedConvolutions: convolutionGroups > 1)
    }
  }

  struct CapturePlan: Sendable, Equatable {
    let layerIDs: [Int]
    let featureWidth: Int
    let groupedConvolutions: Bool
  }

  /// One candidate token and the head's logit for it.
  struct Proposal: Sendable, Equatable {
    let token: Int
    let logit: Double

    init(_ token: Int, _ logit: Double) {
      self.token = token
      self.logit = logit
    }
  }

  /// One path through the lattice. `score` is the sum of the member logits.
  struct Chain: Sendable, Equatable {
    let tokens: [Int]
    let score: Double
  }

  /// Builds the lattice: the Cartesian product of the per-slot proposals, ordered by score
  /// (descending, then lexicographic tokens) and capped at `maximumCandidates`. A slot with no
  /// proposal contributes nothing, so an empty head drafts nothing rather than inventing a token.
  static func lattice(
    _ proposals: [[Proposal]], maximumCandidates: Int
  ) -> [Chain] {
    guard maximumCandidates > 0, !proposals.isEmpty,
      proposals.allSatisfy({ !$0.isEmpty })
    else { return [] }
    var chains = [Chain(tokens: [], score: 0)]
    for slot in proposals {
      var next: [Chain] = []
      next.reserveCapacity(min(maximumCandidates * slot.count, 4096))
      for chain in chains {
        for proposal in slot {
          next.append(Chain(tokens: chain.tokens + [proposal.token], score: chain.score + proposal.logit))
        }
      }
      next.sort { left, right in
        if left.score != right.score { return left.score > right.score }
        return left.tokens.lexicographicallyPrecedes(right.tokens)
      }
      chains = Array(next.prefix(maximumCandidates))
    }
    // Drop chains with duplicate token paths (possible when one slot repeats a candidate).
    var seen = Set<[Int]>()
    return chains.filter { seen.insert($0.tokens).inserted }
  }

  /// A bounded record of how many drafted rows the target accepted.
  struct AcceptanceWindow: Sendable, Equatable {
    let capacity: Int
    private(set) var accepted = 0
    private(set) var proposed = 0

    init(capacity: Int) {
      self.capacity = max(1, capacity)
    }

    var rate: Double {
      proposed > 0 ? Double(accepted) / Double(proposed) : 0
    }

    mutating func record(accepted: Int, proposed: Int) {
      guard proposed > 0, accepted >= 0 else { return }
      let keepAccepted = self.accepted + min(accepted, proposed)
      let keepProposed = self.proposed + proposed
      // A decaying window: old observations age out rather than pinning the depth forever.
      if keepProposed > capacity {
        let scale = Double(capacity) / Double(keepProposed)
        self.accepted = Int((Double(keepAccepted) * scale).rounded(.down))
        self.proposed = capacity
      } else {
        self.accepted = keepAccepted
        self.proposed = keepProposed
      }
    }
  }

  /// How many rows one verify forward should run. The rule is monotone in acceptance and never
  /// leaves the configured bounds; `pending` is what is left to generate.
  static func verifyDepth(
    acceptance: Double, pending: Int, configuration: Configuration
  ) -> Int {
    guard pending > 0 else { return 0 }
    let bounded = min(1, max(0, acceptance))
    let span = Double(configuration.maximumVerifyDepth - configuration.minimumVerifyDepth)
    let wanted = configuration.minimumVerifyDepth + Int((bounded * span).rounded())
    return max(configuration.minimumVerifyDepth, min(wanted, min(configuration.maximumVerifyDepth, pending)))
  }

  struct Outcome: Sendable, Equatable {
    /// Tokens this forward emits, always a prefix of the target's own greedy continuation.
    let emitted: [Int]
    let accepted: Int
    let proposed: Int
    let depth: Int
    let targetTokens: Int
  }

  /// Verifies the lattice against the target's greedy tokens. The longest matching chain wins
  /// (ties go to the higher-scored chain, which sorts first); the target's token at the first
  /// mismatch is emitted too, because it is already computed by the same forward.
  static func verify(
    chains: [Chain], targetTokens: [Int], depth: Int
  ) -> Outcome {
    let rows = max(0, min(depth, chains.count))
    var bestAccepted = 0
    for chain in chains.prefix(rows) {
      var matched = 0
      for (index, token) in chain.tokens.enumerated() where index < targetTokens.count {
        guard token == targetTokens[index] else { break }
        matched += 1
      }
      bestAccepted = max(bestAccepted, matched)
      if bestAccepted == min(targetTokens.count, chain.tokens.count) { break }
    }
    let emitted = Array(targetTokens.prefix(min(bestAccepted + 1, targetTokens.count)))
    return Outcome(
      emitted: emitted, accepted: bestAccepted,
      proposed: chains.prefix(rows).map(\.tokens.count).max() ?? 0,
      depth: rows, targetTokens: targetTokens.count)
  }

  /// One drafting step: lattice from the head, depth from the window, verify, record.
  struct Session: Sendable {
    let configuration: Configuration
    private(set) var window: AcceptanceWindow

    init(configuration: Configuration) {
      self.configuration = configuration
      window = AcceptanceWindow(capacity: configuration.historyWindow)
    }

    mutating func step(
      proposals: [[Proposal]], targetTokens: [Int], pending: Int
    ) -> Outcome {
      let chains = SelfLattice.build(proposals, configuration: configuration)
      let depth = NativeLiLiCorr.verifyDepth(
        acceptance: window.rate, pending: pending, configuration: configuration)
      let outcome = NativeLiLiCorr.verify(chains: chains, targetTokens: targetTokens, depth: depth)
      window.record(accepted: outcome.accepted, proposed: max(1, outcome.proposed))
      return outcome
    }

    private enum SelfLattice {
      static func build(_ proposals: [[Proposal]], configuration: Configuration) -> [Chain] {
        NativeLiLiCorr.lattice(
          proposals.map { Array($0.prefix(configuration.latticeWidth)) },
          maximumCandidates: configuration.maximumCandidates)
      }
    }
  }

  private static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}
