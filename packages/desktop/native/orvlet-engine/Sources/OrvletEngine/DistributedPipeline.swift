// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import CryptoKit

/// A memory-bounded, contiguous layer assignment for one model and a fixed peer order.
/// The input capacities are the bytes each node has explicitly made available to model weights;
/// callers must reserve cache, runtime and safety headroom before creating the plan.
struct DistributedPipelinePlan: Sendable, Equatable, Codable {
  struct Node: Sendable, Equatable, Codable {
    let id: String
    let layerCapacityBytes: UInt64
  }

  struct Assignment: Sendable, Equatable, Codable {
    let nodeID: String
    let firstLayer: Int
    let endLayerExclusive: Int
    let weightBytes: UInt64
  }

  let modelDigest: String
  let planDigest: String
  let layerCount: Int
  let assignments: [Assignment]

  enum Failure: Error, Equatable {
    case invalidModelDigest
    case invalidLayerWeights
    case invalidNodes
    case modelWeightsOverflow
    case noContiguousPlanFits
    case invalidPlan
    /// An explicit per-peer layer count is missing, zero, or the counts do not sum to the model's layers.
    case invalidLayerCounts
    /// An explicit per-peer range weighs more than that peer's declared layer capacity.
    case layerCountsExceedCapacity(nodeID: String, weightBytes: UInt64, layerCapacityBytes: UInt64)
  }

  /// Builds a plan from the user's own per-peer layer counts instead of the capacity-weighted cut.
  /// `layerCounts[i]` is the number of contiguous layers peer `nodes[i]` runs, in membership order.
  /// Every peer needs at least one layer, the counts must cover the model exactly, and each range
  /// must still fit that peer's declared layer capacity; nothing is rebalanced silently.
  static func make(modelDigest: String, layerWeightBytes: [UInt64], nodes: [Node], layerCounts: [Int]) throws -> Self {
    guard validDigest(modelDigest) else { throw Failure.invalidModelDigest }
    guard (2...64).contains(nodes.count), Set(nodes.map(\.id)).count == nodes.count,
      nodes.allSatisfy({ validNodeID($0.id) && $0.layerCapacityBytes > 0 })
    else { throw Failure.invalidNodes }
    guard (nodes.count...4096).contains(layerWeightBytes.count), layerWeightBytes.allSatisfy({ $0 > 0 })
    else { throw Failure.invalidLayerWeights }
    // Bound every count to the model before summing: with at most 64 peers and 4096 layers the sum
    // cannot overflow, so an absurd count such as `Int.max` throws `invalidLayerCounts` instead of
    // trapping on arithmetic overflow inside `reduce`.
    let layerRange = 1...layerWeightBytes.count
    guard layerCounts.count == nodes.count, layerCounts.allSatisfy({ layerRange.contains($0) }),
      layerCounts.reduce(0, +) == layerWeightBytes.count
    else { throw Failure.invalidLayerCounts }

    var assignments: [Assignment] = []
    assignments.reserveCapacity(nodes.count)
    var first = 0
    for (node, count) in zip(nodes, layerCounts) {
      let end = first + count
      var bytes: UInt64 = 0
      for layer in first..<end {
        let (sum, overflow) = bytes.addingReportingOverflow(layerWeightBytes[layer])
        guard !overflow else { throw Failure.modelWeightsOverflow }
        bytes = sum
      }
      guard bytes <= node.layerCapacityBytes else {
        throw Failure.layerCountsExceedCapacity(nodeID: node.id, weightBytes: bytes,
          layerCapacityBytes: node.layerCapacityBytes)
      }
      assignments.append(Assignment(nodeID: node.id, firstLayer: first, endLayerExclusive: end, weightBytes: bytes))
      first = end
    }

    let plan = Self(modelDigest: modelDigest, planDigest: digest(modelDigest: modelDigest, assignments: assignments),
      layerCount: layerWeightBytes.count, assignments: assignments)
    try plan.validate()
    return plan
  }

  /// Assigns complete layers in model order. Each cut is chosen near that peer's share of the
  /// remaining weight capacity; an indivisible layer that exceeds a peer's capacity fails closed.
  static func make(modelDigest: String, layerWeightBytes: [UInt64], nodes: [Node]) throws -> Self {
    guard validDigest(modelDigest) else { throw Failure.invalidModelDigest }
    guard (2...64).contains(nodes.count), Set(nodes.map(\.id)).count == nodes.count,
      nodes.allSatisfy({ validNodeID($0.id) && $0.layerCapacityBytes > 0 })
    else { throw Failure.invalidNodes }
    guard (nodes.count...4096).contains(layerWeightBytes.count), layerWeightBytes.allSatisfy({ $0 > 0 })
    else { throw Failure.invalidLayerWeights }

    var prefix: [UInt64] = [0]
    prefix.reserveCapacity(layerWeightBytes.count + 1)
    for bytes in layerWeightBytes {
      let (sum, overflow) = prefix[prefix.count - 1].addingReportingOverflow(bytes)
      guard !overflow else { throw Failure.modelWeightsOverflow }
      prefix.append(sum)
    }

    var assignments: [Assignment] = []
    assignments.reserveCapacity(nodes.count)
    var first = 0
    var remainingCapacity = nodes.reduce(UInt64(0)) { partial, node in
      let (sum, overflow) = partial.addingReportingOverflow(node.layerCapacityBytes)
      return overflow ? UInt64.max : sum
    }
    guard remainingCapacity != UInt64.max else { throw Failure.modelWeightsOverflow }

    for index in nodes.indices {
      let node = nodes[index]
      let remainingNodes = nodes.count - index - 1
      let end: Int
      if remainingNodes == 0 {
        end = layerWeightBytes.count
      } else {
        let minimumEnd = first + 1
        let maximumEnd = layerWeightBytes.count - remainingNodes
        let remainingWeight = prefix[layerWeightBytes.count] - prefix[first]
        let target = Double(remainingWeight) * Double(node.layerCapacityBytes) / Double(remainingCapacity)
        var bestEnd = minimumEnd
        var bestDistance = Double.greatestFiniteMagnitude
        for candidateEnd in minimumEnd...maximumEnd {
          let bytes = prefix[candidateEnd] - prefix[first]
          let distance = abs(Double(bytes) - target)
          if distance < bestDistance {
            bestEnd = candidateEnd
            bestDistance = distance
          }
        }
        end = bestEnd
      }

      let bytes = prefix[end] - prefix[first]
      guard bytes <= node.layerCapacityBytes else { throw Failure.noContiguousPlanFits }
      assignments.append(Assignment(nodeID: node.id, firstLayer: first, endLayerExclusive: end, weightBytes: bytes))
      first = end
      remainingCapacity -= node.layerCapacityBytes
    }

    guard first == layerWeightBytes.count else { throw Failure.noContiguousPlanFits }
    let plan = Self(modelDigest: modelDigest, planDigest: digest(modelDigest: modelDigest, assignments: assignments),
      layerCount: layerWeightBytes.count, assignments: assignments)
    try plan.validate()
    return plan
  }

  func validate() throws {
    guard Self.validDigest(modelDigest), Self.validDigest(planDigest),
      (2...64).contains(assignments.count), (assignments.count...4096).contains(layerCount),
      Set(assignments.map(\.nodeID)).count == assignments.count else { throw Failure.invalidPlan }
    var nextLayer = 0
    for assignment in assignments {
      guard Self.validNodeID(assignment.nodeID), assignment.firstLayer == nextLayer,
        assignment.endLayerExclusive > assignment.firstLayer, assignment.endLayerExclusive <= layerCount,
        assignment.weightBytes > 0 else { throw Failure.invalidPlan }
      nextLayer = assignment.endLayerExclusive
    }
    guard nextLayer == layerCount, planDigest == Self.digest(modelDigest: modelDigest, assignments: assignments) else {
      throw Failure.invalidPlan
    }
  }

  func validates(_ header: DistributedActivationFrame.Header) -> Bool {
    guard header.modelDigest == modelDigest, header.planDigest == planDigest,
      assignments.indices.contains(header.fromRank), assignments.indices.contains(header.toRank),
      header.toRank == header.fromRank + 1 else { return false }
    let completed = assignments[header.fromRank]
    return header.firstLayer == completed.firstLayer && header.endLayerExclusive == completed.endLayerExclusive
  }

  static func validDigest(_ digest: String) -> Bool {
    digest.utf8.count == 64 && digest.utf8.allSatisfy { byte in
      (48...57).contains(byte) || (97...102).contains(byte)
    }
  }

  private static func digest(modelDigest: String, assignments: [Assignment]) -> String {
    var input = Data(modelDigest.utf8)
    for assignment in assignments {
      input.append(0)
      input.append(contentsOf: assignment.nodeID.utf8)
      input.append(0)
      input.append(contentsOf: String(assignment.firstLayer).utf8)
      input.append(0)
      input.append(contentsOf: String(assignment.endLayerExclusive).utf8)
      input.append(0)
      input.append(contentsOf: String(assignment.weightBytes).utf8)
    }
    return SHA256.hash(data: input).map { String(format: "%02x", $0) }.joined()
  }

  private static func validNodeID(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 128 && value.utf8.allSatisfy { byte in
      (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte) || byte == 45 || byte == 95
    }
  }
}

/// Supported activation encodings for bounded peer-to-peer pipeline frames.
enum DistributedActivationDType: String, Sendable, Codable {
  case float16
  case bfloat16
  case float32

  var bytesPerElement: UInt64 {
    switch self {
    case .float16, .bfloat16: 2
    case .float32: 4
    }
  }
}

/// A validated stage-to-stage activation frame. Payload bytes are raw little-endian MLX array
/// storage; they never contain prompts, task tools, provider credentials or filesystem paths.
struct DistributedActivationFrame: Sendable, Equatable {
  struct Header: Sendable, Equatable, Codable {
    let clusterID: String
    let generationID: String
    let modelDigest: String
    let planDigest: String
    let sequence: UInt64
    let fromRank: Int
    let toRank: Int
    let firstLayer: Int
    let endLayerExclusive: Int
    let dtype: DistributedActivationDType
    let shape: [UInt32]
    let payloadByteCount: UInt64
  }

  static let maximumHeaderBytes = 16 * 1024
  static let maximumPayloadBytes: UInt64 = 64 * 1024 * 1024
  static let maximumDimensions = 8
  static let maximumDimension: UInt32 = 1_048_576

  let header: Header
  let payload: Data

  enum Failure: Error, Equatable {
    case invalidIdentity
    case invalidRoute
    case invalidLayerRange
    case invalidShape
    case payloadTooLarge
    case payloadLengthMismatch
    case malformedFrame
    case headerTooLarge
  }

  func encoded() throws -> Data {
    try validate()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    let headerData = try encoder.encode(header)
    guard headerData.count <= Self.maximumHeaderBytes else { throw Failure.headerTooLarge }
    var prefix = UInt32(headerData.count).littleEndian
    var frame = Data(bytes: &prefix, count: MemoryLayout<UInt32>.size)
    frame.append(headerData)
    frame.append(payload)
    return frame
  }

  static func decode(_ frame: Data) throws -> Self {
    guard frame.count >= MemoryLayout<UInt32>.size else { throw Failure.malformedFrame }
    let headerLength = frame.prefix(MemoryLayout<UInt32>.size).withUnsafeBytes {
      UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self))
    }
    guard headerLength > 0, headerLength <= maximumHeaderBytes else { throw Failure.headerTooLarge }
    let headerEnd = MemoryLayout<UInt32>.size + Int(headerLength)
    guard headerEnd <= frame.count,
      let header = try? JSONDecoder().decode(Header.self, from: frame.subdata(in: 4..<headerEnd))
    else { throw Failure.malformedFrame }
    let payloadLength = frame.count - headerEnd
    guard UInt64(payloadLength) <= maximumPayloadBytes else { throw Failure.payloadTooLarge }
    try validate(header: header, payloadByteCount: UInt64(payloadLength))
    let value = Self(header: header, payload: frame.subdata(in: headerEnd..<frame.count))
    return value
  }

  func validate() throws {
    try Self.validate(header: header, payloadByteCount: UInt64(payload.count))
  }

  private static func validate(header: Header, payloadByteCount: UInt64) throws {
    guard validID(header.clusterID), validID(header.generationID),
      DistributedPipelinePlan.validDigest(header.modelDigest),
      DistributedPipelinePlan.validDigest(header.planDigest) else { throw Failure.invalidIdentity }
    // Bound before adding one so an untrusted Int.max rank cannot trap on overflow.
    guard (0..<63).contains(header.fromRank), header.toRank == header.fromRank + 1,
      header.toRank < 64,
      header.sequence > 0 else { throw Failure.invalidRoute }
    guard header.firstLayer >= 0, header.endLayerExclusive > header.firstLayer,
      header.endLayerExclusive <= 4096 else { throw Failure.invalidLayerRange }
    guard (1...Self.maximumDimensions).contains(header.shape.count),
      header.shape.allSatisfy({ $0 > 0 && $0 <= Self.maximumDimension }) else { throw Failure.invalidShape }

    var elements: UInt64 = 1
    for dimension in header.shape {
      let (next, overflow) = elements.multipliedReportingOverflow(by: UInt64(dimension))
      guard !overflow else { throw Failure.payloadTooLarge }
      elements = next
    }
    let (expected, overflow) = elements.multipliedReportingOverflow(by: header.dtype.bytesPerElement)
    guard !overflow, expected <= Self.maximumPayloadBytes else { throw Failure.payloadTooLarge }
    guard header.payloadByteCount == expected, payloadByteCount == expected else {
      throw Failure.payloadLengthMismatch
    }
  }

  private static func validID(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 128 && value.utf8.allSatisfy { byte in
      (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte) || byte == 45 || byte == 95
    }
  }
}

/// The coordinator's per-generation admission state. The network layer calls `begin` only after
/// every peer has authenticated and acknowledged the same model/plan; no prompt or activation is
/// admitted before that barrier.
actor DistributedPipelineAdmission {
  enum Failure: Error, Equatable {
    case invalidIdentity
    case peerMismatch
    case peersNotReady
    case alreadyStarted
    case notRunning
    case staleGeneration
    case planMismatch
    case outOfOrderActivation
    case sequenceOverflow
  }

  private let plan: DistributedPipelinePlan
  private let clusterID: String
  private let generationID: String
  private var readyNodeIDs: Set<String>
  private var nextSequenceByRoute: [UInt64: UInt64] = [:]
  private var running = false
  private var finished = false

  init(plan: DistributedPipelinePlan, clusterID: String, generationID: String) throws {
    guard Self.validID(clusterID), Self.validID(generationID) else { throw Failure.invalidIdentity }
    try plan.validate()
    self.plan = plan
    self.clusterID = clusterID
    self.generationID = generationID
    readyNodeIDs = [plan.assignments[0].nodeID]
  }

  func acknowledge(nodeID: String, modelDigest: String, planDigest: String) throws {
    guard !running, !finished,
      plan.assignments.dropFirst().contains(where: { $0.nodeID == nodeID }) else { throw Failure.peerMismatch }
    guard modelDigest == plan.modelDigest, planDigest == plan.planDigest else { throw Failure.peerMismatch }
    readyNodeIDs.insert(nodeID)
  }

  func begin() throws {
    guard !running, !finished else { throw Failure.alreadyStarted }
    guard readyNodeIDs == Set(plan.assignments.map(\.nodeID)) else { throw Failure.peersNotReady }
    running = true
  }

  /// Admits an activation once, in order, for this run and the immediately following rank.
  func admit(_ frame: DistributedActivationFrame) throws {
    guard running, !finished else { throw Failure.notRunning }
    try frame.validate()
    guard frame.header.clusterID == clusterID, frame.header.generationID == generationID else {
      throw Failure.staleGeneration
    }
    guard plan.validates(frame.header) else { throw Failure.planMismatch }
    let route = UInt64(frame.header.fromRank) << 32 | UInt64(frame.header.toRank)
    let expected = nextSequenceByRoute[route] ?? 1
    guard frame.header.sequence == expected else { throw Failure.outOfOrderActivation }
    let (next, overflow) = expected.addingReportingOverflow(1)
    guard !overflow else { throw Failure.sequenceOverflow }
    nextSequenceByRoute[route] = next
  }

  /// Cancellation is generation-scoped so an old peer failure cannot stop a later request.
  @discardableResult
  func cancel(generationID: String) -> Bool {
    guard generationID == self.generationID, !finished else { return false }
    running = false
    finished = true
    return true
  }

  private static func validID(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 128 && value.utf8.allSatisfy { byte in
      (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte) || byte == 45 || byte == 95
    }
  }
}
