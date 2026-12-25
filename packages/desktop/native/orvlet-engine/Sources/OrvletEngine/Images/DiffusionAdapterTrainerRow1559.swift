// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Diffusion adapter training, part 2: the LoRA layer, the objectives and the training loop
// (specs/diffusion-adapter-training-row-1559.md). The UNet is the engine's own
// `StableDiffusionUNet`; only attention-projection LoRA tensors are trained.

import Foundation
import MLX
import MLXNN

/// A frozen attention projection plus a trainable low-rank update `x A B` scaled by `alpha / rank`.
final class DiffusionTrainableLoRALinearRow1559: Linear {
  let scale: Float
  @ParameterInfo(key: "lora_a") var loraA: MLXArray
  @ParameterInfo(key: "lora_b") var loraB: MLXArray

  init(base: Linear, rank: Int, scale: Float, key: MLXArray) {
    let (outputs, inputs) = base.shape
    let bound = 1 / Float(inputs).squareRoot()
    self.scale = scale
    _loraA.wrappedValue = MLXRandom.uniform(low: -bound, high: bound, [inputs, rank], key: key)
    _loraB.wrappedValue = MLXArray.zeros([rank, outputs])
    super.init(weight: base.weight, bias: base.bias)
  }

  /// The scaled low-rank term alone, in the adapter's float32 precision.
  func adapterDelta(_ x: MLXArray) -> MLXArray {
    scale * matmul(matmul(x.asType(loraA.dtype), loraA), loraB)
  }

  /// The frozen base projection is the plain linear: MLX 0.32.3 computes the wide FLUX.2 Klein
  /// split-K shapes correctly, so the 0.31-era NAX guard is gone
  /// (specs/orvlet-engine-mlx-nax-splitk-guard.md); the layer keeps its low-rank term while it trains.
  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    let y = super.callAsFunction(x)
    return y + adapterDelta(x).asType(y.dtype)
  }
}

/// A small deterministic generator; every random draw of a run comes from the saved seed.
struct DiffusionAdapterGeneratorRow1559 {
  private var state: UInt64
  init(seed: UInt64) { state = seed &+ 0x9E37_79B9_7F4A_7C15 }

  mutating func next() -> UInt64 {
    state = state &+ 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }

  mutating func uniform() -> Double { Double(next() >> 11) / Double(1 << 53) }
  mutating func integer(_ range: ClosedRange<Int>) -> Int {
    range.lowerBound + Int(next() % UInt64(range.count))
  }
}

enum DiffusionAdapterObjectiveRow1559 {
  /// The noised model input and the regression target for one example.
  /// - `caption`: `clean` is the image latent, the target is the noise.
  /// - `paired-edit`: `clean` is the source latent and `edited` the target latent; the target is the
  ///   noise that leads from the noised source to the edited latent.
  static func example(
    mode: DiffusionAdapterMode, alphaBar: Float, clean: MLXArray, edited: MLXArray?, noise: MLXArray
  ) -> (noisy: MLXArray, target: MLXArray) {
    let signal = alphaBar.squareRoot(), sigma = (1 - alphaBar).squareRoot()
    let noisy = signal * clean + sigma * noise
    switch mode {
    case .caption:
      return (noisy, noise)
    case .pairedEdit:
      precondition(edited != nil, "paired-edit examples need a target latent")
      return (noisy, (noisy - signal * edited!) / sigma)
    }
  }

  /// Integer training timesteps drawn for a run: the whole schedule for captions, a band around the
  /// timestep the engine's img2img uses at `strength` for paired edits.
  static func timestepRange(
    mode: DiffusionAdapterMode, strength: Float, previewSteps: Int, schedulerConfiguration: [String: Any], trainSteps: Int
  ) throws -> ClosedRange<Int> {
    switch mode {
    case .caption:
      return 0 ... (trainSteps - 1)
    case .pairedEdit:
      let schedule = try DPMSolverSchedule(steps: previewSteps, configuration: schedulerConfiguration)
      let active = max(1, min(previewSteps, Int((Double(previewSteps) * Double(strength)).rounded(.down))))
      let high = schedule.timesteps[max(previewSteps - active, 0)]
      return max(1, Int(0.35 * Double(high))) ... min(trainSteps - 1, high + 50)
    }
  }
}

struct DiffusionAdapterTrainResultRow1559 {
  /// Export-ready tensors (`unet.<layer>.lora_A.weight`, `lora_B.weight`, `alpha`), float32.
  var tensors: [String: MLXArray]
  var losses: [Float]
  var learningRates: [Float]
  var trainableParameters: Int
  var seconds: Double
  var peakBytes: Int
  var cancelled: Bool
}

enum DiffusionAdapterTrainerRow1559 {
  /// Replaces every attention projection (`to_q`, `to_k`, `to_v`, `to_out`) of the UNet with a LoRA
  /// layer and freezes everything else. Returns the layers by their module path.
  static func installLoRA(into unet: StableDiffusionUNet, rank: Int, scale: Float, seed: UInt64)
    -> [(path: String, layer: DiffusionTrainableLoRALinearRow1559)] {
    var installed: [(String, DiffusionTrainableLoRALinearRow1559)] = []
    var counter: UInt64 = 0
    let attentions = unet.namedModules().compactMap { entry -> (String, DiffusionAttention)? in
      guard let attention = entry.1 as? DiffusionAttention else { return nil }
      return (entry.0, attention)
    }.sorted { $0.0 < $1.0 }
    func wrap(_ base: Linear, _ path: String) -> DiffusionTrainableLoRALinearRow1559 {
      counter += 1
      let layer = DiffusionTrainableLoRALinearRow1559(
        base: base, rank: rank, scale: scale, key: MLXRandom.key(seed &* 1_000_003 &+ counter))
      installed.append((path, layer))
      return layer
    }
    for (path, attention) in attentions {
      // Each attention replaces its own four children; MLXNN requires `update(modules:)` for that.
      let replacements: [(String, Module)] = [
        ("to_q", wrap(attention.toQ, path + ".to_q")),
        ("to_k", wrap(attention.toK, path + ".to_k")),
        ("to_v", wrap(attention.toV, path + ".to_v")),
        ("to_out", wrap(attention.toOut, path + ".to_out")),
      ]
      attention.update(modules: ModuleChildren.unflattened(replacements))
    }
    unet.freeze()
    for (_, layer) in installed { layer.unfreeze(recursive: false, keys: ["lora_a", "lora_b"]) }
    return installed
  }

  /// The tensors a PEFT-style Diffusers loader (and the engine's merger) reads.
  static func exportTensors(_ layers: [(path: String, layer: DiffusionTrainableLoRALinearRow1559)], alpha: Float)
    -> [String: MLXArray] {
    var tensors: [String: MLXArray] = [:]
    for (path, layer) in layers {
      let exported = path.hasSuffix(".to_out") ? path + ".0" : path
      tensors["unet.\(exported).lora_A.weight"] = layer.loraA.T.asType(.float32)
      tensors["unet.\(exported).lora_B.weight"] = layer.loraB.T.asType(.float32)
      tensors["unet.\(exported).alpha"] = MLXArray([alpha])
    }
    return tensors
  }

  struct CachedExample {
    let item: DiffusionAdapterItemRow1559
    let clean: MLXArray
    let edited: MLXArray?
    let context: MLXArray
  }

  /// VAE-encodes and prompt-encodes the examples once. Item latents use a per-item sample seed.
  static func cache(
    _ items: [DiffusionAdapterItemRow1559], pipeline: StableDiffusionImagePipeline, settings: DiffusionAdapterSettingsRow1559,
    mode: DiffusionAdapterMode
  ) throws -> [CachedExample] {
    let side = settings.resolution
    func latent(_ url: URL, seed: UInt64) throws -> MLXArray {
      let bytes = try DiffusionAdapterImageRow1559.squarePixels(url, side: side)
      let pixels = MLXArray(bytes.map { Float($0) / 127.5 - 1 }).reshaped(1, side, side, 3)
      return try pipeline.vae.encode(pixels, seed: seed)
    }
    return try items.map { item in
      let clean = try latent(item.imageURL, seed: settings.seed &+ UInt64(item.index) &* 2)
      let edited = try item.targetURL.map { try latent($0, seed: settings.seed &+ UInt64(item.index) &* 2 &+ 1) }
      let context = pipeline.encode(item.prompt)
      eval(clean, context)
      if let edited { eval(edited) }
      return CachedExample(item: item, clean: clean, edited: edited, context: context)
    }
  }

  static func train(
    pipeline: StableDiffusionImagePipeline, dataset: DiffusionAdapterDatasetRow1559,
    settings: DiffusionAdapterSettingsRow1559, progress: (Int, Float) -> Void, shouldCancel: () -> Bool
  ) throws -> DiffusionAdapterTrainResultRow1559 {
    try settings.validate()
    guard dataset.mode == settings.mode else {
      throw CoreFailure(code: "invalid_input", message: "The dataset is \(dataset.mode.rawValue) mode but the run asked for \(settings.mode.rawValue).")
    }
    let started = Date()
    let unet = pipeline.unet
    let alphas = try DiffusionAdapterBaseRow1559.trainingAlphasCumulative(pipeline.schedulerConfiguration)
    let range = try DiffusionAdapterObjectiveRow1559.timestepRange(
      mode: settings.mode, strength: settings.strength, previewSteps: settings.previewSteps,
      schedulerConfiguration: pipeline.schedulerConfiguration, trainSteps: alphas.count)
    let layers = installLoRA(into: unet, rank: settings.rank, scale: settings.scale, seed: settings.seed)
    guard !layers.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "This UNet has no attention projections to adapt.")
    }
    let cached = try cache(dataset.train, pipeline: pipeline, settings: settings, mode: settings.mode)
    let emptyContext = pipeline.encode("")
    eval(emptyContext)
    unet.train(false)

    let loss = valueAndGrad(model: unet) { (model: StableDiffusionUNet, arrays: [MLXArray]) -> [MLXArray] in
      let prediction = model(arrays[0], timestep: arrays[1], context: arrays[2]).asType(.float32)
      let difference = prediction - arrays[3]
      return [(difference * difference).mean()]
    }

    MLX.Memory.peakMemory = 0
    var generator = DiffusionAdapterGeneratorRow1559(seed: settings.seed)
    var first: [String: MLXArray] = [:], second: [String: MLXArray] = [:]
    var losses: [Float] = [], rates: [Float] = []
    let trainable = unet.trainableParameters().flattened()
    let parameterCount = trainable.reduce(0) { $0 + $1.1.size }
    var cancelled = false
    for step in 1 ... settings.steps {
      if shouldCancel() { cancelled = true; break }
      var noisy: [MLXArray] = [], targets: [MLXArray] = [], timesteps: [Float] = [], contexts: [MLXArray] = []
      for _ in 0 ..< settings.batchSize {
        let example = cached[generator.integer(0 ... cached.count - 1)]
        let timestep = generator.integer(range)
        let dropped = generator.uniform() < Double(settings.captionDropout)
        let noise = MLXRandom.normal(example.clean.shape, key: MLXRandom.key(generator.next() & 0xFFFF_FFFF))
        let made = DiffusionAdapterObjectiveRow1559.example(
          mode: settings.mode, alphaBar: alphas[timestep], clean: example.clean, edited: example.edited, noise: noise)
        noisy.append(made.noisy)
        targets.append(made.target)
        timesteps.append(Float(timestep))
        contexts.append(dropped ? emptyContext : example.context)
      }
      let inputs = [
        noisy.count == 1 ? noisy[0] : concatenated(noisy, axis: 0), MLXArray(timesteps),
        contexts.count == 1 ? contexts[0] : concatenated(contexts, axis: 0),
        targets.count == 1 ? targets[0] : concatenated(targets, axis: 0),
      ]
      let (values, gradients) = loss(unet, inputs)
      var flat = gradients.flattened()
      var squares = MLXArray(Float(0))
      for (_, gradient) in flat { squares = squares + (gradient * gradient).sum() }
      let norm = sqrt(squares)
      let clip = minimum(MLXArray(Float(1)), 1 / (norm + 1e-6))
      flat = flat.map { ($0.0, $0.1 * clip) }

      let warmup = Float(settings.warmupSteps)
      let rate = settings.warmupSteps > 0 && Float(step) <= warmup
        ? settings.learningRate * Float(step) / warmup : settings.learningRate
      let beta1: Float = 0.9, beta2: Float = 0.999, decay: Float = 0.01
      let correction1 = 1 - powf(beta1, Float(step)), correction2 = 1 - powf(beta2, Float(step))
      var current = Dictionary(uniqueKeysWithValues: unet.trainableParameters().flattened())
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
      unet.update(parameters: ModuleParameters.unflattened(current))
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

  /// Writes the artifact next to its final name and renames it, so no partial file is ever the adapter.
  static func writeArtifact(
    tensors: [String: MLXArray], to url: URL, mode: DiffusionAdapterMode, settings: DiffusionAdapterSettingsRow1559,
    baseFingerprint: String, license: String, settingsDigest: String,
    family: DiffusionAdapterFamilyRow1559 = .stableDiffusion
  ) throws {
    let metadata = [
      "orvlet.family": family.rawValue,
      "orvlet.format": DiffusionAdapterArtifactRow1559.format,
      "orvlet.version": DiffusionAdapterArtifactRow1559.version,
      "orvlet.mode": mode.rawValue,
      "orvlet.rank": String(settings.rank),
      "orvlet.alpha": String(settings.alpha),
      "orvlet.base_fingerprint": baseFingerprint,
      "orvlet.dataset_license": license,
      "orvlet.settings_sha256": settingsDigest,
    ]
    let partial = url.deletingLastPathComponent().appendingPathComponent(".adapter-partial.safetensors")
    try? FileManager.default.removeItem(at: partial)
    try safetensorsData(tensors: tensors, metadata: metadata).write(to: partial)
    try FileManager.default.moveItem(at: partial, to: url)
  }

  /// A canonical float32 safetensors file: tensors sorted by name, header JSON with sorted keys padded
  /// to 8 bytes. The same tensors and metadata always give the same bytes, which MLX's own writer
  /// (dictionary iteration order) does not promise.
  static func safetensorsData(tensors: [String: MLXArray], metadata: [String: String]) throws -> Data {
    var header: [String: Any] = ["__metadata__": metadata]
    var body = Data()
    for name in tensors.keys.sorted() {
      let array = tensors[name]!.asType(.float32)
      eval(array)
      let values = array.asArray(Float.self)
      let start = body.count
      values.withUnsafeBytes { body.append(contentsOf: $0) }
      header[name] = ["dtype": "F32", "shape": array.shape, "data_offsets": [start, body.count]]
    }
    var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys, .withoutEscapingSlashes])
    while json.count % 8 != 0 { json.append(0x20) }
    var length = UInt64(json.count).littleEndian
    var output = Data(bytes: &length, count: 8)
    output.append(json)
    output.append(body)
    return output
  }
}
