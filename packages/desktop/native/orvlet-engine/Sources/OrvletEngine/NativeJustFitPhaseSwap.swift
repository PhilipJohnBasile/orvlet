// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// AX-8: JustFit (arXiv:2609.17475) PhaseSwap vision-tower offloading and bounded-workspace KVExec
// lifecycle orchestration (specs/justfit-phaseswap-kvexec.md).
//
// `NativeJustFitPhaseSwapController` walks the multimodal turn phases and releases the vision
// encoder's resident bytes as soon as image embeddings are projected, reloading them on demand when a
// later turn supplies new images. `NativeJustFitKVExecPlanner` turns a tight unified-memory ceiling
// into an exact prefill chunk size and a bounded scratch workspace, so long contexts execute without
// OOM or a worst-case peak allocation.

import Foundation

// MARK: - PhaseSwap state machine

/// One multimodal turn's phases, in order: idle, vision prefill, text prefill, text decode, idle.
enum NativeJustFitPhase: Equatable, Sendable {
  case idle
  case visionPrefill
  case textPrefill
  case textDecode
}

/// Owns the vision-tower residency across a multimodal turn. The vision encoder stays resident only
/// while image embeddings are being projected; `completeVisionProjection` drops it to zero so the
/// whole text-decode stretch runs without it, and a later turn with new images reloads it.
final class NativeJustFitPhaseSwapController: @unchecked Sendable {
  struct Telemetry: Equatable, Sendable {
    var transitions = 0
    var visionReleases = 0
    var visionReloads = 0
    var lastPhase: NativeJustFitPhase = .idle
  }

  enum PhaseSwapError: Error, LocalizedError, Equatable {
    case phaseOutOfOrder(from: NativeJustFitPhase, to: NativeJustFitPhase)
    case visionTowerRefused(reason: String)

    var errorDescription: String? {
      switch self {
      case .phaseOutOfOrder(let from, let to):
        return "PhaseSwap cannot move from \(from) to \(to)."
      case .visionTowerRefused(let reason):
        return "PhaseSwap could not make the vision tower resident: \(reason)"
      }
    }
  }

  let visionTowerBytes: UInt64
  let governor: EngineGovernor
  private let lock = NSLock()
  private var phaseValue: NativeJustFitPhase = .idle
  private var residentBytes: UInt64 = 0
  private var visionLease: NativeMemoryLease?
  private var telemetryValue = Telemetry()

  init(visionTowerBytes: UInt64, governor: EngineGovernor) {
    self.visionTowerBytes = visionTowerBytes
    self.governor = governor
  }

  var phase: NativeJustFitPhase { lock.withLock { phaseValue } }
  var visionTowerResidentBytes: UInt64 { lock.withLock { residentBytes } }
  var telemetry: Telemetry { lock.withLock { telemetryValue } }

  /// Enters vision prefill. With `hasImages` true the vision tower is made resident (reloaded if a
  /// previous turn released it); otherwise the phase is entered with the tower still released.
  func beginVisionPrefill(hasImages: Bool) throws {
    try lock.withLock {
      guard phaseValue == .idle else {
        throw PhaseSwapError.phaseOutOfOrder(from: phaseValue, to: .visionPrefill)
      }
      if hasImages && residentBytes == 0 {
        do {
          visionLease = try governor.reserveVisionTower(
            bytes: visionTowerBytes, job: "PhaseSwap vision prefill")
          residentBytes = visionTowerBytes
          telemetryValue.visionReloads += 1
        } catch {
          throw PhaseSwapError.visionTowerRefused(reason: String(describing: error))
        }
      }
      phaseValue = .visionPrefill
      telemetryValue.lastPhase = .visionPrefill
      telemetryValue.transitions += 1
    }
  }

  /// Image embeddings are projected: release the vision tower so the text decode runs without it.
  func completeVisionProjection() throws {
    try lock.withLock {
      guard phaseValue == .visionPrefill else {
        throw PhaseSwapError.phaseOutOfOrder(from: phaseValue, to: .textPrefill)
      }
      if residentBytes > 0 {
        visionLease = nil
        residentBytes = 0
        telemetryValue.visionReleases += 1
      }
      phaseValue = .textPrefill
      telemetryValue.lastPhase = .textPrefill
      telemetryValue.transitions += 1
    }
  }

  /// Text prefill is done; decode begins. The vision tower stays released through decode.
  func beginTextDecode() throws {
    try lock.withLock {
      guard phaseValue == .textPrefill || phaseValue == .textDecode else {
        throw PhaseSwapError.phaseOutOfOrder(from: phaseValue, to: .textDecode)
      }
      phaseValue = .textDecode
      telemetryValue.lastPhase = .textDecode
      telemetryValue.transitions += 1
    }
  }

  /// Ends the turn and returns to idle, releasing any still-resident vision tower.
  func endTurn() {
    lock.withLock {
      visionLease = nil
      residentBytes = 0
      phaseValue = .idle
      telemetryValue.lastPhase = .idle
      telemetryValue.transitions += 1
    }
  }
}

// MARK: - Bounded-workspace KVExec planner

/// The prefill plan: an exact chunk size and the bounded scratch workspace it implies.
struct NativeJustFitKVExecPlan: Equatable, Sendable {
  let ceilingBytes: UInt64
  let residentBytes: UInt64
  let availableBytes: UInt64
  let chunkTokens: Int
  let workspaceBytes: UInt64
  let contextKVBytes: UInt64
  let maxContextTokens: Int
}

/// Turns a tight unified-memory ceiling into a chunked prefill with a bounded workspace. The scratch
/// workspace is `chunkTokens × (kv + scratch) per token`, independent of the total context length, so
/// a 128K–262K context never forces a worst-case peak allocation.
enum NativeJustFitKVExecPlanner {
  enum PlannerError: Error, LocalizedError, Equatable {
    case ceilingBelowResident(ceiling: UInt64, resident: UInt64)
    case contextExceedsCeiling(needed: UInt64, available: UInt64)
    case zeroPerTokenBytes
    case overflow(String)

    var errorDescription: String? {
      switch self {
      case .ceilingBelowResident(let ceiling, let resident):
        return "The \(ceiling)-byte ceiling is below the \(resident)-byte resident working set."
      case .contextExceedsCeiling(let needed, let available):
        return "The full-context KV cache needs \(needed) bytes; only \(available) remain under the ceiling."
      case .zeroPerTokenBytes:
        return "KVExec planning needs positive per-token KV and scratch byte costs."
      case .overflow(let what):
        return "KVExec planning overflows while computing \(what)."
      }
    }
  }

  /// `kvBytesPerToken` is the KV cache growth per token across all layers; `scratchBytesPerToken` is
  /// the activation scratch for one token of a prefill chunk. `maxChunkTokens`, when set, caps the
  /// chunk and therefore the workspace, even on a large ceiling. `safetyMargin` reserves headroom.
  static func plan(
    ceilingBytes: UInt64, residentBytes: UInt64, kvBytesPerToken: UInt64,
    scratchBytesPerToken: UInt64, maxContextTokens: Int, maxChunkTokens: Int? = nil,
    safetyMargin: Double = 0.05
  ) throws -> NativeJustFitKVExecPlan {
    guard ceilingBytes > residentBytes else {
      throw PlannerError.ceilingBelowResident(ceiling: ceilingBytes, resident: residentBytes)
    }
    guard kvBytesPerToken > 0, scratchBytesPerToken > 0 else {
      throw PlannerError.zeroPerTokenBytes
    }
    let margin = UInt64(Double(ceilingBytes) * safetyMargin)
    let available = ceilingBytes - residentBytes - margin
    let contextKV = try multiplied(kvBytesPerToken, UInt64(maxContextTokens), "the full-context KV cache")
    guard contextKV <= available else {
      throw PlannerError.contextExceedsCeiling(needed: contextKV, available: available)
    }
    let perToken = try added(kvBytesPerToken, scratchBytesPerToken, "per-token KV and scratch")
    var chunkTokens = Int(available / perToken)
    if let maxChunkTokens { chunkTokens = min(chunkTokens, maxChunkTokens) }
    chunkTokens = max(1, min(chunkTokens, maxContextTokens))
    let workspace = try multiplied(perToken, UInt64(chunkTokens), "the scratch workspace")
    return NativeJustFitKVExecPlan(
      ceilingBytes: ceilingBytes, residentBytes: residentBytes, availableBytes: available,
      chunkTokens: chunkTokens, workspaceBytes: workspace, contextKVBytes: contextKV,
      maxContextTokens: maxContextTokens)
  }

  private static func added(_ left: UInt64, _ right: UInt64, _ what: String) throws -> UInt64 {
    let sum = left.addingReportingOverflow(right)
    guard !sum.overflow else { throw PlannerError.overflow(what) }
    return sum.partialValue
  }

  private static func multiplied(_ left: UInt64, _ right: UInt64, _ what: String) throws -> UInt64 {
    let product = left.multipliedReportingOverflow(by: right)
    guard !product.overflow else { throw PlannerError.overflow(what) }
    return product.partialValue
  }
}
