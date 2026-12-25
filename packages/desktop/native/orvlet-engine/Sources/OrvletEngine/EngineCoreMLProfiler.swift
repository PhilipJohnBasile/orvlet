// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreML
import CryptoKit
import Darwin
import Foundation

/// Core ML placement and model-wide prediction timing (specs/coreml-compute-plan-profiler.md).
enum EngineCoreMLProfiler {
  enum ComputeUnit: String, CaseIterable, Codable, Sendable {
    case cpuOnly
    case cpuAndGPU
    case cpuAndNeuralEngine
    case all

    var configuration: MLComputeUnits {
      switch self {
      case .cpuOnly: .cpuOnly
      case .cpuAndGPU: .cpuAndGPU
      case .cpuAndNeuralEngine: .cpuAndNeuralEngine
      case .all: .all
      }
    }

    var requiresDevice: String? {
      switch self {
      case .cpuOnly: nil
      case .cpuAndGPU: "gpu"
      case .cpuAndNeuralEngine: "neuralEngine"
      case .all: nil
      }
    }
  }

  struct Options: Equatable, Sendable {
    let model: URL
    let input: URL
    let warmups: Int
    let runs: Int
    let output: URL?

    static let warmupRange = 0...10
    static let runRange = 1...50

    static func parse(_ arguments: [String]) throws -> Self {
      var values: [String: String] = [:]
      var index = 0
      while index < arguments.count {
        let flag = arguments[index]
        guard ["--model", "--input", "--warmups", "--runs", "--output"].contains(flag),
          values[flag] == nil, index + 1 < arguments.count
        else {
          throw invalid(
            "Unknown, repeated, or incomplete option '\(flag)'.\n\(EngineCoreMLProfileCommand.usage)"
          )
        }
        values[flag] = arguments[index + 1]
        index += 2
      }
      guard let modelPath = values["--model"], let inputPath = values["--input"],
        modelPath.hasPrefix("/"), inputPath.hasPrefix("/")
      else {
        throw invalid(
          "Name absolute --model and --input paths.\n\(EngineCoreMLProfileCommand.usage)")
      }
      let model = URL(fileURLWithPath: modelPath).standardizedFileURL
      let input = URL(fileURLWithPath: inputPath).standardizedFileURL
      guard model != input else { throw invalid("The model and input paths must be different.") }
      guard ["mlmodel", "mlpackage", "mlmodelc"].contains(model.pathExtension.lowercased()) else {
        throw invalid("--model must name a .mlmodel, .mlpackage or .mlmodelc file.")
      }
      let warmups = try integer(values["--warmups"], default: 2, flag: "--warmups")
      let runs = try integer(values["--runs"], default: 5, flag: "--runs")
      guard warmupRange.contains(warmups) else { throw invalid("--warmups must be from 0 to 10.") }
      guard runRange.contains(runs) else { throw invalid("--runs must be from 1 to 50.") }
      if let outputPath = values["--output"], !outputPath.hasPrefix("/") {
        throw invalid("--output must be an absolute path separate from the model and input.")
      }
      let output = values["--output"].map { URL(fileURLWithPath: $0).standardizedFileURL }
      if let output {
        guard output.path.hasPrefix("/"), output != model, output != input else {
          throw invalid("--output must be an absolute path separate from the model and input.")
        }
      }
      return Self(model: model, input: input, warmups: warmups, runs: runs, output: output)
    }

    private static func integer(_ text: String?, default fallback: Int, flag: String) throws -> Int
    {
      guard let text else { return fallback }
      guard let value = Int(text) else { throw invalid("\(flag) must be a whole number.") }
      return value
    }
  }

  struct Operation: Codable, Sendable {
    let id: String
    let kind: String
    let supportedDevices: [String]?
    let preferredDevice: String?
    /// Relative estimated workload from MLComputePlan, not time in milliseconds.
    let relativeCost: Double?
  }

  /// Operations and summed relative cost per preferred device, from the same plan. Arithmetic over
  /// `MLComputePlan` data, not a measurement.
  struct Residency: Codable, Sendable, Equatable {
    /// `cpu`, `gpu`, `neuralEngine`, or `unreported` when Core ML named no preferred device.
    let device: String
    let operations: Int
    /// Sum of the operations' relative cost weights; nil when Core ML gave none of them a cost.
    let relativeCost: Double?
  }

  struct ConfigurationResult: Codable, Sendable {
    let computeUnits: ComputeUnit
    let status: String
    let planStatus: String
    let operationCoverage: String
    let modelLoadMilliseconds: Double?
    let predictionMilliseconds: [Double]
    let medianPredictionMilliseconds: Double?
    let p95PredictionMilliseconds: Double?
    let operations: [Operation]
    let unavailableReason: String?
    /// When this configuration's plan, load and predictions ran (ISO 8601).
    var startedAt: String? = nil
    var finishedAt: String? = nil
    var operationCount: Int? = nil
    var residency: [Residency]? = nil
    /// Spread of the measured prediction samples (milliseconds).
    var minPredictionMilliseconds: Double? = nil
    var maxPredictionMilliseconds: Double? = nil
    /// Core ML's own error when the compute plan could not be loaded.
    var planUnavailableReason: String? = nil
  }

  struct Receipt: Codable, Sendable {
    struct Model: Codable, Sendable {
      let format: String
      let structure: String
      /// SHA-256 of the model as named on disk (a bundle's sorted relative paths, sizes and bytes).
      var digest: String? = nil
    }
    struct Machine: Codable, Sendable {
      let chip: String
      let osVersion: String
    }
    struct Settings: Codable, Sendable {
      let warmups: Int
      let runs: Int
    }
    struct Power: Codable, Sendable {
      let status: String
      let reason: String
    }
    /// `measured` when at least one configuration completed predictions; otherwise `unavailable`
    /// with the reason, while the compute plans are still reported.
    struct Prediction: Codable, Sendable, Equatable {
      let status: String
      var reason: String? = nil
    }
    /// What kind of number each receipt field is, stated in the receipt itself so an estimate is
    /// never read as a measurement.
    struct Labels: Codable, Sendable, Equatable {
      let relativeCost: String
      let residency: String
      let modelLoadMilliseconds: String
      let predictionMilliseconds: String
      let comparison: String

      static let standard = Labels(
        relativeCost: "estimate: MLComputePlan relative workload weight for the operation, "
          + "a fraction of the model's estimated workload, not a duration",
        residency: "derived: operation counts and summed relative cost weights per preferred "
          + "device from the same plan, not a measurement",
        modelLoadMilliseconds: "measured: wall-clock model load for this compute-unit configuration",
        predictionMilliseconds: "measured: wall-clock end-to-end prediction of the whole model "
          + "on a monotonic clock, after warm-ups; not attributed to operations",
        comparison: "reported side by side, not reconciled: a configuration's estimated "
          + "residency and its measured latency may disagree, and neither is adjusted to fit the other")
    }
    let object: String
    let version: String
    let createdAt: String
    var labels: Labels? = .standard
    /// One captured run: every configuration and operation below belongs to it.
    var runId: String? = nil
    var startedAt: String? = nil
    var finishedAt: String? = nil
    let machine: Machine
    let model: Model
    let settings: Settings
    let configurations: [ConfigurationResult]
    var prediction: Prediction? = nil
    let power: Power
  }

  static let maximumOperations = 100_000
  static let configurations = ComputeUnit.allCases

  static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }

  static func run(options: Options) async throws -> Receipt {
    guard FileManager.default.isReadableFile(atPath: options.model.path),
      FileManager.default.isReadableFile(atPath: options.input.path)
    else {
      throw CoreFailure(
        code: "model_not_found",
        message: "The selected Core ML model or input JSON is not readable.")
    }
    try requireModelLayout(options.model)
    let input = try EngineCoreMLInputs(path: options.input)
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let runStarted = Date()
    let digest = try modelDigest(options.model)
    let compiledURL: URL
    let compiledByCommand: Bool
    if options.model.pathExtension.lowercased() == "mlmodelc" {
      compiledURL = options.model
      compiledByCommand = false
    } else {
      compiledURL = try await MLModel.compileModel(at: options.model)
      compiledByCommand = true
    }
    defer { if compiledByCommand { try? FileManager.default.removeItem(at: compiledURL) } }

    let redact = pathRedactor([options.model, options.input, compiledURL])
    var results: [ConfigurationResult] = []
    for units in configurations {
      let started = Date()
      var result = try await profile(
        units, compiledURL: compiledURL, input: input, warmups: options.warmups,
        runs: options.runs, redact: redact)
      result.startedAt = formatter.string(from: started)
      result.finishedAt = formatter.string(from: Date())
      result.operationCount = result.operations.count
      result.residency = residency(result.operations)
      result.minPredictionMilliseconds = result.predictionMilliseconds.min()
      result.maxPredictionMilliseconds = result.predictionMilliseconds.max()
      results.append(result)
    }
    let predicted = results.contains { !$0.predictionMilliseconds.isEmpty }
    guard predicted || results.contains(where: { $0.planStatus == "available" }) else {
      let reasons = results.map {
        "\($0.computeUnits.rawValue): "
          + [$0.planUnavailableReason, $0.unavailableReason ?? $0.status]
          .compactMap { $0 }.joined(separator: " ")
      }
      throw CoreFailure(
        code: "provider_failure",
        message: "Core ML could neither load a compute plan nor complete a prediction. "
          + reasons.joined(separator: "; "))
    }
    let prediction: Receipt.Prediction =
      predicted
      ? .init(status: "measured")
      : .init(
        status: "unavailable",
        reason: "No compute-unit configuration completed a prediction, so no latency is reported; "
          + "each configuration's unavailableReason carries Core ML's error. The compute plans "
          + "below need no prediction and are reported.")
    let structure = results.flatMap(\.operations).isEmpty ? "unavailable" : "reported"
    let finished = Date()
    return Receipt(
      object: "orvlet.coreml.profile", version: OrvletEngineMain.version,
      createdAt: formatter.string(from: finished),
      runId: UUID().uuidString.lowercased(),
      startedAt: formatter.string(from: runStarted), finishedAt: formatter.string(from: finished),
      machine: .init(
        chip: EngineBenchmark.chip(),
        osVersion: ProcessInfo.processInfo.operatingSystemVersionString),
      model: .init(format: "Core ML", structure: structure, digest: digest),
      settings: .init(warmups: options.warmups, runs: options.runs),
      configurations: results,
      prediction: prediction,
      power: .init(
        status: "unavailable",
        reason: "MLComputePlan and Xcode's Core ML performance report "
          + "do not expose power or energy measurements, and macOS reports per-device power "
          + "only through private interfaces or root-only powermetrics."))
  }

  /// Core ML's error text, bounded; never a guessed cause.
  static func coreMLMessage(_ error: Error) -> String {
    let text = (error as NSError).localizedDescription
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let bounded = text.count > 600 ? String(text.prefix(600)) + "…" : text
    return bounded.isEmpty ? String(describing: type(of: error)) : bounded
  }

  /// Replaces the model, input and compilation paths (plain, `file://` and `/private`-resolved
  /// forms) in Core ML's messages, so the receipt never carries a local path.
  static func pathRedactor(_ urls: [URL]) -> (String) -> String {
    var paths: Set<String> = []
    for url in urls {
      for path in [url.path, url.resolvingSymlinksInPath().path] {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        paths.insert(trimmed)
        if trimmed.hasPrefix("/private/") { paths.insert(String(trimmed.dropFirst("/private".count))) }
        else { paths.insert("/private" + trimmed) }
      }
    }
    let ordered = paths.filter { $0.count > 1 }.sorted { $0.count > $1.count }
    return { text in
      var result = text
      for path in ordered {
        result = result.replacingOccurrences(of: "file://" + path, with: "<local path>")
        result = result.replacingOccurrences(of: path, with: "<local path>")
      }
      return result
    }
  }

  /// Refuses a model whose on-disk layout Core ML cannot open, before Core ML sees it. Core ML
  /// terminates the process instead of throwing on several malformed layouts (observed on macOS
  /// 27.0.1): a compiled bundle without `coremldata.bin` (C++ `ios_base::failure`), an ML Program
  /// bundle without `model.mil` (SIGSEGV), and a package manifest without `fileFormatVersion`
  /// (`nlohmann::json` `out_of_range`).
  static func requireModelLayout(_ url: URL) throws {
    var isDirectory: ObjCBool = false
    let exists = FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory)
    let kind = url.pathExtension.lowercased()
    let bundle = kind == "mlmodelc" || kind == "mlpackage"
    guard exists, isDirectory.boolValue == bundle else {
      throw invalid(
        bundle
          ? "The selected .\(url.pathExtension) is not a Core ML model bundle folder."
          : "The selected .mlmodel is not a single model file.")
    }
    func unusable(_ reason: String) -> CoreFailure {
      invalid("The selected .\(url.pathExtension) is not a usable Core ML model: \(reason).")
    }
    func requireFile(_ relative: String) throws {
      let values = try? url.appendingPathComponent(relative)
        .resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
      guard values?.isRegularFile == true, (values?.fileSize ?? 0) > 0 else {
        throw unusable("\(relative) is missing or empty")
      }
    }
    func smallJSON(_ relative: String) -> Any? {
      let file = url.appendingPathComponent(relative)
      guard let size = (try? file.resourceValues(forKeys: [.fileSizeKey]))?.fileSize,
        size <= 4 << 20, let data = try? Data(contentsOf: file)
      else { return nil }
      return try? JSONSerialization.jsonObject(with: data)
    }
    switch kind {
    case "mlmodelc":
      try requireFile("coremldata.bin")
      // An ML Program bundle (named by its metadata, or carrying program weights) needs its program.
      let metadata = (smallJSON("metadata.json") as? [[String: Any]])?.first
      let modelType = (metadata?["modelType"] as? [String: Any])?["name"] as? String
      let hasProgramWeights = FileManager.default.fileExists(
        atPath: url.appendingPathComponent("weights/weight.bin").path)
      if modelType == "MLModelType_mlProgram" || hasProgramWeights {
        try requireFile("model.mil")
      }
    case "mlpackage":
      try requireFile("Manifest.json")
      guard let manifest = smallJSON("Manifest.json") as? [String: Any] else {
        throw unusable("Manifest.json is not a JSON object")
      }
      guard manifest["fileFormatVersion"] is String else {
        throw unusable("Manifest.json has no fileFormatVersion")
      }
      guard let entries = manifest["itemInfoEntries"] as? [String: Any],
        let root = manifest["rootModelIdentifier"] as? String,
        let item = entries[root] as? [String: Any], let path = item["path"] as? String
      else {
        throw unusable("Manifest.json names no root model item with a path")
      }
      let components = path.split(separator: "/")
      guard !path.hasPrefix("/"), !components.isEmpty, !components.contains("..") else {
        throw unusable("Manifest.json's root model path leaves the package")
      }
      try requireFile("Data/" + path)
    default:
      break
    }
  }

  /// Operation counts and summed relative cost per preferred device.
  static func residency(_ operations: [Operation]) -> [Residency] {
    var totals: [String: (operations: Int, cost: Double, costed: Bool)] = [:]
    for operation in operations {
      let device = operation.preferredDevice ?? "unreported"
      var entry = totals[device] ?? (0, 0, false)
      entry.operations += 1
      if let cost = operation.relativeCost, cost.isFinite, cost >= 0 {
        entry.cost += cost
        entry.costed = true
      }
      totals[device] = entry
    }
    return totals.keys.sorted().map { device in
      let entry = totals[device]!
      return Residency(device: device, operations: entry.operations,
        relativeCost: entry.costed ? (entry.cost * 1_000_000).rounded() / 1_000_000 : nil)
    }
  }

  /// SHA-256 of a model file, or of a bundle's regular files in sorted relative-path order (each
  /// path, its size and its bytes). Symbolic links are not followed.
  static func modelDigest(_ url: URL) throws -> String {
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory) else {
      throw CoreFailure(code: "model_not_found", message: "The selected Core ML model is not readable.")
    }
    var files: [(relative: String, url: URL)] = []
    if isDirectory.boolValue {
      let keys: [URLResourceKey] = [.isRegularFileKey, .isSymbolicLinkKey]
      let root = url.standardizedFileURL.resolvingSymlinksInPath().path
      guard let enumerator = FileManager.default.enumerator(at: url, includingPropertiesForKeys: keys) else {
        throw CoreFailure(code: "model_not_found", message: "The selected Core ML model is not readable.")
      }
      for case let file as URL in enumerator {
        let values = try file.resourceValues(forKeys: Set(keys))
        guard values.isRegularFile == true, values.isSymbolicLink != true else { continue }
        let path = file.standardizedFileURL.resolvingSymlinksInPath().path
        let relative = path.hasPrefix(root + "/") ? String(path.dropFirst(root.count + 1)) : file.lastPathComponent
        files.append((relative, file))
      }
      files.sort { $0.relative < $1.relative }
    } else {
      files = [("", url)]
    }
    var hasher = SHA256()
    for file in files {
      hasher.update(data: Data(file.relative.utf8))
      hasher.update(data: Data([0]))
      let handle = try FileHandle(forReadingFrom: file.url)
      defer { try? handle.close() }
      var size: UInt64 = 0
      while let chunk = try handle.read(upToCount: 4 << 20), !chunk.isEmpty {
        size += UInt64(chunk.count)
        hasher.update(data: chunk)
      }
      withUnsafeBytes(of: size.littleEndian) { hasher.update(bufferPointer: $0) }
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private static func profile(
    _ units: ComputeUnit, compiledURL: URL, input: EngineCoreMLInputs,
    warmups: Int, runs: Int, redact: (String) -> String
  ) async throws -> ConfigurationResult {
    if let required = units.requiresDevice,
      !MLModel.availableComputeDevices.contains(where: { deviceName($0) == required })
    {
      return .init(
        computeUnits: units, status: "device_unavailable", planStatus: "not_loaded",
        operationCoverage: "unavailable",
        modelLoadMilliseconds: nil, predictionMilliseconds: [], medianPredictionMilliseconds: nil,
        p95PredictionMilliseconds: nil, operations: [],
        unavailableReason: "The required compute device is not available on this Mac.")
    }
    let configuration = MLModelConfiguration()
    configuration.computeUnits = units.configuration
    let plan: MLComputePlan?
    var planError: String? = nil
    do {
      plan = try await MLComputePlan.load(contentsOf: compiledURL, configuration: configuration)
    } catch {
      plan = nil
      planError = "Core ML could not load the compute plan: " + redact(coreMLMessage(error))
    }
    let (operations, operationLimitReached) = plan.map { operationProfiles($0) } ?? ([], false)
    let missingUsage = operations.contains {
      $0.preferredDevice == nil || $0.supportedDevices == nil
    }
    let operationCoverage =
      plan == nil
      ? "unavailable"
      : operationLimitReached
        ? "limit_reached"
        : operations.isEmpty ? "not_exposed" : missingUsage ? "metadata_incomplete" : "complete"
    let model: MLModel
    let loadStarted = ContinuousClock.now
    do {
      model = try await MLModel.load(contentsOf: compiledURL, configuration: configuration)
    } catch {
      var result = ConfigurationResult(
        computeUnits: units, status: "unavailable",
        planStatus: plan == nil ? "unavailable" : "available",
        operationCoverage: operationCoverage, modelLoadMilliseconds: nil,
        predictionMilliseconds: [], medianPredictionMilliseconds: nil,
        p95PredictionMilliseconds: nil, operations: operations,
        unavailableReason: "Core ML could not load the model for this compute-unit configuration: "
          + redact(coreMLMessage(error)))
      result.planUnavailableReason = planError
      return result
    }
    let loadMs = EngineBenchmark.milliseconds(loadStarted, .now)
    let provider = try input.provider(for: model)
    do {
      for _ in 0..<warmups { _ = try await model.prediction(from: provider) }
      var samples: [Double] = []
      for _ in 0..<runs {
        let started = ContinuousClock.now
        _ = try await model.prediction(from: provider)
        samples.append(EngineBenchmark.milliseconds(started, .now))
      }
      var result = ConfigurationResult(
        computeUnits: units, status: "complete",
        planStatus: plan == nil ? "unavailable" : "available",
        operationCoverage: operationCoverage, modelLoadMilliseconds: loadMs,
        predictionMilliseconds: samples,
        medianPredictionMilliseconds: EngineBenchmark.median(samples),
        p95PredictionMilliseconds: percentile95(samples),
        operations: operations, unavailableReason: nil)
      result.planUnavailableReason = planError
      return result
    } catch {
      var result = ConfigurationResult(
        computeUnits: units, status: "prediction_failed",
        planStatus: plan == nil ? "unavailable" : "available",
        operationCoverage: operationCoverage, modelLoadMilliseconds: loadMs,
        predictionMilliseconds: [], medianPredictionMilliseconds: nil,
        p95PredictionMilliseconds: nil, operations: operations,
        unavailableReason:
          "Core ML could not complete a prediction for this compute-unit configuration: "
          + redact(coreMLMessage(error)))
      result.planUnavailableReason = planError
      return result
    }
  }

  static func percentile95(_ samples: [Double]) -> Double? {
    guard !samples.isEmpty else { return nil }
    let sorted = samples.sorted()
    let rank = max(1, Int((Double(sorted.count) * 0.95).rounded(.up)))
    return sorted[rank - 1]
  }

  static func operationProfiles(_ plan: MLComputePlan) -> ([Operation], Bool) {
    var operations: [Operation] = []
    var limitReached = false
    append(
      plan.modelStructure, plan: plan, prefix: "", into: &operations, limitReached: &limitReached)
    return (operations, limitReached)
  }

  private static func append(
    _ structure: MLModelStructure, plan: MLComputePlan, prefix: String,
    into operations: inout [Operation], limitReached: inout Bool
  ) {
    switch structure {
    case .program(let program):
      for (functionName, function) in program.functions.sorted(by: { $0.key < $1.key }) {
        append(
          function.block, plan: plan, prefix: prefix + functionName + "/", into: &operations,
          limitReached: &limitReached)
      }
    case .neuralNetwork(let network):
      for (index, layer) in network.layers.enumerated() {
        guard operations.count < maximumOperations else {
          limitReached = true
          break
        }
        let usage = plan.deviceUsage(for: layer)
        operations.append(
          .init(
            id: prefix + "layer-\(index)-\(layer.name)", kind: layer.type,
            supportedDevices: usage.map { $0.supported.map(deviceName).sorted() },
            preferredDevice: usage.map { deviceName($0.preferred) }, relativeCost: nil))
      }
    case .pipeline(let pipeline):
      for (index, subModel) in pipeline.subModels.enumerated() {
        guard operations.count < maximumOperations else {
          limitReached = true
          break
        }
        let name =
          index < pipeline.subModelNames.count ? pipeline.subModelNames[index] : "submodel-\(index)"
        append(
          subModel, plan: plan, prefix: prefix + name + "/", into: &operations,
          limitReached: &limitReached)
      }
    case .unsupported:
      return
    @unknown default:
      return
    }
  }

  private static func append(
    _ block: MLModelStructure.Program.Block, plan: MLComputePlan, prefix: String,
    into operations: inout [Operation], limitReached: inout Bool
  ) {
    for (index, operation) in block.operations.enumerated() {
      guard operations.count < maximumOperations else {
        limitReached = true
        break
      }
      let id = prefix + "operation-\(index)"
      let usage = plan.deviceUsage(for: operation)
      operations.append(
        .init(
          id: id, kind: operation.operatorName,
          supportedDevices: usage.map { $0.supported.map(deviceName).sorted() },
          preferredDevice: usage.map { deviceName($0.preferred) },
          relativeCost: plan.estimatedCost(of: operation)?.weight))
      for (nestedIndex, nested) in operation.blocks.enumerated() {
        append(
          nested, plan: plan, prefix: id + "/block-\(nestedIndex)/", into: &operations,
          limitReached: &limitReached)
      }
    }
  }

  static func deviceName(_ device: MLComputeDevice) -> String {
    switch device {
    case .cpu(_): "cpu"
    case .gpu(_): "gpu"
    case .neuralEngine(_): "neuralEngine"
    @unknown default: "unknown"
    }
  }
}

/// `orvlet-engine profile-coreml`: compare Core ML configurations against one local input.
enum EngineCoreMLProfileCommand {
  static let usage = """
    usage: orvlet-engine profile-coreml --model <.mlmodel|.mlpackage|.mlmodelc> --input <json> [--warmups N] [--runs N] [--output <new-file>]
    input JSON: {"features":{"name": scalar, "array":{"shape":[...],"values":[...]}, "image":"/absolute/image/path"}}
    """

  static func run(_ arguments: [String], write: @Sendable (String) -> Void) async -> Int32 {
    if arguments == ["--help"] || arguments == ["-h"] {
      write(usage)
      return 0
    }
    do {
      let options = try EngineCoreMLProfiler.Options.parse(arguments)
      let receipt = try await EngineCoreMLProfiler.run(options: options)
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
      let data = try encoder.encode(receipt)
      if let output = options.output { try writeNewFile(data, to: output) }
      write(String(decoding: data, as: UTF8.self))
      if receipt.prediction?.status == "unavailable" {
        FileHandle.standardError.write(
          Data(
            ("orvlet-engine profile-coreml: no compute-unit configuration completed a prediction; "
              + "the receipt reports the compute plans and each configuration's Core ML error.\n").utf8))
      }
      return 0
    } catch {
      try? FileHandle.standardError.write(contentsOf:
        Data("orvlet-engine profile-coreml: \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }

  static func writeNewFile(_ data: Data, to url: URL) throws {
    let temporary = url.deletingLastPathComponent()
      .appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).partial")
    defer { try? FileManager.default.removeItem(at: temporary) }
    let descriptor = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL, S_IRUSR | S_IWUSR)
    guard descriptor >= 0 else {
      throw CoreFailure(
        code: "invalid_input",
        message:
          "The receipt output could not be created because the file exists or its folder is unavailable."
      )
    }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    do {
      try handle.write(contentsOf: data)
      try handle.close()
    } catch {
      try? handle.close()
      throw CoreFailure(code: "provider_failure", message: "Writing the receipt failed.")
    }
    guard renamex_np(temporary.path, url.path, UInt32(RENAME_EXCL)) == 0 else {
      throw CoreFailure(
        code: "invalid_input",
        message: "The receipt output already exists or could not be created in its folder.")
    }
  }
}
