// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation
import MLXLMCommon

/// Draft-model-free self-speculation, target-native MTP and a GGUF draft model for GGUF targets
/// (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md;
/// specs/orvlet-engine-mtp-speculation.md, "GGUF target-native MTP";
/// specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md). The C bridge owns the proposer
/// and the verification loop; this file names the modes, builds the bounded request object and keeps
/// the loaded model's counters.
enum NativeGGUFSelfSpeculation {
  /// The n-gram strategies a GGUF load can name (`selfSpeculation`). Lookup-cache mode needs
  /// user-chosen persistent files and is not offered.
  enum Strategy: String, Codable, Sendable, CaseIterable {
    case ngramSimple = "ngram-simple"
    case ngramMapK = "ngram-map-k"
    case ngramMod = "ngram-mod"
  }

  /// The per-request choice an agent's saved speculation setting sends (row 2585).
  enum Request: String, Codable, Sendable {
    case auto
    case off
    /// `self` on the wire: n-gram self-speculation, spelled around the Swift keyword.
    case selfSpeculation = "self"
  }

  /// GGUF MTP depths whose verification batch (depth + 1 rows) stays below 4 rows. In the pinned
  /// llama.cpp Metal backend, K-quant matrix products switch to the small-batch `mul_mv_ext` kernel at
  /// 4 rows, so the target's verified logits at depth 3 can differ from ordinary decoding by
  /// reduction-order rounding (specs/orvlet-engine-mtp-speculation.md, "Exact depths"). The depth
  /// tuner sweeps only these unless the caller explicitly includes deeper ones. An explicit
  /// `mtpDepth` of 3 remains an opt-in load setting.
  static let exactMTPDepths = [1, 2]

  /// The depths a GGUF MTP tuning sweep measures.
  static func tunedMTPDepths(includeInexact: Bool) -> [Int] {
    includeInexact ? Array(NativeMTPModel.depthRange) : exactMTPDepths
  }

  /// What a loaded GGUF proposes with.
  enum Mode: Sendable, Equatable {
    case ngram(Strategy)
    case mtp(depth: Int)
    /// A separate GGUF draft model attached to the target: its catalog id and `draftTokens`.
    case draftModel(id: String, tokens: Int)

    /// The most candidates one verification round proposes (the bridge's `max_tokens`).
    var candidateLimit: Int {
      switch self {
      case .ngram(.ngramMod): return 16
      case .ngram: return 8
      case .mtp(let depth): return depth
      case .draftModel(_, let tokens): return tokens
      }
    }

    /// The bridge's `sampling.self_speculative` object (lab_gguf.h). The n-gram parameters are the
    /// Engine's fixed defaults: a 4-token lookup proposing up to 8 tokens, or llama.cpp's 24-token
    /// hashed lookup proposing up to 16.
    var sampling: [String: Any] {
      switch self {
      case .ngram(let strategy) where strategy == .ngramMod:
        return ["type": strategy.rawValue, "max_tokens": candidateLimit, "n_match": 24, "min_draft_tokens": 0]
      case .ngram(let strategy):
        return ["type": strategy.rawValue, "max_tokens": candidateLimit, "size_n": 4, "size_m": candidateLimit, "min_hits": 1]
      case .mtp(let depth):
        return ["type": "draft-mtp", "max_tokens": depth]
      case .draftModel(_, let tokens):
        return ["type": "draft-model", "max_tokens": tokens]
      }
    }

    var method: String {
      switch self {
      case .ngram(let strategy): return strategy.rawValue
      case .mtp: return "draft-mtp"
      case .draftModel: return "draft-model"
      }
    }
  }

  /// The bridge's per-request usage fields, checked.
  struct Usage: Sendable, Equatable {
    /// Why a requested mode decoded one token at a time: the request's shape, or a draft model that
    /// tokenizes the prompt differently from the target (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md).
    enum Fallback: String, Sendable, Equatable {
      case requestShape = "request_shape"
      case tokenizer
    }

    /// The strategy that ran, nil when none did.
    let method: String?
    /// True when a mode was requested but this request decoded one token at a time.
    let fellBack: Bool
    /// Why it did, when it did.
    let fallback: Fallback?
    let rounds: Int
    let proposed: Int
    let accepted: Int
    let targetCalls: Int
    let verifiedPositions: Int
    let headCalls: Int
    let emitted: Int

    init?(_ usage: lab_gguf_usage) {
      let methods = [1: "ngram-simple", 2: "ngram-map-k", 3: "ngram-mod", 4: "draft-mtp", 5: "draft-model"]
      guard usage.spec_fallback != 0 else { return nil }
      method = methods[Int(usage.spec_type)]
      fallback = usage.spec_fallback == 2 ? .requestShape : usage.spec_fallback == 3 ? .tokenizer : nil
      fellBack = fallback != nil
      rounds = max(0, Int(usage.spec_rounds))
      proposed = max(0, Int(usage.spec_proposed))
      accepted = min(max(0, Int(usage.spec_accepted)), proposed)
      targetCalls = max(0, Int(usage.spec_target_calls))
      verifiedPositions = max(0, Int(usage.spec_verified_positions))
      headCalls = max(0, Int(usage.spec_head_calls))
      emitted = max(0, Int(usage.output_tokens))
    }

    init(method: String?, fellBack: Bool, rounds: Int, proposed: Int, accepted: Int, targetCalls: Int,
      verifiedPositions: Int, headCalls: Int, emitted: Int, fallback: Fallback? = nil) {
      self.method = method; self.fellBack = fellBack; self.rounds = rounds; self.proposed = proposed
      self.fallback = fellBack ? (fallback ?? .requestShape) : nil
      self.accepted = accepted; self.targetCalls = targetCalls; self.verifiedPositions = verifiedPositions
      self.headCalls = headCalls; self.emitted = emitted
    }

    /// The Engine's speculative summary type, shared with MLX draft and MTP verification.
    var verification: NativeSpeculativeVerification? {
      guard method != nil else { return nil }
      return NativeSpeculativeVerification(SpeculativeDecodingTelemetry(roundCount: rounds, draftTokenCount: proposed,
        acceptedDraftTokenCount: accepted, targetModelCallCount: targetCalls, draftModelCallCount: headCalls,
        targetVerifiedTokenCount: verifiedPositions, emittedTokenCount: emitted))
    }

    var response: LocalSelfSpeculationUsage {
      var value = LocalSelfSpeculationUsage(method: method ?? "none", fellBack: fellBack, rounds: rounds, proposedTokens: proposed,
        acceptedTokens: accepted, targetCalls: targetCalls, verifiedPositions: verifiedPositions, headCalls: headCalls)
      value.fallbackReason = fallback?.rawValue
      return value
    }
  }

  /// Extra memory one speculative turn holds beyond the ordinary GGUF turn: recurrent-state rollback
  /// snapshots (one per candidate on a recurrent or hybrid target) and, for MTP, the head's own cells for
  /// the loaded context plus its compute buffers. A draft model's context is priced by its owner
  /// (`NativeGGUFSpeculativeDraftV153Row653.turnBytes`), from the draft's own geometry.
  static func turnBytes(_ mode: Mode, metadata: GGUFModelMetadata, contextTokens: Int) throws -> UInt64 {
    var total: UInt64 = 0
    if metadata.recurrentLayers > 0 {
      let rollback = UInt64(min(mode.candidateLimit, 8))
      total = try LocalMLXModel.checkedProduct([metadata.recurrentStateBytes, rollback])
    }
    if case .mtp = mode {
      guard metadata.draftLayers > 0, metadata.attentionLayers > 0 else { return total }
      let perLayer = metadata.kvBytesPerToken / UInt64(metadata.attentionLayers)
      let cells = try LocalMLXModel.checkedProduct([perLayer, UInt64(metadata.draftLayers), UInt64(max(1, contextTokens))])
      let (sum, overflow) = total.addingReportingOverflow(cells)
      let (withBuffers, overflowBuffers) = sum.addingReportingOverflow(256 << 20)
      guard !overflow, !overflowBuffers else { throw CoreFailure(code: "resource_pressure", message: "Model memory geometry overflows.") }
      total = withBuffers
    }
    return total
  }
}

/// Cumulative proposed/accepted counts and the latest request's summary for one loaded GGUF.
final class NativeGGUFSpeculationTelemetry: @unchecked Sendable {
  private let lock = NSLock()
  private var proposed = 0
  private var accepted = 0
  private var latest: NativeSpeculativeVerification?

  var acceptance: Double? { lock.withLock { proposed > 0 ? Double(accepted) / Double(proposed) : nil } }
  var latestVerification: NativeSpeculativeVerification? { lock.withLock { latest } }

  func record(_ usage: NativeGGUFSelfSpeculation.Usage) {
    guard usage.method != nil else { return }
    lock.withLock {
      proposed += usage.proposed
      accepted += usage.accepted
      latest = usage.verification
    }
  }
}

/// Actual self-speculation counters for one completed GGUF request (`usage.speculative_decoding`).
public struct LocalSelfSpeculationUsage: Sendable, Equatable {
  public let method: String
  public let fellBack: Bool
  public let rounds: Int
  public let proposedTokens: Int
  public let acceptedTokens: Int
  public let targetCalls: Int
  public let verifiedPositions: Int
  public let headCalls: Int
  /// Why a requested mode did not run (`request_shape` or `tokenizer`); nil when it ran.
  public var fallbackReason: String? = nil

  var json: [String: Any] {
    var value: [String: Any] = ["method": method, "rounds": rounds, "proposed_tokens": proposedTokens,
      "accepted_tokens": acceptedTokens, "rejected_tokens": max(0, proposedTokens - acceptedTokens),
      "target_calls": targetCalls, "verified_positions": verifiedPositions]
    if method == "draft-mtp" { value["mtp_head_calls"] = headCalls }
    if method == "draft-model" { value["draft_model_calls"] = headCalls }
    if fellBack { value["fallback"] = fallbackReason ?? "request_shape" }
    return value
  }
}

/// A tuned MTP depth's binding to the Mac and the model files it was measured on
/// (specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md, "Per-device, per-model binding").
struct NativeMTPTuningBinding: Codable, Sendable, Equatable {
  let device: String
  let modelIdentity: String
  /// The measured winner; nil when ordinary decoding was fastest.
  let depth: Int?
  let measuredAt: String

  /// This Mac's fingerprint: chip and physical memory. The OS version does not invalidate a choice.
  static var currentDevice: String { device(chip: EngineBenchmark.chip(), memoryBytes: ProcessInfo.processInfo.physicalMemory) }

  static func device(chip: String, memoryBytes: UInt64) -> String { chip + " / " + String(memoryBytes) }

  var problem: String? {
    guard (1...512).contains(device.utf8.count), !device.contains("\0") else { return "the tuned device is invalid." }
    guard modelIdentity.utf8.count == 64, modelIdentity.allSatisfy({ $0.isHexDigit && !$0.isUppercase }) else {
      return "the tuned model identity is invalid."
    }
    if let depth, !NativeMTPModel.depthRange.contains(depth) { return "the tuned MTP depth must be from 1 to 3." }
    guard (1...64).contains(measuredAt.utf8.count) else { return "the tuning time is invalid." }
    return nil
  }

  /// Why this binding no longer applies to the given Mac and model, or nil when it does.
  func staleness(device current: String, modelIdentity identity: String) -> String? {
    if device != current { return "device" }
    if modelIdentity != identity { return "model" }
    return nil
  }
}
