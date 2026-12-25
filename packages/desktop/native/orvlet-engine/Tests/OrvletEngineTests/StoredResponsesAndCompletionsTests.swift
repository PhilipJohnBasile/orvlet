// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Stored Responses (GET, input items, DELETE, `previous_response_id`), raw `/v1/completions`, and
/// Ollama `/api/ps` and `/api/pull` against a recording fake (specs/orvlet-engine-runtime-parity.md,
/// specs/orvlet-engine-structured-output.md). Real models are exercised in RuntimeParityModelTests.
private final class ScriptedResponder: LocalModelResponding, LocalLoadedModelsReporting, @unchecked Sendable {
  let lock = NSLock()
  private(set) var requests: [LocalInferenceRequest] = []
  var answers: [String] = []
  var toolCall: LocalToolCall?
  var loaded: [LocalLoadedModel] = []

  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func modelListing() async -> [LocalModelListing] {
    [.init(id: "fixture-model", loaded: true, format: "mlx", contextTokens: 4096), .init(id: "other-model", loaded: false, format: "gguf")]
  }
  func loadedModels() async -> [LocalLoadedModel] { loaded }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  var lastRequest: LocalInferenceRequest? { lock.lock(); defer { lock.unlock() }; return requests.last }

  func answer(_ request: LocalInferenceRequest) -> LocalChatCompletion {
    lock.lock(); requests.append(request)
    let text = answers.isEmpty ? "Hello there" : answers.removeFirst()
    let call = toolCall
    lock.unlock()
    if let call, !request.enabledTools.isEmpty {
      return LocalChatCompletion(text: "", promptTokens: 12, outputTokens: 5, finishReason: "tool_calls", toolCalls: [call])
    }
    let limited = request.maxTokens == 2
    var completion = LocalChatCompletion(text: limited ? String(text.prefix(3)) : text, promptTokens: 10, outputTokens: limited ? 2 : 3,
      finishReason: limited ? "length" : "stop")
    if request.logprobs != nil {
      // Two tokens splitting the text as the stream below splits it.
      completion.logprobs = [
        .init(bytes: Array(String(completion.text.prefix(3)).utf8), logprob: -0.5,
          top: [.init(bytes: Array(String(completion.text.prefix(3)).utf8), logprob: -0.5)]),
        .init(bytes: Array(String(completion.text.dropFirst(3)).utf8), logprob: -1.5, top: []),
      ]
    }
    return completion
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion { answer(request) }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let completion = answer(request)
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    if !completion.text.isEmpty {
      if let logprobs = completion.logprobs { continuation.yield(.logprobs([logprobs[0]])) }
      continuation.yield(.text(String(completion.text.prefix(3))))
      if let logprobs = completion.logprobs { continuation.yield(.logprobs([logprobs[1]])) }
      continuation.yield(.text(String(completion.text.dropFirst(3))))
    }
    for call in completion.toolCalls { continuation.yield(.toolCall(call)) }
    continuation.yield(.completion(completion))
    continuation.finish()
    return LocalModelStream(events: events)
  }
}

@Suite(.serialized) struct StoredResponsesAndCompletionsTests {
  static let token = String(repeating: "5", count: 64)

  private func serve(_ fake: ScriptedResponder, _ body: (UInt16) async throws -> Void) async throws {
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)))
  }

  private func call(_ port: UInt16, _ method: String, _ path: String, _ object: Any? = nil) async throws
    -> (status: Int, json: [String: Any], text: String) {
    let reply = try await http(port, method, path: path, token: Self.token,
      body: try object.map { try JSONSerialization.data(withJSONObject: $0) }, contentType: object == nil ? nil : "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:],
      String(decoding: reply.body, as: UTF8.self))
  }

  // MARK: Stored responses

  @Test func storedResponsesCanBeReadListedContinuedAndDeleted() async throws {
    let fake = ScriptedResponder()
    fake.answers = ["Paris.", "Paged.", "About 2.1 million."]
    try await serve(fake) { port in
      let first = try await call(port, "POST", "/v1/responses", ["model": "fixture-model", "instructions": "Be brief.",
        "input": [["role": "user", "content": "Capital of France?"]], "metadata": ["k": "v"]])
      #expect(first.status == 200, "\(first.text)")
      #expect(first.json["store"] as? Bool == true, "stored by default, as in OpenAI's API")
      let id = try #require(first.json["id"] as? String)
      #expect(ResponsesAPI.validID(id))

      // GET returns the answer exactly as it was sent.
      let read = try await call(port, "GET", "/v1/responses/\(id)")
      #expect(read.status == 200)
      #expect(read.json["id"] as? String == id)
      #expect(read.json["output_text"] as? String == "Paris.")
      #expect(read.json["store"] as? Bool == true)
      #expect((read.json["metadata"] as? [String: String]) == ["k": "v"])
      #expect(NSDictionary(dictionary: read.json).isEqual(to: first.json), "the stored object is the answered object")

      // Input items, newest first by default; ids are assigned.
      let items = try await call(port, "GET", "/v1/responses/\(id)/input_items")
      #expect(items.status == 200, "\(items.text)")
      #expect(items.json["object"] as? String == "list")
      let data = try #require(items.json["data"] as? [[String: Any]])
      #expect(data.count == 1)
      #expect(data.first?["role"] as? String == "user")
      #expect(((data.first?["content"] as? [[String: Any]])?.first)?["text"] as? String == "Capital of France?")
      #expect((data.first?["id"] as? String)?.hasPrefix("msg_") == true)
      #expect(items.json["has_more"] as? Bool == false)
      #expect(try await call(port, "GET", "/v1/responses/\(id)/input_items?limit=0").status == 400)
      // Paging: three items, two per page.
      let paged = try await call(port, "POST", "/v1/responses", ["input": [["role": "user", "content": "a"],
        ["role": "assistant", "content": "b"], ["role": "user", "content": "c"]]])
      let pagedID = try #require(paged.json["id"] as? String)
      let page1 = try await call(port, "GET", "/v1/responses/\(pagedID)/input_items?order=asc&limit=2")
      #expect(page1.json["has_more"] as? Bool == true)
      let page1Items = try #require(page1.json["data"] as? [[String: Any]])
      #expect(page1Items.map { ($0["content"] as? [[String: Any]])?.first?["text"] as? String } == ["a", "b"])
      let last = try #require(page1.json["last_id"] as? String)
      let page2 = try await call(port, "GET", "/v1/responses/\(pagedID)/input_items?order=asc&limit=2&after=\(last)")
      #expect(page2.json["has_more"] as? Bool == false)
      #expect((page2.json["data"] as? [[String: Any]])?.count == 1)
      let newest = try await call(port, "GET", "/v1/responses/\(pagedID)/input_items?limit=1")
      #expect(((newest.json["data"] as? [[String: Any]])?.first?["content"] as? [[String: Any]])?.first?["text"] as? String == "c",
        "newest first by default")
      #expect(newest.json["has_more"] as? Bool == true)
      #expect(try await call(port, "GET", "/v1/responses/\(id)/input_items?color=red").status == 400)

      // A continuation sees the earlier turn (not its instructions) and the earlier answer.
      let second = try await call(port, "POST", "/v1/responses", ["previous_response_id": id, "input": "And its population?"])
      #expect(second.status == 200, "\(second.text)")
      #expect(second.json["previous_response_id"] as? String == id)
      #expect(second.json["output_text"] as? String == "About 2.1 million.")
      let sent = try #require(fake.lastRequest)
      #expect(sent.messages.map(\.role) == [.user, .assistant, .user])
      #expect(sent.messages.map(\.content) == ["Capital of France?", "Paris.", "And its population?"])
      let secondID = try #require(second.json["id"] as? String)

      // A chain of three keeps the whole history.
      _ = try await call(port, "POST", "/v1/responses", ["previous_response_id": secondID, "input": "Thanks."])
      #expect(fake.lastRequest?.messages.map(\.content) == ["Capital of France?", "Paris.", "And its population?",
        "About 2.1 million.", "Thanks."])

      // Delete, then everything about it is 404.
      let deleted = try await call(port, "DELETE", "/v1/responses/\(id)")
      #expect(deleted.status == 200)
      #expect(deleted.json["object"] as? String == "response.deleted")
      #expect(deleted.json["deleted"] as? Bool == true)
      let gone = try await call(port, "GET", "/v1/responses/\(id)")
      #expect(gone.status == 404)
      #expect((gone.json["error"] as? [String: Any])?["code"] as? String == "response_not_found")
      #expect(try await call(port, "DELETE", "/v1/responses/\(id)").status == 404)
      #expect(try await call(port, "POST", "/v1/responses", ["previous_response_id": id, "input": "hi"]).status == 404)
      // The continuation does not depend on the deleted parent: it stored its own conversation.
      #expect(try await call(port, "GET", "/v1/responses/\(secondID)").status == 200)

      // Malformed ids, unknown sub-routes and methods.
      #expect(try await call(port, "GET", "/v1/responses/not-an-id").status == 404)
      #expect(try await call(port, "GET", "/v1/responses/resp_000000000000000000000000").status == 404)
      #expect(try await call(port, "PUT", "/v1/responses/\(secondID)", [:]).status == 405)
      #expect(try await call(port, "GET", "/v1/responses").status == 405)
      #expect(try await call(port, "POST", "/v1/responses", ["previous_response_id": "nope", "input": "hi"]).status == 400)
      #expect(try await call(port, "POST", "/v1/responses", ["conversation": "c", "input": "hi"]).status == 400)
      // The token counter counts the body sent; it does not follow stored responses.
      #expect(try await call(port, "POST", "/v1/responses/input_tokens", ["previous_response_id": secondID, "input": "hi"]).status == 400)
    }
  }

  @Test func storeFalseKeepsNothingAndStreamedResponsesAreStored() async throws {
    let fake = ScriptedResponder()
    try await serve(fake) { port in
      let unstored = try await call(port, "POST", "/v1/responses", ["input": "hi", "store": false])
      #expect(unstored.json["store"] as? Bool == false)
      let id = try #require(unstored.json["id"] as? String)
      #expect(try await call(port, "GET", "/v1/responses/\(id)").status == 404)

      let streamed = try await call(port, "POST", "/v1/responses", ["input": "hi", "stream": true])
      #expect(streamed.status == 200)
      let completed = try #require(streamed.text.split(separator: "\n").last { $0.hasPrefix("data: ") && $0.contains("response.completed") })
      let event = try #require(try JSONSerialization.jsonObject(with: Data(completed.dropFirst(6).utf8)) as? [String: Any])
      let response = try #require(event["response"] as? [String: Any])
      #expect(response["store"] as? Bool == true)
      let streamedID = try #require(response["id"] as? String)
      let read = try await call(port, "GET", "/v1/responses/\(streamedID)")
      #expect(read.status == 200)
      #expect(read.json["output_text"] as? String == "Hello there")

      // A function call turn continues with its output.
      fake.toolCall = .init(id: "call_7", name: "weather", arguments: #"{"city":"Paris"}"#)
      let tools: [[String: Any]] = [["type": "function", "name": "weather", "parameters": ["type": "object", "properties": [:]]]]
      let turn = try await call(port, "POST", "/v1/responses", ["input": "weather?", "tools": tools])
      let turnID = try #require(turn.json["id"] as? String)
      fake.toolCall = nil
      let followed = try await call(port, "POST", "/v1/responses", ["previous_response_id": turnID, "tools": tools,
        "input": [["type": "function_call_output", "call_id": "call_7", "output": "sunny"]]])
      #expect(followed.status == 200, "\(followed.text)")
      let sent = try #require(fake.lastRequest)
      #expect(sent.messages.map(\.role) == [.user, .assistant, .tool])
      #expect(sent.messages[1].toolCalls.map(\.id) == ["call_7"])
      #expect(sent.messages[2].toolCallID == "call_7")
    }
  }

  @Test func theStoreIsBoundedByCountAndBytes() async throws {
    let store = ResponseStore(maximumEntries: 2, maximumBytes: 1000)
    func entry(_ id: String, _ size: Int) -> ResponseStore.Entry {
      .init(id: id, response: Data(repeating: 1, count: size), inputItems: Data(), conversation: Data())
    }
    #expect(await store.store(entry("a", 100)))
    #expect(await store.store(entry("b", 100)))
    _ = await store.entry("a")  // a is now the most recently used
    #expect(await store.store(entry("c", 100)))
    #expect(await store.entry("b") == nil, "the least recently used entry is evicted by count")
    #expect(await store.entry("a") != nil)
    #expect(await store.store(entry("d", 901)))
    #expect(await store.count == 1, "older entries are evicted to stay within the byte bound")
    #expect(await store.storedBytes == 901)
    #expect(!(await store.store(entry("e", 1001))), "an entry larger than the bound is not stored")
    #expect(await store.entry("d") != nil)
    #expect(await store.delete("d"))
    #expect(await store.storedBytes == 0)
  }

  @Test func itemReferencesResolveToStoredItems() async throws {
    let fake = ScriptedResponder()
    fake.answers = ["Paris.", "Yes."]
    try await serve(fake) { port in
      let first = try await call(port, "POST", "/v1/responses", ["input": [["role": "user", "content": "Capital of France?", "id": "msg_user1"]]])
      let output = try #require(first.json["output"] as? [[String: Any]])
      let answerID = try #require(output.first?["id"] as? String)
      let second = try await call(port, "POST", "/v1/responses", ["input": [["type": "item_reference", "id": "msg_user1"],
        ["type": "item_reference", "id": answerID], ["role": "user", "content": "Sure?"]]])
      #expect(second.status == 200, "\(second.text)")
      #expect(fake.lastRequest?.messages.map(\.role) == [.user, .assistant, .user])
      #expect(fake.lastRequest?.messages.map(\.content) == ["Capital of France?", "Paris.", "Sure?"])
      let unknown = try await call(port, "POST", "/v1/responses", ["input": [["type": "item_reference", "id": "msg_nope"]]])
      #expect(unknown.status == 400)
      _ = try await call(port, "DELETE", "/v1/responses/\(try #require(first.json["id"] as? String))")
      #expect(try await call(port, "POST", "/v1/responses", ["input": [["type": "item_reference", "id": answerID]]]).status == 400,
        "a deleted response's items are gone too")
    }
  }

  @Test func aClientSuppliedItemIdNeverRedirectsAReference() async throws {
    let store = ResponseStore()
    func entry(_ id: String, input: [[String: Any]], output: [[String: Any]]) throws -> ResponseStore.Entry {
      .init(id: id, response: try JSONSerialization.data(withJSONObject: ["id": id, "output": output]),
        inputItems: try JSONSerialization.data(withJSONObject: input), conversation: Data("[]".utf8))
    }
    let first = try entry("resp_1", input: [["type": "message", "id": "msg_in", "role": "user", "content": "a"]],
      output: [["type": "message", "id": "msg_out", "content": [["type": "output_text", "text": "first"]]]])
    #expect(await store.store(first))
    let firstBytes = await store.storedBytes
    #expect(firstBytes > first.bytes, "item copies count toward the bound")
    // A later response whose input claims the first response's output id does not take it over.
    let second = try entry("resp_2", input: [["type": "message", "id": "msg_out", "role": "user", "content": "forged"]], output: [])
    #expect(await store.store(second))
    let item = try #require(await store.item("msg_out"))
    #expect(String(decoding: item, as: UTF8.self).contains("first"))
    #expect(await store.delete("resp_2"))
    #expect(await store.item("msg_out") != nil, "deleting the second keeps the first's mapping")
    #expect(await store.storedBytes == firstBytes)
    #expect(await store.delete("resp_1"))
    #expect(await store.item("msg_out") == nil)
    #expect(await store.storedBytes == 0)
  }

  @Test func compactionSummarizesAndItsItemsAreValidInput() async throws {
    let fake = ScriptedResponder()
    fake.answers = ["Paris.", "The user asked for the capital of France; the answer was Paris.", "Yes."]
    try await serve(fake) { port in
      let first = try await call(port, "POST", "/v1/responses", ["input": "Capital of France?"])
      let id = try #require(first.json["id"] as? String)
      let compacted = try await call(port, "POST", "/v1/responses/compact", ["previous_response_id": id,
        "input": [["role": "user", "content": "Thanks."]], "instructions": "Be brief."])
      #expect(compacted.status == 200, "\(compacted.text)")
      #expect(compacted.json["object"] as? String == "response.compaction")
      let output = try #require(compacted.json["output"] as? [[String: Any]])
      #expect(output.map { $0["role"] as? String } == ["user", "user", "assistant"])
      #expect(((output.last?["content"] as? [[String: Any]])?.first?["text"] as? String)?
        .hasPrefix("Summary of the conversation so far:\nThe user asked") == true)
      let sent = try #require(fake.lastRequest)
      #expect(sent.messages.first?.role == .system)
      #expect(sent.messages.first?.content.contains("Be brief.") == true)
      #expect(sent.messages.last?.content.contains("User: Capital of France?") == true)
      #expect(sent.messages.last?.content.contains("Assistant: Paris.") == true)
      let continued = try await call(port, "POST", "/v1/responses", ["input": output + [["role": "user", "content": "Right?"]]])
      #expect(continued.status == 200, "the compacted items are valid input: \(continued.text)")
      #expect(try await call(port, "POST", "/v1/responses/compact", [:]).status == 400)
      #expect(try await call(port, "POST", "/v1/responses/compact", ["input": "x", "stream": true]).status == 400)
      #expect(try await call(port, "GET", "/v1/responses/compact").status == 405)
    }
  }

  // MARK: Raw completions

  @Test func completionsSendTheRawPromptAndAnswerInTheTextCompletionShape() async throws {
    let fake = ScriptedResponder()
    fake.answers = ["return a + b", "x = 1\n"]
    try await serve(fake) { port in
      let prompt = "<|fim_prefix|>def add(a, b):\n    <|fim_suffix|>\n<|fim_middle|>"
      let reply = try await call(port, "POST", "/v1/completions", ["model": "fixture-model", "prompt": prompt, "max_tokens": 64,
        "temperature": 0.2, "stop": ["<|endoftext|>", "\n\n\n"], "stream": false])
      #expect(reply.status == 200, "\(reply.text)")
      #expect(reply.json["object"] as? String == "text_completion")
      #expect((reply.json["id"] as? String)?.hasPrefix("cmpl-") == true)
      let choice = try #require((reply.json["choices"] as? [[String: Any]])?.first)
      #expect(choice["text"] as? String == "return a + b")
      #expect(choice["finish_reason"] as? String == "stop")
      #expect((reply.json["usage"] as? [String: Any])?["total_tokens"] as? Int == 13)
      let sent = try #require(fake.lastRequest)
      #expect(sent.rawPrompt == prompt, "the prompt reaches the model as sent, marked raw")
      #expect(sent.stop == ["<|endoftext|>", "\n\n\n"])
      #expect(sent.maxTokens == 64)
      #expect(sent.temperature == 0.2)
      #expect(sent.tools.isEmpty)

      let streamed = try await call(port, "POST", "/v1/completions", ["prompt": ["x ="], "stream": true,
        "stream_options": ["include_usage": true]])
      #expect(streamed.status == 200)
      let frames = streamed.text.split(separator: "\n").filter { $0.hasPrefix("data: ") }.map { String($0.dropFirst(6)) }
      #expect(frames.last == "[DONE]")
      let objects = frames.dropLast().compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
      let texts = objects.compactMap { (($0["choices"] as? [[String: Any]])?.first?["text"] as? String) }
      #expect(texts.joined() == "x = 1\n")
      #expect(objects.contains { (($0["choices"] as? [[String: Any]])?.first?["finish_reason"] as? String) == "stop" })
      #expect(objects.last.flatMap { $0["usage"] as? [String: Any] }?["completion_tokens"] as? Int == 3)

      // Refused rather than ignored.
      for body: [String: Any] in [["prompt": "x", "logprobs": 21], ["prompt": "x", "logprobs": true], ["prompt": "x", "logprobs": 1.5],
        ["prompt": "x", "logit_bias": ["1": 500]], ["prompt": "x", "n": 2],
        ["prompt": "x", "echo": true], ["prompt": "x", "suffix": "}"], ["prompt": ["a", "b"]], ["prompt": [1, 2]], ["prompt": ""],
        ["prompt": "x", "tools": []], ["max_tokens": 5]] {
        #expect(try await call(port, "POST", "/v1/completions", body).status == 400, "\(body)")
      }
      #expect(try await call(port, "POST", "/v1/completions", ["model": "nope", "prompt": "x"]).status == 404)
      #expect(try await call(port, "GET", "/v1/completions").status == 405)
      #expect(try await call(port, "POST", "/v1/completions", ["prompt": "x", "suffix": ""]).status == 200)
    }
  }

  /// Row 553: legacy `logprobs` on raw completions, in OpenAI's parallel-list shape,
  /// streamed entries concatenating to the non-streamed lists.
  @Test func completionsReportLegacyLogprobsStreamingAndNot() async throws {
    let fake = ScriptedResponder()
    fake.answers = ["abcdef", "abcdef"]
    try await serve(fake) { port in
      let plain = try await call(port, "POST", "/v1/completions", ["prompt": "x =", "logprobs": 1])
      #expect(plain.status == 200, "\(plain.text)")
      #expect(fake.lastRequest?.logprobs == 1)
      let choice = try #require((plain.json["choices"] as? [[String: Any]])?.first)
      let logprobs = try #require(choice["logprobs"] as? [String: Any])
      #expect(logprobs["tokens"] as? [String] == ["abc", "def"])
      #expect(logprobs["token_logprobs"] as? [Double] == [-0.5, -1.5])
      #expect(logprobs["text_offset"] as? [Int] == [0, 3])
      #expect(((logprobs["top_logprobs"] as? [[String: Double]])?.first)?["abc"] == -0.5)

      let streamed = try await call(port, "POST", "/v1/completions", ["prompt": "x =", "logprobs": 1, "stream": true])
      #expect(streamed.status == 200, "\(streamed.text)")
      let frames = streamed.text.split(separator: "\n").filter { $0.hasPrefix("data: {") }.map { String($0.dropFirst(6)) }
      let objects = frames.compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
      let chunks = objects.compactMap { (($0["choices"] as? [[String: Any]])?.first?["logprobs"] as? [String: Any]) }
      #expect(chunks.flatMap { $0["tokens"] as? [String] ?? [] } == ["abc", "def"])
      #expect(chunks.flatMap { $0["text_offset"] as? [Int] ?? [] } == [0, 3])
      #expect(chunks.flatMap { $0["token_logprobs"] as? [Double] ?? [] } == [-0.5, -1.5])
    }
  }

  @Test func presetsKeepARawCompletionRaw() {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "p")], tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: nil, temperature: nil)
    request.rawPrompt = "p"
    var preset = EngineModelPreset(model: "m")
    preset.temperature = 0.1
    let table = EnginePresetTable([preset], modelIDs: ["m"])
    let applied = table.applying(model: "m", alias: nil, to: request)
    #expect(applied.rawPrompt == "p")
    #expect(applied.temperature == 0.1)
    #expect(request.needsDirectGeneration, "the Foundation Models bridge cannot serve a raw completion")
  }

  /// A preset fills only the sampling defaults a request leaves out; every other field of the request
  /// survives (a preset once dropped the cache partition, thinking, reasoning control and the format
  /// instruction).
  @Test func presetsKeepEveryRequestField() throws {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "p")],
      tools: [.init(name: "t", description: "d", parameters: Data(#"{"type":"object"}"#.utf8))], toolChoice: .required,
      parallelTools: false, maxTokens: nil, temperature: nil, stop: ["END"])
    request.cachePartition = PromptCachePartition(key: "project-a", salt: nil)
    request.thinking = true
    request.reasoningControl = false
    request.formatInstruction = "Answer in JSON."
    request.rawPrompt = "raw"
    request.responseFormat = .jsonObject
    request.logprobs = 3
    request.allowsModelLoad = false
    request.sampling.topK = 7
    var preset = EngineModelPreset(model: "m", alias: "fast")
    preset.temperature = 0.1; preset.maxTokens = 64; preset.topK = 40; preset.topP = 0.5; preset.seed = 9
    let applied = EnginePresetTable([preset], modelIDs: ["m"]).applying(model: "m", alias: "fast", to: request)
    var expected = request
    expected.temperature = 0.1; expected.maxTokens = 64; expected.sampling.topP = 0.5; expected.sampling.seed = 9
    #expect(applied == expected, "only the preset-controlled fields the request left out change")
    #expect(applied.cachePartition == request.cachePartition)
    #expect(applied.thinking == true)
    #expect(applied.reasoningControl == false)
    #expect(applied.formatInstruction == "Answer in JSON.")
    #expect(applied.rawPrompt == "raw")
    #expect(applied.sampling.topK == 7, "the request's own value wins")
  }

  @Test func theEarlyCountCutsAfterWhitespaceWithinTheLimit() {
    #expect(NativeMLXTurnAdmission.leadingText("one two three", maximumBytes: 9) == "one two ")
    #expect(NativeMLXTurnAdmission.leadingText("one two", maximumBytes: 20) == nil, "a text within the limit is counted whole")
    #expect(NativeMLXTurnAdmission.leadingText("abcdefghij", maximumBytes: 4) == nil, "no whitespace: no early count")
    #expect(NativeMLXTurnAdmission.leadingText("é é é é", maximumBytes: 5) == "é ", "the cut never splits a character")
  }

  @Test func timingsFollowLlamaCppsShape() throws {
    var timings = EngineRequestMeter.Timings()
    #expect(timings.llamaTimings(promptTokens: 10, cachedTokens: 4, outputTokens: 3) == nil, "no output, no timings")
    timings.admittedMilliseconds = 100; timings.firstTokenMilliseconds = 160; timings.lastTokenMilliseconds = 200
    let value = try #require(timings.llamaTimings(promptTokens: 10, cachedTokens: 4, outputTokens: 3))
    #expect(value["cache_n"] as? Int == 4)
    #expect(value["prompt_n"] as? Int == 6)
    #expect(value["prompt_ms"] as? Double == 60)
    #expect(value["prompt_per_token_ms"] as? Double == 10)
    #expect(value["prompt_per_second"] as? Double == 100)
    #expect(value["predicted_n"] as? Int == 3)
    #expect(value["predicted_ms"] as? Double == 40)
    #expect(abs((value["predicted_per_token_ms"] as? Double ?? 0) - 40.0 / 3) < 1e-9, "ms / n, as llama.cpp")
    #expect(value["predicted_per_second"] as? Double == 75, "n × 1000 / ms, as llama.cpp")
    // With prefill's end known, prompt time ends there and generation starts there.
    timings.promptDoneMilliseconds = 150
    let split = try #require(timings.llamaTimings(promptTokens: 10, cachedTokens: 4, outputTokens: 3))
    #expect(split["prompt_ms"] as? Double == 50)
    #expect(split["predicted_ms"] as? Double == 50)
    #expect(split["predicted_per_second"] as? Double == 60)
    let single = try #require(timings.llamaTimings(promptTokens: 4, cachedTokens: 4, outputTokens: 1))
    #expect(single["prompt_per_token_ms"] == nil)
  }

  // MARK: Ollama ps and pull

  @Test func ollamaPsListsWhatIsInMemoryAndPullNeverDownloads() async throws {
    let fake = ScriptedResponder()
    let expiry = Date(timeIntervalSince1970: 1_900_000_000)
    fake.loaded = [.init(id: "fixture-model", format: "mlx", sizeBytes: 335_000_000, contextTokens: 4096, expiresAt: expiry),
      .init(id: "fixture-encoder", format: nil, sizeBytes: 0, contextTokens: nil, expiresAt: nil)]
    try await serve(fake) { port in
      let ps = try await call(port, "GET", "/api/ps")
      #expect(ps.status == 200, "\(ps.text)")
      let models = try #require(ps.json["models"] as? [[String: Any]])
      #expect(models.map { $0["name"] as? String } == ["fixture-model", "fixture-encoder"])
      #expect(models[0]["size"] as? Int == 335_000_000)
      #expect(models[0]["size_vram"] as? Int == 335_000_000)
      #expect(models[0]["context_length"] as? Int == 4096)
      #expect(models[0]["expires_at"] as? String == OllamaWire.timestamp(expiry))
      #expect(models[1]["expires_at"] == nil)

      let pulled = try await call(port, "POST", "/api/pull", ["model": "fixture-model:latest", "stream": false])
      #expect(pulled.status == 200)
      #expect(pulled.json["status"] as? String == "success")
      let streamed = try await call(port, "POST", "/api/pull", ["name": "other-model"])
      #expect(streamed.status == 200)
      let lines = streamed.text.split(separator: "\n").compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
      #expect(lines.map { $0["status"] as? String } == ["pulling manifest", "success"])
      let missing = try await call(port, "POST", "/api/pull", ["model": "llama3.2:1b"])
      #expect(missing.status == 404)
      #expect((missing.json["error"] as? String)?.contains("does not download through the Ollama API") == true)
      #expect(try await call(port, "POST", "/api/pull", ["model": "x", "username": "u"]).status == 400)
      #expect(try await call(port, "POST", "/api/pull", [:]).status == 400)
      #expect(try await call(port, "DELETE", "/api/delete", ["model": "fixture-model"]).status == 404)
    }
    // A responder that cannot report sizes lists its loaded models with size 0.
    let plain = LocalModelServer(responder: PlainResponder(), port: 0, accessToken: Self.token)
    try plain.start()
    defer { try? plain.stop() }
    let port = UInt16(try #require(plain.endpoint?.port))
    let ps = try await call(port, "GET", "/api/ps")
    let models = try #require(ps.json["models"] as? [[String: Any]])
    #expect(models.map { $0["name"] as? String } == ["only-loaded"])
    #expect(models.first?["size"] as? Int == 0)
  }
}

private struct PlainResponder: LocalModelResponding {
  func modelIdentifiers() async -> [String] { ["only-loaded"] }
  func modelListing() async -> [LocalModelListing] {
    [.init(id: "only-loaded", loaded: true, format: "gguf", contextTokens: 2048), .init(id: "on-disk", loaded: false)]
  }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
}
