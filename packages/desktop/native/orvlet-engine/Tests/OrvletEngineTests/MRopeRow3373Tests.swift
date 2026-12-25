// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3373
// M-RoPE batch planning and split-prefill equivalence, mirroring the
// shared TypeScript reference in
// `packages/shared/src/wave-a4/holo4-mrope-opencode-and-qwen36-longctx.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct MRopeRow3373Tests {

  @Test func textAndVisionSegmentsProduceThreeDimensionalPositions() throws {
    let plan = try planBatchMRopePositions3373(slotsInput: [
      BatchMRopeSlotInput3373(slotId: "a", priorState: nil, segments: [
        .text(tokenCount: 2),
        .vision(gridT: 1, gridH: 2, gridW: 2),
        .text(tokenCount: 1),
      ]),
    ])
    let slot = plan.slots[0]
    #expect(slot.temporal == [0, 1, 2, 2, 2, 2, 4])
    #expect(slot.height == [0, 1, 2, 2, 3, 3, 4])
    #expect(slot.width == [0, 1, 2, 3, 2, 3, 4])
    #expect(slot.incomingTokens == 7)
    #expect(slot.nextState == PerCacheMRopeState3373(
      slotId: "a", cacheLength: 7, nextBasePosition: 5, positionDelta: -2))
    #expect(plan.crossSlotIsolated)
    #expect(plan.batchMaxTotalLength == 7)
    #expect(slot.keyPaddingMask == Array(repeating: true, count: 7))
  }

  @Test func batchLeftPadsShorterSlotsAndMasksPadding() throws {
    let plan = try planBatchMRopePositions3373(slotsInput: [
      BatchMRopeSlotInput3373(slotId: "long", priorState: nil, segments: [.text(tokenCount: 4)]),
      BatchMRopeSlotInput3373(slotId: "short", priorState: nil, segments: [.text(tokenCount: 2)]),
    ])
    #expect(plan.batchMaxTotalLength == 4)
    #expect(plan.slots[0].leftPadTokens == 0)
    #expect(plan.slots[1].leftPadTokens == 2)
    #expect(plan.slots[1].paddedTotalLength == 4)
    #expect(plan.slots[1].keyPaddingMask == [false, false, true, true])
    #expect(plan.slots[1].temporal == [0, 1])
  }

  @Test func priorStateContinuesBasePositionAndRejectsCorruption() throws {
    let first = try planBatchMRopePositions3373(slotsInput: [
      BatchMRopeSlotInput3373(slotId: "a", priorState: nil, segments: [.text(tokenCount: 3)]),
    ])
    let second = try planBatchMRopePositions3373(slotsInput: [
      BatchMRopeSlotInput3373(slotId: "a", priorState: first.slots[0].nextState, segments: [.text(tokenCount: 2)]),
    ])
    #expect(second.slots[0].temporal == [3, 4])
    #expect(second.slots[0].nextState.cacheLength == 5)
    let corrupted = PerCacheMRopeState3373(slotId: "a", cacheLength: 3, nextBasePosition: 3, positionDelta: 99)
    #expect(throws: CoreFailure.self) {
      _ = try planBatchMRopePositions3373(slotsInput: [
        BatchMRopeSlotInput3373(slotId: "a", priorState: corrupted, segments: [.text(tokenCount: 1)]),
      ])
    }
    #expect(throws: CoreFailure.self) {
      _ = try planBatchMRopePositions3373(slotsInput: [
        BatchMRopeSlotInput3373(slotId: "b", priorState: first.slots[0].nextState, segments: [.text(tokenCount: 1)]),
      ])
    }
  }

  @Test func invalidInputsFailWithReferenceCodes() throws {
    #expect(throws: CoreFailure.self) { _ = try planBatchMRopePositions3373(slotsInput: []) }
    #expect(throws: CoreFailure.self) {
      _ = try planBatchMRopePositions3373(slotsInput: [
        BatchMRopeSlotInput3373(slotId: "a", priorState: nil, segments: [.text(tokenCount: 1)]),
        BatchMRopeSlotInput3373(slotId: "a", priorState: nil, segments: [.text(tokenCount: 1)]),
      ])
    }
    #expect(throws: CoreFailure.self) {
      _ = try planBatchMRopePositions3373(slotsInput: [
        BatchMRopeSlotInput3373(slotId: "a", priorState: nil, segments: [.text(tokenCount: 0)]),
      ])
    }
    #expect(throws: CoreFailure.self) {
      _ = try planBatchMRopePositions3373(slotsInput: [
        BatchMRopeSlotInput3373(slotId: "a", priorState: nil, segments: [.vision(gridT: 0, gridH: 1, gridW: 1)]),
      ])
    }
    #expect(throws: CoreFailure.self) {
      _ = try planBatchMRopePositions3373(
        slotsInput: [BatchMRopeSlotInput3373(slotId: "a", priorState: nil, segments: [.text(tokenCount: 1)])],
        configInput: MRopeConfig3373(mropeSection: [11, 11, 10], headDim: 32, maxPositionEmbeddings: 262_144, interleaved: true))
    }
  }

  @Test func splitPrefillMatchesSinglePass() throws {
    let full: [MRopeSegment3373] = [.text(tokenCount: 3), .vision(gridT: 2, gridH: 2, gridW: 2), .text(tokenCount: 2)]
    let result = try verifySplitPrefillMRopeEquivalence3373(
      slotId: "a", fullSegments: full,
      chunkedSegments: [[.text(tokenCount: 3)], [.vision(gridT: 2, gridH: 2, gridW: 2)], [.text(tokenCount: 2)]])
    #expect(result.totalTokens == 13)
    #expect(result.finalState.cacheLength == 13)
    #expect(result.finalState.nextBasePosition == 7)
    #expect(throws: CoreFailure.self) {
      _ = try verifySplitPrefillMRopeEquivalence3373(slotId: "a", fullSegments: full, chunkedSegments: [])
    }
  }
}
