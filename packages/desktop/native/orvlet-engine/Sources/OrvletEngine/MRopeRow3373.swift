// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3373 M-RoPE contracts in
// `packages/shared/src/wave-a4/holo4-mrope-opencode-and-qwen36-longctx.ts`:
// per-cache M-RoPE state, batch planning with left padding and
// key-padding masks, and split-prefill equivalence verification.
// No networking or I/O.

import Foundation

enum MRopeSegment3373: Equatable, Sendable {
  case text(tokenCount: Int)
  case vision(gridT: Int, gridH: Int, gridW: Int)
}

struct PerCacheMRopeState3373: Equatable, Sendable {
  let slotId: String
  let cacheLength: Int
  let nextBasePosition: Int
  let positionDelta: Int
}

struct BatchMRopeSlotInput3373: Sendable {
  let slotId: String
  let priorState: PerCacheMRopeState3373?
  let segments: [MRopeSegment3373]
}

struct MRopeConfig3373: Equatable, Sendable {
  let mropeSection: [Int]
  let headDim: Int
  let maxPositionEmbeddings: Int
  let interleaved: Bool

  static let holo4Defaults = MRopeConfig3373(
    mropeSection: [11, 11, 10], headDim: 128,
    maxPositionEmbeddings: 262_144, interleaved: true)
}

struct PlannedSlotMRope3373: Equatable, Sendable {
  let slotId: String
  let incomingTokens: Int
  let leftPadTokens: Int
  let paddedTotalLength: Int
  let temporal: [Int]
  let height: [Int]
  let width: [Int]
  let keyPaddingMask: [Bool]
  let nextState: PerCacheMRopeState3373
}

struct BatchMRopePlan3373: Equatable, Sendable {
  let mropeSection: [Int]
  let interleaved: Bool
  let batchMaxTotalLength: Int
  let crossSlotIsolated: Bool
  let slots: [PlannedSlotMRope3373]
}

private func validateMRopeConfig3373(_ config: MRopeConfig3373) throws -> MRopeConfig3373 {
  guard config.mropeSection.count == 3, config.mropeSection.allSatisfy({ $0 >= 1 }) else {
    throw CoreFailure(code: "invalid_mrope_section", message: "mropeSection must be three positive integers [t, h, w]")
  }
  guard config.headDim >= 8, config.headDim % 2 == 0 else {
    throw CoreFailure(code: "invalid_mrope_head_dim", message: "headDim must be an even integer >= 8")
  }
  guard config.mropeSection.reduce(0, +) * 2 <= config.headDim else {
    throw CoreFailure(code: "mrope_section_exceeds_head_dim", message: "2 * sum(mropeSection) must not exceed headDim")
  }
  guard config.maxPositionEmbeddings >= 1024 else {
    throw CoreFailure(code: "invalid_max_position", message: "maxPositionEmbeddings must be >= 1024")
  }
  return config
}

func planBatchMRopePositions3373(
  slotsInput: [BatchMRopeSlotInput3373],
  configInput: MRopeConfig3373 = .holo4Defaults
) throws -> BatchMRopePlan3373 {
  let cfg = try validateMRopeConfig3373(configInput)
  guard !slotsInput.isEmpty else {
    throw CoreFailure(code: "empty_batch_slots", message: "Requires >= 1 slot")
  }
  var seenSlots = Set<String>()
  struct Built {
    let slotId: String
    let incomingTokens: Int
    let temporal: [Int]
    let height: [Int]
    let width: [Int]
    let nextState: PerCacheMRopeState3373
  }
  var built: [Built] = []
  for slot in slotsInput {
    let slotId = slot.slotId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !slotId.isEmpty else {
      throw CoreFailure(code: "invalid_slot_id", message: "Missing slotId")
    }
    guard !seenSlots.contains(slotId) else {
      throw CoreFailure(code: "duplicate_slot_id", message: "Duplicate slotId '\(slotId)'")
    }
    seenSlots.insert(slotId)
    var priorLen = 0
    var basePos = 0
    if let prior = slot.priorState {
      guard prior.slotId == slotId, prior.cacheLength >= 0, prior.nextBasePosition >= 0,
            prior.positionDelta == prior.nextBasePosition - prior.cacheLength else {
        throw CoreFailure(code: "corrupted_prior_mrope_state", message: "Corrupted or cross-slot M-RoPE priorState for '\(slotId)'")
      }
      priorLen = prior.cacheLength
      basePos = prior.nextBasePosition
    }
    guard !slot.segments.isEmpty else {
      throw CoreFailure(code: "empty_slot_segments", message: "Empty segments for '\(slotId)'")
    }
    var temporal: [Int] = []
    var height: [Int] = []
    var width: [Int] = []
    for segment in slot.segments {
      switch segment {
      case .text(let tokenCount):
        guard tokenCount >= 1 else {
          throw CoreFailure(code: "invalid_text_segment", message: "Text tokenCount must be >= 1")
        }
        for k in 0..<tokenCount {
          temporal.append(basePos + k)
          height.append(basePos + k)
          width.append(basePos + k)
        }
        basePos += tokenCount
      case .vision(let gridT, let gridH, let gridW):
        guard gridT >= 1, gridH >= 1, gridW >= 1 else {
          throw CoreFailure(code: "invalid_vision_grid", message: "Vision gridT, gridH, gridW must be integers >= 1")
        }
        let visTokens = gridT * gridH * gridW
        guard visTokens <= cfg.maxPositionEmbeddings else {
          throw CoreFailure(code: "vision_grid_overflow", message: "Vision grid token count exceeds maxPositionEmbeddings")
        }
        for t in 0..<gridT {
          for h in 0..<gridH {
            for w in 0..<gridW {
              temporal.append(basePos + t)
              height.append(basePos + h)
              width.append(basePos + w)
            }
          }
        }
        basePos += max(gridT, max(gridH, gridW))
      }
    }
    let incomingTokens = temporal.count
    let totalLen = priorLen + incomingTokens
    guard totalLen <= cfg.maxPositionEmbeddings, basePos <= cfg.maxPositionEmbeddings else {
      throw CoreFailure(code: "mrope_context_exceeded", message: "Slot '\(slotId)' exceeds maxPositionEmbeddings")
    }
    built.append(Built(
      slotId: slotId, incomingTokens: incomingTokens,
      temporal: temporal, height: height, width: width,
      nextState: PerCacheMRopeState3373(
        slotId: slotId, cacheLength: totalLen,
        nextBasePosition: basePos, positionDelta: basePos - totalLen)))
  }
  let batchMaxTotalLength = built.map(\.nextState.cacheLength).max() ?? 0
  let slots: [PlannedSlotMRope3373] = built.map { item in
    let leftPadTokens = batchMaxTotalLength - item.nextState.cacheLength
    let keyPaddingMask = (0..<batchMaxTotalLength).map { $0 >= leftPadTokens }
    return PlannedSlotMRope3373(
      slotId: item.slotId, incomingTokens: item.incomingTokens,
      leftPadTokens: leftPadTokens, paddedTotalLength: batchMaxTotalLength,
      temporal: item.temporal, height: item.height, width: item.width,
      keyPaddingMask: keyPaddingMask, nextState: item.nextState)
  }
  return BatchMRopePlan3373(
    mropeSection: cfg.mropeSection, interleaved: cfg.interleaved,
    batchMaxTotalLength: batchMaxTotalLength, crossSlotIsolated: true, slots: slots)
}

func verifySplitPrefillMRopeEquivalence3373(
  slotId: String,
  fullSegments: [MRopeSegment3373],
  chunkedSegments: [[MRopeSegment3373]],
  config: MRopeConfig3373 = .holo4Defaults
) throws -> (totalTokens: Int, finalState: PerCacheMRopeState3373) {
  let single = try planBatchMRopePositions3373(
    slotsInput: [BatchMRopeSlotInput3373(slotId: slotId, priorState: nil, segments: fullSegments)],
    configInput: config)
  let fullSlot = single.slots[0]
  guard !chunkedSegments.isEmpty else {
    throw CoreFailure(code: "empty_split_chunks", message: "Split prefill requires >= 1 chunk")
  }
  var accT: [Int] = []
  var accH: [Int] = []
  var accW: [Int] = []
  var state: PerCacheMRopeState3373?
  for chunk in chunkedSegments {
    let step = try planBatchMRopePositions3373(
      slotsInput: [BatchMRopeSlotInput3373(slotId: slotId, priorState: state, segments: chunk)],
      configInput: config)
    let slot = step.slots[0]
    accT.append(contentsOf: slot.temporal)
    accH.append(contentsOf: slot.height)
    accW.append(contentsOf: slot.width)
    state = slot.nextState
  }
  guard let finalState = state,
        accT.count == fullSlot.temporal.count,
        finalState.cacheLength == fullSlot.nextState.cacheLength,
        finalState.nextBasePosition == fullSlot.nextState.nextBasePosition,
        finalState.positionDelta == fullSlot.nextState.positionDelta else {
    throw CoreFailure(code: "split_prefill_state_divergence", message: "Split-prefill M-RoPE final state diverged")
  }
  for i in accT.indices {
    guard accT[i] == fullSlot.temporal[i], accH[i] == fullSlot.height[i], accW[i] == fullSlot.width[i] else {
      throw CoreFailure(code: "split_prefill_position_divergence", message: "M-RoPE 3D position mismatch at token \(i)")
    }
  }
  return (totalTokens: accT.count, finalState: finalState)
}
