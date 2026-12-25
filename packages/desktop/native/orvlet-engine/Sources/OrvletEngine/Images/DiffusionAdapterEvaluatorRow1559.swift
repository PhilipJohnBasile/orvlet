// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Diffusion adapter training, part 3: reloaded-artifact evaluation
// (specs/diffusion-adapter-training-row-1559.md, "Reloaded-artifact evaluation"). The adapter is
// loaded through `ImagePipelineLoader`/`DiffusionLoRAsV153.merge` into a fresh float16 pipeline, the
// path the Images panel uses, and compared with the base on fixed held-out references and seeds.

import Foundation
import MLX

struct DiffusionAdapterMetricsRow1559 {
  var lossMean: Double
  var pixelMSEMean: Double
  var perItemLoss: [String: Double]
  var perItemPixelMSE: [String: Double]
  /// PNG bytes by preview name, plus their SHA-256.
  var generated: [String: Data]
}

enum DiffusionAdapterEvaluatorRow1559 {
  /// Fixed timestep fractions (of the sampled range) and noise draws per item.
  static let timestepFractions: [Double] = [0.1, 0.3, 0.5, 0.7, 0.9]
  static let noiseDraws = 2

  /// Held-out loss and fixed-seed generations for `items` on `pipeline` (base or adapted).
  static func measure(
    pipeline: StableDiffusionImagePipeline, items: [DiffusionAdapterItemRow1559], settings: DiffusionAdapterSettingsRow1559,
    shouldCancel: () -> Bool
  ) throws -> DiffusionAdapterMetricsRow1559 {
    let alphas = try DiffusionAdapterBaseRow1559.trainingAlphasCumulative(pipeline.schedulerConfiguration)
    let range = try DiffusionAdapterObjectiveRow1559.timestepRange(
      mode: settings.mode, strength: settings.strength, previewSteps: settings.previewSteps,
      schedulerConfiguration: pipeline.schedulerConfiguration, trainSteps: alphas.count)
    let side = settings.resolution
    var perLoss: [String: Double] = [:], perPixel: [String: Double] = [:], generated: [String: Data] = [:]
    for item in items {
      if shouldCancel() { throw CancellationError() }
      let sourceBytes = try DiffusionAdapterImageRow1559.squarePixels(item.imageURL, side: side)
      let targetBytes = try item.targetURL.map { try DiffusionAdapterImageRow1559.squarePixels($0, side: side) }
      func latent(_ bytes: [UInt8], seed: UInt64) throws -> MLXArray {
        try pipeline.vae.encode(MLXArray(bytes.map { Float($0) / 127.5 - 1 }).reshaped(1, side, side, 3), seed: seed)
      }
      let clean = try latent(sourceBytes, seed: settings.seed &+ UInt64(item.index) &* 2)
      let edited = try targetBytes.map { try latent($0, seed: settings.seed &+ UInt64(item.index) &* 2 &+ 1) }
      let context = pipeline.encode(item.prompt)
      var total = 0.0, count = 0
      for fraction in timestepFractions {
        let timestep = range.lowerBound + Int((Double(range.count - 1) * fraction).rounded())
        for draw in 0 ..< noiseDraws {
          let key = MLXRandom.key(settings.seed &* 7919 &+ UInt64(item.index) &* 101 &+ UInt64(draw) &* 13 &+ UInt64(timestep))
          let noise = MLXRandom.normal(clean.shape, key: key)
          let made = DiffusionAdapterObjectiveRow1559.example(
            mode: settings.mode, alphaBar: alphas[timestep], clean: clean, edited: edited, noise: noise)
          let prediction = pipeline.unet(made.noisy, timestep: MLXArray([Float(timestep)]), context: context)
            .asType(.float32)
          let difference = prediction - made.target
          let value = (difference * difference).mean()
          eval(value)
          total += Double(value.item(Float.self))
          count += 1
        }
      }
      perLoss[item.name] = total / Double(count)

      let png = try DiffusionAdapterImageRow1559.pngData(rgb: sourceBytes, side: side)
      var job = ImageJob(
        prompt: item.prompt, negativePrompt: "", width: side, height: side, steps: settings.previewSteps,
        seed: settings.seed &+ UInt64(item.index), guidanceScale: settings.guidance)
      let reference: [UInt8]
      switch settings.mode {
      case .caption:
        reference = sourceBytes
      case .pairedEdit:
        job.sourceImage = ImageGenerationPNGInput(data: png, width: side, height: side)
        job.strength = settings.strength
        reference = targetBytes ?? sourceBytes
      }
      let output = try pipeline.generate(job, initialNoise: nil) { _ in }
      perPixel[item.name] = DiffusionAdapterImageRow1559.meanSquaredError(output, reference)
      generated[item.name] = try DiffusionAdapterImageRow1559.pngData(rgb: output, side: side)
    }
    return DiffusionAdapterMetricsRow1559(
      // Summed in item order: dictionary iteration order differs between runs and would move the last digits.
      lossMean: items.reduce(0.0) { $0 + (perLoss[$1.name] ?? 0) } / Double(max(items.count, 1)),
      pixelMSEMean: items.reduce(0.0) { $0 + (perPixel[$1.name] ?? 0) } / Double(max(items.count, 1)),
      perItemLoss: perLoss, perItemPixelMSE: perPixel, generated: generated)
  }

  /// Measures one pipeline variant of the base: `loras` empty is the base itself.
  static func measureVariant(
    base: DiffusionAdapterBaseRow1559, loras: [ResolvedDiffusionLoRAV153], items: [DiffusionAdapterItemRow1559],
    settings: DiffusionAdapterSettingsRow1559, shouldCancel: @escaping () -> Bool
  ) throws -> DiffusionAdapterMetricsRow1559 {
    switch base.family {
    case .stableDiffusion:
      let pipeline = try StableDiffusionImagePipeline(folder: base.folder, precision: .float16, loras: loras)
      return try measure(pipeline: pipeline, items: items, settings: settings, shouldCancel: shouldCancel)
    case .flux2Klein:
      let folder = base.folder
      let pipeline = try Flux2AdapterBlockingRow1559.run {
        try await Flux2KleinImagePipelineRow1414(
          folder: folder, precision: .bfloat16, loras: loras, supportsImageEncoding: true)
      }
      return try Flux2AdapterTrainerRow1559.measure(
        pipeline: pipeline, items: items, settings: settings, shouldCancel: shouldCancel)
    }
  }

  struct Evaluation {
    var json: [String: Any]
    var improved: Bool
  }

  /// Validates the artifact, then measures base, zero-scale and adapted pipelines and writes
  /// previews and `evaluation.json` into `output` (which must not exist).
  static func run(
    base: DiffusionAdapterBaseRow1559, adapter: URL, dataset: DiffusionAdapterDatasetRow1559,
    settings: DiffusionAdapterSettingsRow1559, output: URL, shouldCancel: @escaping () -> Bool,
    log: (String) -> Void
  ) throws -> Evaluation {
    try settings.validate()
    let header = try DiffusionAdapterArtifactRow1559.validate(adapter, base: base)
    guard header.mode == dataset.mode, header.mode == settings.mode else {
      throw CoreFailure(code: "invalid_input", message: "The adapter was trained in \(header.mode.rawValue) mode, not \(dataset.mode.rawValue) mode.")
    }
    try DiffusionAdapterArtifactRow1559.refuseDuplicateBytes([adapter])
    let digest = try DiffusionAdapterArtifactRow1559.fileSHA256(adapter)
    let full = try DiffusionLoRAsV153.resolve([DiffusionLoRASelectionV153(path: adapter.path, scale: 1)])
    let zero = try DiffusionLoRAsV153.resolve([DiffusionLoRASelectionV153(path: adapter.path, scale: 0)])
    let validation = dataset.validation
    let fm = FileManager.default
    try fm.createDirectory(at: output.appendingPathComponent("previews"), withIntermediateDirectories: true)

    log("evaluating the base model")
    let baseMetrics: DiffusionAdapterMetricsRow1559
    do {
      baseMetrics = try measureVariant(
        base: base, loras: [], items: validation, settings: settings, shouldCancel: shouldCancel)
    }
    log("evaluating the adapter at scale 0 (identity)")
    let zeroMetrics: DiffusionAdapterMetricsRow1559
    do {
      zeroMetrics = try measureVariant(
        base: base, loras: zero, items: validation, settings: settings, shouldCancel: shouldCancel)
    }
    log("evaluating the reloaded adapter")
    let adaptedMetrics: DiffusionAdapterMetricsRow1559
    do {
      adaptedMetrics = try measureVariant(
        base: base, loras: full, items: validation, settings: settings, shouldCancel: shouldCancel)
    }

    var previewDigests: [String: String] = [:]
    func write(_ name: String, _ data: Data) throws {
      try data.write(to: output.appendingPathComponent("previews/\(name).png"))
      previewDigests["\(name).png"] = DiffusionAdapterDatasetRow1559.sha256(data)
    }
    for item in validation {
      let side = settings.resolution
      let source = try DiffusionAdapterImageRow1559.squarePixels(item.imageURL, side: side)
      switch settings.mode {
      case .caption:
        try write("\(item.name)-reference", DiffusionAdapterImageRow1559.pngData(rgb: source, side: side))
      case .pairedEdit:
        try write("\(item.name)-source", DiffusionAdapterImageRow1559.pngData(rgb: source, side: side))
        if let url = item.targetURL {
          let target = try DiffusionAdapterImageRow1559.squarePixels(url, side: side)
          try write("\(item.name)-target", DiffusionAdapterImageRow1559.pngData(rgb: target, side: side))
        }
      }
      if let data = baseMetrics.generated[item.name] { try write("\(item.name)-base", data) }
      if let data = adaptedMetrics.generated[item.name] { try write("\(item.name)-adapter", data) }
    }

    let identity = zeroMetrics.lossMean == baseMetrics.lossMean
      && zeroMetrics.generated == baseMetrics.generated
    let lossImproved = adaptedMetrics.lossMean < baseMetrics.lossMean
    let pixelImproved = adaptedMetrics.pixelMSEMean < baseMetrics.pixelMSEMean
    let improved = lossImproved && pixelImproved && identity
    func perItem(_ metrics: DiffusionAdapterMetricsRow1559) -> [String: Any] {
      ["lossMean": metrics.lossMean, "pixelMSEMean": metrics.pixelMSEMean,
       "perItemLoss": metrics.perItemLoss, "perItemPixelMSE": metrics.perItemPixelMSE]
    }
    let json: [String: Any] = [
      "object": "orvlet.diffusion_adapter_evaluation",
      "mode": settings.mode.rawValue,
      "adapterFile": adapter.lastPathComponent,
      "adapterSHA256": digest,
      "baseFingerprint": base.fingerprint,
      "rank": header.rank, "alpha": Double(header.alpha),
      "validationItems": validation.map { $0.name },
      "seed": settings.seed, "resolution": settings.resolution, "previewSteps": settings.previewSteps,
      "guidance": Double(settings.guidance), "strength": Double(settings.strength),
      "base": perItem(baseMetrics),
      "adapterScaleZero": perItem(zeroMetrics),
      "adapter": perItem(adaptedMetrics),
      "deltaLoss": adaptedMetrics.lossMean - baseMetrics.lossMean,
      "deltaPixelMSE": adaptedMetrics.pixelMSEMean - baseMetrics.pixelMSEMean,
      "checks": [
        "zeroScaleIdentity": identity, "heldOutLossImproved": lossImproved, "heldOutPixelMSEImproved": pixelImproved,
      ],
      "improved": improved,
      "previewDigests": previewDigests,
      "family": base.family.rawValue,
      "pipeline": base.family == .stableDiffusion
        ? "float16 StableDiffusionImagePipeline with ImagePipelineLoader/DiffusionLoRAsV153.merge"
        : "bfloat16 Flux2KleinImagePipeline with ImagePipelineLoader/DiffusionLoRAsV153.merge",
    ]
    let data = try JSONSerialization.data(withJSONObject: json, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    try data.write(to: output.appendingPathComponent("evaluation.json"))
    return Evaluation(json: json, improved: improved)
  }
}
