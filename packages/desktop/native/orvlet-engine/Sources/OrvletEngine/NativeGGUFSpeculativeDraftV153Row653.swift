// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Load-time bounds and request accounting shared by the GGUF speculative adapter.
/// The llama.cpp vocabulary check and KV rollback remain inside CLabGGUF.
enum NativeGGUFSpeculativeDraftV153Row653 {
  static let defaultTokens = 3
  static let tokenRange = 1...8

  struct Configuration: Sendable, Equatable {
    let tokens: Int
  }

  /// Validates the local target/draft pair before the engine changes its resident model.
  static func configuration(
    targetIsGGUF: Bool,
    draftIsGGUF: Bool,
    targetIdentity: String,
    draftIdentity: String,
    targetContextTokens: Int,
    draftContextTokens: Int,
    requestedTokens: Int?,
    parallel: Int,
    contextShift: Bool
  ) throws -> Configuration {
    guard targetIsGGUF, draftIsGGUF else {
      throw CoreFailure(code: "unavailable_capability", message: "GGUF speculative decoding requires a GGUF target and a local GGUF draft model.")
    }
    guard targetIdentity != draftIdentity else {
      throw CoreFailure(code: "invalid_input", message: "The draft model must be different from the GGUF target model.")
    }
    guard targetContextTokens > 0, draftContextTokens >= targetContextTokens else {
      throw CoreFailure(code: "unavailable_capability", message: "The GGUF draft model must support at least the target model's loaded context length.")
    }
    guard parallel == 1 else {
      throw CoreFailure(code: "unavailable_capability", message: "GGUF speculative decoding requires parallel: 1.")
    }
    guard !contextShift else {
      throw CoreFailure(code: "unavailable_capability", message: "GGUF speculative decoding cannot be combined with context shift yet.")
    }
    let tokens = requestedTokens ?? defaultTokens
    guard tokenRange.contains(tokens) else {
      throw CoreFailure(code: "invalid_input", message: "draftTokens must be from \(tokenRange.lowerBound) to \(tokenRange.upperBound).")
    }
    return Configuration(tokens: tokens)
  }

  /// Compute buffers of one request's draft context, beyond its cells (the GGUF MTP head's rule).
  static let draftContextBufferBytes: UInt64 = 256 << 20

  /// What one GGUF turn adds for the draft model's request-scoped context: its key/value cells for the
  /// target's loaded context plus its compute buffers. Overflow refuses the turn.
  static func turnBytes(draftKVBytesPerToken: UInt64, contextTokens: Int) throws -> UInt64 {
    guard draftKVBytesPerToken > 0, contextTokens > 0 else {
      throw CoreFailure(code: "invalid_input", message: "The GGUF draft model's cache geometry is invalid.")
    }
    let (cells, overflow) = draftKVBytesPerToken.multipliedReportingOverflow(by: UInt64(contextTokens))
    let (total, overflowBuffers) = cells.addingReportingOverflow(draftContextBufferBytes)
    guard !overflow, !overflowBuffers else {
      throw CoreFailure(code: "resource_pressure", message: "Model memory geometry overflows.")
    }
    return total
  }

  /// Caps proposals after the current target token was emitted. Reserve one slot for the target's
  /// correction/bonus token and ensure the verifier batch itself fits the remaining context.
  static func proposalLimit(
    configuredTokens: Int,
    remainingOutputAfterCurrentToken: Int,
    remainingContextTokens: Int
  ) -> Int {
    guard tokenRange.contains(configuredTokens), remainingOutputAfterCurrentToken > 1,
      remainingContextTokens > 1 else { return 0 }
    return min(configuredTokens, remainingOutputAfterCurrentToken - 1, remainingContextTokens - 1)
  }

  /// Aggregate counters intentionally retain no request- or token-level details.
  struct Acceptance: Sendable, Equatable {
    private(set) var accepted: UInt64 = 0
    private(set) var proposed: UInt64 = 0

    var ratio: Double? {
      guard proposed > 0 else { return nil }
      return Double(accepted) / Double(proposed)
    }

    mutating func record(proposed proposalCount: Int, accepted acceptedCount: Int) throws {
      guard proposalCount > 0, acceptedCount >= 0, acceptedCount <= proposalCount else {
        throw CoreFailure(code: "provider_failure", message: "The GGUF speculative sampler returned invalid acceptance counts.")
      }
      let nextProposed = proposed.addingReportingOverflow(UInt64(proposalCount))
      let nextAccepted = accepted.addingReportingOverflow(UInt64(acceptedCount))
      guard !nextProposed.overflow, !nextAccepted.overflow else {
        throw CoreFailure(code: "provider_failure", message: "GGUF speculative acceptance counters overflowed.")
      }
      proposed = nextProposed.partialValue
      accepted = nextAccepted.partialValue
    }
  }
}
