// SPDX-License-Identifier: MIT
// Copyright © 2023 Apple Inc.
// Adapted from experimental single-sort packing, revision
// 32e45d197aa6676d87d09e97793d5b0cd1597ce1. See SingleSortMoE-LICENSE.txt.
// Modified by Orvlet: bounded Swift admission, explicit training/residency and per-call instrumentation.

import Foundation
import MLX

enum NativeMoEPrefillPacking {
  static func resolveEnabled(environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
    guard let raw = environment["ORVLET_ENGINE_SINGLE_SORT_MOE"] else {
      return false
    }
    let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return normalized == "1" || normalized == "true"
  }

  nonisolated(unsafe) static var enabled: Bool = resolveEnabled()
  static var isEnabled: Bool { enabled }

  struct Result {
    let input: MLXArray
    let ids: MLXArray
    let order: MLXArray
    let inverse: MLXArray
    let sortInvocations: Int
  }

  // Integer word copies preserve signed zero and NaN payloads without float conversions.
  static let source = """
    uint column = thread_position_in_grid.x;
    uint row = thread_position_in_grid.y;
    if (row >= order_shape[0] || column >= bits_shape[1]) return;
    uint original = order[row];
    packed[row * bits_shape[1] + column] = bits[(original / TopK) * bits_shape[1] + column];
    if (column == 0) {
      sorted_ids[row] = experts[original];
      inverse[original] = row;
    }
    """

  private static let kernel = MLXFast.metalKernel(
    name: "orvlet_moe_single_sort_pack_v1",
    inputNames: ["bits", "experts", "order"],
    outputNames: ["packed", "sorted_ids", "inverse"], source: source)

  /// Nil is an admission refusal, before any candidate sort or dispatch.
  static func pack(
    _ input: MLXArray, indices: MLXArray, layout: NativeMoEPrefillPackingPolicy.Layout,
    training: Bool, enabled: Bool = NativeMoEPrefillPacking.enabled,
    sort: (MLXArray) -> MLXArray = { argSort($0) }
  ) -> Result? {
    guard enabled, !training, input.ndim == 2, indices.ndim == 2, input.dim(0) == indices.dim(0),
      input.dtype == .float16 || input.dtype == .bfloat16 || input.dtype == .float32
    else { return nil }
    let width = input.dim(1), routes = indices.dim(1), pairs = indices.size
    guard NativeMoEPrefillPackingPolicy.admits(
      layout: layout, enabled: enabled, training: training, gpu: Device.defaultDevice().deviceType == .gpu,
      tokens: input.dim(0), routes: routes, width: width,
      payloadBits: input.dtype == .float32 ? 32 : 16, uint32Indices: indices.dtype == .uint32
    ) else { return nil }
    var sortInvocations = 0
    let ids = indices.flattened()
    let order = sort(ids)
    sortInvocations += 1
    precondition(order.dtype == .uint32 && order.shape == ids.shape,
      "MoE packing requires the uint32 expert-sort permutation")
    let words: DType = input.dtype == .float32 ? .uint32 : .uint16
    let outputs = kernel(
      [input.contiguous().view(dtype: words), ids, order], template: [("TopK", routes)],
      grid: (((width + 255) / 256) * 256, pairs, 1), threadGroup: (256, 1, 1),
      outputShapes: [[pairs, width], [pairs], [pairs]], outputDTypes: [words, .uint32, .uint32])
    return Result(input: outputs[0].view(dtype: input.dtype), ids: outputs[1], order: order,
      inverse: outputs[2], sortInvocations: sortInvocations)
  }
}
