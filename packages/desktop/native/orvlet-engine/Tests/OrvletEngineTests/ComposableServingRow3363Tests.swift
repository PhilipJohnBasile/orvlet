// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for composable
// serving and inert-schedule contracts, mirroring
// `packages/shared/test/council-r3-seat1-wave-a3a.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct ComposableServingRow3363Tests {
  private let cost = ServingCost3363(bytes: 6, latencyUs: 2)
  private let target = ServingTarget3363(model: "fixture", quant: "4-bit", soc: "fixture-tier", workload: "tools")

  private func qualification(pairs: [ServingPairEvidence3363]? = nil, quality: Double = -0.49,
                             segPaged: Double? = 0.98) -> ServingQualification3363 {
    let allPairs = pairs ?? servingFeatureOrder3363.flatMap { left in
      servingFeatureOrder3363.dropFirst(servingFeatureOrder3363.firstIndex(of: left)! + 1)
        .map { ServingPairEvidence3363(features: (left, $0), overhead: cost) }
    }
    return ServingQualification3363(
      target: target, fastProfileReceiptSha256: String(repeating: "a", count: 64),
      qualityLowerBoundPoints: quality, toolJsonRegressions: 0,
      parallelOrVerifySpeedup: 1.8, segPagedSpeedup: segPaged,
      features: servingFeatureOrder3363, pairs: allPairs,
      parallel: 2, queryLength: 3, draftTemperature: 0.4, treeNodes: 64)
  }

  private func expectMessage(_ fragment: String, _ body: () throws -> Void) {
    do {
      try body()
      Issue.record("expected failure containing \(fragment)")
    } catch let failure as CoreFailure {
      #expect(failure.message.contains(fragment))
    } catch {
      Issue.record("unexpected error type")
    }
  }

  @Test func admitsAllSixFeaturesAndChargesAllFifteenPairs() throws {
    let overhead = Dictionary(uniqueKeysWithValues: servingFeatureOrder3363.map { ($0, cost) })
    let plan = try composeServing3363(
      target: target, features: servingFeatureOrder3363, parallel: 2, queryLength: 3,
      draftTemperature: 0.4, treeNodes: 64, qualification: qualification(),
      base: cost, overhead: overhead, limit: ServingCost3363(bytes: 132, latencyUs: 44))
    #expect(plan.total == ServingCost3363(bytes: 132, latencyUs: 44))
    let reversed = try composeServing3363(
      target: target, features: Array(servingFeatureOrder3363.reversed()), parallel: 2, queryLength: 3,
      draftTemperature: 0.4, treeNodes: 64, qualification: qualification(),
      base: cost, overhead: overhead, limit: ServingCost3363(bytes: 132, latencyUs: 44))
    #expect(reversed == plan)
    expectMessage("parallel + segPagedAsymKV") {
      _ = try composeServing3363(
        target: target, features: servingFeatureOrder3363, parallel: 2, queryLength: 3,
        draftTemperature: 0.4, treeNodes: 64, base: cost, overhead: overhead,
        limit: ServingCost3363(bytes: 132, latencyUs: 44))
    }
    expectMessage("exact workload") {
      _ = try composeServing3363(
        target: target, features: servingFeatureOrder3363, parallel: 2, queryLength: 4,
        draftTemperature: 0.4, treeNodes: 64, qualification: qualification(),
        base: cost, overhead: overhead, limit: ServingCost3363(bytes: 132, latencyUs: 44))
    }
    expectMessage("temperature") {
      _ = try composeServing3363(
        target: target, features: servingFeatureOrder3363, parallel: 2, queryLength: 3,
        draftTemperature: 0.61, treeNodes: 64, qualification: qualification(),
        base: cost, overhead: overhead, limit: ServingCost3363(bytes: 132, latencyUs: 44))
    }
    expectMessage("node count") {
      _ = try composeServing3363(
        target: target, features: servingFeatureOrder3363, parallel: 2, queryLength: 3,
        draftTemperature: 0.4, treeNodes: 7, qualification: qualification(),
        base: cost, overhead: overhead, limit: ServingCost3363(bytes: 132, latencyUs: 44))
    }
    expectMessage("quality") {
      _ = try composeServing3363(
        target: target, features: servingFeatureOrder3363, parallel: 2, queryLength: 3,
        draftTemperature: 0.4, treeNodes: 64, qualification: qualification(quality: -0.5),
        base: cost, overhead: overhead, limit: ServingCost3363(bytes: 132, latencyUs: 44))
    }
    expectMessage("0.98x") {
      _ = try composeServing3363(
        target: target, features: servingFeatureOrder3363, parallel: 2, queryLength: 3,
        draftTemperature: 0.4, treeNodes: 64, qualification: qualification(segPaged: 0.97),
        base: cost, overhead: overhead, limit: ServingCost3363(bytes: 132, latencyUs: 44))
    }
    expectMessage("memory budget") {
      _ = try composeServing3363(
        target: target, features: servingFeatureOrder3363, parallel: 2, queryLength: 3,
        draftTemperature: 0.4, treeNodes: 64, qualification: qualification(),
        base: cost, overhead: overhead, limit: ServingCost3363(bytes: 131, latencyUs: 44))
    }
  }

  @Test func scheduleFingerprintBindsOrderedLayersAndInertTransitions() throws {
    #expect(architecturePrimitives3363.count == 8)
    let schedule = InertSchedule3363(
      version: 1, mode: "inert",
      layers: [
        ScheduleLayer3363(index: 0, primitive: "CoreAttention"),
        ScheduleLayer3363(index: 1, primitive: "Engram"),
        ScheduleLayer3363(index: 2, primitive: "mHC"),
        ScheduleLayer3363(index: 3, primitive: "Loop"),
      ],
      anchors: [0, 2],
      transitions: [
        ScheduleTransition3363(transitionId: "skip", parentState: "root", depth: 2, commitBoundary: 0, action: "skip"),
        ScheduleTransition3363(transitionId: "exit", parentState: "skip", depth: 3, commitBoundary: 2, action: "exit"),
      ])
    let checksum = scheduleFingerprint3363(schedule)
    #expect(try verifySchedule3363(schedule, checksum: checksum) == checksum)
    expectMessage("checksum") {
      _ = try verifySchedule3363(InertSchedule3363(
        version: 1, mode: "inert", layers: schedule.layers, anchors: [0],
        transitions: schedule.transitions), checksum: checksum)
    }
    let anchorCrossing = InertSchedule3363(
      version: 1, mode: "inert", layers: schedule.layers, anchors: [0, 1, 2],
      transitions: schedule.transitions)
    expectMessage("anchor") {
      _ = try verifySchedule3363(anchorCrossing, checksum: scheduleFingerprint3363(anchorCrossing))
    }
    let reversed = InertSchedule3363(
      version: 1, mode: "inert", layers: schedule.layers, anchors: schedule.anchors,
      transitions: Array(schedule.transitions.reversed()))
    expectMessage("transition") {
      _ = try verifySchedule3363(reversed, checksum: scheduleFingerprint3363(reversed))
    }
    let disordered = InertSchedule3363(
      version: 1, mode: "inert", layers: Array(schedule.layers.reversed()), anchors: schedule.anchors,
      transitions: schedule.transitions)
    expectMessage("layer order") {
      _ = try verifySchedule3363(disordered, checksum: scheduleFingerprint3363(disordered))
    }
  }
}
