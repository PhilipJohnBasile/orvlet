// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Copyright 2025 Zhejiang University Team and The HuggingFace Team. All rights reserved.
// PNDM math follows the Apache-2.0 Diffusers implementation:
// https://github.com/huggingface/diffusers/blob/v0.40.0/src/diffusers/schedulers/scheduling_pndm.py
// Original skip-PRK PLMS coefficients. Tensor history belongs to each pipeline call.
import Foundation
import CoreFoundation

struct HF2000PNDMSchedule: Sendable {
  enum Mixture: String, Sendable {
    case first, startupAverage, adamsBashforth2, adamsBashforth3, adamsBashforth4
  }
  struct Update: Sendable {
    let appendPrediction: Bool
    let retainPreviousPredictions: Int
    let saveStartupSample: Bool
    let restoreStartupSample: Bool
    let mixture: Mixture
    let effectiveTimestep: Int
    let previousTimestep: Int
    let sampleCoefficient: Float
    let deltaAlpha: Float
    let epsilonDenominator: Float
  }

  let inferenceSteps: Int
  let stepRatio: Int
  let timesteps: [Int]
  let alphasCumulative: [Float]
  let finalAlpha: Float

  init(steps: Int, configuration: [String: Any]) throws {
    let trainSteps = try Self.integer(configuration, "num_train_timesteps", default: 1000)
    let betaStart = try Self.number(configuration, "beta_start", default: 0.0001)
    let betaEnd = try Self.number(configuration, "beta_end", default: 0.02)
    let betaSchedule = try Self.string(configuration, "beta_schedule", default: "linear")
    let prediction = try Self.string(configuration, "prediction_type", default: "epsilon")
    let spacing = try Self.string(configuration, "timestep_spacing", default: "leading")
    let offset = try Self.integer(configuration, "steps_offset", default: 0)
    let skipPRK = try Self.boolean(configuration, "skip_prk_steps", default: false)
    let alphaToOne = try Self.boolean(configuration, "set_alpha_to_one", default: false)
    guard configuration["_class_name"] as? String == "PNDMScheduler",
      skipPRK,
      prediction == "epsilon", spacing == "leading",
      configuration["trained_betas"] == nil || configuration["trained_betas"] is NSNull,
      (2...10_000).contains(trainSteps), (1...trainSteps).contains(steps),
      (0..<trainSteps).contains(offset),
      betaStart.isFinite, betaEnd.isFinite, betaStart > 0, betaEnd >= betaStart, betaEnd < 1,
      betaSchedule == "linear" || betaSchedule == "scaled_linear" else {
      throw ImageModelFailure.invalidModel("This PNDM configuration requires an unimplemented PRK, prediction, spacing or beta variant.")
    }
    let ratio = trainSteps / steps
    let base = (0..<steps).map { $0 * ratio + offset }
    guard base.allSatisfy({ (0..<trainSteps).contains($0) }) else {
      throw ImageModelFailure.invalidModel("PNDM offset places a timestep outside its training schedule.")
    }
    inferenceSteps = steps
    stepRatio = ratio
    // The repeated penultimate point is the PLMS startup correction, not an extra final step.
    timesteps = Array((Array(base.dropLast()) + Array(base.dropLast().suffix(1)) + Array(base.suffix(1))).reversed())
    let start = Float(betaSchedule == "scaled_linear" ? betaStart.squareRoot() : betaStart)
    let end = Float(betaSchedule == "scaled_linear" ? betaEnd.squareRoot() : betaEnd)
    let step = (end - start) / Float(trainSteps - 1)
    var product = Double(1)
    alphasCumulative = (0..<trainSteps).map { index in
      // Match the observed PyTorch CPU F32 linspace: nearer endpoint and fused multiply-add.
      let value = index < trainSteps / 2
        ? start.addingProduct(step, Float(index))
        : end.addingProduct(-step, Float(trainSteps - index - 1))
      let beta = betaSchedule == "scaled_linear" ? value * value : value
      let alpha = Float(1) - beta
      product *= Double(alpha)
      return Float(product)
    }
    guard alphasCumulative.allSatisfy({ $0.isFinite && $0 > 0 && $0 <= 1 }) else {
      throw ImageModelFailure.invalidModel("PNDM beta values produce unusable F32 alphas.")
    }
    finalAlpha = alphaToOne ? 1 : alphasCumulative[0]
  }

  /// `counter` is local to one denoising call, including a sliced image-edit schedule.
  func update(counter: Int, timestep: Int, retainedPredictions: Int) throws -> Update {
    guard counter >= 0, counter < timesteps.count,
      (0..<alphasCumulative.count).contains(timestep) else {
      throw ImageModelFailure.invalidModel("PNDM counter or timestep is outside this denoising call.")
    }
    let expectedHistory = counter == 0 ? 0 : min(max(counter - 1, 1), 4)
    guard retainedPredictions == expectedHistory else {
      throw ImageModelFailure.invalidModel("PNDM history is inconsistent with this denoising call.")
    }
    let append = counter != 1
    let retain = append ? min(retainedPredictions, 3) : retainedPredictions
    let count = retain + (append ? 1 : 0)
    let effective = counter == 1 ? timestep + stepRatio : timestep
    let previous = counter == 1 ? timestep : timestep - stepRatio
    guard (0..<alphasCumulative.count).contains(effective), previous < alphasCumulative.count else {
      throw ImageModelFailure.invalidModel("PNDM startup timestep is outside its training schedule.")
    }
    let alpha = alphasCumulative[effective]
    let prior = previous >= 0 ? alphasCumulative[previous] : finalAlpha
    let beta = Float(1) - alpha, previousBeta = Float(1) - prior
    let denominator = alpha * previousBeta.squareRoot() + (alpha * beta * prior).squareRoot()
    guard alpha > 0, prior > 0, denominator.isFinite, denominator > 0 else {
      throw ImageModelFailure.invalidModel("PNDM has unusable update coefficients.")
    }
    let mixture: Mixture
    if counter == 0 { mixture = .first }
    else if counter == 1 { mixture = .startupAverage }
    else if count == 2 { mixture = .adamsBashforth2 }
    else if count == 3 { mixture = .adamsBashforth3 }
    else { mixture = .adamsBashforth4 }
    return Update(appendPrediction: append, retainPreviousPredictions: retain,
      saveStartupSample: counter == 0, restoreStartupSample: counter == 1,
      mixture: mixture, effectiveTimestep: effective, previousTimestep: previous,
      sampleCoefficient: (prior / alpha).squareRoot(), deltaAlpha: prior - alpha,
      epsilonDenominator: denominator)
  }

  func noiseCoefficients(timestep: Int) throws -> (sample: Float, noise: Float) {
    guard (0..<alphasCumulative.count).contains(timestep) else {
      throw ImageModelFailure.invalidModel("PNDM noise timestep is outside its training schedule.")
    }
    let alpha = alphasCumulative[timestep]
    return (alpha.squareRoot(), (Float(1) - alpha).squareRoot())
  }

  private static func integer(_ json: [String: Any], _ key: String, default fallback: Int) throws -> Int {
    guard let value = json[key] else { return fallback }
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue.isFinite, let integer = Int(exactly: number.doubleValue) else {
      throw ImageModelFailure.invalidModel("PNDM \(key) must be a finite integer.")
    }
    return integer
  }

  private static func number(_ json: [String: Any], _ key: String, default fallback: Double) throws -> Double {
    guard let value = json[key] else { return fallback }
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue.isFinite else {
      throw ImageModelFailure.invalidModel("PNDM \(key) must be a finite number.")
    }
    return number.doubleValue
  }

  private static func boolean(_ json: [String: Any], _ key: String, default fallback: Bool) throws -> Bool {
    guard let value = json[key] else { return fallback }
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
      throw ImageModelFailure.invalidModel("PNDM \(key) must be a boolean.")
    }
    return number.boolValue
  }

  private static func string(_ json: [String: Any], _ key: String, default fallback: String) throws -> String {
    guard let value = json[key] else { return fallback }
    guard let string = value as? String else {
      throw ImageModelFailure.invalidModel("PNDM \(key) must be a string.")
    }
    return string
  }

}


/// Selection is local to the loaded Stable Diffusion pipeline, without a persisted preference.
enum StableDiffusionSampler: Sendable, Equatable {
  case pndm, dpmSolver

  static func resolve(configuration: [String: Any], override: Self? = nil) throws -> Self {
    let declared: Self
    if let value = configuration["_class_name"] {
      guard let name = value as? String else {
        throw ImageModelFailure.invalidModel("The Stable Diffusion scheduler class must be a string.")
      }
      switch name {
      case "PNDMScheduler":
        _ = try HF2000PNDMSchedule(steps: 1, configuration: configuration)
        declared = .pndm
      case "DPMSolverMultistepScheduler": declared = .dpmSolver
      default: throw ImageModelFailure.invalidModel("The Stable Diffusion scheduler \(name) is not supported.")
      }
    } else {
      declared = .dpmSolver
    }
    let selected = override ?? declared
    guard selected != .pndm || declared == .pndm else {
      throw ImageModelFailure.invalidModel("Original PNDM requires a declared PNDM configuration.")
    }
    if selected == .dpmSolver { _ = try DPMSolverSchedule(steps: 1, configuration: configuration) }
    return selected
  }
}
