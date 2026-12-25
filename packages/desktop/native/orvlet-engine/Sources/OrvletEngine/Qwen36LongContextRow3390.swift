// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3390 Qwen3.6-35B-A3B ultra-long-context
// decode planner in
// `packages/shared/src/wave-a4/holo4-mrope-opencode-and-qwen36-longctx.ts`
// (`planQwen36UltraLongContextDecode`). Geometry, UMA admission, clamping,
// roofline and tile planning only; no model execution, networking or I/O.

import Foundation

struct Qwen36Geometry3390: Equatable, Sendable {
  let numLayers: Int
  let numFullAttentionLayers: Int
  let numRecurrentLayers: Int
  let numKvHeads: Int
  let headDim: Int
  let kvDtypeBytes: Int
  let recurrentStateBytesPerLayer: Int
  let pageTokens: Int
  let maxPositionEmbeddings: Int

  static let defaults = Qwen36Geometry3390(
    numLayers: 40, numFullAttentionLayers: 10, numRecurrentLayers: 30,
    numKvHeads: 2, headDim: 256, kvDtypeBytes: 2,
    recurrentStateBytesPerLayer: 2 * 1024 * 1024, pageTokens: 1024,
    maxPositionEmbeddings: 262_144)
}

enum Qwen36Regime3390: String, Equatable, Sendable {
  case standard
  case ultraLong131k249k = "ultra_long_131k_249k"
  case extendedOver249k = "extended_over_249k"
}

struct Qwen36LongContextPlan3390: Equatable, Sendable {
  let regime: Qwen36Regime3390
  let requestedContextTokens: Int
  let admittedContextTokens: Int
  let maxSafeContextTokens: Int
  let clamped: Bool
  let kvBytesPerToken: Int
  let kvPageBytes: Int
  let totalKvPages: Int
  let pagedKvBytes: Int
  let recurrentStateBytes: Int
  let totalKvAndStateBytes: Int
  let prefillChunkTokens: Int
  let decodeKvTileTokens: Int
  let decodeSplitPartitions: Int
  let bytesReadPerDecodeToken: Int
  let rooflineTokensPerSec: Double
  let estimatedDecodeMsPerToken: Double
  let kvBandwidthShare: Double
  let headroomBytes: Int
}

private func isSafeInt3390(_ value: Int, _ minimum: Int) -> Bool {
  value >= minimum
}

private func fail3390(_ code: String, _ message: String) -> CoreFailure {
  CoreFailure(code: code, message: message)
}

func planQwen36UltraLongContextDecode3390(
  geometry: Qwen36Geometry3390 = .defaults,
  requestedContextTokens: Int,
  minContextTokens: Int = 4096,
  unifiedMemoryBytes: Int,
  osReserveBytes: Int,
  residentModelBytes: Int,
  activeWeightBytesPerStep: Int,
  workingScratchpadBytes: Int = 512 * 1024 * 1024,
  memoryBandwidthGBs: Double,
  clampOnOom: Bool = false
) throws -> Qwen36LongContextPlan3390 {
  guard isSafeInt3390(geometry.numLayers, 1),
        isSafeInt3390(geometry.numFullAttentionLayers, 1),
        isSafeInt3390(geometry.numRecurrentLayers, 0),
        geometry.numFullAttentionLayers + geometry.numRecurrentLayers == geometry.numLayers,
        isSafeInt3390(geometry.numKvHeads, 1),
        isSafeInt3390(geometry.headDim, 32),
        isSafeInt3390(geometry.kvDtypeBytes, 1), geometry.kvDtypeBytes <= 4,
        isSafeInt3390(geometry.recurrentStateBytesPerLayer, 0),
        isSafeInt3390(geometry.pageTokens, 64),
        isSafeInt3390(geometry.maxPositionEmbeddings, 131_072) else {
    throw fail3390("invalid_qwen36_geometry", "Invalid Qwen3.6-35B-A3B hybrid MoE attention/KV geometry")
  }
  guard isSafeInt3390(requestedContextTokens, 1), requestedContextTokens <= geometry.maxPositionEmbeddings,
        isSafeInt3390(minContextTokens, 1), minContextTokens <= geometry.maxPositionEmbeddings else {
    throw fail3390("invalid_requested_context", "requestedContextTokens must be within [1, \(geometry.maxPositionEmbeddings)]")
  }
  guard isSafeInt3390(unifiedMemoryBytes, 1), isSafeInt3390(osReserveBytes, 1),
        isSafeInt3390(residentModelBytes, 1), isSafeInt3390(activeWeightBytesPerStep, 1),
        isSafeInt3390(workingScratchpadBytes, 0),
        memoryBandwidthGBs.isFinite, memoryBandwidthGBs > 0 else {
    throw fail3390("invalid_uma_or_bandwidth", "Memory sizes and memoryBandwidthGBs must be strictly positive")
  }
  let kvBytesPerToken = geometry.numFullAttentionLayers * 2 * geometry.numKvHeads * geometry.headDim * geometry.kvDtypeBytes
  let kvPageBytes = geometry.pageTokens * kvBytesPerToken
  let recurrentStateBytes = geometry.numRecurrentLayers * geometry.recurrentStateBytesPerLayer
  let usableKvBytes = unifiedMemoryBytes - osReserveBytes - residentModelBytes - workingScratchpadBytes
  guard usableKvBytes > recurrentStateBytes else {
    throw fail3390("insufficient_uma_for_long_context", "Resident model and state exhaust UMA")
  }
  let maxSafeContextTokens = min(geometry.maxPositionEmbeddings,
                                 ((usableKvBytes - recurrentStateBytes) / kvPageBytes) * geometry.pageTokens)
  var admittedContextTokens = requestedContextTokens
  var clamped = false
  if requestedContextTokens > maxSafeContextTokens {
    guard clampOnOom else {
      throw fail3390("context_exceeds_safe_uma_ceiling", "Requested \(requestedContextTokens) exceeds safe ceiling \(maxSafeContextTokens)")
    }
    guard maxSafeContextTokens >= minContextTokens else {
      throw fail3390("clamped_context_below_minimum", "Safe ceiling \(maxSafeContextTokens) < min \(minContextTokens)")
    }
    admittedContextTokens = maxSafeContextTokens
    clamped = true
  }
  let totalKvPages = (admittedContextTokens + geometry.pageTokens - 1) / geometry.pageTokens
  let pagedKvBytes = totalKvPages * kvPageBytes
  let totalKvAndStateBytes = pagedKvBytes + recurrentStateBytes
  guard totalKvAndStateBytes <= usableKvBytes else {
    throw fail3390("context_exceeds_safe_uma_ceiling", "Paged KV exceeds usable UMA")
  }
  let regime: Qwen36Regime3390
  if admittedContextTokens < 131_072 {
    regime = .standard
  } else if admittedContextTokens <= 249_000 {
    regime = .ultraLong131k249k
  } else {
    regime = .extendedOver249k
  }
  let prefillChunkTokens = min(admittedContextTokens,
                               admittedContextTokens >= 196_608 ? 512
                               : admittedContextTokens >= 131_072 ? 1024 : 2048)
  let decodeKvTileTokens = admittedContextTokens > 249_000 ? 1024
    : admittedContextTokens >= 131_072 ? 2048 : 4096
  let bytesReadPerDecodeToken = activeWeightBytesPerStep + totalKvAndStateBytes
  let rooflineTokensPerSec = (memoryBandwidthGBs * 1e9) / Double(bytesReadPerDecodeToken)
  return Qwen36LongContextPlan3390(
    regime: regime,
    requestedContextTokens: requestedContextTokens,
    admittedContextTokens: admittedContextTokens,
    maxSafeContextTokens: maxSafeContextTokens,
    clamped: clamped,
    kvBytesPerToken: kvBytesPerToken,
    kvPageBytes: kvPageBytes,
    totalKvPages: totalKvPages,
    pagedKvBytes: pagedKvBytes,
    recurrentStateBytes: recurrentStateBytes,
    totalKvAndStateBytes: totalKvAndStateBytes,
    prefillChunkTokens: prefillChunkTokens,
    decodeKvTileTokens: decodeKvTileTokens,
    decodeSplitPartitions: (admittedContextTokens + decodeKvTileTokens - 1) / decodeKvTileTokens,
    bytesReadPerDecodeToken: bytesReadPerDecodeToken,
    rooflineTokensPerSec: rooflineTokensPerSec,
    estimatedDecodeMsPerToken: 1000 / rooflineTokensPerSec,
    kvBandwidthShare: Double(totalKvAndStateBytes) / Double(bytesReadPerDecodeToken),
    headroomBytes: usableKvBytes - totalKvAndStateBytes)
}
