// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Synchronization

/// `orvlet-engine diffusion-train` and `orvlet-engine diffusion-eval`
/// (specs/diffusion-adapter-training-row-1559.md, "CLI surface"). No control channel; one JSON
/// receipt on the real stdout, progress on stderr, writes only inside `--output`.
enum EngineDiffusionAdapterCommandRow1559 {
  static let cancelRequested = Atomic<Bool>(false)

  struct Parsed {
    var values: [String: String] = [:]
  }

  static let trainFlags: Set<String> = [
    "--model", "--dataset", "--output", "--rank", "--alpha", "--steps", "--batch", "--learning-rate",
    "--resolution", "--seed", "--strength", "--guidance", "--caption-dropout", "--preview-steps", "--warmup",
  ]
  static let evalFlags: Set<String> = [
    "--model", "--dataset", "--adapter", "--output", "--seed", "--strength", "--guidance", "--preview-steps",
    "--resolution",
  ]

  static func parse(_ arguments: [String], allowed: Set<String>, usage: String) throws -> [String: String] {
    var values: [String: String] = [:]
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      guard allowed.contains(flag), index + 1 < arguments.count, values[flag] == nil else {
        throw CoreFailure(code: "invalid_input", message: usage)
      }
      values[flag] = arguments[index + 1]
      index += 2
    }
    return values
  }

  static func absolute(_ values: [String: String], _ flag: String) throws -> URL {
    guard let path = values[flag], path.hasPrefix("/"), !path.contains("\0") else {
      throw CoreFailure(code: "invalid_input", message: "\(flag) must be an absolute path.")
    }
    return URL(fileURLWithPath: path).standardizedFileURL
  }

  /// Defaults that depend on the base. A non-distilled FLUX.2 Klein previews with its own guidance and
  /// step defaults; a distilled one at its 4 steps without guidance. Flags always override.
  static func settings(
    _ values: [String: String], mode: DiffusionAdapterMode, family: DiffusionAdapterFamilyRow1559 = .stableDiffusion,
    distilled: Bool = false, base: DiffusionAdapterSettingsRow1559 = .init()
  ) throws -> DiffusionAdapterSettingsRow1559 {
    var settings = base
    settings.mode = mode
    if family == .flux2Klein {
      guard mode == .caption else {
        throw CoreFailure(code: "unavailable_capability", message: "FLUX.2 Klein adapters train in caption mode only: the engine's Klein pipeline has no source-image input, so a paired edit could not be evaluated through the shipping loader.")
      }
      settings.previewSteps = distilled ? 4 : 28
      settings.guidance = distilled ? 0 : 4
    }
    func number<T: LosslessStringConvertible>(_ flag: String, _ assign: (T) -> Void) throws {
      guard let text = values[flag] else { return }
      guard let value = T(text) else { throw CoreFailure(code: "invalid_input", message: "\(flag) is not a valid number.") }
      assign(value)
    }
    try number("--rank") { settings.rank = $0 }
    try number("--alpha") { settings.alpha = $0 }
    try number("--steps") { settings.steps = $0 }
    try number("--batch") { settings.batchSize = $0 }
    try number("--learning-rate") { settings.learningRate = $0 }
    try number("--warmup") { settings.warmupSteps = $0 }
    try number("--resolution") { settings.resolution = $0 }
    try number("--seed") { settings.seed = $0 }
    try number("--strength") { settings.strength = $0 }
    try number("--guidance") { settings.guidance = $0 }
    try number("--caption-dropout") { settings.captionDropout = $0 }
    try number("--preview-steps") { settings.previewSteps = $0 }
    if values["--warmup"] == nil { settings.warmupSteps = min(10, settings.steps / 10) }
    try settings.validate()
    return settings
  }

  static func json(_ object: [String: Any]) throws -> String {
    let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
    return String(decoding: data, as: UTF8.self)
  }

  static func log(_ text: String) {
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] \(text)\n".utf8))
  }

  static func installCancellation() -> [DispatchSourceSignal] {
    var sources: [DispatchSourceSignal] = []
    for number in [SIGINT, SIGTERM] {
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
      source.setEventHandler { cancelRequested.store(true, ordering: .relaxed) }
      source.resume()
      sources.append(source)
    }
    return sources
  }

  static func runTrain(_ arguments: [String], write: (String) -> Void) -> Int32 {
    let sources = installCancellation()
    defer { sources.forEach { $0.cancel() } }
    let started = Date()
    do {
      let values = try parse(
        arguments, allowed: trainFlags,
        usage: "Usage: orvlet-engine diffusion-train --model <folder> --dataset <folder> --output <new folder> [--rank N --alpha X --steps N --batch N --learning-rate X --resolution N --seed N --strength X --guidance X --caption-dropout X --preview-steps N --warmup N]")
      let modelURL = try absolute(values, "--model"), datasetURL = try absolute(values, "--dataset")
      let output = try absolute(values, "--output")
      guard !FileManager.default.fileExists(atPath: output.path) else {
        throw CoreFailure(code: "invalid_input", message: "\(output.path) already exists; choose a new folder.")
      }
      let dataset = try DiffusionAdapterDatasetRow1559.load(datasetURL)
      let base = try DiffusionAdapterBaseRow1559.inspect(modelURL)
      let settings = try settings(values, mode: dataset.mode, family: base.family, distilled: base.isDistilled)
      guard dataset.mode == settings.mode else { fatalError("mode follows the dataset") }
      try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)

      let settingsDocument: [String: Any] = [
        "object": "orvlet.diffusion_adapter_settings", "format": DiffusionAdapterArtifactRow1559.format,
        "version": DiffusionAdapterArtifactRow1559.version,
        "family": base.family.rawValue, "isDistilled": base.isDistilled,
        "mode": settings.mode.rawValue, "rank": settings.rank, "alpha": Double(settings.alpha), "steps": settings.steps,
        "batchSize": settings.batchSize, "learningRate": Double(settings.learningRate),
        "warmupSteps": settings.warmupSteps, "resolution": settings.resolution, "seed": settings.seed,
        "strength": Double(settings.strength), "guidance": Double(settings.guidance),
        "captionDropout": Double(settings.captionDropout), "previewSteps": settings.previewSteps,
        "optimizer": "AdamW(beta1=0.9,beta2=0.999,weightDecay=0.01), gradient clip 1.0, constant after linear warmup",
        "model": modelURL.lastPathComponent, "baseFingerprint": base.fingerprint,
        "datasetLicense": dataset.license, "datasetProvenance": dataset.provenance,
        "datasetDigests": dataset.digests,
        "trainItems": dataset.train.map { $0.name }, "validationItems": dataset.validation.map { $0.name },
        "engineVersion": OrvletEngineMain.version,
      ]
      let settingsData = try JSONSerialization.data(
        withJSONObject: settingsDocument, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
      try settingsData.write(to: output.appendingPathComponent("settings.json"))
      let settingsDigest = DiffusionAdapterDatasetRow1559.sha256(settingsData)

      let result: DiffusionAdapterTrainResultRow1559
      let progress = { (step: Int, loss: Float) in
        if step == 1 || step % 10 == 0 { log("step \(step)/\(settings.steps) loss \(loss)") }
      }
      let shouldCancel = { cancelRequested.load(ordering: .relaxed) }
      switch base.family {
      case .stableDiffusion:
        log("loading \(modelURL.lastPathComponent) in float32 for training")
        let pipeline = try StableDiffusionImagePipeline(folder: base.folder, precision: .float32)
        log("training \(settings.steps) steps, \(dataset.train.count) train / \(dataset.validation.count) validation items")
        result = try DiffusionAdapterTrainerRow1559.train(
          pipeline: pipeline, dataset: dataset, settings: settings, progress: progress, shouldCancel: shouldCancel)
      case .flux2Klein:
        log("loading \(modelURL.lastPathComponent) (FLUX.2 Klein, bfloat16 base, float32 adapter) for training")
        let folder = base.folder
        let pipeline = try Flux2AdapterBlockingRow1559.run {
          try await Flux2KleinImagePipelineRow1414(folder: folder, precision: .bfloat16, supportsImageEncoding: true)
        }
        log("training \(settings.steps) steps, \(dataset.train.count) train / \(dataset.validation.count) validation items")
        result = try Flux2AdapterTrainerRow1559.train(
          pipeline: pipeline, dataset: dataset, settings: settings, progress: progress, shouldCancel: shouldCancel)
      }
      let adapter = output.appendingPathComponent("adapter.safetensors")
      if result.cancelled {
        let receipt: [String: Any] = ["object": "orvlet.diffusion_adapter_train", "status": "cancelled",
          "stepsCompleted": result.losses.count, "output": output.path]
        write(try json(receipt))
        return 130
      }
      try DiffusionAdapterTrainerRow1559.writeArtifact(
        tensors: result.tensors, to: adapter, mode: settings.mode, settings: settings,
        baseFingerprint: base.fingerprint, license: dataset.license, settingsDigest: settingsDigest,
        family: base.family)
      let logDocument: [String: Any] = [
        "object": "orvlet.diffusion_adapter_training_log", "losses": result.losses.map(Double.init),
        "learningRates": result.learningRates.map(Double.init), "trainableParameters": result.trainableParameters,
        "trainSeconds": result.seconds, "peakMLXBytes": result.peakBytes,
      ]
      try JSONSerialization.data(withJSONObject: logDocument, options: [.prettyPrinted, .sortedKeys])
        .write(to: output.appendingPathComponent("training-log.json"))
      mlxClear()

      let evaluation = try DiffusionAdapterEvaluatorRow1559.run(
        base: base, adapter: adapter, dataset: dataset, settings: settings, output: output,
        shouldCancel: { cancelRequested.load(ordering: .relaxed) }, log: log)
      let receipt: [String: Any] = [
        "object": "orvlet.diffusion_adapter_train", "status": evaluation.improved ? "improved" : "not_improved",
        "family": base.family.rawValue,
        "mode": settings.mode.rawValue, "output": output.path, "adapter": adapter.path,
        "steps": result.losses.count, "firstLoss": Double(result.losses.first ?? 0),
        "lastLoss": Double(result.losses.last ?? 0), "trainSeconds": result.seconds,
        "peakMLXBytes": result.peakBytes, "checks": evaluation.json["checks"] ?? [:],
        "deltaLoss": evaluation.json["deltaLoss"] ?? 0, "deltaPixelMSE": evaluation.json["deltaPixelMSE"] ?? 0,
        "milliseconds": Int((Date().timeIntervalSince(started) * 1000).rounded()),
      ]
      write(try json(receipt))
      return evaluation.improved ? 0 : 3
    } catch {
      log("diffusion-train: \(LocalModelServer.message(for: error))")
      return 1
    }
  }

  static func runEval(_ arguments: [String], write: (String) -> Void) -> Int32 {
    let sources = installCancellation()
    defer { sources.forEach { $0.cancel() } }
    let started = Date()
    do {
      let values = try parse(
        arguments, allowed: evalFlags,
        usage: "Usage: orvlet-engine diffusion-eval --model <folder> --dataset <folder> --adapter <file.safetensors> --output <new folder> [--seed N --strength X --guidance X --preview-steps N --resolution N]")
      let modelURL = try absolute(values, "--model"), datasetURL = try absolute(values, "--dataset")
      let adapter = try absolute(values, "--adapter"), output = try absolute(values, "--output")
      guard !FileManager.default.fileExists(atPath: output.path) else {
        throw CoreFailure(code: "invalid_input", message: "\(output.path) already exists; choose a new folder.")
      }
      let dataset = try DiffusionAdapterDatasetRow1559.load(datasetURL)
      let base = try DiffusionAdapterBaseRow1559.inspect(modelURL)
      let settings = try settings(values, mode: dataset.mode, family: base.family, distilled: base.isDistilled)
      try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
      let evaluation = try DiffusionAdapterEvaluatorRow1559.run(
        base: base, adapter: adapter, dataset: dataset, settings: settings, output: output,
        shouldCancel: { cancelRequested.load(ordering: .relaxed) }, log: log)
      let receipt: [String: Any] = [
        "object": "orvlet.diffusion_adapter_eval", "status": evaluation.improved ? "improved" : "not_improved",
        "family": base.family.rawValue,
        "mode": settings.mode.rawValue, "output": output.path, "checks": evaluation.json["checks"] ?? [:],
        "deltaLoss": evaluation.json["deltaLoss"] ?? 0, "deltaPixelMSE": evaluation.json["deltaPixelMSE"] ?? 0,
        "adapterSHA256": evaluation.json["adapterSHA256"] ?? "",
        "milliseconds": Int((Date().timeIntervalSince(started) * 1000).rounded()),
      ]
      write(try json(receipt))
      return evaluation.improved ? 0 : 3
    } catch {
      log("diffusion-eval: \(LocalModelServer.message(for: error))")
      return 1
    }
  }

  private static func mlxClear() { MLX.Memory.clearCache() }
}
