// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Actual proposal counters from one target-verified original-text speculation request.
public struct LocalPredictionUsage: Sendable, Equatable {
  public let acceptedTokens: Int
  public let rejectedTokens: Int
}

/// Actual paired draft/target verification counters for one completed request.
public struct LocalDraftUsage: Sendable, Equatable {
  public let modelID: String
  public let acceptedTokens: Int
  public let rejectedTokens: Int
  /// Page counts of a qualified paged speculative request (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md).
  public var paged: LocalPagedPrefixUsage? = nil
  /// A DSpark request's acceptance statistics (specs/orvlet-engine-dspark-speculation-row1583.md).
  var dspark: NativeDSparkStatistics? = nil
  /// Row 2436: how many rounds verified each draft width (`0` is a plain round). A histogram, not
  /// per-token data, so it is safe to report in usage.
  public var draftWidths: [Int: Int] = [:]
}

/// Counts only: no prompt text, token IDs or page contents.
public struct LocalPagedPrefixUsage: Sendable, Equatable {
  public let pageSize: Int
  public let reusedPages: Int
  public let ownedPages: Int

  var json: [String: Any] { ["page_size": pageSize, "reused_pages": reusedPages, "owned_pages": ownedPages] }
}

/// Actual prompt-history lookup verification counters for one completed MLX request
/// (specs/orvlet-engine-prompt-lookup-v153.md, "Reporting"). Counts only: never prompt text or token IDs.
public struct LocalPromptLookupUsage: Sendable, Equatable {
  public let rounds: Int
  public let proposedTokens: Int
  public let acceptedTokens: Int
  public let rejectedTokens: Int
  public let targetCalls: Int
  public let verifiedPositions: Int

  init(_ telemetry: SpeculativeDecodingTelemetry) {
    rounds = telemetry.roundCount
    proposedTokens = telemetry.draftTokenCount
    acceptedTokens = telemetry.acceptedDraftTokenCount
    rejectedTokens = telemetry.rejectedDraftTokenCount
    targetCalls = telemetry.targetModelCallCount
    verifiedPositions = telemetry.targetVerifiedTokenCount
  }

  var json: [String: Any] {
    ["method": "prompt-lookup", "rounds": rounds, "proposed_tokens": proposedTokens,
     "accepted_tokens": acceptedTokens, "rejected_tokens": rejectedTokens,
     "target_calls": targetCalls, "verified_positions": verifiedPositions]
  }
}

extension LocalChatCompletion {
  func openAIUsage(includePromptCache: Bool = true) -> [String: Any] {
    var usage: [String: Any] = ["prompt_tokens": promptTokens, "completion_tokens": outputTokens,
      "total_tokens": promptTokens + outputTokens]
    if includePromptCache { usage["prompt_tokens_details"] = ["cached_tokens": cachedPromptTokens] }
    var completionDetails: [String: Any] = [:]
    if let predictionUsage {
      completionDetails["accepted_prediction_tokens"] = predictionUsage.acceptedTokens
      completionDetails["rejected_prediction_tokens"] = predictionUsage.rejectedTokens
    }
    // Row 3085: every thinking request reports its model-origin thinking-token count, budget or not.
    if let reasoningTokens {
      usage["model_thinking_tokens"] = reasoningTokens
      completionDetails["reasoning_tokens"] = reasoningTokens
    }
    if !completionDetails.isEmpty { usage["completion_tokens_details"] = completionDetails }
    if let draftUsage {
      var entry: [String: Any] = ["method": "draft-model", "draft_model_id": draftUsage.modelID,
        "proposed_tokens": draftUsage.acceptedTokens + draftUsage.rejectedTokens,
        "accepted_tokens": draftUsage.acceptedTokens, "rejected_tokens": draftUsage.rejectedTokens]
      if let paged = draftUsage.paged { entry["paged_kv"] = paged.json }
      if let dspark = draftUsage.dspark { entry["method"] = "dspark"; entry["dspark"] = dspark.json }
      if !draftUsage.draftWidths.isEmpty {
        entry["draft_widths"] = Dictionary(uniqueKeysWithValues:
          draftUsage.draftWidths.sorted { $0.key < $1.key }.map { (String($0.key), $0.value) })
      }
      usage["speculative_decoding"] = entry
    } else if let selfSpeculationUsage {
      usage["speculative_decoding"] = selfSpeculationUsage.json
    } else if let promptLookupUsage, predictionUsage == nil {
      // One proposal mechanism reports counters; original-text predictions keep completion_tokens_details.
      usage["speculative_decoding"] = promptLookupUsage.json
    }
    if let distributedUsage { usage["distributed"] = distributedUsage.json }
    if batchInvariant { usage["batch_invariant"] = true }
    if let thinkingClosedBy { usage["thinking_closed_by"] = thinkingClosedBy }
    if let toolGrammar { usage["tool_grammar"] = toolGrammar }
    if !undeclaredToolNames.isEmpty { usage["undeclared_tool_names"] = undeclaredToolNames }
    return usage
  }
}

extension LocalChatCompletion {
  /// Thinking tokens: the backend's count, zero when there is no reasoning, JSON null when reasoning was
  /// returned by a backend that does not count it (row 2536).
  var thinkingTokenCount: Any {
    if let reasoningTokens { return reasoningTokens }
    return (reasoning ?? "").isEmpty ? 0 : NSNull()
  }

  /// `orvlet_timings` for `/v1/responses` and `/v1/messages` (specs/orvlet-engine-runtime-parity.md, "Responses and
  /// Messages timings", row 2536): llama.cpp's `timings` fields plus prompt/decode counts, cache and draft counts,
  /// total latency and thinking tokens. Counts and durations only; always present, with zero durations when the
  /// backend did not time the request.
  func orvletTimings(meter: EngineRequestMeter?) -> [String: Any] {
    var object = meter?.llamaTimings(self) ?? [:]
    let promptN = max(0, promptTokens - cachedPromptTokens)
    object["prompt_n"] = object["prompt_n"] ?? promptN
    object["cache_n"] = object["cache_n"] ?? cachedPromptTokens
    object["predicted_n"] = object["predicted_n"] ?? outputTokens
    // Speculative counters from the MLX paths (draft model, prompt lookup); a backend that timed them itself wins when larger.
    let speculative: (proposed: Int, accepted: Int) = {
      if let draftUsage { return (draftUsage.acceptedTokens + draftUsage.rejectedTokens, draftUsage.acceptedTokens) }
      if let promptLookupUsage, predictionUsage == nil { return (promptLookupUsage.proposedTokens, promptLookupUsage.acceptedTokens) }
      return (0, 0)
    }()
    object["draft_n"] = max(object["draft_n"] as? Int ?? 0, speculative.proposed)
    object["draft_n_accepted"] = max(object["draft_n_accepted"] as? Int ?? 0, speculative.accepted)
    object["thinking_n"] = thinkingTokenCount
    if let snapshot = meter?.snapshot, let admitted = snapshot.admittedMilliseconds,
      let last = snapshot.lastTokenMilliseconds {
      object["latency_ms"] = max(0, last - admitted)
    } else {
      object["latency_ms"] = 0.0
    }
    return object
  }
}
