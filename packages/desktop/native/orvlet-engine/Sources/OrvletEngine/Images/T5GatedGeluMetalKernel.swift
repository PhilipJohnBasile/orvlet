// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN

/// Fuses the T5 gated-GELU activation and gate multiply in the FLUX prompt encoder.
///
/// The MSL kernel uses one 128-thread group and four adjacent elements per thread. This keeps the
/// two projection reads and one result write in a single pass for the large fixed-width feed-forward
/// tensors, while small or unsupported inputs keep MLX Swift's upstream expression.
enum T5GatedGeluMetalKernel {
  static let minimumElementCount = 4_096
  private static let vectorWidth = 4
  private static let threadGroupSize = 128

  /// Counts fused dispatches recorded by the task that installed it. Tests only; never persisted or sent.
  final class Probe: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var dispatches: Int { lock.withLock { count } }
    fileprivate func record() { lock.withLock { count += 1 } }
  }

  /// Tests only: observes this task's fused dispatches. Production never installs one.
  @TaskLocal static var probe: Probe?
  /// Tests only: keep MLX Swift's upstream expression so a real checkpoint can be compared with and
  /// without the kernel in one process. Production never sets it.
  @TaskLocal static var upstreamOnly = false

  private static let kernel = MLXFast.metalKernel(
    name: "orvlet_t5_gated_gelu",
    inputNames: ["gate", "up"],
    outputNames: ["out"],
    source: """
      uint base = thread_position_in_grid.x * 4;
      int count = 1;
      for (int axis = 0; axis < gate_ndim; ++axis) {
        count *= gate_shape[axis];
      }
      for (uint lane = 0; lane < 4; ++lane) {
        uint index = base + lane;
        if (index < uint(count)) {
          float x = float(gate[index]);
          float y = float(up[index]);
          // Saturate before tanh: under MLX 0.32's fast-math Metal compilation, tanh(z) is
          // evaluated through exp(2z), which overflows to inf for z beyond about 44 and yields
          // inf/inf = NaN (observed for gate >= 10.5; real T5-XXL gate rows exceed that, which
          // NaN-poisoned every FLUX prompt embedding). tanh(16) rounds to exactly 1 in float32,
          // so clamping the argument changes nothing at float32 precision, and past |x| = 20 the
          // GELU factor itself has saturated (x for x > 0, 0 for x < 0).
          float gelu;
          if (x >= 20.0f) {
            gelu = x;
          } else if (x <= -20.0f) {
            gelu = -0.0f;
          } else {
            float x2 = x * x;
            float z = clamp(0.7978845608028654f * (x + 0.044715f * x * x2), -16.0f, 16.0f);
            gelu = 0.5f * x * (1.0f + tanh(z));
          }
          out[index] = T(gelu * y);
        }
      }
      """,
    ensureRowContiguous: true)

  static func apply(_ gate: MLXArray, _ up: MLXArray,
    activation: (MLXArray) -> MLXArray = geluApproximate) -> MLXArray {
    guard !upstreamOnly, gate.shape == up.shape, gate.dtype == up.dtype,
      [.float32, .float16, .bfloat16].contains(gate.dtype),
      gate.size >= minimumElementCount, gate.size <= Int(Int32.max),
      Device.defaultDevice().deviceType == .gpu
    else {
      return activation(gate) * up
    }

    let gridWidth = gate.size / vectorWidth + (gate.size % vectorWidth == 0 ? 0 : 1)
    let outputs = kernel(
      [gate, up],
      template: [("T", gate.dtype)],
      grid: (gridWidth, 1, 1),
      threadGroup: (threadGroupSize, 1, 1),
      outputShapes: [gate.shape],
      outputDTypes: [gate.dtype])
    guard let output = outputs.first else {
      return activation(gate) * up
    }
    probe?.record()
    return output
  }
}
