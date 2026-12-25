// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Foundation

/// Connection receipts contain metadata only: no prompts, responses, keys or URL queries.
struct LocalAPIRequestRecord: Identifiable, Sendable, Codable, Equatable {
  enum Outcome: String, Codable, Sendable { case completed, rejected, failed, cancelled }
  let id: UUID
  let timestamp: Date
  let method: String
  let route: String
  let model: String?
  let status: Int?
  let outcome: Outcome
  let promptTokens: Int?
  let outputTokens: Int?
  let firstTextMilliseconds: Double?
  let durationMilliseconds: Double
  var audioSeconds: Double? = nil
  // Engine monitor (specs/orvlet-engine.md): metadata only.
  var cachedPromptTokens: Int? = nil
  /// GGUF context shift (specs/orvlet-engine-context-shift.md): shifts, tokens they discarded, and
  /// prompt tokens truncated; nil when none happened.
  var contextShifts: Int? = nil
  var discardedTokens: Int? = nil
  var truncatedPromptTokens: Int? = nil
  /// The failure's code (`CoreFailure.code`), never its message.
  var errorCode: String? = nil
  /// Local-only diagnostic error type for failed (5xx) and chat-template errors written to `engine.log`.
  var errorType: String? = nil
  /// Local-only redacted diagnostic error message for failed (5xx) and chat-template errors written to `engine.log`.
  var errorMessage: String? = nil
  var timings: EngineRequestMeter.Timings? = nil
  /// Process counters and measured model stages for the request flow (row 1591).
  var flow: EngineRequestMeter.FlowInputs? = nil
  /// Whether this request was served under batch-invariant MLX mode (row 1691).
  var batchInvariant: Bool? = nil
}
