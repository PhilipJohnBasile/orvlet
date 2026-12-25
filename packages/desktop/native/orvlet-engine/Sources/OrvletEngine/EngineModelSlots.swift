// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Residency role of a chat slot owned by `EngineModelHost` (specs/orvlet-engine.md, "FIM sidecar slot").
enum EngineSlotRole: String, Codable, Sendable, Equatable {
  case primary
  case fimSidecar
}

/// One chat model and its private native engine. The containing `EngineModelHost` actor owns every
/// mutable instance of this value; the referenced engine actor owns its model and memory leases.
struct EngineModelSlot: Sendable {
  let entry: EngineCatalogEntry
  let engine: NativeMLXEngine
  var identity: String
  let at: Date
  let seconds: Double
  var profile: NativeLoadProfile
  /// The caller's load profile before saved tuning and self-tuning were layered on (row 2763).
  var callerProfile: NativeLoadProfile
  let catalogRevision: UInt64
  let artifactPath: String
  let draftPath: String?
  /// Concrete artifact fingerprint of the effective draft companion bound to this slot (nil when no
  /// draft is attached). Changes on in-place file replacement even when `draftPath` and
  /// `catalogRevision` are unchanged, forcing a reload instead of serving stale resident weights.
  var draftFingerprint: String? = nil
  var alias: String?
  var lastUsed: ContinuousClock.Instant
  var idleSince: Date
  var idleDeadline: Date?
  var expiryGeneration: UInt64
  var activeRequests: Int
  /// Residency this slot carries itself: from a control `load` or a loading request's `ttl`
  /// (specs/orvlet-engine-runtime-parity.md, "Residency set at load or by a request").
  var residency = EngineSlotResidency()
  /// The GGUF device topology sidecar's bytes this slot was loaded with; nil without one
  /// (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md). A different file reloads the slot.
  var topologySignature: Data? = nil
  /// Whether this slot holds the primary coding agent or the dedicated pinned FIM sidecar (row 3360).
  var role: EngineSlotRole = .primary
}

/// One resident chat slot as the control method `loadedModels` reports it.
struct EngineResidentSlot: Codable, Sendable, Equatable {
  let id: String
  let name: String
  let format: String
  var alias: String?
  let sizeBytes: UInt64
  var contextTokens: Int?
  /// The slot a model-less request uses (`status.model`).
  let selected: Bool
  /// Pinned by a preset or by the slot itself.
  let keepLoaded: Bool
  /// Effective idle seconds (0 while pinned or without a limit).
  let idleUnloadSeconds: Int
  /// Seconds since 1970; nil while pinned, busy or without an idle limit.
  var expiresAt: Double?
  let busy: Bool
  /// Slot role (`primary` or `fimSidecar`, row 3360).
  var slotRole: EngineSlotRole? = nil
}

/// A slot's own pin and idle time. Both nil means the presets and the engine default decide.
struct EngineSlotResidency: Sendable, Equatable {
  var keepLoaded: Bool? = nil
  /// 0–86,400; 0 means no idle limit.
  var idleUnloadSeconds: Int? = nil

  static let secondsRange = 0...86_400

  /// The slot's values with `update`'s non-nil fields applied.
  func merging(_ update: EngineSlotResidency) -> EngineSlotResidency {
    EngineSlotResidency(keepLoaded: update.keepLoaded ?? keepLoaded,
      idleUnloadSeconds: update.idleUnloadSeconds ?? idleUnloadSeconds)
  }
}

/// Pure residency decisions for the chat-model slots owned by `EngineModelHost`.
///
/// This type has no registry or timers of its own: the host actor is the single mutable-state
/// owner. Callers pass snapshots so LRU and expiry decisions can be tested without loading a model.
enum EngineModelSlots {
  struct Candidate: Sendable {
    let modelID: String
    let lastUsed: ContinuousClock.Instant
    let pinned: Bool
    let activeRequests: Int
    let queuedRequests: Int

    var canEvict: Bool { !pinned && activeRequests == 0 && queuedRequests == 0 }
  }

  struct Expiry: Sendable {
    let generation: UInt64
    let deadline: Date?
    let pinned: Bool
    let activeRequests: Int
    let queuedRequests: Int
    let hasTurnWaiters: Bool
  }

  /// The oldest eligible model is evicted first. Model ID is a stable tie-breaker for equal clocks.
  static func leastRecentlyUsed(_ candidates: [Candidate]) -> String? {
    candidates.filter(\.canEvict).min { lhs, rhs in
      if lhs.lastUsed != rhs.lastUsed { return lhs.lastUsed < rhs.lastUsed }
      return lhs.modelID < rhs.modelID
    }?.modelID
  }

  /// One resident model priced for the router's free-memory margin (row 2544).
  struct MarginCandidate: Sendable {
    let modelID: String
    let lastUsed: ContinuousClock.Instant
    let pinned: Bool
    let activeRequests: Int
    let queuedRequests: Int
    /// The weight bytes unloading this model is expected to give back.
    let residentBytes: UInt64

    var canEvict: Bool { !pinned && activeRequests == 0 && queuedRequests == 0 }
  }

  /// The models to unload before a load of `incomingBytes` starts, oldest use first, so that at least
  /// `marginBytes` of the admission budget stays free afterwards.
  ///
  /// This is the router's setting, not a new admission owner: the governor still decides whether the
  /// load fits. The plan stops when the projected free bytes cover the load plus the margin, when no
  /// eligible model is left, or after every eligible model (the load may still be refused then with
  /// the governor's own message). Busy and pinned models are never chosen.
  static func evictionsToKeepMargin(
    availableBytes: UInt64, incomingBytes: UInt64, marginBytes: UInt64,
    candidates: [MarginCandidate]
  ) -> [String] {
    guard marginBytes > 0 else { return [] }
    let (needed, overflow) = incomingBytes.addingReportingOverflow(marginBytes)
    guard !overflow else { return [] }
    guard availableBytes < needed else { return [] }
    let ordered = candidates.filter(\.canEvict).sorted { lhs, rhs in
      if lhs.lastUsed != rhs.lastUsed { return lhs.lastUsed < rhs.lastUsed }
      return lhs.modelID < rhs.modelID
    }
    var freed: UInt64 = 0
    var victims: [String] = []
    for candidate in ordered {
      victims.append(candidate.modelID)
      let (sum, freedOverflow) = freed.addingReportingOverflow(candidate.residentBytes)
      freed = freedOverflow ? UInt64.max : sum
      let (projected, projectedOverflow) = availableBytes.addingReportingOverflow(freed)
      if projectedOverflow || projected >= needed { return victims }
    }
    return victims
  }

  /// A zero timeout and a pinned model both mean that no idle deadline is scheduled.
  static func idleDeadline(since idleSince: Date, seconds: Int, pinned: Bool) -> Date? {
    guard !pinned, seconds > 0 else { return nil }
    return idleSince.addingTimeInterval(TimeInterval(seconds))
  }

  /// Validates a timer against the current slot snapshot before the host unloads anything.
  ///
  /// The generation invalidates tasks from an earlier idle period. The activity checks also guard
  /// against a request being admitted after a timer woke but before it acquired the host gate.
  static func shouldExpire(
    expectedGeneration: UInt64, current: Expiry, now: Date
  ) -> Bool {
    guard current.generation == expectedGeneration,
      let deadline = current.deadline,
      !current.pinned,
      current.activeRequests == 0,
      current.queuedRequests == 0,
      !current.hasTurnWaiters
    else { return false }
    return now >= deadline
  }

  static func nextGeneration(after current: UInt64) -> UInt64 { current &+ 1 }

  /// Pinned by its preset or by the slot itself.
  static func isPinned(presetKeepLoaded: Bool, slot: EngineSlotResidency?) -> Bool {
    presetKeepLoaded || slot?.keepLoaded == true
  }

  /// A slot's idle seconds: 0 while pinned, else the slot's own value, else the preset's, else the
  /// engine default.
  static func idleSeconds(presetKeepLoaded: Bool, presetSeconds: Int?, slot: EngineSlotResidency?,
    engineDefault: Int) -> Int {
    if isPinned(presetKeepLoaded: presetKeepLoaded, slot: slot) { return 0 }
    return slot?.idleUnloadSeconds ?? presetSeconds ?? engineDefault
  }
}
