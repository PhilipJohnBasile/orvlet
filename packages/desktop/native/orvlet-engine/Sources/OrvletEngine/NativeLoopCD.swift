// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

struct NativeLoopCDConfig: Hashable, Sendable {
  let loopcd: Bool
  let maxStrength: Double

  init(loopcd: Bool = false, loopcd_max_strength: Double = 0.5) throws {
    guard (0...2).contains(loopcd_max_strength) else {
      throw CoreFailure(code: "invalid_input", message: "LoopCD strength must be finite and between zero and two.")
    }
    self.loopcd = loopcd
    self.maxStrength = loopcd_max_strength
  }

  func resolving(loopcd: Bool?, loopcd_max_strength: Double?) throws -> Self {
    try Self(loopcd: loopcd ?? self.loopcd, loopcd_max_strength: loopcd_max_strength ?? maxStrength)
  }
}

struct NativeLoopCDContract {
  enum DraftMethod { case plain, mtp, dspark }
  let config: NativeLoopCDConfig
  let contrastsVerifiedTarget: Bool
  let retainsAlignedPrefixRows: Bool
  let isolatesBatchRows: Bool

  func validateComposition(draftMethod: DraftMethod, prefixCaching: Bool, continuousBatching: Bool) throws {
    guard config.loopcd && config.maxStrength > 0 else { return }
    guard draftMethod == .plain || contrastsVerifiedTarget,
      !prefixCaching || retainsAlignedPrefixRows, !continuousBatching || isolatesBatchRows
    else { throw CoreFailure(code: "invalid_input", message: "LoopCD lacks aligned target pass logits for this execution mode.") }
  }

  static func applyContrastiveLogits(finalLogits: [Float], earlierLogits: [Float], config: NativeLoopCDConfig) throws -> [Float] {
    guard finalLogits.count >= 2, finalLogits.allSatisfy(\.isFinite) else {
      throw CoreFailure(code: "invalid_input", message: "LoopCD requires a finite target vocabulary row.")
    }
    guard config.loopcd && config.maxStrength > 0 else { return finalLogits }
    guard earlierLogits.count == finalLogits.count, earlierLogits.allSatisfy(\.isFinite) else {
      throw CoreFailure(code: "invalid_input", message: "LoopCD requires matching finite pass rows.")
    }
    var peak = -Double.infinity
    var runnerUp = peak
    for logit in finalLogits {
      let value = Double(logit)
      if value >= peak {
        runnerUp = peak
        peak = value
      } else {
        runnerUp = max(runnerUp, value)
      }
    }
    let mass = finalLogits.reduce(0.0) { $0 + exp(Double($1) - peak) }
    let margin = -expm1(runnerUp - peak) / mass
    let strength = config.maxStrength * (1 - margin)
    return try zip(finalLogits, earlierLogits).map { final, earlier in
      let guided = Float(Double(final) + strength * (Double(final) - Double(earlier)))
      guard guided.isFinite else { throw CoreFailure(code: "invalid_input", message: "LoopCD logit overflow.") }
      return guided
    }
  }
}
