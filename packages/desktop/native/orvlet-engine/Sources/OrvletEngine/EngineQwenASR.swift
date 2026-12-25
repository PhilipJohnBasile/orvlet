// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The speech host owns ordering; this port performs one explicitly selected native request.
protocol LocalQwenASRResponding: Sendable {
  func transcribe(file: URL, model: String, language: String?) async throws -> LocalTranscript
}

struct EngineQwenASR: LocalQwenASRResponding {
  static let prefix = "qwen3-asr:"
  let governor: EngineGovernor
  let turns: (any EngineSpeechModelTurns)?

  init(governor: EngineGovernor, turns: (any EngineSpeechModelTurns)? = nil) {
    self.governor = governor
    self.turns = turns
  }

  static func languageName(_ tag: String?) throws -> String? {
    guard let raw = tag?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
    let normalized = raw.lowercased().replacingOccurrences(of: "_", with: "-")
    let primary = normalized == "zh-hk" ? "yue" : String(normalized.prefix { $0 != "-" })
    guard normalized.utf8.count <= 35,
      normalized.wholeMatch(of: /[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|[0-9]{3}))?(-[a-z0-9]{5,8})*/) != nil,
      let name = NativeQwenASRModel.codes.first(where: { $0.value == primary })?.key else {
      throw CoreFailure(code: "invalid_input", message: "Unsupported Qwen3-ASR language hint.")
    }
    return name
  }

  static func directory(model: String) throws -> URL {
    guard model.hasPrefix(prefix), model.utf8.count <= 1024 else {
      throw CoreFailure(code: "invalid_input", message: "Select Qwen3-ASR with qwen3-asr:/absolute/checkpoint-folder.")
    }
    let path = String(model.dropFirst(prefix.count))
    guard path.hasPrefix("/"), path.utf8.count > 1,
      !path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
      throw CoreFailure(code: "invalid_input", message: "Qwen3-ASR requires an absolute local checkpoint folder.")
    }
    return URL(fileURLWithPath: path, isDirectory: true)
  }

  func transcribe(file: URL, model: String, language: String?) async throws -> LocalTranscript {
    guard EngineCallerScope.current == nil else {
      throw CoreFailure(code: "invalid_input", message: "Only the local owner can select a Qwen3-ASR checkpoint folder.")
    }
    let name = try Self.languageName(language)
    let directory = try Self.directory(model: model)
    try Task.checkCancellation()
    try await turns?.beginSpeechModelTurn()
    do {
      let result = try await Self.execute(directory: directory, file: file, language: name, governor: governor)
      await turns?.endSpeechModelTurn(counted: true)
      return result
    } catch {
      await turns?.endSpeechModelTurn(counted: false)
      throw error
    }
  }

  /// The native model and its memory leases end before the caller releases the engine turn.
  private static func execute(directory: URL, file: URL, language: String?, governor: EngineGovernor) async throws -> LocalTranscript {
    let selection = try await NativeQwenASRSelection.inspect(directory: directory)
    let model = try await NativeQwenASRModel.load(selection: selection, governor: governor)
    return try await model.transcribe(file: file, language: language)
  }
}
