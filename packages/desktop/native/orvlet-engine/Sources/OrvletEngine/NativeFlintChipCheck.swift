// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Unverified-chip fallback (specs/orvlet-engine-flint-chip-row-2185.md). Flint's fast paths (mixed 8-bit KV, banded sliding prefill,
/// the kernel's causal mode, the shared sampling sort) were verified on the GPU architectures listed in `verifiedArchitectures`.
/// On any other chip the model runs a short parity check at load: fast against native on one fixed prompt. If the outputs agree
/// the fast paths stay on; if they differ the native paths take over and the load says why; if even the native path gives
/// non-finite logits the load is refused with an error naming the chip.
enum NativeFlintChipCheck {
  enum Outcome: Equatable, Sendable {
    /// A chip the fast paths were verified on: no check needed.
    case verifiedChip(String)
    /// An unverified chip whose fast paths matched the native ones.
    case checkedAndKept(chip: String, relativeDifference: Float)
    /// An unverified chip whose fast paths differed: the native paths are in use.
    case fellBack(chip: String, relativeDifference: Float)
  }

  /// Architectures (`GPU.deviceInfo().architecture`) the paths were verified on: the M5 Max the Flint rows were proven on.
  static let verifiedArchitectures: Set<String> = ["applegpu_g17s"]
  /// Relative largest-logit difference allowed between fast and native paths (8-bit KV alone is under 5 % on the real weights).
  static let tolerance: Float = 0.15
  static let promptTokens = 640
}

extension NativeFlintModel {
  /// Runs the load-time check. `chip` and `force` exist for tests; `injectFault` damages the fast path to prove the fallback.
  func verifyChipParity(chip: String = GPU.deviceInfo().architecture, force: Bool = false, injectFault: Bool = false) throws
    -> NativeFlintChipCheck.Outcome {
    if !force, NativeFlintChipCheck.verifiedArchitectures.contains(chip) { return .verifiedChip(chip) }
    let vocabulary = configuration.vocabularySize
    let tokens = (0..<NativeFlintChipCheck.promptTokens).map { Int32(($0 * 7919 + 13) % max(2, vocabulary - 1) + 1) }
    func last(fast: Bool) throws -> MLXArray {
      quantizesFullAttentionKV = fast
      options.bandedWindowPrefill = fast
      options.bandedMinimumQueries = 0
      options.bandBlock = 128
      options.explicitFullMask = !fast
      let cache = try newCache(parameters: nil)
      var out = MLXArray(0)
      var position = 0
      while position < tokens.count {
        let end = min(tokens.count, position + 320)
        out = self(MLXArray(Array(tokens[position..<end]))[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
        eval(out)
        position = end
      }
      return injectFault && fast ? out * 1.5 + 3 : out
    }
    defer { options.bandedMinimumQueries = 2048; options.bandBlock = 512 }
    let native = try last(fast: false)
    guard isFinite(native).all().item(Bool.self) else {
      throw CoreFailure(code: "unsupported_chip", message: "This GPU (\(chip)) gives non-finite logits for Flint on the native path, so Flint is not run on it. Report the chip name.")
    }
    let fast = try last(fast: true)
    let scale = abs(native).max().item(Float.self) + 1e-6
    let difference = abs(native - fast).max().item(Float.self) / scale
    let agrees = isFinite(fast).all().item(Bool.self) && difference <= NativeFlintChipCheck.tolerance
      && argMax(native, axis: -1).item(Int.self) == argMax(fast, axis: -1).item(Int.self)
    if agrees {
      quantizesFullAttentionKV = true; options.bandedWindowPrefill = true; options.explicitFullMask = false
      return .checkedAndKept(chip: chip, relativeDifference: difference)
    }
    quantizesFullAttentionKV = false; options.bandedWindowPrefill = false; options.explicitFullMask = false
    return .fellBack(chip: chip, relativeDifference: difference)
  }
}
