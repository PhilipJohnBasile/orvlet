// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreML
import Foundation
import MLXLMCommon

/// A bounded summary of Core ML's planned device placement. This is an estimate,
/// not a measurement of the devices used by an individual prediction.
struct CoreMLComputePlanReportRow1122: Codable, Equatable, Sendable {
  let allowedComputeUnits: String
  let modelStructure: String
  let inspectedOperations: Int
  let preferredDeviceCounts: [String: Int]
  let supportedDeviceCounts: [String: Int]
  let unknownUsageCount: Int

  var neuralEnginePreferredOperations: Int { preferredDeviceCounts["neuralEngine", default: 0] }

  var qualifiesForConcurrentANE: Bool {
    allowedComputeUnits == "cpuAndNeuralEngine" && neuralEnginePreferredOperations > 0
      && preferredDeviceCounts["gpu", default: 0] == 0 && unknownUsageCount == 0
  }

  var responseObject: [String: Any] {
    ["backend": "coreml", "allowed_compute_units": allowedComputeUnits,
      "model_structure": modelStructure, "inspected_operations": inspectedOperations,
      "preferred_device_counts": preferredDeviceCounts, "supported_device_counts": supportedDeviceCounts,
      "unknown_usage_count": unknownUsageCount, "neural_engine_preferred_operations": neuralEnginePreferredOperations,
      "placement": "anticipated", "actual_placement_confirmed": false]
  }

  var responseHeaders: String {
    [
      "X-Orvlet-Embedding-Backend: coreml",
      "X-Orvlet-Embedding-Compute-Units: \(allowedComputeUnits)",
      "X-Orvlet-Embedding-Plan-Placement: anticipated",
      "X-Orvlet-Embedding-Plan-Structure: \(modelStructure)",
      "X-Orvlet-Embedding-Plan-Operations: \(inspectedOperations)",
      "X-Orvlet-Embedding-Plan-Preferred-CPU: \(preferredDeviceCounts["cpu", default: 0])",
      "X-Orvlet-Embedding-Plan-Preferred-GPU: \(preferredDeviceCounts["gpu", default: 0])",
      "X-Orvlet-Embedding-Plan-Preferred-Neural-Engine: \(neuralEnginePreferredOperations)",
      "X-Orvlet-Embedding-Plan-Supported-CPU: \(supportedDeviceCounts["cpu", default: 0])",
      "X-Orvlet-Embedding-Plan-Supported-GPU: \(supportedDeviceCounts["gpu", default: 0])",
      "X-Orvlet-Embedding-Plan-Supported-Neural-Engine: \(supportedDeviceCounts["neuralEngine", default: 0])",
      "X-Orvlet-Embedding-Plan-Unknown-Usage: \(unknownUsageCount)",
      "X-Orvlet-Embedding-Actual-Placement-Confirmed: false",
    ].map { $0 + "\r\n" }.joined()
  }

  static func summarize(modelStructure: String, usages: [Usage]) -> Self {
    var preferred: [String: Int] = ["cpu": 0, "gpu": 0, "neuralEngine": 0]
    var supported: [String: Int] = ["cpu": 0, "gpu": 0, "neuralEngine": 0]
    var unknown = 0
    for usage in usages {
      for supportedDevice in Set(usage.supported) { supported[supportedDevice, default: 0] += 1 }
      guard let device = usage.preferred, ["cpu", "gpu", "neuralEngine"].contains(device) else {
        unknown += 1
        continue
      }
      preferred[device, default: 0] += 1
    }
    return .init(allowedComputeUnits: "cpuAndNeuralEngine", modelStructure: modelStructure,
      inspectedOperations: usages.count, preferredDeviceCounts: preferred,
      supportedDeviceCounts: supported, unknownUsageCount: unknown)
  }

  struct Usage: Equatable, Sendable {
    let preferred: String?
    let supported: [String]
  }

  static func inspect(_ plan: MLComputePlan) throws -> Self {
    var usages: [Usage] = []
    let structure: String
    switch plan.modelStructure {
    case .neuralNetwork(let network):
      structure = "neuralNetwork"
      guard network.layers.count <= 100_000 else {
        throw NativeEmbeddingSelection.invalid("Core ML embedding compute plan exceeds the 100,000-layer report limit.")
      }
      usages.reserveCapacity(network.layers.count)
      for layer in network.layers {
        usages.append(usage(plan.deviceUsage(for: layer)))
      }
    case .program(let program):
      structure = "program"
      var pending = program.functions.values.map(\.block)
      var operations: [MLModelStructure.Program.Operation] = []
      while let block = pending.popLast() {
        for operation in block.operations {
          operations.append(operation)
          guard operations.count <= 100_000 else {
            throw NativeEmbeddingSelection.invalid("Core ML embedding compute plan exceeds the 100,000-operation report limit.")
          }
          pending.append(contentsOf: operation.blocks)
        }
      }
      usages.reserveCapacity(operations.count)
      for operation in operations {
        usages.append(usage(plan.deviceUsage(for: operation)))
      }
    case .pipeline(_):
      throw NativeEmbeddingSelection.invalid("Core ML embedding pipelines need a flat neural-network or ML Program compute plan.")
    case .unsupported:
      throw NativeEmbeddingSelection.invalid("This Core ML embedding model has no supported compute-plan structure.")
    @unknown default:
      throw NativeEmbeddingSelection.invalid("This Core ML embedding model has an unknown compute-plan structure.")
    }
    guard !usages.isEmpty else {
      throw NativeEmbeddingSelection.invalid("Core ML did not expose operation placement for this embedding model.")
    }
    return summarize(modelStructure: structure, usages: usages)
  }

  private static func usage(_ usage: MLComputePlan.DeviceUsage?) -> Usage {
    guard let usage else { return .init(preferred: nil, supported: []) }
    return .init(preferred: name(usage.preferred), supported: usage.supported.map(name))
  }

  private static func name(_ device: MLComputeDevice) -> String {
    switch device {
    case .cpu(_): return "cpu"
    case .gpu(_): return "gpu"
    case .neuralEngine(_): return "neuralEngine"
    @unknown default: return "unknown"
    }
  }
}

/// Fixed-width BERT inputs for a Core ML model compiled from an admitted
/// Sentence Transformers folder. Padding is masked and never enters pooling.
struct CoreMLEmbeddingInputRow1122: Equatable, Sendable {
  let ids: [Int32]
  let attentionMask: [Int32]
  let tokenTypes: [Int32]
  let tokenCount: Int

  static func make(tokens: [Int], maximumTokens: Int, padToken: Int) throws -> Self {
    let maximumTokenID = Int(Int32.max)
    guard (4...512).contains(maximumTokens), !tokens.isEmpty, tokens.count <= maximumTokens,
      (0...maximumTokenID).contains(padToken), tokens.allSatisfy({ (0...maximumTokenID).contains($0) }) else {
      throw NativeEmbeddingSelection.invalid("Core ML embedding token input is outside its validated bounds.")
    }
    let ids = tokens.map(Int32.init) + [Int32](repeating: Int32(padToken), count: maximumTokens - tokens.count)
    return .init(ids: ids, attentionMask: [Int32](repeating: 1, count: tokens.count)
      + [Int32](repeating: 0, count: maximumTokens - tokens.count),
      tokenTypes: [Int32](repeating: 0, count: maximumTokens), tokenCount: tokens.count)
  }
}

/// Core ML execution backend; NativeEmbeddingModel owns admission, identity
/// validation, lifetime and the outer request gate.
final class CoreMLEmbeddingEncoderRow1122: @unchecked Sendable {
  static let modelName = "model.mlmodelc"
  static let hiddenStateName = "last_hidden_state"
  static let inputNames: Set<String> = ["input_ids", "attention_mask", "token_type_ids"]

  let directory: URL
  let maximumTokens: Int
  let dimensions: Int
  let pooling: String
  let padToken: Int
  let computePlan: CoreMLComputePlanReportRow1122
  private let model: MLModel
  private let tokenizer: any MLXLMCommon.Tokenizer

  private init(directory: URL, maximumTokens: Int, dimensions: Int, pooling: String, padToken: Int,
    model: MLModel, tokenizer: any MLXLMCommon.Tokenizer, computePlan: CoreMLComputePlanReportRow1122) {
    self.directory = directory
    self.maximumTokens = maximumTokens
    self.dimensions = dimensions
    self.pooling = pooling
    self.padToken = padToken
    self.model = model
    self.tokenizer = tokenizer
    self.computePlan = computePlan
  }

  static func load(directory: URL, maximumTokens: Int, dimensions: Int, pooling: String, padToken: Int) async throws -> Self {
    guard maximumTokens > 2, (1...4096).contains(dimensions), ["mean", "first", "last"].contains(pooling) else {
      throw NativeEmbeddingSelection.invalid("Core ML embedding geometry does not match the supported sentence encoder contract.")
    }
    let modelURL = directory.appendingPathComponent(modelName, isDirectory: true)
    var configuration = MLModelConfiguration()
    configuration.computeUnits = .cpuAndNeuralEngine
    let plan = try await MLComputePlan.load(contentsOf: modelURL, configuration: configuration)
    let report = try CoreMLComputePlanReportRow1122.inspect(plan)
    let model = try await MLModel.load(contentsOf: modelURL, configuration: configuration)
    try validate(model: model, maximumTokens: maximumTokens, dimensions: dimensions)
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: directory)
    return .init(directory: directory, maximumTokens: maximumTokens, dimensions: dimensions,
      pooling: pooling, padToken: padToken, model: model, tokenizer: tokenizer, computePlan: report)
  }

  private static func validate(model: MLModel, maximumTokens: Int, dimensions: Int) throws {
    let inputDescriptions = model.modelDescription.inputDescriptionsByName
    let names = Set(inputDescriptions.keys)
    guard names == Set(["input_ids", "attention_mask"]) || names == inputNames,
      let ids = inputDescriptions["input_ids"], let mask = inputDescriptions["attention_mask"] else {
      throw NativeEmbeddingSelection.invalid("Core ML embedding inputs must be input_ids, attention_mask and optional token_type_ids.")
    }
    try validateInput(ids, name: "input_ids", maximumTokens: maximumTokens)
    try validateInput(mask, name: "attention_mask", maximumTokens: maximumTokens)
    if let tokenTypes = inputDescriptions["token_type_ids"] {
      try validateInput(tokenTypes, name: "token_type_ids", maximumTokens: maximumTokens)
    }
    guard let output = model.modelDescription.outputDescriptionsByName[hiddenStateName], output.type == .multiArray,
      let constraint = output.multiArrayConstraint, constraint.dataType == .float16 || constraint.dataType == .float32,
      constraint.shape.map(\.intValue) == [1, maximumTokens, dimensions] else {
      throw NativeEmbeddingSelection.invalid("Core ML embedding output must be float16 or float32 last_hidden_state shaped [1, max_seq_length, hidden_size].")
    }
  }

  private static func validateInput(_ description: MLFeatureDescription, name: String, maximumTokens: Int) throws {
    guard description.type == .multiArray, let constraint = description.multiArrayConstraint,
      constraint.dataType == .int32, constraint.shape.map(\.intValue) == [1, maximumTokens] else {
      throw NativeEmbeddingSelection.invalid("Core ML embedding input \(name) must be an int32 multi-array shaped [1, max_seq_length].")
    }
  }

  func encode(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
    let clean = policy == .completeWindows ? text.trimmingCharacters(in: .whitespacesAndNewlines) : text
    guard !clean.isEmpty || policy != .completeWindows else { return nil }
    guard clean.utf8.count <= 65_536 else {
      throw NativeEmbeddingSelection.invalid("Embedding input exceeds 64 KB. Use a smaller excerpt.")
    }
    try Task.checkCancellation()
    let boundary = tokenizer.encode(text: "", addSpecialTokens: true)
    let plain = tokenizer.encode(text: clean, addSpecialTokens: false)
    let decorated = tokenizer.encode(text: clean, addSpecialTokens: true)
    guard boundary.count == 2, decorated == [boundary[0]] + plain + [boundary[1]],
      !plain.isEmpty || policy != .completeWindows else {
      throw NativeEmbeddingSelection.invalid("This tokenizer needs a dedicated sentence-boundary adapter.")
    }
    guard plain.count <= (maximumTokens - 2) * 512 else {
      throw NativeEmbeddingSelection.invalid("Embedding input exceeds 512 token windows. Use smaller excerpts.")
    }
    let step = min(contextTokens ?? maximumTokens, maximumTokens) - 2
    let count = try policy.tokenCount(plain.count, capacity: step)
    var total = [Double](repeating: 0, count: dimensions)
    var promptTokens = 0
    for start in stride(from: 0, to: max(1, count), by: step) {
      try Task.checkCancellation()
      let end = min(count, start + step)
      let window = [boundary[0]] + Array(plain[start..<end]) + [boundary[1]]
      let input = try CoreMLEmbeddingInputRow1122.make(tokens: window, maximumTokens: maximumTokens, padToken: padToken)
      let hidden = try await predict(input)
      let pooled = try Self.pool(hidden, positions: input.tokenCount, dimensions: dimensions, strategy: pooling)
      let weight = Double(max(1, end - start))
      for dimension in total.indices { total[dimension] += pooled[dimension] * weight }
      promptTokens += input.tokenCount
    }
    let norm = sqrt(total.reduce(0) { $0 + $1 * $1 })
    guard norm.isFinite, norm > 1e-10 else {
      throw NativeEmbeddingSelection.invalid("Core ML embedding model returned an empty vector.")
    }
    try Task.checkCancellation()
    return (total.map { $0 / norm }, promptTokens)
  }

  private func predict(_ input: CoreMLEmbeddingInputRow1122) async throws -> [Float] {
    try Task.checkCancellation()
    // Core ML's model object is a native reference type; EngineModelHost's exclusive turn or single utility permit
    // serializes this use while the box makes that ownership boundary explicit to Swift 6.
    let ownedModel = NativeUncheckedBox(value: model)
    let task = Task.detached(priority: .userInitiated) { [ownedModel, maximumTokens, dimensions] () throws -> [Float] in
      try Task.checkCancellation()
      let model = ownedModel.value
      let shape = [NSNumber(value: 1), NSNumber(value: maximumTokens)]
      let ids = try MLMultiArray(shape: shape, dataType: .int32)
      let mask = try MLMultiArray(shape: shape, dataType: .int32)
      for index in 0..<maximumTokens {
        ids[index] = NSNumber(value: input.ids[index])
        mask[index] = NSNumber(value: input.attentionMask[index])
      }
      var features: [String: MLFeatureValue] = [
        "input_ids": MLFeatureValue(multiArray: ids),
        "attention_mask": MLFeatureValue(multiArray: mask),
      ]
      if model.modelDescription.inputDescriptionsByName["token_type_ids"] != nil {
        let tokenTypes = try MLMultiArray(shape: shape, dataType: .int32)
        for index in 0..<maximumTokens { tokenTypes[index] = NSNumber(value: input.tokenTypes[index]) }
        features["token_type_ids"] = MLFeatureValue(multiArray: tokenTypes)
      }
      let result = try model.prediction(from: MLDictionaryFeatureProvider(dictionary: features))
      try Task.checkCancellation()
      guard let hidden = result.featureValue(for: Self.hiddenStateName)?.multiArrayValue,
        hidden.shape.map(\.intValue) == [1, maximumTokens, dimensions],
        hidden.count == maximumTokens * dimensions else {
        throw NativeEmbeddingSelection.invalid("Core ML embedding model returned an unexpected hidden-state tensor.")
      }
      var values: [Float] = []; values.reserveCapacity(maximumTokens * dimensions)
      for position in 0..<maximumTokens {
        for dimension in 0..<dimensions {
          let value = hidden[[0, position, dimension].map { NSNumber(value: $0) }].floatValue
          guard value.isFinite else { throw NativeEmbeddingSelection.invalid("Core ML embedding model returned non-finite values.") }
          values.append(value)
        }
      }
      return values
    }
    return try await withTaskCancellationHandler {
      try await task.value
    } onCancel: {
      task.cancel()
    }
  }

  private static func pool(_ hidden: [Float], positions: Int, dimensions: Int, strategy: String) throws -> [Double] {
    guard positions > 0, hidden.count >= positions * dimensions else {
      throw NativeEmbeddingSelection.invalid("Core ML embedding model returned too few hidden states.")
    }
    var pooled = [Double](repeating: 0, count: dimensions)
    switch strategy {
    case "first":
      for dimension in 0..<dimensions { pooled[dimension] = Double(hidden[dimension]) }
    case "last":
      let offset = (positions - 1) * dimensions
      for dimension in 0..<dimensions { pooled[dimension] = Double(hidden[offset + dimension]) }
    case "mean":
      for position in 0..<positions {
        let offset = position * dimensions
        for dimension in 0..<dimensions { pooled[dimension] += Double(hidden[offset + dimension]) }
      }
      for dimension in 0..<dimensions { pooled[dimension] /= Double(positions) }
    default:
      throw NativeEmbeddingSelection.invalid("Unsupported Core ML embedding pooling mode.")
    }
    guard pooled.allSatisfy(\.isFinite) else {
      throw NativeEmbeddingSelection.invalid("Core ML embedding model returned non-finite pooled values.")
    }
    return pooled
  }
}
