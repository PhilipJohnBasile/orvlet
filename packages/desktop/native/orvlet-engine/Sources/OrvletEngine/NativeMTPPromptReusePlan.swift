// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The prompt-reuse decision for an MTP conversation turn (rows 2219, 2978,
/// specs/orvlet-engine-mtp-speculation.md, "Prompt reuse for speculative turns").
///
/// The MTP path primes its drafter from the target's hidden rows for the whole prompt, so a retained
/// prefix must carry those rows as well as the target cache. This type decides:
///
/// - whether a kept prefix really is a token prefix of the new prompt (otherwise the turn is cold);
/// - which suffix the target still has to prefill;
/// - how much the retained prefix costs (`hidden × tokens × element bytes`) and how to shorten it to
///   a memory lease (`defaultLeaseBytes`, or `ORVLET_MTP_REUSE_LEASE_BYTES`);
/// - whether the turn meets the row's gates: at least 95% cached prompt tokens and a reply identical
///   to a cold run.
///
/// `NativeMTPGeneration` executes this plan on the chain route: it bounds the taken prefix and
/// retained hidden rows to the memory lease, trims or rewinds the target cache and recurrent
/// checkpoints to `prefixTokens` (or falls back cleanly to a cold cache when the cache cannot align
/// to the shortened prefix or leaves no suffix to prefill), forwards only the uncached suffix on
/// plain decoding's fixed schedule through `NativePromptBoundary`, concatenates the retained and new
/// hidden rows to prime the drafter's private cache, and stages the completed turn's prompt-end
/// cache, recurrent checkpoints and lease-bounded hidden rows for the next turn.
struct NativeMTPPromptReusePlan: Sendable, Equatable {
  /// Default hidden-row memory lease (1 GiB); overridden by `ORVLET_MTP_REUSE_LEASE_BYTES`.
  static let defaultLeaseBytes = 1 << 30
  static let leaseEnvironmentKey = "ORVLET_MTP_REUSE_LEASE_BYTES"

  static func leaseBytes(
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) -> Int {
    guard let raw = environment[leaseEnvironmentKey]?.trimmingCharacters(in: .whitespacesAndNewlines),
      let parsed = Int(raw) else {
      return defaultLeaseBytes
    }
    return max(0, parsed)
  }

  enum Rejection: String, Sendable, Equatable, Error {
    /// The request has no prompt tokens.
    case emptyPrompt
    /// No kept prefix was offered; the turn must run cold.
    case emptyKeptPrefix
    /// The kept tokens are not a prefix of this prompt (a different conversation or edited turn).
    case keptPrefixNotAPrefix
    /// The retained hidden rows do not fit the lease even for one token.
    case hiddenRowsDoNotFitLease
    /// The model or element width cannot describe a positive row size.
    case invalidHiddenShape
  }

  enum Decision: Sendable, Equatable {
    case reuse(NativeMTPPromptReusePlan)
    case cold(Rejection)
  }

  let promptTokens: Int
  let prefixTokens: Int
  let suffixTokens: Int
  let hiddenBytesPerToken: Int
  let retainedHiddenBytes: Int
  let leaseBytes: Int
  let minimumCachedFraction: Double

  /// The prompt range the target still prefills. Empty when the whole prompt was cached.
  var suffixRange: Range<Int> { prefixTokens..<promptTokens }

  var cachedFraction: Double {
    promptTokens > 0 ? Double(prefixTokens) / Double(promptTokens) : 0
  }

  /// The row's 95% clause. A plan below it may still be reused, but the turn cannot claim the gate.
  var meetsCachedFractionGate: Bool {
    promptTokens > 0 && cachedFraction + 1e-12 >= minimumCachedFraction
  }

  /// Starts the turn from `keptPrefix` when it matches the prompt.
  ///
  /// A prefix longer than the lease is shortened, keeping a contiguous prefix; the shortened plan
  /// reports the resulting (possibly failing) cached fraction. Nothing is silently dropped from the
  /// middle of the prompt.
  static func make(prompt: [Int], keptPrefix: [Int], hiddenSize: Int, elementBytes: Int,
    leaseBytes: Int = defaultLeaseBytes, minimumCachedFraction: Double = 0.95) -> Decision {
    guard !prompt.isEmpty else { return .cold(.emptyPrompt) }
    guard !keptPrefix.isEmpty else { return .cold(.emptyKeptPrefix) }
    guard hiddenSize > 0, elementBytes > 0 else { return .cold(.invalidHiddenShape) }
    let (bytesPerToken, overflow) = hiddenSize.multipliedReportingOverflow(by: elementBytes)
    guard !overflow else { return .cold(.invalidHiddenShape) }
    let limit = min(keptPrefix.count, prompt.count)
    guard Array(prompt.prefix(limit)) == Array(keptPrefix.prefix(limit)) else {
      return .cold(.keptPrefixNotAPrefix)
    }
    let maximumTokens = max(0, leaseBytes / bytesPerToken)
    guard maximumTokens > 0 else { return .cold(.hiddenRowsDoNotFitLease) }
    let prefix = min(min(keptPrefix.count, prompt.count), maximumTokens)
    let (retainedBytes, bytesOverflow) = bytesPerToken.multipliedReportingOverflow(by: prefix)
    guard !bytesOverflow else { return .cold(.hiddenRowsDoNotFitLease) }
    return .reuse(NativeMTPPromptReusePlan(promptTokens: prompt.count, prefixTokens: prefix,
      suffixTokens: prompt.count - prefix, hiddenBytesPerToken: bytesPerToken,
      retainedHiddenBytes: retainedBytes, leaseBytes: max(0, leaseBytes),
      minimumCachedFraction: minimumCachedFraction))
  }

  /// A plan the MTP iterator can execute: a positive kept prefix plus a non-empty suffix to prefill.
  /// When the whole prompt was cached (`suffixTokens == 0`), the MTP boundary has no suffix forward to
  /// emit verify/shared-KV state from unless trimmed back by at least one token.
  var isExecutable: Bool { prefixTokens > 0 && suffixTokens > 0 && promptTokens > prefixTokens }
}

/// The row's measured gate: cached prompt-token fraction and reply identity against a cold run.
struct NativeMTPPromptReuseEvidence: Sendable, Equatable {
  let promptTokens: Int
  let cachedTokens: Int
  let coldReply: [Int]
  let warmReply: [Int]

  init?(promptTokens: Int, cachedTokens: Int, coldReply: [Int], warmReply: [Int]) {
    guard promptTokens > 0, cachedTokens >= 0, cachedTokens <= promptTokens else { return nil }
    self.promptTokens = promptTokens
    self.cachedTokens = cachedTokens
    self.coldReply = coldReply
    self.warmReply = warmReply
  }

  var cachedFraction: Double { Double(cachedTokens) / Double(promptTokens) }
  var identicalReply: Bool { coldReply == warmReply }

  /// A non-empty, identical reply plus at least 95% cached prompt tokens.
  func passesGate(minimumCachedFraction: Double = 0.95) -> Bool {
    !warmReply.isEmpty && identicalReply && cachedFraction + 1e-12 >= minimumCachedFraction
  }
}
