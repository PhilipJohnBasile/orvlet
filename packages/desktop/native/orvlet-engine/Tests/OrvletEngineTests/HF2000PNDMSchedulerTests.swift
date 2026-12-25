// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Tensor-free schedule gates; original full-image/runtime acceptance is separate.
struct HF2000PNDMSchedulerTests {
  static var original: [String: Any] { [
    "_class_name": "PNDMScheduler", "beta_start": 0.00085, "beta_end": 0.012,
    "beta_schedule": "scaled_linear", "num_train_timesteps": 1000,
    "set_alpha_to_one": false, "skip_prk_steps": true, "steps_offset": 1,
  ] }

  @Test func originalTimestepsStartupAndFinalAlpha() throws {
    let schedule = try HF2000PNDMSchedule(steps: 25, configuration: Self.original)
    #expect(schedule.timesteps == [961, 921, 921] + Array(stride(from: 881, through: 1, by: -40)))
    #expect(schedule.timesteps.count == 26)
    #expect(schedule.finalAlpha == schedule.alphasCumulative[0])
    #expect(try HF2000PNDMSchedule(steps: 1, configuration: Self.original).timesteps == [1])
    #expect(try HF2000PNDMSchedule(steps: 2, configuration: Self.original).timesteps == [501, 1, 1])
    let first = try schedule.update(counter: 0, timestep: 961, retainedPredictions: 0)
    #expect(first.mixture == .first && first.saveStartupSample && first.appendPrediction)
    let startup = try schedule.update(counter: 1, timestep: 921, retainedPredictions: 1)
    #expect(startup.mixture == .startupAverage && startup.restoreStartupSample && !startup.appendPrediction)
    #expect(startup.effectiveTimestep == 961 && startup.previousTimestep == 921)
    #expect(try schedule.update(counter: 2, timestep: 921, retainedPredictions: 1).mixture == .adamsBashforth2)
    #expect(try schedule.update(counter: 3, timestep: 881, retainedPredictions: 2).mixture == .adamsBashforth3)
    #expect(try schedule.update(counter: 4, timestep: 841, retainedPredictions: 3).mixture == .adamsBashforth4)
  }

  @Test func unsupportedAndMalformedConfigurationRefusesBeforeTimesteps() throws {
    let invalid: [(String, Any)] = [
      ("skip_prk_steps", false), ("skip_prk_steps", 1), ("prediction_type", "v_prediction"),
      ("timestep_spacing", "trailing"), ("trained_betas", [0.01]), ("beta_schedule", "sigmoid"),
      ("beta_start", true), ("beta_start", Double.nan), ("beta_end", Double.infinity),
      ("beta_start", 0), ("beta_end", 1), ("num_train_timesteps", 0),
      ("num_train_timesteps", true), ("num_train_timesteps", 1000.5),
      ("num_train_timesteps", "1000"), ("steps_offset", -1), ("steps_offset", 1000),
      ("steps_offset", Int.min), ("steps_offset", Int.max), ("steps_offset", Int.max - 1024),
      ("steps_offset", 1.5), ("steps_offset", true), ("set_alpha_to_one", 0),
      ("set_alpha_to_one", "false"), ("prediction_type", NSNull()),
    ]
    for (key, value) in invalid {
      var config = Self.original; config[key] = value
      #expect(throws: (any Error).self) { try HF2000PNDMSchedule(steps: 25, configuration: config) }
    }
    for steps in [0, 1001, Int.min, Int.max] {
      #expect(throws: (any Error).self) { try HF2000PNDMSchedule(steps: steps, configuration: Self.original) }
    }
  }

  @Test func recognizedSelectionKeepsExplicitDPMAndLegacyFixtures() throws {
    #expect(try StableDiffusionSampler.resolve(configuration: Self.original) == .pndm)
    #expect(try StableDiffusionSampler.resolve(configuration: Self.original, override: .dpmSolver) == .dpmSolver)
    #expect(try StableDiffusionSampler.resolve(configuration: [:]) == .dpmSolver)
    #expect(try StableDiffusionSampler.resolve(configuration: ["_class_name": "DPMSolverMultistepScheduler"]) == .dpmSolver)
    for name: Any in ["EulerDiscreteScheduler", "DDIMScheduler", "", 3, NSNull()] {
      #expect(throws: (any Error).self) { try StableDiffusionSampler.resolve(configuration: ["_class_name": name]) }
    }
    #expect(throws: (any Error).self) { try StableDiffusionSampler.resolve(configuration: [:], override: .pndm) }
  }

  @Test func slicedCallStartsWithFreshHistoryAndRejectsStaleOrFinishedState() throws {
    let schedule = try HF2000PNDMSchedule(steps: 25, configuration: Self.original)
    let first = try schedule.update(counter: 0, timestep: schedule.timesteps[7], retainedPredictions: 0)
    #expect(first.saveStartupSample && first.mixture == .first)
    #expect(throws: (any Error).self) { try schedule.update(counter: 0, timestep: 961, retainedPredictions: 1) }
    #expect(throws: (any Error).self) { try schedule.update(counter: 26, timestep: 1, retainedPredictions: 4) }
    for counter in [-1, Int.min, Int.max] {
      #expect(throws: (any Error).self) { try schedule.update(counter: counter, timestep: 961, retainedPredictions: 0) }
    }
    #expect(throws: (any Error).self) { try schedule.noiseCoefficients(timestep: 1000) }
  }
}


/// Opt-in tiny random-weight execution, separate from original-checkpoint qualification.
@Suite(.serialized) struct HF2000PNDMPipelineTests {
  init() { MetalLibraryAnchor.register }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_PNDM_SYNTHETIC"] == "1",
    "Tiny native PNDM pipeline execution requires the owner-controlled GPU lane."))
  func tinyPipelineRepeatsAfterActiveCancellationAndKeepsDPM() async throws {
    #expect(ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0")
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-pndm-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let originalDPM = try ImageEditingRouteTests.tinyRandomPipeline(tokenizerFolder: folder)
    let pndm = try StableDiffusionImagePipeline(unet: originalDPM.unet, clip: originalDPM.clip,
      vae: originalDPM.vae, tokenizer: originalDPM.tokenizer, schedulerConfiguration: HF2000PNDMSchedulerTests.original)
    let explicitDPM = try StableDiffusionImagePipeline(unet: originalDPM.unet, clip: originalDPM.clip,
      vae: originalDPM.vae, tokenizer: originalDPM.tokenizer, schedulerConfiguration: HF2000PNDMSchedulerTests.original,
      sampler: .dpmSolver)
    let noise = MLXArray((0..<64).map { Float($0 % 7 - 3) / 8 }).reshaped(1, 4, 4, 4)
    let context = MLXArray.zeros([1, 2, 32])
    let job = ImageJob(prompt: "synthetic", width: 8, height: 8, steps: 4, seed: 0, guidanceScale: 1)
    let box = HF2000PNDMPipelineTestBox(pipeline: pndm, noise: noise, context: context, job: job)
    var progress: [ImageProgress] = []
    let expected = try pndm.denoise(context: context, unconditional: nil, noise: noise, job: job) { progress.append($0) }
      .asArray(Float.self)
    #expect(expected.count == 64 && expected.allSatisfy(\.isFinite))
    #expect(progress.map(\.step) == [1, 2, 3, 4, 5] && progress.allSatisfy { $0.steps == 5 })
    let canceled = Task.detached {
      var steps: [Int] = []
      do {
        _ = try box.pipeline.denoise(context: box.context, unconditional: nil, noise: box.noise, job: box.job) {
          steps.append($0.step)
          if $0.step == 1 { withUnsafeCurrentTask { $0?.cancel() } }
        }
        return (false, steps)
      } catch is CancellationError {
        return (true, steps)
      }
    }
    let cancellation = try await canceled.value
    #expect(cancellation.0 && cancellation.1 == [1])
    // The task above has finished before the same pipeline is used again.
    let repeated = try pndm.denoise(context: context, unconditional: nil, noise: noise, job: job) { _ in }
      .asArray(Float.self)
    #expect(repeated == expected)
    let legacySchedule = try DPMSolverSchedule(steps: job.steps, configuration: originalDPM.schedulerConfiguration)
    let explicitSchedule = try DPMSolverSchedule(steps: job.steps, configuration: explicitDPM.schedulerConfiguration)
    #expect(legacySchedule.timesteps == explicitSchedule.timesteps && legacySchedule.sigmas == explicitSchedule.sigmas)
    let before = try originalDPM.denoise(context: context, unconditional: nil, noise: noise, job: job) { _ in }
      .asArray(Float.self)
    let after = try explicitDPM.denoise(context: context, unconditional: nil, noise: noise, job: job) { _ in }
      .asArray(Float.self)
    #expect(before == after)
    let sliced = try pndm.denoise(context: context, unconditional: nil, noise: noise, job: job, startIndex: 2) { _ in }
      .asArray(Float.self)
    let slicedAgain = try pndm.denoise(context: context, unconditional: nil, noise: noise, job: job, startIndex: 2) { _ in }
      .asArray(Float.self)
    #expect(sliced == slicedAgain && sliced.allSatisfy(\.isFinite))
  }
}

/// The test hands this box to one child task and awaits it before any subsequent access.
private final class HF2000PNDMPipelineTestBox: @unchecked Sendable {
  let pipeline: StableDiffusionImagePipeline
  let noise: MLXArray
  let context: MLXArray
  let job: ImageJob
  init(pipeline: StableDiffusionImagePipeline, noise: MLXArray, context: MLXArray, job: ImageJob) {
    self.pipeline = pipeline; self.noise = noise; self.context = context; self.job = job
  }
}
