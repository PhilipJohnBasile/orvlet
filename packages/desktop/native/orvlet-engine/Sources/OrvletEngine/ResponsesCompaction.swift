// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// `POST /v1/responses/compact` (specs/orvlet-engine-runtime-parity.md, "Compaction"): the loaded
/// model writes a summary of a long conversation, and the answer is a shorter list of input items
/// (the user's messages verbatim, then that summary) a client sends instead of the whole history.
extension ResponsesAPI {
  static let compactRoute = "/v1/responses/compact"
  static let compactFields: Set<String> = ["model", "input", "instructions", "previous_response_id", "max_output_tokens", "temperature"]
  /// The summary's default length limit.
  static let compactionSummaryTokens = 1024

  static let compactionInstruction = """
    You compact a conversation between a user and an assistant so that it can be continued later without the \
    full history. Write a concise summary of everything the assistant needs to continue: the user's goals and \
    constraints, decisions made, facts learned, tool calls made and their results, work completed, and what \
    remains to be done. Keep names, numbers, file paths and identifiers exact. Write only the summary.
    """

  /// The conversation as plain text for the summarizing request.
  static func transcript(_ messages: [[String: Any]]) -> String {
    messages.map { message in
      let role = message["role"] as? String ?? "user"
      var text = message["content"] as? String ?? ""
      if let calls = message["tool_calls"] as? [[String: Any]] {
        for call in calls {
          let function = call["function"] as? [String: Any]
          text += "\n[tool call \(function?["name"] as? String ?? "?") \(call["id"] as? String ?? ""): \(function?["arguments"] as? String ?? "")]"
        }
      }
      if role == "tool" { return "Tool result (\(message["tool_call_id"] as? String ?? "")): \(text)" }
      return "\(role.capitalized): \(text)"
    }.joined(separator: "\n\n")
  }

  func serveCompaction(_ client: Int32, method: String, body: Data) async -> EngineRouteOutcome {
    guard method == "POST" else { return EngineWire.error(client, status: 405, "\(method) is not allowed on \(Self.compactRoute).", anthropic: false) }
    let listing = await responder.modelListing()
    let request: LocalAPIRequest, model: String, userItems: [[String: Any]]
    do {
      guard body.count <= LocalAPIRequest.maximumBodyBytes,
        let parsed = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { throw Self.invalid("A JSON object body is required.") }
      let object = try await resolvingItemReferences(parsed)
      for key in object.keys.sorted() where !Self.compactFields.contains(key) && !(object[key] is NSNull) {
        throw Self.invalid("The field '\(key)' is not supported on /v1/responses/compact; it is refused rather than ignored.")
      }
      var previous: [[String: Any]] = []
      if let value = object["previous_response_id"], !(value is NSNull) {
        guard let id = value as? String, Self.validID(id) else { throw Self.invalid("previous_response_id must be a response id (resp_…).") }
        guard let entry = await store?.entry(id),
          let history = try? JSONSerialization.jsonObject(with: entry.conversation) as? [[String: Any]] else {
          return Self.notFound(client, id)
        }
        previous = history
      }
      var input: [[String: Any]] = []
      if let value = object["input"], !(value is NSNull) { input = try Self.inputMessages(value) }
      let conversation = previous + input
      guard !conversation.isEmpty else { throw Self.invalid("There is nothing to compact: send input or previous_response_id.") }
      userItems = conversation.filter { $0["role"] as? String == "user" }.map { message in
        ["type": "message", "role": "user", "id": "msg_" + Self.randomID(),
         "content": [["type": "input_text", "text": message["content"] as? String ?? ""]]]
      }
      var system = Self.compactionInstruction
      if let instructions = object["instructions"] as? String, !instructions.isEmpty {
        system += "\n\nThe assistant works under these instructions (do not repeat them in the summary):\n" + instructions
      }
      var chat: [String: Any] = ["messages": [["role": "system", "content": system],
        ["role": "user", "content": "Conversation to compact:\n\n" + Self.transcript(conversation)]],
        "max_tokens": object["max_output_tokens"] ?? Self.compactionSummaryTokens, "stream": false]
      if let name = object["model"] as? String { chat["model"] = name }
      if let temperature = object["temperature"], !(temperature is NSNull) { chat["temperature"] = temperature } else { chat["temperature"] = 0.2 }
      var compaction = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: chat), anthropic: false)
      if !allowsModelLoad { compaction.inference.allowsModelLoad = false }
      request = compaction
      switch request.resolveModel(in: listing) {
      case .resolved(let name): model = name
      case .noneLoaded, .unnamed: throw Self.invalid("No model is loaded in the Orvlet Engine, so name one: GET /v1/models lists the models on this Mac.")
      case .unknown(let requested):
        throw CoreFailure(code: "model_not_found", message: "This endpoint does not serve '\(requested)'. It serves: \(LocalModelServer.names(listing)).")
      }
    } catch { return EngineWire.failure(client, error, anthropic: false) }
    do {
      let completion = try await responder.complete(model: model, request: request.inference)
      try request.inference.validateCompletion(completion)
      let summary = completion.text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !summary.isEmpty else { throw CoreFailure(code: "provider_failure", message: "The model wrote an empty summary; nothing was compacted.") }
      let summaryItem: [String: Any] = ["type": "message", "role": "assistant", "id": "msg_" + Self.randomID(), "status": "completed",
        "content": [["type": "output_text", "text": "Summary of the conversation so far:\n" + summary, "annotations": [Any]()]]]
      var outcome = EngineWire.json(client, status: 200, ["id": "resp_" + Self.randomID(), "object": "response.compaction",
        "created_at": Int(Date().timeIntervalSince1970), "model": model, "output": userItems + [summaryItem],
        "usage": ["input_tokens": completion.promptTokens, "output_tokens": completion.outputTokens,
          "total_tokens": completion.promptTokens + completion.outputTokens],
        "status": completion.finishReason == "length" ? "incomplete" : "completed"])
      outcome.model = model; outcome.completion = completion
      return outcome
    } catch {
      var outcome = EngineWire.failure(client, error, anthropic: false)
      outcome.model = model
      return outcome
    }
  }
}
