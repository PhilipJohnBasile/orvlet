// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Cmlx
import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// FLUX.2 Klein against diffusers' Flux2KleinPipeline on the same real local weights and the same
/// packed initial latents (specs/orvlet-engine-flux2-klein-row1414.md). Runs only when
/// `ORVLET_ENGINE_TEST_FLUX2_KLEIN` names a folder written by Tests/scripts/make_flux2_klein_reference.py.
/// Both sides run in bfloat16 (diffusers on MPS, MLX on Metal), so the thresholds compare shapes of
/// agreement (cosine similarity and mean pixel error), not bit equality.
@Suite(.serialized) struct Flux2KleinParityRow1414Tests {
  init() { MetalLibraryAnchor.register }

  static func cosine(_ a: MLXArray, _ b: MLXArray) -> Float {
    let x = a.asType(.float32).flattened(), y = b.asType(.float32).flattened()
    return ((x * y).sum() / (sqrt((x * x).sum()) * sqrt((y * y).sum()))).item(Float.self)
  }

  static func meanAbsolute(_ a: MLXArray, _ b: MLXArray) -> Float {
    abs(a.asType(.float32) - b.asType(.float32)).mean().item(Float.self)
  }

  @Test func kleinMatchesDiffusersOnRealWeights() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN"] else {
      print("[klein parity] skipped: no ORVLET_ENGINE_TEST_FLUX2_KLEIN")
      return
    }
    // The spec asks for the comparison on MLX CPU and GPU where available; one run covers one device.
    let deviceName = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_DEVICE"] ?? "gpu"
    let device: Device
    switch deviceName {
    case "gpu": device = .gpu
    case "cpu": device = .cpu
    default:
      Issue.record("ORVLET_ENGINE_TEST_FLUX2_KLEIN_DEVICE must be gpu or cpu, not \(deviceName)")
      return
    }
    // `withDefaultDevice` scopes mlx-swift's streams. MLX core still falls back to its own default
    // device in places that take no stream (eval's synchronizer when no output picks a stream, and
    // the compile cache), so the CPU leg also moves the core default and restores it afterwards.
    var previous = mlx_device_new()
    mlx_get_default_device(&previous)
    let core = mlx_device_new_type(deviceName == "cpu" ? MLX_CPU : MLX_GPU, 0)
    mlx_set_default_device(core)
    defer {
      mlx_set_default_device(previous)
      mlx_device_free(core)
      mlx_device_free(previous)
    }
    try await Device.withDefaultDevice(device) {
      try await compare(referencePath: path, deviceName: deviceName)
    }
  }

  private static func stage(_ text: String, since start: Date) {
    FileHandle.standardError.write(Data(
      String(format: "[klein parity] %@ after %.1f s\n", text, Date().timeIntervalSince(start)).utf8))
  }

  private func compare(referencePath path: String, deviceName: String) async throws {
    try #require(Device.defaultDevice().deviceType == (deviceName == "cpu" ? .cpu : .gpu))
    var coreDevice = mlx_device_new()
    defer { mlx_device_free(coreDevice) }
    mlx_get_default_device(&coreDevice)
    var coreType = MLX_GPU
    mlx_device_get_type(&coreType, coreDevice)
    try #require(coreType == (deviceName == "cpu" ? MLX_CPU : MLX_GPU))
    let start = Date()
    let reference = URL(fileURLWithPath: path, isDirectory: true)
    let metadata = try #require(
      try JSONSerialization.jsonObject(with: Data(contentsOf: reference.appendingPathComponent("klein-reference.json")))
        as? [String: Any])
    let model = URL(fileURLWithPath: try #require(metadata["model"] as? String), isDirectory: true)
    let prompt = try #require(metadata["prompt"] as? String)
    let size = try #require(metadata["size"] as? Int)
    let steps = try #require(metadata["steps"] as? Int)
    let refs = try loadArrays(url: reference.appendingPathComponent("klein-reference.safetensors"))

    let pipeline = try await Flux2KleinImagePipelineRow1414(folder: model)
    let grid = size / pipeline.sizeMultiple
    Self.stage("loaded on \(deviceName)", since: start)
    var results: [String: Any] = ["size": size, "steps": steps, "device": deviceName]

    // 1. Qwen3 selected-layer prompt states.
    let embeddings = try pipeline.encoder.encode(prompt)
    let referenceEmbeddings = try #require(refs["prompt_embeds"])
    #expect(embeddings.shape == referenceEmbeddings.shape)
    let embeddingCosine = Self.cosine(embeddings, referenceEmbeddings)
    results["prompt_embeds_cosine"] = embeddingCosine
    #expect(embeddingCosine >= 0.995, "Qwen3 prompt states cosine \(embeddingCosine)")
    Self.stage("prompt states", since: start)

    // 2. The empirical-mu FlowMatch schedule.
    let schedule = try Flux2KleinScheduleRow1414(
      steps: steps, imageTokens: grid * grid, configuration: pipeline.schedulerConfiguration)
    let referenceSigmas = try #require(refs["sigmas"]).asArray(Float.self)
    #expect(schedule.sigmas.count == referenceSigmas.count)
    let sigmaError = zip(schedule.sigmas, referenceSigmas).map { abs($0 - $1) }.max() ?? .infinity
    results["sigma_max_abs_error"] = sigmaError
    #expect(sigmaError <= 1e-4, "sigma error \(sigmaError)")

    // 3. One transformer prediction on identical inputs (reference embeddings and latents).
    let initial = try #require(refs["initial_latents"])
    let prediction = try pipeline.transformer(
      latents: initial, context: referenceEmbeddings, sigma: schedule.sigmas[0], gridHeight: grid, gridWidth: grid)
    let predictionCosine = Self.cosine(prediction, try #require(refs["first_prediction"]))
    results["first_prediction_cosine"] = predictionCosine
    #expect(predictionCosine >= 0.99, "transformer prediction cosine \(predictionCosine)")
    Self.stage("first prediction", since: start)

    // 4. The VAE decode alone on the reference's final latents.
    let referenceImage = try #require(refs["image"])
    let vaeOnly = try pipeline.vae.decodeLatents(try #require(refs["vae_latents"]))[0]
    let vaeError = Self.meanAbsolute(vaeOnly, referenceImage)
    results["vae_decode_mean_abs_error"] = vaeError
    #expect(vaeError <= 0.01, "VAE decode mean |Δ| \(vaeError)")
    Self.stage("VAE decode", since: start)

    // 5. The whole pipeline from the same initial latents.
    let job = ImageJob(prompt: prompt, negativePrompt: nil, width: size, height: size, steps: steps, seed: 0, guidanceScale: nil)
    let pixels = try pipeline.generate(job, initialNoise: initial) { _ in }
    let image = MLXArray(pixels.map { Float($0) / 255 }).reshaped(size, size, 3)
    let pipelineError = Self.meanAbsolute(image, referenceImage)
    let pipelineCosine = Self.cosine(image - 0.5, referenceImage - 0.5)
    results["pipeline_image_mean_abs_error"] = pipelineError
    results["pipeline_image_centered_cosine"] = pipelineCosine
    #expect(pipelineError <= 0.05, "pipeline image mean |Δ| \(pipelineError)")
    Self.stage("whole pipeline", since: start)
    results["seconds"] = Date().timeIntervalSince(start)

    print("[klein parity] \(results)")
    if let dump = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_DUMP"] {
      try save(arrays: [
        "prompt_embeds": embeddings.asType(.float32), "first_prediction": prediction.asType(.float32),
        "vae_only_image": vaeOnly, "pipeline_image": image,
      ], url: URL(fileURLWithPath: dump))
    }
    if let output = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_OUTPUT"] {
      let directory = URL(fileURLWithPath: output, isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      try JSONSerialization.data(withJSONObject: results, options: [.prettyPrinted, .sortedKeys])
        .write(to: directory.appendingPathComponent(deviceName == "cpu" ? "klein-parity-cpu.json" : "klein-parity.json"))
    }
  }
}
