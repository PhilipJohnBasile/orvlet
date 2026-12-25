// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The FLUX.2 Klein VAE's 2x2 latent patch transform, represented in MLX channels-last layout.

import MLX

enum Flux2KleinPatchLayoutRow1414 {
  /// `[B, H, W, C]` latents to `[B, (H/2)*(W/2), C*4]` tokens.
  static func pack(_ latents: MLXArray) -> MLXArray {
    precondition(latents.ndim == 4 && latents.dim(1) % 2 == 0 && latents.dim(2) % 2 == 0)
    let (batch, height, width, channels) = (latents.dim(0), latents.dim(1), latents.dim(2), latents.dim(3))
    return latents.reshaped(batch, height / 2, 2, width / 2, 2, channels)
      .transposed(0, 1, 3, 5, 2, 4)
      .reshaped(batch, height / 2 * (width / 2), channels * 4)
  }

  /// `[B, (H/2)*(W/2), C*4]` tokens to `[B, H, W, C]` latents.
  static func unpack(_ tokens: MLXArray, height: Int, width: Int, channels: Int) -> MLXArray {
    precondition(height > 0 && width > 0 && height % 2 == 0 && width % 2 == 0 && channels > 0)
    let (batch, rows, columns) = (tokens.dim(0), height / 2, width / 2)
    precondition(tokens.ndim == 3 && tokens.dim(1) == rows * columns && tokens.dim(2) == channels * 4)
    return tokens.reshaped(batch, rows, columns, channels, 2, 2)
      .transposed(0, 1, 4, 2, 5, 3)
      .reshaped(batch, height, width, channels)
  }
}
