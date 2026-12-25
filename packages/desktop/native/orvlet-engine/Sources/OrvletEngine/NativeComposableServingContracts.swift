// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

enum NativeFWHTRotation {
  static func apply(_ input: MLXArray) throws -> MLXArray {
    guard input.ndim > 0, [.float32, .float16, .bfloat16].contains(input.dtype) else {
      throw servingInvalid("FWHT requires a floating-point tensor with a head dimension.")
    }
    let width = input.dim(-1)
    let maximum = input.dtype == .float32 ? 8192 : 16384
    guard width > 0, width <= maximum, width.nonzeroBitCount == 1 else {
      throw servingInvalid("FWHT head width must be a supported power of two.")
    }
    return width == 1 ? input : hadamardTransform(input)
  }
}

struct AVMPMemoryPoolPlanner: Sendable {
  struct Allocation: Equatable, Sendable {
    let kvPages: UInt64
    let recurrentSlots: UInt64
    let kvReservedBytes: UInt64
    let recurrentReservedBytes: UInt64
  }

  let kvBudget: UInt64
  let recurrentBudget: UInt64
  let pageTokens: UInt64
  let kvBytesPerToken: UInt64
  let recurrentBytesPerSlot: UInt64

  /// Plan against independent pools. Each sequence rounds its own KV count up to whole pages.
  func plan(sequences: [UInt64], recurrentSlots: UInt64) throws -> Allocation {
    guard pageTokens > 0, kvBytesPerToken > 0, recurrentSlots <= UInt64(sequences.count),
      recurrentSlots == 0 || recurrentBytesPerSlot > 0 else {
      throw servingInvalid("AVMP pool geometry or slot count is invalid.")
    }
    var pages: UInt64 = 0
    for tokens in sequences {
      let count = tokens / pageTokens + (tokens.isMultiple(of: pageTokens) ? 0 : 1)
      let (total, overflow) = pages.addingReportingOverflow(count)
      guard !overflow else { throw servingInvalid("AVMP KV page count overflowed.") }
      pages = total
    }
    let kv = try LocalMLXModel.checkedProduct([pages, pageTokens, kvBytesPerToken])
    let recurrent = try LocalMLXModel.checkedProduct([recurrentSlots, recurrentBytesPerSlot])
    guard kv <= kvBudget, recurrent <= recurrentBudget else {
      throw servingInvalid("AVMP allocation exceeds its independent KV or recurrent budget.")
    }
    return Allocation(kvPages: pages, recurrentSlots: recurrent, kvReservedBytes: kv, recurrentReservedBytes: recurrent)
  }
}

struct DraftCalibrationPolicy: Equatable, Sendable {
  static let range: ClosedRange<Float> = 0.4...0.6
  let temperature: Float

  init(temperature: Float, clamp: Bool = false, strictToolJSON: Bool,
    strictToolJSONRegressionPassed: Bool = false
  ) throws {
    guard temperature.isFinite, clamp || Self.range.contains(temperature) else {
      throw servingInvalid("Draft calibration temperature must be within 0.4 to 0.6.")
    }
    guard !strictToolJSON || strictToolJSONRegressionPassed else {
      throw servingInvalid("Draft calibration needs strict tool JSON regression evidence for this route.")
    }
    self.temperature = min(max(temperature, Self.range.lowerBound), Self.range.upperBound)
  }
}

struct TraversalVerificationContract: Sendable {
  let parents: [Int]

  init(parents: [Int]) throws {
    _ = try NativeTreeWYTwigGDN.Topology(parent: parents)
    self.parents = parents
  }

  /// A verifier publishes only an uninterrupted path from the root, in commit order.
  func acceptedNode(for traversal: [Int]) throws -> Int? {
    var previous = -1
    for node in traversal {
      guard parents.indices.contains(node), parents[node] == previous else {
        throw servingInvalid("Traversal verification can commit only one contiguous rooted branch.")
      }
      previous = node
    }
    return traversal.last
  }
}

struct TreeWYServingAdapter: Sendable {
  struct PrefixIdentity: Hashable, Sendable {
    let model: String
    let tokenizer: String
    let profile: String
    let codec: String
    let tokenIDs: [Int]
  }

  let verification: TraversalVerificationContract
  let prefix: PrefixIdentity

  init(parents: [Int], prefix: PrefixIdentity, stateLayout: String) throws {
    guard stateLayout == "treewy-key-major-gdn", !prefix.model.isEmpty,
      !prefix.tokenizer.isEmpty, !prefix.profile.isEmpty, !prefix.codec.isEmpty,
      prefix.tokenIDs.allSatisfy({ $0 >= 0 }) else {
      throw servingInvalid("TreeWY requires key-major GDN and a complete radix cache identity.")
    }
    verification = try TraversalVerificationContract(parents: parents)
    self.prefix = prefix
  }
}

private func servingInvalid(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_input", message: message)
}
