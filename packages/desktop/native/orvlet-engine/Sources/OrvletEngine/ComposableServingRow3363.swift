// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the composable-serving qualification and
// inert-schedule contracts in
// `packages/shared/src/wave-a3/composable-serving-and-exotic-abi.ts`
// (`composeServing`, `architecturePrimitives`, `scheduleFingerprint`,
// `verifySchedule`). No networking or I/O.

import CryptoKit
import Foundation

enum ServingFeature3363: String, Equatable, Sendable {
  case parallel
  case segPagedAsymKV
  case avmp
  case draftCalibration
  case traversalVerification
  case treeWY
}

let servingFeatureOrder3363: [ServingFeature3363] = [
  .parallel, .segPagedAsymKV, .avmp, .draftCalibration, .traversalVerification, .treeWY,
]

struct ServingCost3363: Equatable, Sendable {
  let bytes: Int
  let latencyUs: Int
}

struct ServingTarget3363: Equatable, Sendable {
  let model: String
  let quant: String
  let soc: String
  let workload: String
}

struct ServingPairEvidence3363: Sendable {
  let features: (ServingFeature3363, ServingFeature3363)
  let overhead: ServingCost3363
}

struct ServingQualification3363: Sendable {
  let target: ServingTarget3363
  let fastProfileReceiptSha256: String
  let qualityLowerBoundPoints: Double
  let toolJsonRegressions: Int
  let parallelOrVerifySpeedup: Double?
  let segPagedSpeedup: Double?
  let features: [ServingFeature3363]
  let pairs: [ServingPairEvidence3363]
  let parallel: Int
  let queryLength: Int
  let draftTemperature: Double?
  let treeNodes: Int?
}

struct ComposedServingPlan3363: Equatable, Sendable {
  let version: Int
  let target: ServingTarget3363
  let features: [ServingFeature3363]
  let parallel: Int
  let queryLength: Int
  let draftTemperature: Double?
  let treeNodes: Int?
  let total: ServingCost3363
}

private func isCount3363(_ value: Int, _ minimum: Int = 0) -> Bool { value >= minimum }

private func fail3363(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_input", message: message)
}

private func validateCost3363(_ cost: ServingCost3363) throws {
  guard isCount3363(cost.bytes), isCount3363(cost.latencyUs) else {
    throw fail3363("Invalid serving cost")
  }
}

private func sameTarget3363(_ a: ServingTarget3363, _ b: ServingTarget3363) -> Bool {
  a.model == b.model && a.quant == b.quant && a.soc == b.soc && a.workload == b.workload
}

private func meetsFloor3363(_ value: Double?, _ floor: Double) -> Bool {
  guard let value, value.isFinite else { return false }
  return value >= floor
}

private func validateQualification3363(_ proof: ServingQualification3363, _ features: [ServingFeature3363]) throws {
  guard proof.fastProfileReceiptSha256.count == 64,
        proof.fastProfileReceiptSha256.allSatisfy({ ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }) else {
    throw fail3363("Missing Phase 1 fast-profile receipt digest")
  }
  guard proof.qualityLowerBoundPoints.isFinite, proof.qualityLowerBoundPoints > -0.5,
        proof.toolJsonRegressions == 0 else {
    throw fail3363("Serving composition failed quality or tool JSON qualification")
  }
  let needsVerifyFloor = features.contains { $0 == .parallel || $0 == .traversalVerification || $0 == .treeWY }
  if needsVerifyFloor && !meetsFloor3363(proof.parallelOrVerifySpeedup, 1.8) {
    throw fail3363("Parallel or verification throughput is below the 1.8x floor")
  }
  if features.contains(.segPagedAsymKV) && !meetsFloor3363(proof.segPagedSpeedup, 0.98) {
    throw fail3363("SegPaged throughput is below the 0.98x contiguous floor")
  }
}

func composeServing3363(
  target: ServingTarget3363,
  features inputFeatures: [ServingFeature3363],
  parallel: Int,
  queryLength: Int,
  draftTemperature: Double? = nil,
  treeNodes: Int? = nil,
  qualification: ServingQualification3363? = nil,
  base: ServingCost3363,
  overhead: [ServingFeature3363: ServingCost3363],
  limit: ServingCost3363
) throws -> ComposedServingPlan3363 {
  let features = servingFeatureOrder3363.filter { inputFeatures.contains($0) }
  guard features.count == inputFeatures.count, isCount3363(parallel, 1), isCount3363(queryLength, 1),
        (parallel > 1) == features.contains(.parallel),
        [target.model, target.quant, target.soc, target.workload].allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else {
    throw fail3363("Invalid serving features, target or dimensions")
  }
  if features.contains(.draftCalibration) {
    guard let draftTemperature, draftTemperature.isFinite, draftTemperature >= 0.4, draftTemperature <= 0.6 else {
      throw fail3363("Draft Calibration requires a temperature from 0.4 through 0.6")
    }
  } else if draftTemperature != nil {
    throw fail3363("Draft Calibration requires a temperature from 0.4 through 0.6")
  }
  if features.contains(.treeWY) {
    guard let treeNodes, [8, 16, 32, 64].contains(treeNodes) else {
      throw fail3363("TreeWY requires a supported node count")
    }
  } else if treeNodes != nil {
    throw fail3363("TreeWY requires a supported node count")
  }
  var costs: [ServingCost3363] = [base]
  for feature in features {
    guard let cost = overhead[feature] else { throw fail3363("Missing \(feature.rawValue) overhead") }
    costs.append(cost)
  }
  let pairs = qualification?.pairs ?? []
  for index in features.indices where index + 1 < features.count {
    for right in features[(index + 1)...] {
      let matches = pairs.filter { pair in
        (pair.features.0 == features[index] && pair.features.1 == right)
          || (pair.features.0 == right && pair.features.1 == features[index])
      }
      guard matches.count == 1 else {
        throw fail3363("Unqualified serving pair: \(features[index].rawValue) + \(right.rawValue)")
      }
      costs.append(matches[0].overhead)
    }
  }
  if features.count > 1, let qualification {
    guard qualification.features.count == features.count,
          features.allSatisfy({ qualification.features.contains($0) }),
          pairs.count == features.count * (features.count - 1) / 2,
          qualification.parallel == parallel, qualification.queryLength == queryLength,
          qualification.draftTemperature == draftTemperature, qualification.treeNodes == treeNodes,
          sameTarget3363(qualification.target, target) else {
      throw fail3363("Serving composition lacks exact workload qualification")
    }
    try validateQualification3363(qualification, features)
  } else if features.count > 1 {
    throw fail3363("Serving composition lacks exact workload qualification")
  }
  var total = ServingCost3363(bytes: 0, latencyUs: 0)
  for cost in costs {
    try validateCost3363(cost)
    total = ServingCost3363(bytes: total.bytes + cost.bytes, latencyUs: total.latencyUs + cost.latencyUs)
  }
  try validateCost3363(total)
  try validateCost3363(limit)
  if total.bytes > limit.bytes { throw fail3363("Serving plan exceeds memory budget") }
  if total.latencyUs > limit.latencyUs { throw fail3363("Serving plan exceeds latency budget") }
  return ComposedServingPlan3363(
    version: 1, target: target, features: features, parallel: parallel,
    queryLength: queryLength, draftTemperature: draftTemperature, treeNodes: treeNodes, total: total)
}

let architecturePrimitives3363: [String: String] = [
  "CoreAttention": "Base attention composition",
  "Engram": "External memory lookup",
  "Loop": "Fixed recurrent execution",
  "Dual": "Dual-path state",
  "mHC": "Family-specific residual mixing",
  "YOCO": "Cross-layer cache sharing",
  "Hybrid": "Family-specific mixed attention",
  "Quant": "Packed tensor representation",
]

struct ScheduleLayer3363: Equatable, Sendable {
  let index: Int
  let primitive: String
}

struct ScheduleTransition3363: Equatable, Sendable {
  let transitionId: String
  let parentState: String
  let depth: Int
  let commitBoundary: Int
  let action: String
}

struct InertSchedule3363: Equatable, Sendable {
  let version: Int
  let mode: String
  let layers: [ScheduleLayer3363]
  let anchors: [Int]
  let transitions: [ScheduleTransition3363]
}

private func jsonString3363(_ value: String) -> String {
  guard let data = try? JSONSerialization.data(withJSONObject: [value]),
        let text = String(data: data, encoding: .utf8) else { return "\"\"" }
  return String(text.dropFirst().dropLast())
}

func scheduleFingerprint3363(_ schedule: InertSchedule3363) -> String {
  let layers = schedule.layers.map { "[\($0.index),\(jsonString3363($0.primitive))]" }.joined(separator: ",")
  let anchors = schedule.anchors.map(String.init).joined(separator: ",")
  let transitions = schedule.transitions.map {
    "[\($0.transitionId == "" ? "\"\"" : jsonString3363($0.transitionId)),\(jsonString3363($0.parentState)),\($0.depth),\($0.commitBoundary),\(jsonString3363($0.action))]"
  }.joined(separator: ",")
  let payload = "[\(schedule.version),\(jsonString3363(schedule.mode)),[\(layers)],[\(anchors)],[\(transitions)]]"
  let digest = SHA256.hash(data: Data(payload.utf8))
  return digest.map { String(format: "%02x", $0) }.joined()
}

func verifySchedule3363(_ schedule: InertSchedule3363, checksum: String) throws -> String {
  guard schedule.version == 1, schedule.mode == "inert", !schedule.layers.isEmpty,
        schedule.anchors.first == 0 else {
    throw fail3363("Invalid inert schedule header")
  }
  for (index, layer) in schedule.layers.enumerated() {
    guard layer.index == index, architecturePrimitives3363[layer.primitive] != nil else {
      throw fail3363("Invalid layer order or architecture primitive")
    }
  }
  var previousAnchor = -1
  for anchor in schedule.anchors {
    guard isCount3363(anchor), anchor < schedule.layers.count, anchor > previousAnchor else {
      throw fail3363("Invalid invariant anchor order")
    }
    previousAnchor = anchor
  }
  var states: [String: ScheduleTransition3363] = [:]
  var parents = Set<String>()
  for transition in schedule.transitions {
    let parent = states[transition.parentState]
    guard !transition.transitionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          transition.transitionId != "root", states[transition.transitionId] == nil,
          transition.parentState == "root" || parent != nil, !parents.contains(transition.parentState),
          parent?.action != "exit",
          isCount3363(transition.commitBoundary), transition.commitBoundary < schedule.layers.count,
          isCount3363(transition.depth), transition.depth <= schedule.layers.count,
          transition.depth > transition.commitBoundary,
          transition.commitBoundary >= (parent?.depth ?? 1) - 1 else {
      throw fail3363("Invalid or ambiguous adaptive transition")
    }
    if transition.action == "skip" {
      guard transition.depth > transition.commitBoundary + 1,
            !schedule.anchors.contains(where: { $0 > transition.commitBoundary && $0 < transition.depth }) else {
        throw fail3363("Adaptive transition would bypass an invariant anchor or has invalid depth")
      }
    } else if transition.action != "exit" || transition.depth != transition.commitBoundary + 1
        || previousAnchor > transition.commitBoundary {
      throw fail3363("Adaptive transition would bypass an invariant anchor or has invalid depth")
    }
    states[transition.transitionId] = transition
    parents.insert(transition.parentState)
  }
  guard checksum == scheduleFingerprint3363(schedule) else {
    throw fail3363("Schedule checksum mismatch")
  }
  return checksum
}
