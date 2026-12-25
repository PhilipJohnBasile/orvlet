// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon

/// Qualified prefix-aware speculative paged decoding
/// (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md).
///
/// The qualification is computed once per load from the caches each model really builds. It is
/// immutable; the engine actor owns it next to the target and draft it describes.
struct NativePagedSpeculationQualification: Sendable, Equatable {
  static let cacheMode = "lab-paged-16-v1"

  struct Side: Sendable, Equatable {
    let identity: String
    let layers: Int
    let kvHeads: Int?
    let headDim: Int?
    /// Key plus value bytes one token adds across all layers at 16-bit, when the geometry is known.
    let bytesPerToken: UInt64
  }

  let pageSize: Int
  let precision: String
  let target: Side
  let draft: Side
  let vocabularySize: Int
  let fingerprint: String

  /// The request's own page and verifier working memory (spec, "Request reservation and release").
  var requestReservationBytes: UInt64 {
    let depth = UInt64(NativeDraftModel.tokenRange.upperBound)
    let vocabulary = UInt64(max(1, vocabularySize))
    let targetLogits = (depth + 1) * vocabulary * 4
    let draftLogits = depth * vocabulary * 4
    let pages = 2 * UInt64(pageSize) * (target.bytesPerToken + draft.bytesPerToken)
    return targetLogits + draftLogits + pages
  }

  /// Throws unless every layer cache is the exact upstream full-attention `KVCacheSimple`.
  static func qualifiedLayerCount(_ caches: [KVCache], role: String) throws -> Int {
    guard !caches.isEmpty else {
      throw CoreFailure(code: "unavailable_capability",
        message: "The \(role) model builds no key/value cache, so its cache topology is not qualified for paged speculative decoding.")
    }
    for (index, cache) in caches.enumerated() where type(of: cache) != KVCacheSimple.self {
      throw CoreFailure(code: "unavailable_capability",
        message: "The \(role) model's cache topology is not qualified for paged speculative decoding: layer \(index) uses \(String(describing: type(of: cache))), and only full-attention layers can be paged. Load it without pagedKVCache.")
    }
    return caches.count
  }

  static func side(identity: String, layers: Int, geometry: KVCacheGeometry?, fallbackBytesPerToken: UInt64) -> Side {
    Side(identity: identity, layers: layers, kvHeads: geometry?.kvHeads, headDim: geometry?.headDim,
      bytesPerToken: geometry?.kvBytesPerToken ?? fallbackBytesPerToken)
  }

  init(target: Side, draft: Side, vocabularySize: Int?, pageSize: Int = LabPagedKVCache.pageSize) {
    self.pageSize = pageSize
    precision = KVCachePrecision.float16.rawValue
    self.target = target
    self.draft = draft
    self.vocabularySize = vocabularySize ?? 0
    func describe(_ side: Side) -> String {
      "\(side.identity)\u{0}\(side.layers)\u{0}\(side.kvHeads ?? -1)\u{0}\(side.headDim ?? -1)"
    }
    let material = ["row1272-paged-speculation-v1", "page:\(pageSize)", "precision:\(precision)",
      "target:" + describe(target), "draft:" + describe(draft)].joined(separator: "\u{1}")
    fingerprint = SHA256.hash(data: Data(material.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  /// The suffix added to the speculative prompt-reuse key.
  var reuseKeySuffix: String { "/paged:" + fingerprint }
}

/// Builds caches once and installs the page adapter only when every layer qualifies.
enum NativePagedSpeculation {
  /// Why a load profile cannot use the paged cache, or nil when its settings are compatible. Without a
  /// draft model the loaded model alone is paged (row 1121); with one, target and draft are paged for
  /// qualified speculation (row 1272). The model formats and cache topology are checked at load.
  static func profileProblem(_ profile: NativeLoadProfile) -> String? {
    if profile.kvPrecision != .float16 { return "pagedKVCache needs a 16-bit key/value cache (kvBits 16)." }
    if profile.kvCacheMode != nil { return "pagedKVCache cannot be combined with TurboQuant." }
    if profile.mtpDepth != nil { return "pagedKVCache cannot be combined with native MTP." }
    if (profile.parallel ?? 1) > 1 { return "pagedKVCache needs one request at a time; set parallel to 1." }
    if profile.adapter != nil || profile.adapters?.isEmpty == false {
      return "pagedKVCache is not qualified with trained adapters."
    }
    if profile.selfSpeculation != nil { return "pagedKVCache applies to MLX draft models, not GGUF self-speculation." }
    if profile.contextShift == true { return "pagedKVCache applies to MLX models; context shift is a GGUF setting." }
    // Load-time weight quantization (row 1207) is not qualified with the paged cache, alone (row 1121)
    // or with a draft model (row 1272), so the two are refused together before the model changes.
    if profile.isq != nil {
      return "pagedKVCache cannot be combined with load-time weight quantization (weightBits 8 or 4)."
    }
    return nil
  }

  /// Returns the qualified layer count and installs `LabPagedKVModelAdapter` on the container.
  static func qualifyAndInstall(_ container: ModelContainer, role: String) async throws -> Int {
    let layers = try await container.perform { context in
      try NativePagedSpeculationQualification.qualifiedLayerCount(
        try context.model.newCache(parameters: nil), role: role)
    }
    await configurePagedKVModel(container: container)
    // The installed factory must now page every layer; anything else is a refusal, not a fallback.
    let paged = try await container.perform { context in
      try context.model.newCache(parameters: nil).allSatisfy { $0 is LabPagedKVCache }
    }
    guard paged else {
      throw CoreFailure(code: "unavailable_capability",
        message: "The \(role) model did not accept paged key/value caches, so paged speculative decoding is not available for it.")
    }
    return layers
  }

  /// Page totals over a set of layer caches (target or draft).
  static func pages(_ caches: [KVCache]) -> Int {
    caches.reduce(0) { $0 + (($1 as? LabPagedKVCache)?.pageCount ?? 0) }
  }

  static func fullPages(_ caches: [KVCache]) -> Int {
    caches.reduce(0) { $0 + (($1 as? LabPagedKVCache)?.fullPageCount ?? 0) }
  }
}

/// Count-only receipt of the most recent paged speculative request.
struct NativePagedSpeculationReceipt: Codable, Sendable, Equatable {
  enum Outcome: String, Codable, Sendable { case completed, cancelled, failed, refused }
  var outcome: Outcome
  var reusedPromptTokens = 0
  var reusedTargetPages = 0
  var reusedDraftPages = 0
  var ownedPages = 0
  var reservationBytes: UInt64 = 0
  var reservationReleased = false
  var acceptedDraftTokens = 0
  var rejectedDraftTokens = 0
}

/// Status of a paged speculative load (`status.model.pagedSpeculation`).
struct NativePagedSpeculationStatus: Codable, Sendable, Equatable {
  let pageSize: Int
  let precision: String
  let fingerprint: String
  let targetLayers: Int
  let draftLayers: Int
  let requestReservationBytes: UInt64
  var lastRequest: NativePagedSpeculationReceipt?
}

/// One paged speculative request's own page and verifier reservation. Created before the request
/// takes any retained entry; released exactly once by the request that owns it.
final class NativePagedSpeculationReservation: @unchecked Sendable {
  private let lock = NSLock()
  private var lease: NativeMemoryLease?
  let bytes: UInt64

  private init(lease: NativeMemoryLease, bytes: UInt64) {
    self.lease = lease
    self.bytes = bytes
  }

  static func reserve(_ qualification: NativePagedSpeculationQualification,
    governor: EngineGovernor) throws -> NativePagedSpeculationReservation {
    let bytes = qualification.requestReservationBytes
    do {
      let lease = try governor.reserveModelMemory(NativeMemoryEstimate(scratchBytes: bytes), job: UUID().uuidString,
        advice: "The paged speculative verifier's page reservation does not fit; unload a model, close other apps, or load without pagedKVCache.")
      return NativePagedSpeculationReservation(lease: lease, bytes: bytes)
    } catch let failure as CoreFailure where failure.code == "resource_pressure" {
      throw CoreFailure(code: "resource_pressure",
        message: "The paged speculative verifier's page reservation (\(bytes) bytes) does not fit the memory budget, so this request was refused before any kept prompt cache was touched. " + failure.message)
    }
  }

  var released: Bool { lock.withLock { lease == nil } }

  /// Releases only this request's lease. Idempotent.
  func release() {
    let owned: NativeMemoryLease? = lock.withLock {
      defer { lease = nil }
      return lease
    }
    withExtendedLifetime(owned) {}
  }

  deinit { release() }
}

/// The page counts one paged speculative request observes. Written only by that request's
/// generation task and read by the engine after the task finished.
final class NativePagedRequestLedger: @unchecked Sendable {
  private let lock = NSLock()
  private let reservation: NativePagedSpeculationReservation
  private var reusedPromptTokens = 0
  private var reusedTargetPages = 0
  private var reusedDraftPages = 0
  private var ownedPages = 0
  private var accepted = 0
  private var rejected = 0
  private var finalRecorded = false

  init(reservation: NativePagedSpeculationReservation) { self.reservation = reservation }

  /// Full pages of the taken prefix are the retained entry's own page objects, not copies.
  func recordReuse(tokens: Int, target: [KVCache], draft: [KVCache]) {
    lock.withLock {
      reusedPromptTokens = tokens
      reusedTargetPages = NativePagedSpeculation.fullPages(target)
      reusedDraftPages = NativePagedSpeculation.fullPages(draft)
    }
  }

  /// Pages the request's caches hold beyond the reused full pages: the request owns these. The first
  /// call wins, so a later prompt-cache staging trim does not rewrite what generation held.
  func recordFinal(target: [KVCache], draft: [KVCache]) {
    lock.withLock {
      guard !finalRecorded else { return }
      finalRecorded = true
      let total = NativePagedSpeculation.pages(target) + NativePagedSpeculation.pages(draft)
      ownedPages = max(0, total - reusedTargetPages - reusedDraftPages)
    }
  }

  func recordVerification(accepted: Int, rejected: Int) {
    lock.withLock { self.accepted = accepted; self.rejected = rejected }
  }

  var usage: LocalPagedPrefixUsage {
    lock.withLock {
      LocalPagedPrefixUsage(pageSize: LabPagedKVCache.pageSize, reusedPages: reusedTargetPages + reusedDraftPages,
        ownedPages: ownedPages)
    }
  }

  func receipt(outcome: NativePagedSpeculationReceipt.Outcome) -> NativePagedSpeculationReceipt {
    lock.withLock {
      NativePagedSpeculationReceipt(outcome: outcome, reusedPromptTokens: reusedPromptTokens,
        reusedTargetPages: reusedTargetPages, reusedDraftPages: reusedDraftPages, ownedPages: ownedPages,
        reservationBytes: reservation.bytes, reservationReleased: reservation.released,
        acceptedDraftTokens: accepted, rejectedDraftTokens: rejected)
    }
  }
}
