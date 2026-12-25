// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// `orvlet-engine quality --base-url <http://127.0.0.1:PORT/v1> --model <id> [--api-key-file <file>] [--max-context N] [--thinking off|default]`
/// (specs/engine-model-tuning.md, "Quality suite"; rows 2907-2919): runs the tuner's 40-task quality suite against ANY OpenAI-compatible
/// chat server, so every engine in a head-to-head gets the same score next to its speed. Greedy, one request at a time, no streaming; a
/// request that fails counts as not passed. Prints one JSON receipt on stdout. The key is read from the file and never printed.
enum EngineQualityCommand {
  struct Options {
    var baseURL: URL
    var model: String
    var apiKeyFile: String?
    var maxContextTokens: Int = 20_000
    var thinkingOff = true
    /// Keep the first characters of every failed answer in the receipt, to see why a task failed.
    var showFailures = false
  }

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var index = 0
    while index < arguments.count {
      guard ["--base-url", "--model", "--api-key-file", "--max-context", "--thinking", "--show-failures"].contains(arguments[index]), index + 1 < arguments.count else {
        throw CoreFailure(code: "invalid_input", message: "Usage: orvlet-engine quality --base-url <url> --model <id> [--api-key-file <file>] [--max-context N] [--thinking off|default] [--show-failures yes]")
      }
      values[arguments[index]] = arguments[index + 1]
      index += 2
    }
    guard let base = values["--base-url"], let url = URL(string: base), ["http", "https"].contains(url.scheme), url.host != nil,
      let model = values["--model"], !model.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "quality needs --base-url (http or https) and --model.")
    }
    var options = Options(baseURL: url, model: model)
    if let file = values["--api-key-file"] {
      guard file.hasPrefix("/") else { throw CoreFailure(code: "invalid_input", message: "--api-key-file must be an absolute path.") }
      options.apiKeyFile = file
    }
    if let text = values["--max-context"] {
      guard let value = Int(text), (4_000...200_000).contains(value) else { throw CoreFailure(code: "invalid_input", message: "--max-context is from 4000 to 200000.") }
      options.maxContextTokens = value
    }
    if let thinking = values["--thinking"] {
      guard ["off", "default"].contains(thinking) else { throw CoreFailure(code: "invalid_input", message: "--thinking is off or default.") }
      options.thinkingOff = thinking == "off"
    }
    if values["--show-failures"] == "yes" { options.showFailures = true }
    return options
  }

  /// The answer after any `</think>` and the generated tokens a completion reports.
  static func send(_ options: Options, task: EngineQualityTask, key: String?, session: URLSession) async throws -> (text: String, tokens: Int) {
    var request = URLRequest(url: options.baseURL.appendingPathComponent("chat/completions"), timeoutInterval: 900)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "content-type")
    if let key { request.setValue("Bearer \(key)", forHTTPHeaderField: "authorization") }
    var body: [String: Any] = [
      "model": options.model, "temperature": 0, "max_tokens": task.maxTokens, "stream": false,
      "messages": [["role": "system", "content": task.system ?? EngineQualitySuite.fullSystem], ["role": "user", "content": task.prompt]],
    ]
    if options.thinkingOff { body["chat_template_kwargs"] = ["enable_thinking": false] }
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      throw CoreFailure(code: "failed", message: "HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0)")
    }
    guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any], let choice = (object["choices"] as? [[String: Any]])?.first,
      let message = choice["message"] as? [String: Any] else { throw CoreFailure(code: "failed", message: "no choices in the reply") }
    var text = message["content"] as? String ?? ""
    if let close = text.range(of: "</think>") { text = String(text[close.upperBound...]) }
    return (text, (object["usage"] as? [String: Any])?["completion_tokens"] as? Int ?? 0)
  }

  static func run(_ arguments: [String], write: (String) -> Void) async -> Int32 {
    do {
      let options = try parse(arguments)
      let key = try options.apiKeyFile.map { try String(contentsOfFile: $0, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines) }
      let session = URLSession(configuration: .ephemeral)
      let tasks = EngineQualitySuite.tasks(maxContextTokens: options.maxContextTokens)
      var items: [EngineQualityScore.Item] = []
      var failedAnswers: [String: String] = [:]
      var tokens = 0
      let started = Date()
      for task in tasks {
        do {
          let reply = try await send(options, task: task, key: key, session: session)
          tokens += reply.tokens
          let passed = await task.check(reply.text)
          if !passed, options.showFailures { failedAnswers[task.id] = String(reply.text.prefix(300)) }
          items.append(.init(id: task.id, category: task.category, passed: passed))
        } catch {
          items.append(.init(id: task.id, category: task.category, passed: false, note: "request failed: \(LocalModelServer.message(for: error))"))
        }
      }
      let score = EngineQualityScore(items: items, seconds: Date().timeIntervalSince(started), outputTokens: tokens)
      var byCategory: [String: Any] = [:]
      for category in EngineQualityCategory.allCases where items.contains(where: { $0.category == category }) {
        let own = items.filter { $0.category == category }
        byCategory[category.rawValue] = ["passed": own.filter(\.passed).count, "total": own.count]
      }
      var receipt: [String: Any] = [
        "object": "orvlet.quality", "model": options.model, "passed": score.passed, "total": score.total, "rate": (score.rate * 1000).rounded() / 1000,
        "byCategory": byCategory, "seconds": Int(score.seconds.rounded()), "outputTokens": tokens, "maxContextTokens": options.maxContextTokens,
        "thinking": options.thinkingOff ? "off" : "default", "failedRequests": items.filter { $0.note != nil }.count,
        "failed": items.filter { !$0.passed }.map(\.id),
      ]
      if options.showFailures { receipt["failedAnswers"] = failedAnswers }
      write(String(decoding: try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self))
      return 0
    } catch {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] quality: \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }
}
