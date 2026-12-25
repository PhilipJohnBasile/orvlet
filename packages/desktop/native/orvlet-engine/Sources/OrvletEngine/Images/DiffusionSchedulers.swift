// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The two samplers the supported families ship with, following diffusers (Apache-2.0):
// `FlowMatchEulerDiscreteScheduler` for FLUX and `DPMSolverMultistepScheduler` (DPM-Solver++ 2M,
// the default of Stable Diffusion checkpoints such as segmind/tiny-sd) for Stable Diffusion.
// Foundation only, so the schedules are unit-tested without a GPU.

import Foundation

/// FLUX's schedule: sigmas from 1 down to 1/steps, optionally shifted, then 0.
struct FlowMatchSchedule: Sendable, Equatable {
  let sigmas: [Float]

  /// - Parameters:
  ///   - imageTokens: packed latent tokens (`(H/16)·(W/16)`), for the resolution-dependent shift.
  ///   - configuration: `scheduler/scheduler_config.json`.
  init(steps: Int, imageTokens: Int, configuration: [String: Any]) {
    precondition(steps >= 1)
    // numpy's linspace(1, 1/steps, steps): start + index·step, the last value exact.
    let step = steps == 1 ? 0 : (1 / Double(steps) - 1) / Double(steps - 1)
    var sigmas = (0 ..< steps).map { index -> Double in
      index == steps - 1 ? 1 / Double(steps) : 1 + Double(index) * step
    }
    if configuration["use_dynamic_shifting"] as? Bool ?? false {
      let baseLength = Double(configuration["base_image_seq_len"] as? Int ?? 256)
      let maxLength = Double(configuration["max_image_seq_len"] as? Int ?? 4096)
      let baseShift = configuration["base_shift"] as? Double ?? 0.5
      let maxShift = configuration["max_shift"] as? Double ?? 1.15
      let slope = (maxShift - baseShift) / (maxLength - baseLength)
      let mu = Double(imageTokens) * slope + (baseShift - slope * baseLength)
      sigmas = sigmas.map { exp(mu) / (exp(mu) + (1 / $0 - 1)) }
    } else {
      let shift = configuration["shift"] as? Double ?? 1
      sigmas = sigmas.map { shift * $0 / (1 + (shift - 1) * $0) }
    }
    // diffusers keeps the schedule in float32.
    self.sigmas = sigmas.map(Float.init) + [0]
  }

  var steps: Int { sigmas.count - 1 }
}

/// DPM-Solver++ (2M, midpoint) with a final sigma of zero, as diffusers configures it for
/// Stable Diffusion checkpoints (`solver_order: 2`, `lower_order_final: true`).
struct DPMSolverSchedule: Sendable, Equatable {
  /// Integer training timesteps, highest first.
  let timesteps: [Int]
  /// Noise levels `sqrt((1 − ᾱ) / ᾱ)` at those timesteps, then 0.
  let sigmas: [Double]

  init(steps: Int, configuration: [String: Any]) throws {
    let trainSteps = configuration["num_train_timesteps"] as? Int ?? 1000
    let start = configuration["beta_start"] as? Double ?? 0.00085
    let end = configuration["beta_end"] as? Double ?? 0.012
    let schedule = configuration["beta_schedule"] as? String ?? "scaled_linear"
    let prediction = configuration["prediction_type"] as? String ?? "epsilon"
    guard prediction == "epsilon" else {
      throw ImageModelFailure.invalidModel("This Stable Diffusion checkpoint predicts \(prediction); the Orvlet Engine supports epsilon prediction.")
    }
    guard (1...trainSteps).contains(steps) else { throw ImageModelFailure.invalidModel("Too many steps for this scheduler.") }
    let betas: [Double]
    switch schedule {
    case "scaled_linear":
      betas = (0 ..< trainSteps).map { index in
        let t = trainSteps == 1 ? 0 : Double(index) / Double(trainSteps - 1)
        let root = start.squareRoot() + t * (end.squareRoot() - start.squareRoot())
        return root * root
      }
    case "linear":
      betas = (0 ..< trainSteps).map { start + Double($0) / Double(max(trainSteps - 1, 1)) * (end - start) }
    default:
      throw ImageModelFailure.invalidModel("The beta schedule \(schedule) is not supported.")
    }
    var product = 1.0
    let alphasCumulative = betas.map { beta -> Double in product *= 1 - beta; return product }
    // "linspace" spacing: round(linspace(0, T − 1, steps + 1)) reversed, the last (0) dropped.
    let spacing = configuration["timestep_spacing"] as? String ?? "linspace"
    guard spacing == "linspace" || spacing == "leading" || spacing == "trailing" else {
      throw ImageModelFailure.invalidModel("The timestep spacing \(spacing) is not supported.")
    }
    var timesteps: [Int]
    switch spacing {
    case "leading":
      let ratio = trainSteps / (steps + 1)
      let offset = configuration["steps_offset"] as? Int ?? 0
      timesteps = (0 ..< steps + 1).map { $0 * ratio }.reversed().dropLast().map { $0 + offset }
    case "trailing":
      let ratio = Double(trainSteps) / Double(steps)
      timesteps = stride(from: Double(trainSteps), to: 0, by: -ratio).map { Int($0.rounded()) - 1 }
    default:
      // numpy's linspace(0, T − 1, steps + 1): index·step, the last value exact; round half to even.
      let step = Double(trainSteps - 1) / Double(steps)
      timesteps = (0 ... steps).map { index in
        (index == steps ? Double(trainSteps - 1) : Double(index) * step).rounded(.toNearestOrEven)
      }.reversed().dropLast().map { Int($0) }
    }
    self.timesteps = timesteps
    sigmas = timesteps.map { ((1 - alphasCumulative[$0]) / alphasCumulative[$0]).squareRoot() } + [0]
  }

  var steps: Int { timesteps.count }

  static func alphaSigma(_ sigma: Double) -> (alpha: Double, sigma: Double) {
    let alpha = 1 / (sigma * sigma + 1).squareRoot()
    return (alpha, sigma * alpha)
  }

  static func lambda(_ sigma: Double) -> Double {
    let (alpha, s) = alphaSigma(sigma)
    return log(alpha) - log(s)
  }

  /// The coefficients of one update `x_next = a·x + b·x0 + c·(x0 − x0_previous)`.
  /// - Parameters:
  ///   - index: the step (0-based).
  ///   - secondOrder: whether a previous `x0` prediction exists and the second-order formula applies.
  func coefficients(index: Int, secondOrder: Bool) -> (sample: Double, current: Double, difference: Double) {
    let sigmaS = sigmas[index], sigmaT = sigmas[index + 1]
    let (alphaT, sT) = Self.alphaSigma(sigmaT)
    let (_, sS) = Self.alphaSigma(sigmaS)
    if sigmaT == 0 { return (0, 1, 0) }
    let h = Self.lambda(sigmaT) - Self.lambda(sigmaS)
    let sample = sT / sS
    let current = -alphaT * (exp(-h) - 1)
    guard secondOrder, index > 0 else { return (sample, current, 0) }
    let h0 = Self.lambda(sigmaS) - Self.lambda(sigmas[index - 1])
    let r0 = h0 / h
    return (sample, current, current * 0.5 / r0)
  }

  /// Whether step `index` may use the second-order update (diffusers' `lower_order_final` rules).
  func usesSecondOrder(index: Int) -> Bool {
    guard index > 0 else { return false }
    let last = index == steps - 1
    return !(last && (steps < 15 || sigmas[index + 1] == 0))
  }
}
