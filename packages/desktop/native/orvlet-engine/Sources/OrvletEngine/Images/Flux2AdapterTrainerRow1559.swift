// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Diffusion adapter training, FLUX.2 Klein (specs/diffusion-adapter-training-row-1559.md, "Second
// supported base"): flow-matching LoRA on the attention projections of the Klein transformer, and the
// held-out measurements the reloaded-artifact evaluation compares.

import Foundation
import MLX
import MLXNN

/// Runs an async load from the synchronous command threads (they have no concurrency context).
enum Flux2AdapterBlockingRow1559 {
  private final class Box<T>: @unchecked Sendable { var result: Result<T, Error>? }

  static func run<T>(_ body: @escaping @Sendable () async throws -> T) throws -> T {
    let box = Box<T>()
    let done = DispatchSemaphore(value: 0)
    Task.detached {
      do { box.result = .success(try await body()) } catch { box.result = .failure(error) }
      done.signal()
    }
    done.wait()
    return try box.result!.get()
  }
}

/// Which sigmas a run trains on and evaluates at.
struct Flux2AdapterSigmaPolicyRow1559 {
  /// The preview schedule's own sigmas for a step-distilled checkpoint, which is valid only there.
  let discrete: [Float]?
  /// The empirical-mu exponential shift the inference schedule applies to a uniform `u`.
  let mu: Double

  init(distilled: Bool, previewSteps: Int, imageTokens: Int, schedulerConfiguration: [String: Any]) throws {
    let schedule = try Flux2KleinScheduleRow1414(
      steps: previewSteps, imageTokens: imageTokens, configuration: schedulerConfiguration)
    mu = Flux2KleinScheduleRow1414.empiricalMu(imageSequenceLength: imageTokens, steps: previewSteps)
    discrete = distilled ? Array(schedule.sigmas.dropLast()) : nil
  }

  static func shift(_ u: Double, mu: Double) -> Float {
    let expMu = exp(mu)
    return Float(expMu / (expMu + (1 / u - 1)))
  }

  mutating func sample(_ generator: inout DiffusionAdapterGeneratorRow1559) -> Float {
    if let discrete { return discrete[generator.integer(0 ... discrete.count - 1)] }
    return Self.shift(0.02 + 0.96 * generator.uniform(), mu: mu)
  }

  /// Fixed evaluation sigmas: at most five, spread over the range.
  var evaluationSigmas: [Float] {
    if let discrete {
      guard discrete.count > 5 else { return discrete }
      return (0 ..< 5).map { discrete[Int((Double($0) * Double(discrete.count - 1) / 4).rounded())] }
    }
    return [0.1, 0.3, 0.5, 0.7, 0.9].map { Self.shift($0, mu: mu) }
  }
}

enum Flux2AdapterObjectiveRow1559 {
  /// `x_sigma = (1 - sigma) x0 + sigma e` and the velocity target `e - x0` (the inference loop moves
  /// `x + (sigma_next - sigma) v`).
  static func example(sigma: Float, clean: MLXArray, noise: MLXArray) -> (noisy: MLXArray, target: MLXArray) {
    ((1 - sigma) * clean + sigma * noise, noise - clean)
  }
}

enum Flux2AdapterTrainerRow1559 {
  /// Each cached prompt embedding is 512 x 7,680 bfloat16 values (7.5 MiB); 1,024 items stay near 8 GiB.
  static let maximumTrainItems = 1024

  struct CachedExample {
    let item: DiffusionAdapterItemRow1559
    let clean: MLXArray
    let context: MLXArray
  }

  /// The pipeline's grid for a square training side: `side / 16` tokens per row.
  static func grid(_ pipeline: Flux2KleinImagePipelineRow1414, side: Int) throws -> Int {
    guard side % pipeline.sizeMultiple == 0 else {
      throw CoreFailure(code: "invalid_input", message: "--resolution must be a multiple of \(pipeline.sizeMultiple) for FLUX.2 Klein.")
    }
    return side / pipeline.sizeMultiple
  }

  static func latent(_ url: URL, side: Int, pipeline: Flux2KleinImagePipelineRow1414) throws -> MLXArray {
    let bytes = try DiffusionAdapterImageRow1559.squarePixels(url, side: side)
    return try latent(bytes: bytes, side: side, pipeline: pipeline)
  }

  static func latent(bytes: [UInt8], side: Int, pipeline: Flux2KleinImagePipelineRow1414) throws -> MLXArray {
    let pixels = MLXArray(bytes.map { Float($0) / 127.5 - 1 }).reshaped(1, side, side, 3)
    return try pipeline.vae.encode(pixels)
  }

  static func train(
    pipeline: Flux2KleinImagePipelineRow1414, dataset: DiffusionAdapterDatasetRow1559,
    settings: DiffusionAdapterSettingsRow1559, progress: (Int, Float) -> Void, shouldCancel: () -> Bool
  ) throws -> DiffusionAdapterTrainResultRow1559 {
    try settings.validate()
    guard dataset.mode == .caption, settings.mode == .caption else {
      throw CoreFailure(code: "unavailable_capability", message: "FLUX.2 Klein adapters train in caption mode only: the engine's Klein pipeline has no source-image input, so a paired edit could not be evaluated through the shipping loader.")
    }
    guard dataset.train.count <= maximumTrainItems else {
      throw CoreFailure(code: "invalid_input", message: "FLUX.2 Klein training keeps every prompt embedding (8 MiB each) in memory; use at most \(maximumTrainItems) train items.")
    }
    let started = Date()
    let transformer = pipeline.transformer
    let side = settings.resolution
    let gridSide = try grid(pipeline, side: side)
    var policy = try Flux2AdapterSigmaPolicyRow1559(
      distilled: pipeline.architecture.isDistilled, previewSteps: settings.previewSteps,
      imageTokens: gridSide * gridSide, schedulerConfiguration: pipeline.schedulerConfiguration)
    // Train in float32. The shipped bfloat16 weights made the gradient too noisy and on some token counts
    // hit MLX's NAX GEMM defect (non-finite values from step 4 at batch 4; a slow collapse at batch 2), so the
    // frozen weights are widened for the run. The reloaded evaluation still uses fresh bfloat16 pipelines.
    transformer.update(
      parameters: ModuleParameters.unflattened(
        Dictionary(uniqueKeysWithValues: transformer.parameters().flattened().map { ($0.0, $0.1.asType(.float32)) })))
    eval(transformer)
    let layers = transformer.installAdapterLoRA(rank: settings.rank, scale: settings.scale, seed: settings.seed)
    guard !layers.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "This transformer has no attention projections to adapt.")
    }
    var cached: [CachedExample] = []
    for item in dataset.train {
      if shouldCancel() { throw CancellationError() }
      let clean = try latent(item.imageURL, side: side, pipeline: pipeline)
      let context = try pipeline.encoder.encode(item.prompt)
      eval(clean, context)
      cached.append(CachedExample(item: item, clean: clean, context: context))
    }
    let emptyContext = try pipeline.encoder.encode("")
    eval(emptyContext)
    transformer.train(false)

    let loss = valueAndGrad(model: transformer) { (model: Flux2KleinTransformerRow1414, arrays: [MLXArray]) -> [MLXArray] in
      let prediction = model.forward(
        latents: arrays[0], context: arrays[2], sigmas: arrays[1], gridHeight: gridSide, gridWidth: gridSide,
        checkpoint: {}).asType(.float32)
      let difference = prediction - arrays[3]
      return [(difference * difference).mean()]
    }

    MLX.Memory.peakMemory = 0
    var generator = DiffusionAdapterGeneratorRow1559(seed: settings.seed)
    var first: [String: MLXArray] = [:], second: [String: MLXArray] = [:]
    var losses: [Float] = [], rates: [Float] = []
    let trainable = transformer.trainableParameters().flattened()
    let parameterCount = trainable.reduce(0) { $0 + $1.1.size }
    var cancelled = false
    var skipped = 0
    for step in 1 ... settings.steps {
      if shouldCancel() { cancelled = true; break }
      var noisy: [MLXArray] = [], targets: [MLXArray] = [], sigmas: [Float] = [], contexts: [MLXArray] = []
      for _ in 0 ..< settings.batchSize {
        let example = cached[generator.integer(0 ... cached.count - 1)]
        let sigma = policy.sample(&generator)
        let dropped = generator.uniform() < Double(settings.captionDropout)
        let noise = MLXRandom.normal(example.clean.shape, key: MLXRandom.key(generator.next() & 0xFFFF_FFFF))
        let made = Flux2AdapterObjectiveRow1559.example(sigma: sigma, clean: example.clean, noise: noise)
        noisy.append(made.noisy)
        targets.append(made.target)
        sigmas.append(sigma)
        contexts.append(dropped ? emptyContext : example.context)
      }
      let inputs = [
        noisy.count == 1 ? noisy[0] : concatenated(noisy, axis: 0), MLXArray(sigmas),
        contexts.count == 1 ? contexts[0] : concatenated(contexts, axis: 0),
        targets.count == 1 ? targets[0] : concatenated(targets, axis: 0),
      ]
      let (values, gradients) = loss(transformer, inputs)
      var flat = gradients.flattened()
      var squares = MLXArray(Float(0))
      for (_, gradient) in flat { squares = squares + (gradient * gradient).sum() }
      let norm = sqrt(squares)
      // A non-finite gradient must not poison the optimizer moments: skip that step (bounded).
      if !norm.item(Float.self).isFinite {
        skipped += 1
        if skipped > 5 {
          throw CoreFailure(code: "failed", message: "The gradient was non-finite on more than 5 steps; lower the learning rate or resolution.")
        }
        continue
      }
      let clip = minimum(MLXArray(Float(1)), 1 / (norm + 1e-6))
      flat = flat.map { ($0.0, $0.1 * clip) }

      let warmup = Float(settings.warmupSteps)
      let rate = settings.warmupSteps > 0 && Float(step) <= warmup
        ? settings.learningRate * Float(step) / warmup : settings.learningRate
      let beta1: Float = 0.9, beta2: Float = 0.999, decay: Float = 0.01
      let correction1 = 1 - powf(beta1, Float(step)), correction2 = 1 - powf(beta2, Float(step))
      var current = Dictionary(uniqueKeysWithValues: transformer.trainableParameters().flattened())
      var pending: [MLXArray] = [values[0]]
      for (key, gradient) in flat {
        guard let parameter = current[key] else { continue }
        let m = beta1 * (first[key] ?? MLXArray.zeros(like: gradient)) + (1 - beta1) * gradient
        let v = beta2 * (second[key] ?? MLXArray.zeros(like: gradient)) + (1 - beta2) * gradient * gradient
        first[key] = m
        second[key] = v
        let update = (m / correction1) / (sqrt(v / correction2) + 1e-8) + decay * parameter
        current[key] = parameter - rate * update
        pending.append(contentsOf: [m, v, current[key]!])
      }
      transformer.update(parameters: ModuleParameters.unflattened(current))
      eval(pending)
      let value = values[0].item(Float.self)
      guard value.isFinite else {
        throw CoreFailure(code: "failed", message: "The training loss became non-finite at step \(step); lower the learning rate.")
      }
      losses.append(value)
      rates.append(rate)
      progress(step, value)
    }
    return DiffusionAdapterTrainResultRow1559(
      tensors: exportTensors(layers, alpha: settings.alpha), losses: losses, learningRates: rates,
      trainableParameters: parameterCount, seconds: Date().timeIntervalSince(started),
      peakBytes: MLX.Memory.peakMemory, cancelled: cancelled)
  }

  /// `transformer.<layer>.lora_A.weight`, `lora_B.weight`, `alpha`; `to_out` is exported as `to_out.0`.
  static func exportTensors(_ layers: [(path: String, layer: DiffusionTrainableLoRALinearRow1559)], alpha: Float)
    -> [String: MLXArray] {
    var tensors: [String: MLXArray] = [:]
    for (path, layer) in layers {
      let exported = path.hasSuffix(".to_out") ? path + ".0" : path
      tensors["transformer.\(exported).lora_A.weight"] = layer.loraA.T.asType(.float32)
      tensors["transformer.\(exported).lora_B.weight"] = layer.loraB.T.asType(.float32)
      tensors["transformer.\(exported).alpha"] = MLXArray([alpha])
    }
    return tensors
  }

  /// Held-out flow loss and fixed-seed generations for `items` on `pipeline` (base or adapted).
  static func measure(
    pipeline: Flux2KleinImagePipelineRow1414, items: [DiffusionAdapterItemRow1559],
    settings: DiffusionAdapterSettingsRow1559, shouldCancel: () -> Bool
  ) throws -> DiffusionAdapterMetricsRow1559 {
    let side = settings.resolution
    let gridSide = try grid(pipeline, side: side)
    let policy = try Flux2AdapterSigmaPolicyRow1559(
      distilled: pipeline.architecture.isDistilled, previewSteps: settings.previewSteps,
      imageTokens: gridSide * gridSide, schedulerConfiguration: pipeline.schedulerConfiguration)
    var perLoss: [String: Double] = [:], perPixel: [String: Double] = [:], generated: [String: Data] = [:]
    for item in items {
      if shouldCancel() { throw CancellationError() }
      let sourceBytes = try DiffusionAdapterImageRow1559.squarePixels(item.imageURL, side: side)
      let clean = try latent(bytes: sourceBytes, side: side, pipeline: pipeline)
      let context = try pipeline.encoder.encode(item.prompt)
      var total = 0.0, count = 0
      for sigma in policy.evaluationSigmas {
        for draw in 0 ..< DiffusionAdapterEvaluatorRow1559.noiseDraws {
          let key = MLXRandom.key(
            settings.seed &* 7919 &+ UInt64(item.index) &* 101 &+ UInt64(draw) &* 13 &+ UInt64((sigma * 1000).rounded()))
          let noise = MLXRandom.normal(clean.shape, key: key)
          let made = Flux2AdapterObjectiveRow1559.example(sigma: sigma, clean: clean, noise: noise)
          let prediction = try pipeline.transformer(
            latents: made.noisy, context: context, sigma: sigma, gridHeight: gridSide, gridWidth: gridSide
          ).asType(.float32)
          let difference = prediction - made.target
          let value = (difference * difference).mean()
          eval(value)
          total += Double(value.item(Float.self))
          count += 1
        }
      }
      perLoss[item.name] = total / Double(count)

      let job = ImageJob(
        prompt: item.prompt, negativePrompt: "", width: side, height: side, steps: settings.previewSteps,
        seed: settings.seed &+ UInt64(item.index), guidanceScale: pipeline.acceptsGuidance ? settings.guidance : nil)
      let output = try pipeline.generate(job, initialNoise: nil) { _ in }
      perPixel[item.name] = DiffusionAdapterImageRow1559.meanSquaredError(output, sourceBytes)
      generated[item.name] = try DiffusionAdapterImageRow1559.pngData(rgb: output, side: side)
    }
    return DiffusionAdapterMetricsRow1559(
      lossMean: items.reduce(0.0) { $0 + (perLoss[$1.name] ?? 0) } / Double(max(items.count, 1)),
      pixelMSEMean: items.reduce(0.0) { $0 + (perPixel[$1.name] ?? 0) } / Double(max(items.count, 1)),
      perItemLoss: perLoss, perItemPixelMSE: perPixel, generated: generated)
  }
}
