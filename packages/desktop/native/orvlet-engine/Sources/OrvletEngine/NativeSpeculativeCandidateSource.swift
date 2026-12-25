// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// One external provider of speculative candidates for an MTP round
/// (specs/orvlet-engine-qwen38-speed-round2.md §3, `specs/orvlet-engine-hybrid-moe-lookaside.md` §3).
///
/// Providers are consulted in order by the iterator's source; each proposes point-mass token ids
/// that the loaded target verifies exactly as it verifies the head's. A provider reports what the
/// verifier accepted so it can turn itself off when its candidates stop paying for their verify
/// rows. The persistent lookaside store plugs in behind this protocol; nothing here reads disk.
protocol NativeSpeculativeCandidateSource: AnyObject {
  /// The provider's stable name for logs and receipts.
  var identifier: String { get }
  /// Token ids still proposed for this request.
  var proposedCount: Int { get }
  var acceptedCount: Int { get }
  /// Up to `limit` candidates for the next round; empty when the provider has nothing to say.
  func propose(limit: Int) -> [Int]
  /// The verifier's result for the last proposal: how many candidates were accepted, and the
  /// tokens the round emitted (accepted prefix plus the target's own correction).
  func record(proposed: Int, accepted: Int, emitted: [Int])
  /// False once the provider measured that its candidates do not pay for their verify rows.
  var isActive: Bool { get }
}

/// Prompt-copy (PLD): propose the prompt text that followed an earlier occurrence of the request
/// history's suffix. Free drafting with no model cost, capped at the prompt boundary so generated
/// text is never copied.
///
/// The acceptance floor is per request: after at least `minimumSamples` proposed candidates, a
/// provider whose accepted/proposed ratio stays below `acceptanceFloor` turns itself off and the
/// round falls back to the MTP head. Ordinary chat therefore cannot regress.
final class NativePromptLookupCandidateSource: NativeSpeculativeCandidateSource, @unchecked Sendable {
  static let defaultAcceptanceFloor = 0.5
  static let minimumSamples = 8
  /// The suffix the lookup matches against the prompt is this many recent tokens at most.
  static let historyWindow = 4_096

  let identifier = "promptLookup"
  private let lock = NSLock()
  private let index: PromptLookupDraftIndex
  private let promptCount: Int
  private let maximumProposalTokens: Int
  private let acceptanceFloor: Double
  private var history: [Int]
  private var disabled = false
  private var proposed = 0
  private var accepted = 0

  /// `promptTokens` is the request's own prompt; the index never sees generated text as a source.
  init(promptTokens: [Int], maximumProposalTokens: Int,
    acceptanceFloor: Double = NativePromptLookupCandidateSource.defaultAcceptanceFloor) {
    index = PromptLookupDraftIndex(history: promptTokens)
    promptCount = min(promptTokens.count, PromptLookupDraftIndex.maximumIndexedHistoryTokens)
    self.maximumProposalTokens = max(1, maximumProposalTokens)
    self.acceptanceFloor = acceptanceFloor
    history = Array(promptTokens.suffix(Self.historyWindow))
  }

  var proposedCount: Int { lock.withLock { proposed } }
  var acceptedCount: Int { lock.withLock { accepted } }
  var isActive: Bool { lock.withLock { !disabled } }

  func propose(limit: Int) -> [Int] {
    let capacity = min(limit, maximumProposalTokens)
    guard capacity > 0 else { return [] }
    return lock.withLock {
      guard !disabled, promptCount >= PromptLookupDraftIndex.minimumMatchTokens * 2 else { return [] }
      return index.promptCopy(suffix: history, maximum: capacity, promptBound: promptCount,
        queryEnd: history.count) ?? []
    }
  }

  func record(proposed count: Int, accepted hits: Int, emitted: [Int]) {
    lock.withLock {
      proposed += count
      accepted += hits
      history.append(contentsOf: emitted)
      if history.count > Self.historyWindow {
        history.removeFirst(history.count - Self.historyWindow)
      }
      if proposed >= Self.minimumSamples,
        Double(accepted) / Double(proposed) < acceptanceFloor {
        disabled = true
      }
    }
  }

  /// The iterator's source, closing over this provider.
  func iteratorSource() -> MTPDraftCandidateSource {
    MTPDraftCandidateSource(
      propose: { [self] limit in propose(limit: limit) },
      record: { [self] proposed, accepted, emitted in
        record(proposed: proposed, accepted: accepted, emitted: emitted)
      },
      isActive: { [self] in isActive })
  }

  /// Counts only, for the request log.
  var summary: String { "\(identifier) proposed \(proposedCount), accepted \(acceptedCount)" }
}
