// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Serving settings for Recursive Flint's `flint-int4-q4_1.gguf` through the bundled llama.cpp (row 2173,
/// specs/flint-model-library.md, "llama.cpp fallback"). The values are the ones the model card documents for
/// llama-server: `--jinja`, flash attention, an f16 KV cache, `-b 256 -ub 128`, and `--swa-full` unset.
struct FlintGGUFServingProfile: Equatable, Sendable {
  let jinjaTemplate = true
  let flashAttention = true
  let keyValueCacheType = "f16"
  let batchTokens = 256
  let microBatchTokens = 128
  /// Never enabled: with Flint's 35 sliding-window layers it keeps the whole context for every layer.
  let swaFull = false

  /// A Flint GGUF is recognised by its file name (`flint-int4-q4_1.gguf` and variants) or by the architecture.
  static func applies(fileName: String, architecture: String?) -> Bool {
    architecture?.lowercased() == "flint" || fileName.lowercased().hasPrefix("flint-")
  }

  /// The settings for a model, or nil when the model is not Flint. A request for `--swa-full` is refused.
  static func resolve(fileName: String, architecture: String?, requestedSwaFull: Bool) throws -> FlintGGUFServingProfile? {
    guard applies(fileName: fileName, architecture: architecture) else { return nil }
    if requestedSwaFull {
      throw CoreFailure(code: "swa_full_not_supported",
        message: "--swa-full is refused for \(fileName): Flint's sliding-window layers would keep the whole context in memory. Leave it unset.")
    }
    return FlintGGUFServingProfile()
  }

  /// Applies the documented compute settings where the load did not choose its own.
  func apply(to profile: inout NativeLoadProfile) {
    if profile.flashAttention == nil { profile.flashAttention = flashAttention ? .on : .off }
    if profile.prefillChunk == nil { profile.prefillChunk = batchTokens }
  }

  /// The llama-server style flags this profile stands for (for display and tests).
  var flags: [String] { ["--jinja", "--flash-attn", "on", "--cache-type-k", keyValueCacheType, "--cache-type-v", keyValueCacheType, "-b", String(batchTokens), "-ub", String(microBatchTokens)] }
}
