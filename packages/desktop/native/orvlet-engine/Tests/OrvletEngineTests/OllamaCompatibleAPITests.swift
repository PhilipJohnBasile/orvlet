// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A responder that answers with a fixed JSON text, two log-probability entries and a record of the
/// last request, so the wire formats can be checked without a model.
private final class RecordingResponder: LocalModelResponding, OllamaModelfilePresetProviding, @unchecked Sendable {
  let lock = NSLock()
  var lastRequest: LocalInferenceRequest?
  var answer = #"{"ok":true}"#
  var toolCall: LocalToolCall?
  var modelfilePreset: EngineModelPreset?

  func modelIdentifiers() async -> [String] { ["loaded-model"] }
  func modelListing() async -> [LocalModelListing] {
    [.init(id: "loaded-model", loaded: true, format: "mlx", contextTokens: 4096), .init(id: "other-model", loaded: false, format: "gguf")]
  }
  func ollamaPreset(for listing: LocalModelListing) async -> EngineModelPreset? { modelfilePreset }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }

  func completion(for request: LocalInferenceRequest) throws -> LocalChatCompletion {
    lock.lock(); lastRequest = request; lock.unlock()
    if let toolCall {
      return LocalChatCompletion(text: "", promptTokens: 5, outputTokens: 3, finishReason: "tool_calls", toolCalls: [toolCall])
    }
    var completion = LocalChatCompletion(text: answer, promptTokens: 5, outputTokens: 2)
    if request.thinking == true { completion.reasoning = "pondering" }
    if request.logprobs != nil {
      completion.logprobs = [
        .init(bytes: Array(#"{"ok":"#.utf8), logprob: -0.1, top: [.init(bytes: Array("{".utf8), logprob: -0.1)]),
        .init(bytes: Array("true}".utf8), logprob: -0.2, top: [.init(bytes: Array("true}".utf8), logprob: -0.2)]),
      ]
    }
    return completion
  }

  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    try completion(for: request)
  }

  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let completion = try completion(for: request)
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    if let reasoning = completion.reasoning {
      continuation.yield(.reasoning(String(reasoning.prefix(4))))
      continuation.yield(.reasoning(String(reasoning.dropFirst(4))))
    }
    if let logprobs = completion.logprobs { continuation.yield(.logprobs([logprobs[0]])) }
    continuation.yield(.text(String(completion.text.prefix(6))))
    if let logprobs = completion.logprobs { continuation.yield(.logprobs([logprobs[1]])) }
    continuation.yield(.text(String(completion.text.dropFirst(6))))
    for call in completion.toolCalls { continuation.yield(.toolCall(call)) }
    continuation.yield(.completion(completion))
    continuation.finish()
    return LocalModelStream(events: events)
  }
}

@Suite(.serialized) struct OllamaCompatibleAPITests {
  static let token = String(repeating: "7", count: 64)

  private func withServer(_ body: (RecordingResponder, UInt16) async throws -> Void) async throws {
    let responder = RecordingResponder()
    let server = LocalModelServer(responder: responder, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    try await body(responder, UInt16(try #require(server.endpoint?.port)))
  }

  private func post(_ port: UInt16, _ path: String, _ json: String) async throws -> (status: Int, text: String, type: String?) {
    let reply = try await http(port, "POST", path: path, token: Self.token, body: Data(json.utf8), contentType: "application/json")
    return (reply.status, String(decoding: reply.body, as: UTF8.self), reply.type)
  }

  private func object(_ text: String) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]) ?? [:]
  }

  // MARK: OpenAI log-probabilities over HTTP

  @Test func chatCompletionsReportLogprobsStreamingAndNot() async throws {
    try await withServer { responder, port in
      let body = #"{"model":"loaded-model","messages":[{"role":"user","content":"hi"}],"logprobs":true,"top_logprobs":1,"response_format":{"type":"json_object"}}"#
      let plain = try await post(port, "/v1/chat/completions", body)
      #expect(plain.status == 200)
      let choice = (object(plain.text)["choices"] as? [[String: Any]])?.first
      let content = (choice?["logprobs"] as? [String: Any])?["content"] as? [[String: Any]]
      #expect(content?.count == 2)
      #expect(content?.first?["token"] as? String == #"{"ok":"#)
      #expect((content?.first?["top_logprobs"] as? [[String: Any]])?.count == 1)

      let streamed = try await post(port, "/v1/chat/completions", body.replacingOccurrences(of: "\"logprobs\":true", with: "\"stream\":true,\"logprobs\":true"))
      #expect(streamed.status == 200)
      let events = streamed.text.split(separator: "\n").filter { $0.hasPrefix("data: {") }.map { object(String($0.dropFirst(6))) }
      let entries = events.compactMap { (($0["choices"] as? [[String: Any]])?.first?["logprobs"] as? [String: Any])?["content"] as? [[String: Any]] }.flatMap { $0 }
      #expect(entries.map { $0["token"] as? String } == [#"{"ok":"#, "true}"])
      let text = events.compactMap { (($0["choices"] as? [[String: Any]])?.first?["delta"] as? [String: Any])?["content"] as? String }.joined()
      #expect(text == #"{"ok":true}"#)
    }
  }

  @Test func structuredAnswersThatDoNotMatchAreNotReturned() async throws {
    try await withServer { responder, port in
      responder.answer = #"{"ok":"yes"}"#
      let reply = try await post(port, "/v1/chat/completions",
        #"{"model":"loaded-model","messages":[{"role":"user","content":"hi"}],"response_format":{"type":"json_schema","json_schema":{"name":"x","schema":{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}}}}"#)
      #expect(reply.status == 502)
      #expect(reply.text.contains("does not match the requested JSON format"))
      let refused = try await post(port, "/v1/chat/completions",
        #"{"model":"loaded-model","messages":[{"role":"user","content":"hi"}],"response_format":{"type":"json_schema","json_schema":{"schema":{"type":"string","pattern":"a+"}}}}"#)
      #expect(refused.status == 400)
      #expect(refused.text.contains("pattern"))
    }
  }

  // MARK: Ollama routes

  @Test func tagsShowAndVersionAreReadOnly() async throws {
    try await withServer { responder, port in
      let tags = try await http(port, path: "/api/tags", token: Self.token)
      #expect(tags.status == 200)
      let models = object(String(decoding: tags.body, as: UTF8.self))["models"] as? [[String: Any]]
      #expect(models?.map { $0["name"] as? String } == ["loaded-model", "other-model"])
      #expect(try await http(port, path: "/api/tags", token: nil).status == 401)
      let show = try await post(port, "/api/show", #"{"model":"loaded-model"}"#)
      #expect(show.status == 200)
      #expect((object(show.text)["model_info"] as? [String: Any])?["orvlet.context_length"] as? Int == 4096)
      #expect(object(show.text)["modelfile"] as? String == "FROM loaded-model\n")
      #expect(object(show.text)["parameters"] as? String == "")
      #expect(responder.lastRequest == nil, "/api/show does not enter inference")
      #expect(try await post(port, "/api/show", #"{"model":"missing"}"#).status == 404)
      let version = try await http(port, path: "/api/version", token: Self.token)
      #expect(object(String(decoding: version.body, as: UTF8.self))["version"] as? String == OrvletEngineMain.version)
    }
  }

  @Test func showRendersPresetAsAnOllamaModelfileWithoutLoading() async throws {
    try await withServer { responder, port in
      var preset = EngineModelPreset(model: "loaded-model")
      preset.temperature = 0.7
      preset.topP = 0.9
      preset.stopSequences = ["USER:", "<|end|>"]
      preset.systemPrompt = "You are a helpful assistant."
      responder.modelfilePreset = preset

      let show = try await post(port, "/api/show", #"{"model":"loaded-model"}"#)
      #expect(show.status == 200)
      let result = object(show.text)
      #expect(result["modelfile"] as? String == "FROM loaded-model\nPARAMETER temperature 0.7\nPARAMETER top_p 0.9\nPARAMETER stop \"USER:\"\nPARAMETER stop \"<|end|>\"\nSYSTEM \"You are a helpful assistant.\"\n")
      #expect(result["parameters"] as? String == "temperature 0.7\ntop_p 0.9\nstop \"USER:\"\nstop \"<|end|>\"")
      #expect(responder.lastRequest == nil)

      preset.systemPrompt = "This delimiter cannot be represented: \"\"\""
      responder.modelfilePreset = preset
      #expect(try await post(port, "/api/show", #"{"model":"loaded-model"}"#).status == 409)
    }
  }

  @Test func presetSystemAndStopDefaultsYieldToTheRequest() {
    var preset = EngineModelPreset(model: "loaded-model")
    preset.systemPrompt = "Use the saved default."
    preset.stopSequences = ["DEFAULT-STOP"]
    let table = EnginePresetTable([preset], modelIDs: ["loaded-model"])
    let user = LocalChatMessage(role: .user, content: "hello")
    let implicit = LocalInferenceRequest(messages: [user], tools: [], toolChoice: .none, parallelTools: true)
    let applied = table.applying(model: "loaded-model", alias: nil, to: implicit)
    #expect(applied.messages.map(\.role) == [.system, .user])
    #expect(applied.messages.first?.content == "Use the saved default.")
    #expect(applied.stop == ["DEFAULT-STOP"])

    let explicit = LocalChatMessage(role: .system, content: "Use the request's system message.")
    var request = LocalInferenceRequest(messages: [explicit, user], tools: [], toolChoice: .none, parallelTools: true)
    request.stop = ["REQUEST-STOP"]
    let preserved = table.applying(model: "loaded-model", alias: nil, to: request)
    #expect(preserved.messages == request.messages)
    #expect(preserved.stop == ["REQUEST-STOP"])
  }

  @Test func modelfilePresetInheritsUnspecifiedModelDefaultsForAnAlias() {
    var defaults = EngineModelPreset(model: "loaded-model")
    defaults.temperature = 0.4
    defaults.stopSequences = ["DEFAULT-STOP"]
    defaults.systemPrompt = "The model default."
    var alias = EngineModelPreset(model: "loaded-model", alias: "fast")
    alias.topP = 0.8

    let table = EnginePresetTable([defaults, alias], modelIDs: ["loaded-model"])
    let effective = table.modelfilePreset(model: "loaded-model", alias: "fast")
    #expect(effective?.temperature == 0.4)
    #expect(effective?.topP == 0.8)
    #expect(effective?.stopSequences == ["DEFAULT-STOP"])
    #expect(effective?.systemPrompt == "The model default.")
  }

  @Test func chatStreamsNewlineDelimitedJSONWithFormatAndOptions() async throws {
    try await withServer { responder, port in
      let reply = try await post(port, "/api/chat", """
        {"model":"loaded-model:latest","messages":[{"role":"user","content":"hi"}],"format":{"type":"object","properties":{"ok":{"type":"boolean"}}},
         "options":{"temperature":1,"top_k":20,"num_predict":64,"num_ctx":4096,"stop":["\\n\\n"],"repeat_penalty":1.1},"think":false}
        """)
      #expect(reply.status == 200)
      #expect(reply.type?.hasPrefix("application/x-ndjson") == true)
      let lines = reply.text.split(separator: "\n").map { object(String($0)) }
      #expect(lines.count == 3)
      #expect(lines.dropLast().compactMap { ($0["message"] as? [String: Any])?["content"] as? String }.joined() == #"{"ok":true}"#)
      #expect(lines.last?["done"] as? Bool == true)
      #expect(lines.last?["done_reason"] as? String == "stop")
      #expect(lines.last?["eval_count"] as? Int == 2)
      let request = try #require(responder.lastRequest)
      #expect(request.allowsModelLoad == false)
      #expect(request.temperature == 1)
      #expect(request.sampling.topK == 20)
      #expect(request.sampling.repetitionPenalty == 1.1)
      #expect(request.maxTokens == 64)
      #expect(request.stop == ["\n\n"])
      #expect(request.responseFormat == .jsonSchema(schema: #"{"properties":{"ok":{"type":"boolean"}},"type":"object"}"#))
    }
  }

  @Test func generateWithoutStreamingAndJSONFormat() async throws {
    try await withServer { responder, port in
      let reply = try await post(port, "/api/generate", #"{"model":"loaded-model","prompt":"hi","system":"be brief","format":"json","stream":false}"#)
      #expect(reply.status == 200)
      let answer = object(reply.text)
      #expect(answer["response"] as? String == #"{"ok":true}"#)
      #expect(answer["done"] as? Bool == true)
      #expect(responder.lastRequest?.responseFormat == .jsonObject)
      #expect(responder.lastRequest?.messages.map(\.role) == [.system, .user])
    }
  }

  @Test func chatReturnsToolCallsAndMatchesToolResultsInOrder() async throws {
    try await withServer { responder, port in
      responder.toolCall = .init(id: "call_1", name: "weather", arguments: #"{"city":"Oslo"}"#)
      let tools = #"[{"type":"function","function":{"name":"weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}]"#
      let reply = try await post(port, "/api/chat", #"{"model":"loaded-model","stream":false,"messages":[{"role":"user","content":"hi"}],"tools":\#(tools)}"#)
      #expect(reply.status == 200)
      let calls = (object(reply.text)["message"] as? [String: Any])?["tool_calls"] as? [[String: Any]]
      let function = calls?.first?["function"] as? [String: Any]
      #expect(function?["name"] as? String == "weather")
      #expect((function?["arguments"] as? [String: Any])?["city"] as? String == "Oslo")
      // History from an Ollama client: calls without ids, results matched by tool_name.
      responder.toolCall = nil
      let history = #"""
        {"model":"loaded-model","stream":false,"tools":\#(tools),"messages":[{"role":"user","content":"hi"},
         {"role":"assistant","content":"","tool_calls":[{"function":{"name":"weather","arguments":{"city":"Oslo"}}},{"function":{"name":"weather","arguments":{"city":"Rome"}}}]},
         {"role":"tool","content":"cold","tool_name":"weather"},{"role":"tool","content":"warm","tool_name":"weather"}]}
        """#
      let next = try await post(port, "/api/chat", history)
      #expect(next.status == 200, "\(next.text)")
      let messages = try #require(responder.lastRequest?.messages)
      let ids = messages[1].toolCalls.map(\.id)
      #expect(ids.count == 2 && Set(ids).count == 2)
      #expect(messages[2].toolCallID == ids[0] && messages[3].toolCallID == ids[1])
    }
  }

  /// Row 615: `think` turns thinking on through the chat request's own switches, and the
  /// reasoning comes back as Ollama `thinking`, apart from the answer, streamed and not.
  @Test func thinkEnablesThinkingAndReportsItApartFromTheAnswer() async throws {
    try await withServer { responder, port in
      let plain = try await post(port, "/api/chat",
        #"{"model":"loaded-model","stream":false,"think":true,"messages":[{"role":"user","content":"hi"}]}"#)
      #expect(plain.status == 200, "\(plain.text)")
      let message = object(plain.text)["message"] as? [String: Any]
      #expect(message?["thinking"] as? String == "pondering")
      #expect(message?["content"] as? String == #"{"ok":true}"#)
      #expect(responder.lastRequest?.thinking == true)

      let streamed = try await post(port, "/api/chat",
        #"{"model":"loaded-model","think":"high","messages":[{"role":"user","content":"hi"}]}"#)
      #expect(streamed.status == 200, "\(streamed.text)")
      let lines = streamed.text.split(separator: "\n").map { object(String($0)) }
      #expect(lines.compactMap { ($0["message"] as? [String: Any])?["thinking"] as? String }.joined() == "pondering")
      #expect(lines.compactMap { ($0["message"] as? [String: Any])?["content"] as? String }.joined() == #"{"ok":true}"#)
      #expect(lines.last?["done"] as? Bool == true)
      #expect((lines.last?["message"] as? [String: Any])?["thinking"] as? String == "")
      #expect(responder.lastRequest?.thinking == true)
      #expect(responder.lastRequest?.reasoningEffort == "high")

      let generated = try await post(port, "/api/generate",
        #"{"model":"loaded-model","prompt":"hi","think":true,"stream":false}"#)
      #expect(generated.status == 200, "\(generated.text)")
      #expect(object(generated.text)["thinking"] as? String == "pondering")
      #expect(object(generated.text)["response"] as? String == #"{"ok":true}"#)
    }
  }

  @Test func refusesLoadingSettingsAndUnsupportedFields() async throws {
    try await withServer { _, port in
      let base = #""messages":[{"role":"user","content":"hi"}]"#
      for (body, status, fragment) in [
        (#"{"model":"other-model",\#(base)}"#, 404, "never load or replace"),
        (#"{"model":"loaded-model",\#(base),"options":{"num_ctx":8192}}"#, 400, "num_ctx"),
        (#"{"model":"loaded-model",\#(base),"options":{"num_gpu":1}}"#, 400, "num_gpu"),
        (#"{"model":"loaded-model",\#(base),"keep_alive":"5m"}"#, 400, "keep_alive"),
        (#"{"model":"loaded-model",\#(base),"think":"max"}"#, 400, "think"),
        (#"{"model":"loaded-model",\#(base),"think":true,"format":"json"}"#, 400, "Thinking"),
        (#"{"model":"loaded-model","messages":[{"role":"user","content":"hi","images":["aGk="]}]}"#, 400, "Images"),
        (#"{"model":"loaded-model",\#(base),"format":{"type":"string","format":"date"}}"#, 400, "format"),
        (#"{"model":"loaded-model",\#(base),"raw":true}"#, 400, "raw"),
      ] {
        let reply = try await post(port, "/api/chat", body)
        #expect(reply.status == status, "\(body) → \(reply.status) \(reply.text)")
        #expect((object(reply.text)["error"] as? String)?.contains(fragment) == true, "\(body) → \(reply.text)")
      }
      #expect(try await http(port, "GET", path: "/api/chat", token: Self.token).status == 405)
    }
  }
}
