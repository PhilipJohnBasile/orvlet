// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Hidden-state / feature capture for LiLiCorr drafting (row 2147,
/// specs/orvlet-engine-lilicorr-row-2147.md).
///
/// The capture hook reads the target's hidden states at the configured capture layers and stacks
/// them into one feature vector the draft head's grouped convolution consumes. This is the
/// Foundation-only half: it validates that the captured states line up with the plan and the
/// target's width, and it exposes the feature. The Metal grouped convolution (`nh_lili.metal` in
/// the reference implementation) is the real-weight half and is not built here.
extension NativeLiLiCorr {
  /// One captured feature: the hidden states at each capture layer, in layer order, plus the
  /// per-layer slice geometry so a caller can recover any layer's contribution.
  struct CapturedFeatures: Sendable, Equatable {
    let layerIDs: [Int]
    let layerWidth: Int
    let values: [Double]

    var featureWidth: Int { values.count }

    /// The hidden-state slice one capture layer contributed, or nil for a layer this capture does
    /// not include.
    func slice(at layer: Int) -> [Double]? {
      guard let index = layerIDs.firstIndex(of: layer) else { return nil }
      let start = index * layerWidth
      guard start >= 0, start + layerWidth <= values.count else { return nil }
      return Array(values[start ..< (start + layerWidth)])
    }
  }

  /// Stacks hidden states at the capture layers into one feature. Every capture layer must
  /// contribute exactly `targetHiddenSize` values, and the resulting feature must line up with the
  /// head's grouped convolution (its width divides the group count). Values are appended in layer
  /// order, so the feature is the concatenation of the capture layers' states.
  static func capture(
    hiddenStates: [Int: [Double]],
    plan: CapturePlan,
    targetHiddenSize: Int,
    convolutionGroups: Int
  ) throws -> CapturedFeatures {
    guard targetHiddenSize > 0 else {
      throw refusal("the target hidden size must be positive")
    }
    guard convolutionGroups > 0 else {
      throw refusal("the head's convolution group count must be positive")
    }
    var values: [Double] = []
    values.reserveCapacity(plan.layerIDs.count * targetHiddenSize)
    for layer in plan.layerIDs {
      guard let state = hiddenStates[layer] else {
        throw refusal("capture layer \(layer) has no hidden state")
      }
      guard state.count == targetHiddenSize else {
        throw refusal("capture layer \(layer) is \(state.count) wide; the target is \(targetHiddenSize)")
      }
      values.append(contentsOf: state)
    }
    guard values.count.isMultiple(of: convolutionGroups) else {
      throw refusal(
        "the \(values.count)-wide feature does not divide the head's \(convolutionGroups) convolution groups")
    }
    return CapturedFeatures(layerIDs: plan.layerIDs, layerWidth: targetHiddenSize, values: values)
  }

  private static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}
