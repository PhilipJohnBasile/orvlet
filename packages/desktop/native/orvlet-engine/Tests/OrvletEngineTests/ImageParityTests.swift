// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// The image pipelines against Hugging Face diffusers/transformers (PyTorch, CPU, float32) on the
/// same weights and inputs (specs/orvlet-engine-images.md, "Verification"). Runs only when
/// `ORVLET_ENGINE_TEST_IMAGE_REFERENCE` names a folder made by the reference script: `sd.safetensors`
/// and `flux.safetensors` (inputs and outputs), `tiny-flux/` (a random-weight FLUX pipeline),
/// `tiny-flux-dev-transformer/`, `flow_sigmas.json`; and `ORVLET_ENGINE_TEST_TINY_SD` names a
/// safetensors copy of segmind/tiny-sd.
@Suite(.serialized) struct ImageParityTests {
  init() { MetalLibraryAnchor.register }

  static var reference: URL? {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_IMAGE_REFERENCE"].map { URL(fileURLWithPath: $0) }
  }
  static var tinySD: URL? {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_TINY_SD"].map { URL(fileURLWithPath: $0) }
  }

  /// The device the comparisons run on. On the CPU MLX's float32 arithmetic matches PyTorch's to
  /// about 1e-6; this Mac's GPU float32 matrix products differ from the CPU's by up to about 1e-3
  /// relative (measured: 7e-4 for a 768×3072 product), so GPU runs get 50× the tolerance.
  @TaskLocal static var device = "cpu"
  static var looseness: Float { device == "gpu" ? 50 : 1 }

  /// max |a − b| / max |b|, printed for the record.
  @discardableResult
  /// - Parameter gpuMean: for whole-pipeline results on the GPU, where guidance amplifies the GPU's
  ///   rounding over the steps, the allowed mean absolute difference instead of the relative maximum.
  static func compare(_ name: String, _ actual: MLXArray, _ expected: MLXArray, tolerance: Float, gpuMean: Float? = nil) -> Float {
    #expect(actual.shape == expected.shape, "\(name): shape \(actual.shape) vs \(expected.shape)")
    guard actual.shape == expected.shape else { return .infinity }
    let a = actual.asType(.float32), b = expected.asType(.float32)
    let difference = abs(a - b).max().item(Float.self)
    let meanDifference = abs(a - b).mean().item(Float.self)
    let scale = max(abs(b).max().item(Float.self), 1e-6)
    let relative = difference / scale
    if device == "gpu", let gpuMean {
      print("[image parity] gpu \(name): max abs diff \(difference), mean abs diff \(meanDifference) (allowed mean \(gpuMean))")
      #expect(meanDifference <= gpuMean, "gpu \(name): mean difference \(meanDifference) > \(gpuMean)")
      return meanDifference
    }
    let allowed = tolerance * looseness
    print("[image parity] \(device) \(name): max abs diff \(difference), mean abs diff \(meanDifference), relative \(relative) (allowed \(allowed))")
    #expect(relative <= allowed, "\(device) \(name): relative difference \(relative) > \(allowed)")
    return relative
  }

  static func on<R>(_ name: String, _ body: () async throws -> R) async rethrows -> R {
    try await $device.withValue(name) {
      try await Device.withDefaultDevice(name == "gpu" ? Device.gpu : Device.cpu) { try await body() }
    }
  }

  @Test(arguments: ["cpu", "gpu"]) func fluxMatchesDiffusers(device: String) async throws {
    try await Self.on(device) { try await fluxComparison() }
  }

  @Test(arguments: ["cpu", "gpu"]) func stableDiffusionMatchesDiffusers(device: String) async throws {
    try await Self.on(device) { try await stableDiffusionComparison() }
  }

  static func channelsLast(_ x: MLXArray) -> MLXArray { x.transposed(0, 2, 3, 1) }

  func fluxComparison() async throws {
    guard let reference = Self.reference else { print("[image parity] skipped: no reference folder"); return }
    let refs = try loadArrays(url: reference.appendingPathComponent("flux.safetensors"))
    let pipeline = try await FluxImagePipeline(folder: reference.appendingPathComponent("tiny-flux"), precision: .float32)
    let prompts = ["a red fox in the snow, highly detailed",
      "It's 3 o'clock!  Café déjà-vu 😀 #tags <|endoftext|> x2 don't", ""]

    // T5 tokens (tokenizer.json through swift-transformers) and the relative position buckets.
    let t5IDs = refs["t5_ids"]!.asArray(Int32.self)
    for (index, prompt) in prompts.enumerated() {
      let expected = Array(t5IDs[(index * 256) ..< ((index + 1) * 256)]).map(Int.init)
      #expect(pipeline.t5Tokens(prompt) == expected,
        "T5 tokens of prompt \(index): \(pipeline.t5Tokens(prompt).prefix(40)) vs \(expected.prefix(40))")
    }
    let buckets = T5Encoder.relativeBuckets(length: 300, buckets: 32, maxDistance: 128)
    #expect(buckets == refs["t5_buckets"]!.asArray(Int32.self))

    // Prompt encoders.
    let (text, pooled) = pipeline.encode(prompts[0])
    Self.compare("flux prompt_embeds (T5)", text, refs["prompt_embeds"]!, tolerance: 1e-4)
    Self.compare("flux pooled (CLIP)", pooled, refs["pooled"]!, tolerance: 1e-4)

    // One transformer prediction.
    let noise = refs["noise"]!
    let packed = FluxImagePipeline.pack(noise)
    let rope = FluxImagePipeline.rope(textLength: 256, gridHeight: 16, gridWidth: 16, axes: pipeline.transformer.configuration.ropeAxes)
    let prediction = pipeline.transformer(latents: packed, text: refs["prompt_embeds"]!, pooled: refs["pooled"]!,
      sigma: MLXArray([Float(0.75)]), guidance: nil, rope: rope)
    Self.compare("flux transformer", prediction, refs["transformer_output"]!, tolerance: 1e-4)

    // The whole schnell-style pipeline: 4 Euler steps, then the VAE.
    let job = ImageJob(prompt: prompts[0], negativePrompt: nil, width: 64, height: 64, steps: 4, seed: 0, guidanceScale: nil)
    let latents = try pipeline.denoise(text: text, pooled: pooled, noise: noise, job: job) { _ in }
    Self.compare("flux final latents", latents, Self.channelsLast(refs["pipeline_latents"]!), tolerance: 1e-3)
    let image = pipeline.vae.decode(latents)
    Self.compare("flux image", image, refs["pipeline_image"]!, tolerance: 2e-3)
    let bytes = try pipeline.generate(job, initialNoise: noise) { _ in }
    #expect(bytes.count == 64 * 64 * 3)

    // Guidance-embedding (FLUX.1 [dev]) transformer.
    let devFolder = reference.appendingPathComponent("tiny-flux-dev-transformer")
    let devConfiguration = try FluxTransformerConfiguration(
      json: HubModelFiles.json(devFolder.appendingPathComponent("config.json"))!)
    let dev = FluxTransformer(devConfiguration)
    try ImagePipelineLoader.loadWeights(dev, directory: devFolder, dtype: .float32, rename: FluxTransformer.rename)
    let devPrediction = dev(latents: packed, text: refs["prompt_embeds"]!, pooled: refs["pooled"]!,
      sigma: MLXArray([Float(0.5)]), guidance: MLXArray([Float(3.5)]), rope: rope)
    Self.compare("flux dev transformer", devPrediction, refs["dev_output"]!, tolerance: 1e-4)

    // Flow-matching schedules, fixed and resolution-shifted.
    let sigmas = try JSONSerialization.jsonObject(with: Data(contentsOf: reference.appendingPathComponent("flow_sigmas.json")))
      as! [String: [Double]]
    for (key, expected) in sigmas {
      let parts = key.split(separator: "-")
      let steps = Int(parts[0])!, dynamic = parts[1] == "True", tokens = Int(parts[2])!
      let configuration: [String: Any] = dynamic
        ? ["use_dynamic_shifting": true, "shift": 3.0, "base_image_seq_len": 256, "max_image_seq_len": 4096,
           "base_shift": 0.5, "max_shift": 1.15] : ["shift": 1.0]
      let schedule = FlowMatchSchedule(steps: steps, imageTokens: tokens, configuration: configuration)
      #expect(schedule.sigmas.count == expected.count)
      for (a, b) in zip(schedule.sigmas, expected) { #expect(abs(Double(a) - b) < 1e-6, "sigmas \(key)") }
    }

    // bfloat16, as FLUX ships: close to the float32 reference.
    let half = try await FluxImagePipeline(folder: reference.appendingPathComponent("tiny-flux"), precision: .bfloat16)
    let (halfText, halfPooled) = half.encode(prompts[0])
    let halfLatents = try half.denoise(text: halfText, pooled: halfPooled, noise: noise, job: job) { _ in }
    let halfImage = half.vae.decode(halfLatents)
    let meanError = abs(halfImage - refs["pipeline_image"]!).mean().item(Float.self)
    print("[image parity] flux bfloat16 image: mean abs error \(meanError)")
    #expect(meanError < 0.03)
  }

  func stableDiffusionComparison() async throws {
    guard let reference = Self.reference, let folder = Self.tinySD else { print("[image parity] skipped: no tiny-sd"); return }
    let refs = try loadArrays(url: reference.appendingPathComponent("sd.safetensors"))
    let pipeline = try StableDiffusionImagePipeline(folder: folder, precision: .float32)
    let prompts = ["a red fox in the snow, highly detailed",
      "It's 3 o'clock!  Café déjà-vu 😀 #tags <|endoftext|> x2 don't", ""]
    let ids = refs["token_ids"]!.asArray(Int32.self)
    for (index, prompt) in prompts.enumerated() {
      let expected = Array(ids[(index * 77) ..< ((index + 1) * 77)]).map(Int.init)
      #expect(pipeline.tokenizer.encode(prompt) == expected, "CLIP tokens of prompt \(index): \(pipeline.tokenizer.encode(prompt))")
    }
    let tokens = MLXArray(Array(ids[0 ..< 77])).reshaped(1, 77)
    let (hidden, pooled) = pipeline.clip(tokens, endOfText: pipeline.tokenizer.endOfText)
    Self.compare("sd text hidden", hidden, refs["text_hidden"]!, tolerance: 1e-4)
    Self.compare("sd text pooled", pooled, refs["text_pooled"]!, tolerance: 1e-4)

    let unetOut = pipeline.unet(Self.channelsLast(refs["unet_latents"]!), timestep: refs["unet_timestep"]!, context: refs["text_hidden"]!)
    Self.compare("sd unet", unetOut, Self.channelsLast(refs["unet_output"]!), tolerance: 1e-3)

    let decoded = pipeline.vae.decode(Self.channelsLast(refs["vae_latents"]!))
    Self.compare("sd vae decode", decoded, Self.channelsLast(refs["vae_image"]!), tolerance: 1e-3)

    for steps in [4, 20] {
      let schedule = try DPMSolverSchedule(steps: steps, configuration: pipeline.schedulerConfiguration)
      #expect(schedule.timesteps.map(Float.init) == refs["dpm_timesteps_\(steps)"]!.asArray(Float.self))
      for (a, b) in zip(schedule.sigmas, refs["dpm_sigmas_\(steps)"]!.asArray(Float.self)) {
        #expect(abs(Float(a) - b) <= 1e-4 * max(1, abs(b)), "DPM sigmas \(steps)")
      }
    }

    let job = ImageJob(prompt: prompts[0], negativePrompt: nil, width: 256, height: 256, steps: 4, seed: 0, guidanceScale: 7.5)
    let context = pipeline.encode(prompts[0]), unconditional = pipeline.encode("")
    let latents = try pipeline.denoise(context: context, unconditional: unconditional,
      noise: Self.channelsLast(refs["pipeline_noise"]!), job: job) { _ in }
    // Classifier-free guidance at 7.5 multiplies the UNet's GPU rounding (2e-3 relative) by 7.5 at
    // every step; on the CPU the same pipeline matches diffusers to 4e-4.
    Self.compare("sd final latents", latents, Self.channelsLast(refs["pipeline_latents"]!), tolerance: 2e-3, gpuMean: 0.05)
    let image = pipeline.vae.decode(latents)
    Self.compare("sd image", image, refs["pipeline_image"]!, tolerance: 5e-3, gpuMean: 0.02)
  }
}
