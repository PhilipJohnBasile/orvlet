// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

struct NativeT5TaskRequest: Sendable {
  let model: String
  let text: String
  let task: String?
  /// Optional per-block CPU/Metal placement (row 1194).
  let layerDevices: NativeT5LayerDevices?

  init(model: String, text: String, task: String? = nil, layerDevices: NativeT5LayerDevices? = nil) {
    self.model = model; self.text = text; self.task = task; self.layerDevices = layerDevices
  }

  init(object: [String: Any]) throws {
    guard Set(object.keys).isSubset(of: ["model", "text", "task", "layer_devices"]),
      let model = object["model"] as? String, let text = object["text"] as? String else {
      throw NativeT5Tasks.invalid("T5 generation accepts a model, text, and optional original task only.")
    }
    let task: String?
    if let raw = object["task"], !(raw is NSNull) {
      guard let value = raw as? String else { throw NativeT5Tasks.invalid("The original T5 task must be a string.") }
      task = value
    } else { task = nil }
    let layerDevices: NativeT5LayerDevices?
    if let raw = object["layer_devices"], !(raw is NSNull) {
      layerDevices = try NativeT5LayerDevices(object: raw)
    } else { layerDevices = nil }
    self.init(model: model, text: text, task: task, layerDevices: layerDevices)
    try validate()
  }

  func validate() throws {
    _ = try NativeT5Tasks.directory(model)
    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      text.utf8.count <= 32_768 else {
      throw NativeT5Tasks.invalid("Enter nonempty text of at most 32 KiB. The complete original token window is checked before generation.")
    }
    if let task {
      guard !task.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, task.utf8.count <= 128,
        !task.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
        throw NativeT5Tasks.invalid("Choose a nonempty original T5 task name of at most 128 bytes.")
      }
    }
  }
}

/// Plain response values cross the owner boundary; no tokenizer, JSON graph or MLX array does.
struct NativeT5TaskPolicy: Sendable, Equatable {
  let maximumLength: Int
  let minimumLength: Int
  let beams: Int
  let earlyStopping: Bool
  let lengthPenalty: Float
  let noRepeatNGram: Int

  init(_ policy: NativeT5GenerationPolicy) {
    maximumLength = policy.maximumLength; minimumLength = policy.minimumLength
    beams = policy.beams; earlyStopping = policy.earlyStopping
    lengthPenalty = policy.lengthPenalty; noRepeatNGram = policy.noRepeatNGram
  }

  func validate() throws {
    guard (2...512).contains(maximumLength), (0...maximumLength).contains(minimumLength),
      [1, 4].contains(beams), lengthPenalty.isFinite, (0...4).contains(lengthPenalty),
      (0...16).contains(noRepeatNGram) else { throw NativeT5Tasks.invalidResult() }
  }
}

struct NativeT5TaskResult: Sendable {
  let model: String
  let task: String?
  let text: String
  let tokenIDs: [Int]
  let inputTokens: Int
  let outputTokens: Int
  let stoppedByEOS: Bool
  let policy: NativeT5TaskPolicy
  /// The placement that ran, and how the weights were stored. Nil only in unit fixtures.
  var layerDevices: NativeT5LayerDevices? = nil
  var weightStorage: NativeSafetensorsSlice.Storage? = nil

  func validate(for request: NativeT5TaskRequest) throws {
    try policy.validate()
    guard model == request.model, task == request.task,
      request.layerDevices == nil || layerDevices == request.layerDevices, text.utf8.count <= 1 << 20,
      (1...512).contains(inputTokens), (2...policy.maximumLength).contains(tokenIDs.count),
      outputTokens == tokenIDs.count - 1, tokenIDs.first == 0,
      tokenIDs.allSatisfy({ (0..<32128).contains($0) }),
      !tokenIDs.dropFirst().dropLast().contains(1),
      stoppedByEOS == (tokenIDs.last == 1),
      stoppedByEOS ? tokenIDs.count > policy.minimumLength : tokenIDs.count == policy.maximumLength else {
      throw NativeT5Tasks.invalidResult()
    }
  }
}

protocol LocalT5Generating: Sendable {
  func generateT5(_ request: NativeT5TaskRequest) async throws -> NativeT5TaskResult
}

/// Stateless adapter; NativeQwenReranker owns the existing exclusive turn and request admission.
enum NativeT5Tasks {
  static let prefix = "t5-task:"

  static func directory(_ model: String) throws -> URL {
    guard model.hasPrefix(prefix) else { throw invalid("Choose a t5-task: checkpoint selector.") }
    let path = String(model.dropFirst(prefix.count))
    guard path.hasPrefix("/"), path.utf8.count <= 2000,
      !path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
      throw invalid("T5 generation requires an absolute local checkpoint folder.")
    }
    return URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
  }

  @concurrent
  static func execute(_ request: NativeT5TaskRequest, governor: EngineGovernor) async throws -> NativeT5TaskResult {
    try request.validate()
    try Task.checkCancellation()
    do {
      // All file access and non-Sendable metadata stay on this execution, off the owner actor.
      let checkpoint = try NativeT5Checkpoint.inspect(directory: directory(request.model), checkCancellation: Task.checkCancellation)
      let resolved = try NativeT5GenerationPolicy.resolve(configuration: checkpoint.configuration,
        generation: checkpoint.generation, task: request.task, geometry: checkpoint.geometry)
      try request.layerDevices?.validate(checkpoint.geometry)
      let tokenizer = try NativeT5Tokenizer(configuration: checkpoint.tokenizerConfiguration,
        data: checkpoint.tokenizerData, geometry: checkpoint.geometry)
      let inputCount = try tokenizer.encode(resolved.prefix + request.text).count
      try Task.checkCancellation()
      let job = UUID().uuidString
      let resident = try governor.reserveModelMemory(.init(weightsBytes: checkpoint.weightBytes,
        overheadBytes: 128 << 20), job: job)
      // Preserve a separate loading allowance even for the original F32 payload.
      let transient = try governor.reserveModelMemory(.init(scratchBytes: checkpoint.weightBytes), job: job)
      let scratch = try governor.reserveModelMemory(.init(scratchBytes: NativeT5Model.workspaceBytes(for: checkpoint.geometry)), job: job)
      let pool = EngineMLXMemoryPool.shared.acquire()
      defer {
        pool.release()
        withExtendedLifetime((resident, transient, scratch)) {}
      }
      let result = try Device.withDefaultDevice(.gpu) {
        // The model and every MLX array are confined to this call and released before the pool lease.
        try generate(request, checkpoint: checkpoint, expectedInputCount: inputCount,
          policy: NativeT5TaskPolicy(resolved.policy))
      }
      try Task.checkCancellation()
      try checkpoint.verifyUnchanged(checkCancellation: Task.checkCancellation)
      try result.validate(for: request)
      return result
    } catch HF2000T5Failure.invalid(let message) {
      throw invalid(message)
    } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileReadNoPermission {
      throw invalid("The original T5 checkpoint is missing or unreadable. Choose its complete local folder.")
    }
  }

  private static func generate(_ request: NativeT5TaskRequest, checkpoint: NativeT5Checkpoint,
    expectedInputCount: Int, policy: NativeT5TaskPolicy) throws -> NativeT5TaskResult {
    let model = try NativeT5Model(admitted: checkpoint, checkCancellation: Task.checkCancellation)
    let layerDevices = request.layerDevices ?? .allGPU(checkpoint.geometry)
    model.core.layerDevices = layerDevices
    let response = try model.generate(text: request.text, originalTask: request.task, checkCancellation: Task.checkCancellation)
    try Task.checkCancellation()
    guard response.inputTokens == expectedInputCount else { throw invalidResult() }
    return .init(model: request.model, task: request.task, text: response.text, tokenIDs: response.tokenIDs.map(Int.init),
      inputTokens: response.inputTokens, outputTokens: response.outputTokens, stoppedByEOS: response.stoppedByEOS, policy: policy,
      layerDevices: layerDevices, weightStorage: model.weightStorage)
  }

  static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_input", message: message) }
  static func invalidResult() -> CoreFailure {
    .init(code: "provider_failure", message: "The native T5 response does not match the admitted request and original generation policy.")
  }
}
