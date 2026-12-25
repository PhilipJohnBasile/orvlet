// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// FLUX.2 Klein's empirical image-token/step FlowMatch shift, kept separate from FLUX.1's
// checkpoint-linear dynamic shift.

import Foundation

struct Flux2KleinScheduleRow1414: Sendable, Equatable {
  let sigmas: [Float]

  init(steps: Int, imageTokens: Int, configuration: [String: Any]) throws {
    guard (1...50).contains(steps), imageTokens > 0 else {
      throw ImageModelFailure.invalidModel("The FLUX.2 Klein schedule needs 1–50 steps and at least one image token.")
    }
    guard configuration["_class_name"] as? String == "FlowMatchEulerDiscreteScheduler" else {
      throw ImageModelFailure.invalidModel("FLUX.2 Klein requires the FlowMatchEulerDiscreteScheduler.")
    }
    let disabledScheduleOptions = [
      "use_beta_sigmas", "use_exponential_sigmas", "use_karras_sigmas", "invert_sigmas", "stochastic_sampling",
    ]
    guard configuration["use_dynamic_shifting"] as? Bool == true,
      configuration["time_shift_type"] as? String == "exponential",
      disabledScheduleOptions.allSatisfy({ configuration[$0] as? Bool == false }) else {
      throw ImageModelFailure.invalidModel("The FLUX.2 Klein scheduler configuration uses an unsupported sigma schedule.")
    }

    let mu = Self.empiricalMu(imageSequenceLength: imageTokens, steps: steps)
    let step = steps == 1 ? 0 : (1 / Double(steps) - 1) / Double(steps - 1)
    var values = (0 ..< steps).map { index -> Double in
      let sigma = index == steps - 1 ? 1 / Double(steps) : 1 + Double(index) * step
      // The Klein checkpoint config selects the exponential time shift.
      let expMu = exp(mu)
      return expMu / (expMu + (1 / sigma - 1))
    }
    values.append(0)
    sigmas = values.map(Float.init)
  }

  var steps: Int { sigmas.count - 1 }

  static func empiricalMu(imageSequenceLength: Int, steps: Int) -> Double {
    let a1 = 8.73809524e-05, b1 = 1.89833333
    let a2 = 0.00016927, b2 = 0.45666666
    if imageSequenceLength > 4300 { return a2 * Double(imageSequenceLength) + b2 }
    let at200 = a2 * Double(imageSequenceLength) + b2
    let at10 = a1 * Double(imageSequenceLength) + b1
    let slope = (at200 - at10) / 190
    let intercept = at200 - 200 * slope
    return slope * Double(steps) + intercept
  }
}
