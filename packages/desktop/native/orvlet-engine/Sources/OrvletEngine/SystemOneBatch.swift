// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

/// Internal capability: the HTTP transport never receives a native model or cache.
protocol SystemOneBatchResponding: Sendable {
  func scoreSystemOne(_ request: SystemOneRequest, model: String, allowsModelLoad: Bool) async throws -> SystemOneBatchResult
}

struct SystemOneBatchResult: Sendable {
  let logits: [[Double]]
  var sharedPrefillTokens: Int
  var questionTokens: Int
  var paddingTokens: Int = 0
  var forwardCalls: Int
  var batchRows: Int
  var precision: String = "gguf_native"
  var inputTokens: Int { sharedPrefillTokens + questionTokens + paddingTokens }
  var compute: [String: Int] {
    ["shared_prefill_tokens": sharedPrefillTokens, "question_tokens": questionTokens,
     "padding_tokens": paddingTokens, "forward_calls": forwardCalls, "batch_rows": batchRows,
     "candidate_logits": logits.reduce(0) { $0 + $1.count }]
  }
}

enum SystemOneBatchPrompt {
  /// Native test/diagnostic observer; it has no HTTP input or inference authority.
  @TaskLocal static var onForward: (@Sendable (Int) -> Void)?
  static let revision = "orvlet-systemone-labels-v1"
  static let labels = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ").map(String.init)
  static func prompts(_ request: SystemOneRequest) -> [String] {
    request.questions.map { question in
      let options = question.keys.indices.map { "\(labels[$0]): \(question.keys[$0]) — \(question.descriptions[$0])" }.joined(separator: "\n")
      return "Decide each question using the supplied state. Reply with only the letter of the best option.\n<state>\n\(request.state)\n</state>\n<question>\n\(question.instructions)\n</question>\n<options>\n\(options)\n</options>\nAnswer: "
    }
  }
  static func prefixLength(_ rows: [[Int]]) -> Int {
    guard let first = rows.first else { return 0 }
    // Leave two suffix positions so batched attention uses the qualified multi-position path.
    var count = max(0, (rows.map(\.count).min() ?? 0) - 2)
    for row in rows.dropFirst() {
      var matched = 0
      while matched < count && row[matched] == first[matched] { matched += 1 }
      count = matched
    }
    return count
  }
  static func unsupported(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: message)
  }
}

extension EngineModelHost: SystemOneBatchResponding {
  func scoreSystemOne(_ request: SystemOneRequest, model: String, allowsModelLoad: Bool) async throws -> SystemOneBatchResult {
    // This fixed scoring contract deliberately does not inherit sampling controls from presets.
    // Resolve alias/load profile through the existing owner, then reject incompatible defaults.
    var inference = LocalInferenceRequest(messages: [], tools: [], toolChoice: .none, parallelTools: false, maxTokens: 1, temperature: 1)
    inference.allowsModelLoad = allowsModelLoad
    let (resolved, alias, configured) = try await resolvePreset(model, inference)
    guard configured.controls.isEmpty else { throw LocalAPIInputError.invalid("Batched System One does not accept preset logit bias, banned strings or token healing.") }
    let turn = try await prepareTurn(model: resolved, allowsLoad: allowsModelLoad, alias: alias, allowShared: false)
    let meter = EngineRequestMeter.current
    meter?.admitted(model: resolved)
    defer { meter?.finished(); finishRequest(modelID: turn.modelID, shared: turn.shared) }
    return try await turn.engine.scoreSystemOne(request, expectedModelID: turn.identity)
  }
}
