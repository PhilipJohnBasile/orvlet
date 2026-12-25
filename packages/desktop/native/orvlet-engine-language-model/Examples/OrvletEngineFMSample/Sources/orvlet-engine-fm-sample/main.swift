// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// orvlet-engine-fm-sample: a separate Mac app that uses an Orvlet Engine model through Foundation
// Models' LanguageModelSession. It reads the named API key from the first line of standard input,
// never from its arguments or environment, prints one JSON line per event, and never constructs
// Apple's system model or Private Cloud Compute: there is no fallback to another model.

import Foundation
import FoundationModels
import OrvletEngineLanguageModel

let usage = """
  usage: orvlet-engine-fm-sample <models|respond|cancel> --endpoint http://127.0.0.1:<port>/v1
           [--model <id|loaded>] [--prompt <text>] [--max-tokens <n>] [--after-updates <n>]
  The named Orvlet Engine API key is read from the first line of standard input.
  """

enum SampleFailure: Error {
  case invalidInput(String)
  case noLoadedModel
}

struct Options {
  var command = ""
  var endpoint: URL?
  var model = "loaded"
  var prompt = "Write one short sentence about local inference."
  var maxTokens = 64
  var afterUpdates = 2

  init(_ arguments: [String]) throws {
    var remaining = arguments[...]
    guard let command = remaining.popFirst(), ["models", "respond", "cancel"].contains(command) else {
      throw SampleFailure.invalidInput(usage)
    }
    self.command = command
    while let flag = remaining.popFirst() {
      guard let value = remaining.popFirst() else { throw SampleFailure.invalidInput("\(flag) needs a value.") }
      switch flag {
      case "--endpoint": endpoint = URL(string: value)
      case "--model": model = value
      case "--prompt": prompt = value
      case "--max-tokens":
        guard let parsed = Int(value), (1...4096).contains(parsed) else { throw SampleFailure.invalidInput("--max-tokens must be 1–4096.") }
        maxTokens = parsed
      case "--after-updates":
        guard let parsed = Int(value), (1...1000).contains(parsed) else { throw SampleFailure.invalidInput("--after-updates must be 1–1000.") }
        afterUpdates = parsed
      default: throw SampleFailure.invalidInput("Unknown option \(flag).\n\(usage)")
      }
    }
    guard endpoint != nil else { throw SampleFailure.invalidInput("--endpoint is required.\n\(usage)") }
  }
}

func emit(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
    let line = String(data: data, encoding: .utf8)
  else { return }
  print(line)
  fflush(stdout)
}

/// Prints the failure as one JSON line and returns the process exit status.
func report(_ error: any Error) -> Int32 {
  let (code, status): (String, Int32)
  var detail = ""
  switch error {
  case OrvletEngineLanguageModelError.engineUnavailable: (code, status) = ("engine_unavailable", 2)
  case OrvletEngineLanguageModelError.modelNotLoaded: (code, status) = ("model_not_loaded", 3)
  case OrvletEngineLanguageModelError.httpStatus(let http): (code, status) = ("http_status", 4); detail = String(http)
  case SampleFailure.noLoadedModel: (code, status) = ("no_loaded_model", 5)
  case SampleFailure.invalidInput(let message): (code, status) = ("invalid_input", 64); detail = message
  case is CancellationError: (code, status) = ("cancelled", 6)
  case let failure as OrvletEngineLanguageModelError: (code, status) = ("provider_error", 1); detail = String(describing: failure)
  default: (code, status) = ("failed", 1); detail = String(describing: type(of: error))
  }
  var payload: [String: Any] = ["code": code, "message": error.localizedDescription]
  if !detail.isEmpty { payload["detail"] = detail }
  emit(["ok": false, "error": payload])
  return status
}

func readAPIKey() throws -> String {
  guard let line = readLine(strippingNewline: true)?.trimmingCharacters(in: .whitespaces), !line.isEmpty else {
    throw SampleFailure.invalidInput("Write the named API key as the first line of standard input.")
  }
  return line
}

/// The model the user asked for, or the one the Engine reports as loaded.
func selectModel(_ requested: String, endpoint: URL, apiKey: String) async throws -> String {
  guard requested == "loaded" else { return requested }
  let models = try await OrvletEngineLanguageModel.availableModels(endpoint: endpoint, apiKey: apiKey)
  guard let loaded = models.first(where: \.isLoaded) else { throw SampleFailure.noLoadedModel }
  return loaded.id
}

func run(_ options: Options) async throws {
  let endpoint = options.endpoint!
  let apiKey = try readAPIKey()
  switch options.command {
  case "models":
    let models = try await OrvletEngineLanguageModel.availableModels(endpoint: endpoint, apiKey: apiKey)
    emit(["ok": true, "models": models.map { model -> [String: Any] in
      var entry: [String: Any] = ["id": model.id, "loaded": model.isLoaded]
      if let format = model.format { entry["format"] = format }
      if let context = model.contextLength { entry["contextLength"] = context }
      return entry
    }])

  case "respond":
    let modelID = try await selectModel(options.model, endpoint: endpoint, apiKey: apiKey)
    let session = LanguageModelSession(
      model: try OrvletEngineLanguageModel(endpoint: endpoint, modelID: modelID, apiKey: apiKey),
      instructions: "Answer in plain text.")
    let started = ContinuousClock.now
    var updates = 0
    var text = ""
    var firstUpdateMs: Int?
    for try await snapshot in session.streamResponse(
      to: options.prompt, options: GenerationOptions(samplingMode: .greedy, maximumResponseTokens: options.maxTokens)) {
      updates += 1
      text = snapshot.content
      if firstUpdateMs == nil { firstUpdateMs = milliseconds(since: started) }
      emit(["event": "update", "index": updates, "length": text.count])
    }
    let usage = session.usage
    emit([
      "ok": true, "model": modelID, "text": text, "updates": updates,
      "firstUpdateMs": firstUpdateMs ?? -1, "elapsedMs": milliseconds(since: started),
      "usage": ["inputTokens": usage.input.totalTokenCount, "outputTokens": usage.output.totalTokenCount],
    ])

  case "cancel":
    let modelID = try await selectModel(options.model, endpoint: endpoint, apiKey: apiKey)
    let session = LanguageModelSession(
      model: try OrvletEngineLanguageModel(endpoint: endpoint, modelID: modelID, apiKey: apiKey),
      instructions: "Answer in plain text.")
    let target = options.afterUpdates
    let (reached, reachedContinuation) = AsyncStream<Void>.makeStream()
    let prompt = options.prompt
    let maxTokens = options.maxTokens
    let streaming = Task { () -> Int in
      // A stream that ends before the target still releases the waiter below.
      defer { reachedContinuation.finish() }
      var updates = 0
      for try await _ in session.streamResponse(
        to: prompt, options: GenerationOptions(samplingMode: .greedy, maximumResponseTokens: maxTokens)) {
        updates += 1
        emit(["event": "update", "index": updates])
        if updates == target { reachedContinuation.yield() }
      }
      // Foundation Models ends a cancelled session's stream without an error; a stream that ended
      // after this task was cancelled ended by cancellation, not by completing the response.
      if Task.isCancelled { throw CancellationError() }
      return updates
    }
    let started = ContinuousClock.now
    for await _ in reached { break }
    reachedContinuation.finish()
    let cancelledAt = ContinuousClock.now
    streaming.cancel()
    let outcome = await streaming.result
    let endedMs = milliseconds(since: cancelledAt)
    switch outcome {
    case .success(let updates):
      emit(["ok": true, "model": modelID, "endedBy": "completion", "updates": updates, "elapsedMs": milliseconds(since: started)])
    case .failure(let error) where error is CancellationError || (error as? URLError)?.code == .cancelled:
      emit(["ok": true, "model": modelID, "endedBy": "cancellation", "cancelToEndMs": endedMs])
    case .failure(let error):
      throw error
    }

  default:
    throw SampleFailure.invalidInput(usage)
  }
}

func milliseconds(since start: ContinuousClock.Instant) -> Int {
  let elapsed = ContinuousClock.now - start
  return Int(elapsed.components.seconds * 1000 + elapsed.components.attoseconds / 1_000_000_000_000_000)
}

let status: Int32
do {
  try await run(try Options(Array(CommandLine.arguments.dropFirst())))
  status = 0
} catch {
  status = report(error)
}
exit(status)
