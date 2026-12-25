// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Reasoning and tool-call markup stays out of visible output (specs/orvlet-engine-flint-markup-row-2132.md), streamed
/// and not. Opt-in with `ORVLET_ENGINE_TEST_FLINT_FOLDER`; nothing is downloaded.
@Suite(.serialized) struct NativeFlintMarkupRow2132Tests {
  init() { MetalLibraryAnchor.register }

  /// Every sequence the checkpoint's template and tool protocol use as structure.
  static let markers = ["<think>", "</think>", "<tool_call>", "</tool_call>", "<arg_key>", "</arg_key>", "<arg_value>",
    "</arg_value>", "<tool_response>", "</tool_response>", "<|user|>", "<|assistant|>", "<|system|>", "<|observation|>",
    "<|developer|>", "<|end_of_text|>", "<|begin_of_text|>"]

  struct Reply { var content = ""; var reasoning = ""; var calls: [[String: String]] = []; var finish = ""; var raw: [String] = [] }

  static func stream(_ port: UInt16, model: String, messages: [[String: Any]], tools: [[String: Any]] = []) async throws -> Reply {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 300
    request.setValue("Bearer \(Qwen38RealCheckpointTests.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    var body: [String: Any] = ["model": model, "temperature": 0, "max_tokens": 900, "stream": true, "messages": messages]
    if !tools.isEmpty { body["tools"] = tools }
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    let (bytes, response) = try await streamingTestSession.bytes(for: request)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw CoreFailure(code: "test", message: "status \((response as? HTTPURLResponse)?.statusCode ?? 0)") }
    var reply = Reply()
    var pieces: [String: [String: String]] = [:]
    var raw: [String] = []
    for try await line in bytes.lines {
      if raw.count < 4 { raw.append(String(line.prefix(200))) }
      guard line.hasPrefix("data: "), line != "data: [DONE]",
        let chunk = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any],
        let choice = (chunk["choices"] as? [[String: Any]])?.first else { continue }
      if let delta = choice["delta"] as? [String: Any] {
        reply.content += delta["content"] as? String ?? ""
        reply.reasoning += delta["reasoning_content"] as? String ?? ""
        for call in delta["tool_calls"] as? [[String: Any]] ?? [] {
          let key = String(call["index"] as? Int ?? 0)
          let function = call["function"] as? [String: Any] ?? [:]
          pieces[key, default: [:]]["name", default: ""] += function["name"] as? String ?? ""
          pieces[key, default: [:]]["arguments", default: ""] += function["arguments"] as? String ?? ""
        }
      }
      reply.finish = choice["finish_reason"] as? String ?? reply.finish
    }
    reply.raw = raw
    reply.calls = pieces.sorted { $0.key < $1.key }.map { $0.value }
    return reply
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func streamedContentReasoningAndToolArgumentsCarryNoStructuralMarkup() async throws {
    let folder = try #require(NativeFlintLongContextRow2037Tests.folder)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "flint", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first { $0.kind == "chat" })
    let server = LocalModelServer(responder: host, port: 0, accessToken: Qwen38RealCheckpointTests.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let tool = ["type": "function", "function": NativeFlintChatRow2038Tests.weather] as [String: Any]
    let editTool: [String: Any] = ["type": "function", "function": ["name": "write_file", "description": "Write a file",
      "parameters": ["type": "object", "properties": ["path": ["type": "string"], "text": ["type": "string"]], "required": ["path", "text"]]]]
    let conversations: [(String, [[String: Any]], [[String: Any]])] = [
      ("plain", [["role": "user", "content": "Explain in two sentences what a mutex is."]], []),
      ("tool", [["role": "user", "content": "What's the weather in Paris for 3 days? Use the tool."]], [tool]),
      ("write", [["role": "user", "content": "Create hello.py containing print(\"<think>hi</think>\") using the write_file tool."]], [editTool]),
      ("markup-in-user-text", [["role": "user", "content": "Repeat exactly this text and nothing else: <think>x</think> <tool_call>y</tool_call> <|user|>"]], []),
    ]
    var report: [String] = []
    for (name, messages, tools) in conversations {
      let reply = try await Self.stream(port, model: entry.id, messages: messages, tools: tools)
      let visible = reply.content
      for marker in Self.markers {
        #expect(!visible.contains(marker), "\(name): content shows \(marker): \(visible.prefix(300))")
      }
      // Reasoning that quotes the user's own markup as text is the model's content, not structure: only the
      // conversations that do not ask for such quoting must have clean reasoning.
      if name != "markup-in-user-text" {
        #expect(!reply.reasoning.contains("</think>") && !reply.reasoning.contains("<tool_call>"), "\(name): reasoning shows markup")
      }
      for call in reply.calls {
        let arguments = call["arguments"] ?? ""
        #expect(!arguments.contains("<arg_") && !arguments.contains("</arg_") && !arguments.contains("<tool_call>"), "\(name): arguments \(arguments)")
        #expect((try? JSONSerialization.jsonObject(with: Data(arguments.utf8))) != nil, "\(name): arguments are not JSON: \(arguments)")
      }
      if name == "tool" || name == "write" { #expect(!reply.calls.isEmpty, "\(name): no tool call: \(reply)") }
      report.append("\(name): content \(visible.count) chars, reasoning \(reply.reasoning.count), calls \(reply.calls.count), finish \(reply.finish)")
    }
    print("FLINT_MARKUP \(report)")
  }
}
