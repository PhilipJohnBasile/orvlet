// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLLM
import MLXLMCommon

/// MiniMax-M2 checkpoints report `model_type: minimax_m2`; mlx-lm runs them on its `minimax` module
/// (its `REMAP_MODEL_TYPE` table maps `minimax_m2` to `minimax`). The pinned MLX Swift LM ships that same
/// port under `minimax`, so the engine registers the M2 spelling for it (row 2915,
/// specs/model-families-minimax-kimi-row2915.md). The checkpoint's own config must carry the geometry
/// the port needs (`rotary_dim`, `shared_intermediate_size`); one that lacks it fails the decode.
enum NativeMiniMaxM2ArchitectureRegistration {
  private static let registration = Task {
    await LLMTypeRegistry.shared.registerModelType("minimax_m2") { data in
      let configuration = try JSONDecoder().decode(MiniMaxConfiguration.self, from: data)
      return MiniMaxModel(configuration)
    }
  }

  static func register() async { await registration.value }
}
