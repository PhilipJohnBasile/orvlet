// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX

/// Row 2400: evaluated tensors that cross a Swift concurrency boundary are snapshotted with
/// mlx-swift's immutable `MaterializedArray` instead of being copied into `[Float]`.
///
/// `MLXArray` is lazy and mutable, so it is not `Sendable`. `MaterializedArray` evaluates once,
/// seals mutation and is `@unchecked Sendable`, which lets the pipeline reference comparison hand
/// the same logits to `LLMUserContainer.perform` without a lossy float copy.
enum EngineMaterializedTensorsRow2400 {
  /// Evaluates every array (one MLX eval for the batch) and returns immutable snapshots.
  static func snapshot(_ arrays: [MLXArray]) -> [MaterializedArray] {
    MLX.materialize(arrays)
  }
}
