// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Silero voice activity detection on a user-chosen compiled Core ML model, and the hysteresis that
// turns its per-window probabilities into utterances (specs/voice-silero-whisper-v153-row1124.md).

import CoreML
import Foundation

/// The host actor owns this single permit. Exclusive gate handoff waits for its holder to drain.
struct ANEUtilityTurn {
  private(set) var isHeld = false
  private var exclusiveReleasePending = false

  static func reserve(governor: EngineGovernor, scratchBytes: UInt64) -> NativeMemoryLease? {
    guard governor.systemConditions.memoryPressure == 0,
      let lease = try? governor.reserveModelMemory(.init(scratchBytes: scratchBytes), job: "concurrent Core ML utility"),
      governor.systemConditions.memoryPressure == 0 else { return nil }
    return lease
  }

  mutating func tryEnter() -> Bool {
    guard !isHeld else { return false }
    isHeld = true
    return true
  }

  mutating func deferExclusiveRelease() -> Bool {
    guard isHeld else { return false }
    exclusiveReleasePending = true
    return true
  }

  mutating func leave() -> Bool {
    let release = exclusiveReleasePending
    exclusiveReleasePending = false
    isHeld = false
    return release
  }
}

/// The 256 ms unified Silero v6 Core ML interface: 64 context samples + 4,096 new samples at 16 kHz,
/// and a 128-wide recurrent state.
final class SileroVADModel: @unchecked Sendable {
  static let windowSamples = 4096
  static let contextSamples = 64
  static let stateWidth = 128
  static let predictionScratchBytes: UInt64 = 16 << 20
  static let inputSamples = windowSamples + contextSamples

  struct State: Sendable {
    var hidden = [Float](repeating: 0, count: SileroVADModel.stateWidth)
    var cell = [Float](repeating: 0, count: SileroVADModel.stateWidth)
    var context = [Float](repeating: 0, count: SileroVADModel.contextSamples)
  }

  let url: URL
  let identity: String
  private let model: MLModel
  private let computePlan: CoreMLComputePlanReportRow1122?
  private let turns: (any EngineSpeechModelTurns)?
  private let lock = NSLock()

  /// Accepts only an absolute `.mlmodelc` directory path.
  static func location(fromPath path: String) -> URL? {
    guard path.hasPrefix("/"), path.utf8.count <= 4096, !path.contains("\0"),
      path.hasSuffix(".mlmodelc") || path.hasSuffix(".mlmodelc/")
    else { return nil }
    return URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
  }

  static func identity(of url: URL) -> String {
    let values = try? url.appendingPathComponent("model.mil").resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
    return "\(url.path):\(values?.fileSize ?? -1):\(values?.contentModificationDate?.timeIntervalSince1970 ?? 0)"
  }

  init(url: URL, turns: (any EngineSpeechModelTurns)? = nil) async throws {
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory), isDirectory.boolValue else {
      throw speechModelRefusal("The Silero VAD model does not exist. Choose a compiled Core ML model (.mlmodelc).")
    }
    let configuration = MLModelConfiguration()
    configuration.computeUnits = .cpuAndNeuralEngine
    let model: MLModel
    do { model = try await MLModel.load(contentsOf: url, configuration: configuration) } catch {
      throw speechModelRefusal("The Silero VAD model could not be loaded by Core ML.")
    }
    try Self.validate(model.modelDescription)
    if turns != nil, let plan = try? await MLComputePlan.load(contentsOf: url, configuration: configuration) {
      computePlan = try? CoreMLComputePlanReportRow1122.inspect(plan)
    } else {
      computePlan = nil
    }
    self.turns = turns
    self.url = url
    self.identity = Self.identity(of: url)
    self.model = model
  }

  static func validate(_ description: MLModelDescription) throws {
    func multiArray(_ feature: MLFeatureDescription?, shape: [Int]) -> Bool {
      guard let feature, feature.type == .multiArray, let constraint = feature.multiArrayConstraint else { return false }
      return constraint.dataType == .float32 && constraint.shape.map(\.intValue) == shape
    }
    let inputs = description.inputDescriptionsByName, outputs = description.outputDescriptionsByName
    guard Set(inputs.keys) == ["audio_input", "hidden_state", "cell_state"],
      multiArray(inputs["audio_input"], shape: [1, inputSamples]),
      multiArray(inputs["hidden_state"], shape: [1, stateWidth]), multiArray(inputs["cell_state"], shape: [1, stateWidth]),
      multiArray(outputs["vad_output"], shape: [1, 1, 1]),
      multiArray(outputs["new_hidden_state"], shape: [1, stateWidth]),
      multiArray(outputs["new_cell_state"], shape: [1, stateWidth])
    else {
      throw speechModelRefusal(
        "The Core ML model is not the 256 ms Silero VAD interface (audio_input [1, 4160], hidden_state and cell_state [1, 128]).")
    }
  }

  func predictWindow(_ window: ArraySlice<Float>, state: State) async throws -> (Float, State) {
    let prediction: @Sendable () throws -> (Float, State) = { [self] in
      try Task.checkCancellation()
      var updated = state
      let score = try probability(window, state: &updated)
      return (score, updated)
    }
    if let turns { return try await turns.runSileroPrediction(plan: computePlan, prediction) }
    return try prediction()
  }

  /// The speech probability of one 4,096-sample window; advances `state`.
  func probability(_ window: ArraySlice<Float>, state: inout State) throws -> Float {
    guard window.count == Self.windowSamples else {
      throw CoreFailure(code: "provider_failure", message: "The Silero VAD window has the wrong length.")
    }
    func array(_ values: [Float], width: Int) throws -> MLMultiArray {
      let array = try MLMultiArray(shape: [1, NSNumber(value: width)], dataType: .float32)
      let pointer = array.dataPointer.bindMemory(to: Float.self, capacity: width)
      values.withUnsafeBufferPointer { pointer.update(from: $0.baseAddress!, count: width) }
      return array
    }
    let audio = try array(state.context + Array(window), width: Self.inputSamples)
    let features = try MLDictionaryFeatureProvider(dictionary: [
      "audio_input": MLFeatureValue(multiArray: audio),
      "hidden_state": MLFeatureValue(multiArray: try array(state.hidden, width: Self.stateWidth)),
      "cell_state": MLFeatureValue(multiArray: try array(state.cell, width: Self.stateWidth)),
    ])
    let output = try lock.withLock { try model.prediction(from: features) }
    func read(_ name: String, count: Int) throws -> [Float] {
      guard let value = output.featureValue(for: name)?.multiArrayValue, value.count == count, value.dataType == .float32 else {
        throw CoreFailure(code: "provider_failure", message: "The Silero VAD model returned an unexpected \(name).")
      }
      let pointer = value.dataPointer.bindMemory(to: Float.self, capacity: count)
      return Array(UnsafeBufferPointer(start: pointer, count: count))
    }
    let probability = try read("vad_output", count: 1)[0]
    guard probability.isFinite else {
      throw CoreFailure(code: "provider_failure", message: "The Silero VAD model returned an invalid probability.")
    }
    state.hidden = try read("new_hidden_state", count: Self.stateWidth)
    state.cell = try read("new_cell_state", count: Self.stateWidth)
    state.context = Array(window.suffix(Self.contextSamples))
    return min(max(probability, 0), 1)
  }
}

/// Turns window probabilities into speech start and end positions (samples since the stream began).
struct VoiceActivitySegmenter: Sendable {
  enum Event: Sendable, Equatable {
    /// Speech began at this sample (before prefix padding is applied).
    case started(sample: Int)
    /// Speech ended at this sample (the first silent window of the run that ended it).
    case stopped(sample: Int)
  }

  let threshold: Float
  let negativeThreshold: Float
  let silenceSamples: Int
  let maximumSpeechSamples: Int
  private(set) var speaking = false
  private var speechStart = 0
  private var silenceStart: Int?

  init(threshold: Float = 0.5, silenceDurationMilliseconds: Int = 500, maximumSpeechSamples: Int = 30 * 16_000) {
    self.threshold = threshold
    negativeThreshold = max(0.01, threshold - 0.15)
    silenceSamples = silenceDurationMilliseconds * 16
    self.maximumSpeechSamples = maximumSpeechSamples
  }

  /// One window ending at `end` (exclusive) with `probability`; at most one event per window.
  mutating func push(probability: Float, windowStart start: Int, windowEnd end: Int) -> Event? {
    if !speaking {
      guard probability >= threshold else { return nil }
      speaking = true; speechStart = start; silenceStart = nil
      return .started(sample: start)
    }
    if probability >= negativeThreshold {
      silenceStart = nil
    } else if silenceStart == nil {
      silenceStart = start
    }
    if let silence = silenceStart, end - silence >= silenceSamples {
      speaking = false; silenceStart = nil
      return .stopped(sample: silence)
    }
    if end - speechStart >= maximumSpeechSamples {
      speaking = false; silenceStart = nil
      return .stopped(sample: end)
    }
    return nil
  }
}
