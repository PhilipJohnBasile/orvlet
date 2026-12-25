// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreML
import Foundation

/// `orvlet-engine coreml-artifact-check`: one prebuilt Core ML artifact's import gates
/// (specs/coreml-artifact-import.md, row 2473).
///
/// The artifact is compiled in place, a parity reference is replayed on the compiled model, and
/// MLComputePlan reports where Core ML places its operations. The command writes one JSON result
/// and leaves the compiled bundle inside the artifact folder so the importer registers the exact
/// bytes it checked. An existing compiled bundle is used as is.
enum EngineCoreMLArtifactCheckCommand {
  static let usage = """
    usage: orvlet-engine coreml-artifact-check --model <folder|.mlmodel|.mlpackage|.mlmodelc> [--parity <json>] [--min-neural-engine N]
    parity JSON: {"features":{"name": scalar|array|image}, "expected":{"name":{"shape":[...],"values":[...]}}, "reduce":"mean-axis-1"}
    """

  struct Options {
    let model: URL
    let parity: URL?
    let minimumNeuralEngineOperations: Int
  }

  struct ExpectedOutput: Decodable {
    let shape: [Int]
    let values: [Double]
  }

  struct ParityDocument: Decodable {
    let features: [String: AnyDecodable]
    let expected: [String: ExpectedOutput]
    let reduce: String?
  }

  /// A JSON value kept as its decoded Foundation object so `EngineCoreMLInputs` can consume it.
  struct AnyDecodable: Decodable {
    let value: Any
    init(from decoder: Decoder) throws {
      let container = try decoder.singleValueContainer()
      if let object = try? container.decode([String: AnyDecodable].self) {
        value = object.mapValues(\.value)
      } else if let array = try? container.decode([AnyDecodable].self) {
        value = array.map(\.value)
      } else if let string = try? container.decode(String.self) {
        value = string
      } else if let number = try? container.decode(Double.self) {
        value = number
      } else if let boolean = try? container.decode(Bool.self) {
        value = boolean
      } else if container.decodeNil() {
        value = NSNull()
      } else {
        throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value.")
      }
    }
  }

  struct ParityResult: Codable {
    let status: String
    let cosine: Double?
    let minimumCosine: Double?
    let maximumAbsoluteError: Double?
    let outputs: Int
    let reason: String?
  }

  struct PlacementResult: Codable {
    let status: String
    let computeUnits: String
    let operations: Int
    let neuralEngineOperations: Int
    let residency: [EngineCoreMLProfiler.Residency]
    let reason: String?
  }

  struct Result: Codable {
    let object: String
    let version: String
    let compiledPath: String
    let compiledByCommand: Bool
    let parity: ParityResult
    let placement: PlacementResult
  }

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      guard ["--model", "--parity", "--min-neural-engine"].contains(flag),
        values[flag] == nil, index + 1 < arguments.count
      else {
        throw invalid("Unknown, repeated, or incomplete option '\(flag)'.\n\(usage)")
      }
      values[flag] = arguments[index + 1]
      index += 2
    }
    guard let modelPath = values["--model"], modelPath.hasPrefix("/") else {
      throw invalid("Name an absolute --model path.\n\(usage)")
    }
    let model = URL(fileURLWithPath: modelPath).standardizedFileURL
    let parity: URL?
    if let parityPath = values["--parity"] {
      guard parityPath.hasPrefix("/") else { throw invalid("--parity must be an absolute path.") }
      parity = URL(fileURLWithPath: parityPath).standardizedFileURL
    } else {
      parity = nil
    }
    var minimum = 1
    if let text = values["--min-neural-engine"] {
      guard let value = Int(text), value >= 0 else {
        throw invalid("--min-neural-engine must be a whole number of zero or more.")
      }
      minimum = value
    }
    return Options(model: model, parity: parity, minimumNeuralEngineOperations: minimum)
  }

  static func run(_ arguments: [String], write: (Data) -> Void) async -> Int32 {
    if arguments == ["--help"] || arguments == ["-h"] {
      write(Data((usage + "\n").utf8))
      return 0
    }
    do {
      let options = try parse(arguments)
      let result = try await check(options)
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
      let data = try encoder.encode(result)
      write(data)
      write(Data("\n".utf8))
      return 0
    } catch {
      FileHandle.standardError.write(Data(("orvlet-engine coreml-artifact-check: "
        + LocalModelServer.message(for: error) + "\n").utf8))
      return 1
    }
  }

  static func check(_ options: Options) async throws -> Result {
    guard FileManager.default.fileExists(atPath: options.model.path) else {
      throw CoreFailure(code: "model_not_found", message: "The selected artifact is not readable.")
    }
    let (source, parityURL) = try resolve(options)
    try EngineCoreMLProfiler.requireModelLayout(source)
    let (compiled, compiledByCommand) = try compile(source)
    let parity = try await parityResult(compiled: compiled, path: parityURL)
    let placement = try await placementResult(
      compiled: compiled, minimum: options.minimumNeuralEngineOperations)
    return Result(
      object: "orvlet.coreml.artifact-check",
      version: OrvletEngineMain.version,
      compiledPath: compiled.path,
      compiledByCommand: compiledByCommand,
      parity: parity,
      placement: placement)
  }

  /// Resolves a folder to the model and parity file inside it.
  static func resolve(_ options: Options) throws -> (model: URL, parity: URL?) {
    let extensionName = options.model.pathExtension.lowercased()
    if ["mlmodel", "mlpackage", "mlmodelc"].contains(extensionName) {
      return (options.model, options.parity)
    }
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: options.model.path, isDirectory: &isDirectory),
      isDirectory.boolValue
    else {
      throw CoreFailure(
        code: "invalid_input",
        message: "Name a .mlmodel, .mlpackage, .mlmodelc or a folder that contains one.")
    }
    let contents = try FileManager.default.contentsOfDirectory(
      at: options.model, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])
    let candidates = contents.filter {
      ["mlmodel", "mlpackage", "mlmodelc"].contains($0.pathExtension.lowercased())
    }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    guard candidates.count == 1, let model = candidates.first else {
      throw CoreFailure(
        code: "invalid_input",
        message: candidates.isEmpty
          ? "The folder holds no .mlmodel, .mlpackage or .mlmodelc."
          : "The folder holds more than one Core ML model; name the one to import.")
    }
    let parity = options.parity ?? options.model.appendingPathComponent("parity.json")
    guard FileManager.default.isReadableFile(atPath: parity.path) else {
      throw CoreFailure(
        code: "invalid_input",
        message: "The artifact has no parity.json, so its outputs cannot be compared; the import is refused.")
    }
    return (model, parity)
  }

  static func compile(_ source: URL) throws -> (URL, Bool) {
    if source.pathExtension.lowercased() == "mlmodelc" { return (source, false) }
    let destination = source.deletingLastPathComponent()
      .appendingPathComponent(source.deletingPathExtension().lastPathComponent + ".mlmodelc")
    if FileManager.default.fileExists(atPath: destination.path) {
      try FileManager.default.removeItem(at: destination)
    }
    let compiled = try MLModel.compileModel(at: source)
    do {
      try FileManager.default.copyItem(at: compiled, to: destination)
    } catch {
      throw CoreFailure(
        code: "provider_failure",
        message: "Core ML compiled the artifact but it could not be stored beside it: "
          + LocalModelServer.message(for: error))
    }
    return (destination, true)
  }

  static func parityResult(compiled: URL, path: URL?) async throws -> ParityResult {
    guard let path else {
      return ParityResult(
        status: "not_requested", cosine: nil, minimumCosine: nil, maximumAbsoluteError: nil,
        outputs: 0, reason: "No parity reference was named.")
    }
    let document = try decodeParity(path)
    let featuresFile = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-parity-features-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: featuresFile) }
    let features = document.features.mapValues(\.value)
    let featuresData = try JSONSerialization.data(withJSONObject: ["features": features])
    try featuresData.write(to: featuresFile, options: [.atomic])
    let input = try EngineCoreMLInputs(path: featuresFile)
    let configuration = MLModelConfiguration()
    configuration.computeUnits = .cpuAndNeuralEngine
    let model = try await MLModel.load(contentsOf: compiled, configuration: configuration)
    let provider = try input.provider(for: model)
    let prediction = try await model.prediction(from: provider)
    var cosines: [Double] = []
    var maximumError = 0.0
    for (name, expected) in document.expected.sorted(by: { $0.key < $1.key }) {
      guard let array = prediction.featureValue(for: name)?.multiArrayValue else {
        return ParityResult(
          status: "failed", cosine: nil, minimumCosine: nil,
          maximumAbsoluteError: nil, outputs: document.expected.count,
          reason: "The compiled model did not return '\(name)'.")
      }
      let actual = try reduced(
        shape: array.shape.map(\.intValue), values: values(array), reduce: document.reduce)
      let wanted = try reduced(
        shape: expected.shape, values: expected.values, reduce: document.reduce)
      guard actual.count == wanted.count else {
        return ParityResult(
          status: "failed", cosine: nil, minimumCosine: nil,
          maximumAbsoluteError: nil, outputs: document.expected.count,
          reason: "The output '\(name)' has \(actual.count) values; the reference has \(wanted.count).")
      }
      let cosine = try cosineSimilarity(actual, wanted, name: name)
      cosines.append(cosine)
      for (left, right) in zip(actual, wanted) {
        maximumError = max(maximumError, abs(left - right))
      }
    }
    let minimum = cosines.min() ?? 0
    let passed = !cosines.isEmpty && minimum >= 0.995 && maximumError <= 0.25
    return ParityResult(
      status: passed ? "passed" : "failed",
      cosine: cosines.isEmpty ? nil : cosines.reduce(0, +) / Double(cosines.count),
      minimumCosine: cosines.isEmpty ? nil : minimum,
      maximumAbsoluteError: maximumError,
      outputs: cosines.count,
      reason: passed
        ? nil
        : "The compiled artifact's outputs differ from the reference (minimum cosine \(minimum)).")
  }

  static func placementResult(compiled: URL, minimum: Int) async throws -> PlacementResult {
    let configuration = MLModelConfiguration()
    configuration.computeUnits = .cpuAndNeuralEngine
    let plan: MLComputePlan
    do {
      plan = try await MLComputePlan.load(contentsOf: compiled, configuration: configuration)
    } catch {
      return PlacementResult(
        status: "failed", computeUnits: "cpuAndNeuralEngine", operations: 0,
        neuralEngineOperations: 0, residency: [],
        reason: "Core ML could not load the compute plan: "
          + EngineCoreMLProfiler.coreMLMessage(error))
    }
    let (operations, _) = EngineCoreMLProfiler.operationProfiles(plan)
    let residency = EngineCoreMLProfiler.residency(operations)
    let neuralEngine = operations.filter { $0.preferredDevice == "neuralEngine" }.count
    let passed = neuralEngine >= minimum
    return PlacementResult(
      status: passed ? "passed" : "failed",
      computeUnits: "cpuAndNeuralEngine",
      operations: operations.count,
      neuralEngineOperations: neuralEngine,
      residency: residency,
      reason: passed
        ? nil
        : "Core ML's plan placed \(neuralEngine) of \(operations.count) operations on the Neural Engine; "
          + "at least \(minimum) are required.")
  }

  static func decodeParity(_ url: URL) throws -> ParityDocument {
    let data: Data
    do {
      data = try Data(contentsOf: url, options: [.mappedIfSafe])
    } catch {
      throw invalid("The parity reference is not readable.")
    }
    guard data.count <= 32 * 1024 * 1024 else {
      throw invalid("The parity reference is larger than 32 MiB.")
    }
    do {
      return try JSONDecoder().decode(ParityDocument.self, from: data)
    } catch {
      throw invalid("The parity reference is not valid JSON: \(error.localizedDescription)")
    }
  }

  static func values(_ array: MLMultiArray) throws -> [Double] {
    let count = array.count
    guard count > 0, count <= EngineCoreMLInputs.maximumArrayElements else {
      throw invalid("A model output has an unsupported element count.")
    }
    var result: [Double] = []
    result.reserveCapacity(count)
    for index in 0..<count {
      result.append(array[index].doubleValue)
    }
    return result
  }

  /// Applies the optional reduction; currently mean over axis 1 of a rank-3 output.
  static func reduced(shape: [Int], values: [Double], reduce: String?) throws -> [Double] {
    guard reduce == "mean-axis-1" else {
      guard values.count == shape.reduce(1, *) else {
        throw invalid("A parity output's values do not match its shape.")
      }
      return values
    }
    guard shape.count == 3, values.count == shape.reduce(1, *) else {
      throw invalid("mean-axis-1 needs a rank-3 output whose values match its shape.")
    }
    let rows = shape[0]
    let columns = shape[1]
    let width = shape[2]
    var result: [Double] = []
    result.reserveCapacity(rows * width)
    for row in 0..<rows {
      for column in 0..<width {
        var sum = 0.0
        for line in 0..<columns {
          sum += values[(row * columns + line) * width + column]
        }
        result.append(sum / Double(columns))
      }
    }
    return result
  }

  static func cosineSimilarity(_ left: [Double], _ right: [Double], name: String) throws -> Double {
    guard left.count == right.count, !left.isEmpty else {
      throw invalid("The output '\(name)' and its reference have different lengths.")
    }
    var dot = 0.0
    var leftNorm = 0.0
    var rightNorm = 0.0
    for (a, b) in zip(left, right) {
      guard a.isFinite, b.isFinite else {
        throw invalid("The output '\(name)' contains a non-finite value.")
      }
      dot += a * b
      leftNorm += a * a
      rightNorm += b * b
    }
    guard leftNorm > 0, rightNorm > 0 else {
      throw invalid("The output '\(name)' or its reference is all zeros.")
    }
    return dot / (leftNorm * rightNorm).squareRoot()
  }

  static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}
