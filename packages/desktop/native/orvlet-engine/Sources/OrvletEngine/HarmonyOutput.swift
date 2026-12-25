// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Splits a Harmony model's generated tokens into reasoning, answer and tool calls by channel
/// (specs/orvlet-engine-harmony-and-tokenizer-repairs.md, "Output channels"). Generation starts
/// inside an assistant header, because the prompt ends with `<|start|>assistant`.
struct HarmonyOutputParser {
  struct SpecialIDs: Sendable, Equatable {
    let start: Int, end: Int, message: Int, channel: Int, constrain: Int, returnToken: Int, call: Int

    init(start: Int, end: Int, message: Int, channel: Int, constrain: Int, returnToken: Int, call: Int) {
      self.start = start; self.end = end; self.message = message; self.channel = channel
      self.constrain = constrain; self.returnToken = returnToken; self.call = call
    }

    /// The ids from a tokenizer's vocabulary, or nil when one is missing.
    init?(_ id: (HarmonyPrompt.Special) -> Int?) {
      guard let start = id(.start), let end = id(.end), let message = id(.message), let channel = id(.channel),
        let constrain = id(.constrain), let returnToken = id(.returnToken), let call = id(.call) else { return nil }
      self.init(start: start, end: end, message: message, channel: channel, constrain: constrain,
        returnToken: returnToken, call: call)
    }

    static let publicHarmony = SpecialIDs { $0.publicID }!
  }

  enum Event: Equatable, Sendable {
    case reasoning(String)
    case answer(String)
    case toolCall(name: String, arguments: String)
    case rejected(reason: RejectedToolCall.Reason, toolName: String?, raw: String)
  }

  /// A parsed message header.
  struct Header: Equatable {
    var channel: String?
    var recipient: String?
    var constraint: String?

    init(channel: String? = nil, recipient: String? = nil, constraint: String? = nil) {
      self.channel = channel; self.recipient = recipient; self.constraint = constraint
    }

    /// Parses header text in which `<|channel|>` and `<|constrain|>` are written literally.
    init(_ text: String) {
      func word(after marker: String) -> String? {
        guard let range = text.range(of: marker) else { return nil }
        let rest = text[range.upperBound...].drop(while: \.isWhitespace)
        let value = rest.prefix { !$0.isWhitespace && $0 != "<" }
        return value.isEmpty ? nil : String(value)
      }
      channel = word(after: HarmonyPrompt.Special.channel.rawValue)
      recipient = word(after: "to=")
      constraint = word(after: HarmonyPrompt.Special.constrain.rawValue)
    }
  }

  private enum Phase { case header, payload, between, done }

  let ids: SpecialIDs
  let toolNames: Set<String>
  let decode: @Sendable ([Int]) -> String
  private var phase = Phase.header
  private var header: [Int] = []
  private var current = Header()
  private var payload: [Int] = []
  /// Streaming state of the current payload: an undecoded tail and how much of it was emitted.
  private var pending: [Int] = []
  private var pendingEmitted = 0

  init(ids: SpecialIDs, toolNames: Set<String>, decode: @escaping @Sendable ([Int]) -> String) {
    self.ids = ids
    self.toolNames = toolNames
    self.decode = decode
  }

  private var streams: Bool { current.recipient == nil }

  mutating func append(_ token: Int) -> [Event] {
    switch phase {
    case .done:
      return []
    case .between:
      if token == ids.start { phase = .header; header = [] }
      return []
    case .header:
      if token == ids.message {
        current = Header(headerText())
        payload = []; pending = []; pendingEmitted = 0
        phase = .payload
      } else if token == ids.returnToken || token == ids.call || token == ids.end {
        phase = token == ids.end ? .between : .done
      } else {
        header.append(token)
      }
      return []
    case .payload:
      if token == ids.end || token == ids.returnToken || token == ids.call {
        let events = close()
        phase = token == ids.end ? .between : .done
        return events
      }
      if token == ids.start {  // A message without its terminator: close it and read a new header.
        let events = close()
        phase = .header; header = []
        return events
      }
      // Header markers have no place in a payload; they are dropped, never written as text.
      if token == ids.channel || token == ids.message || token == ids.constrain { return [] }
      payload.append(token)
      guard streams else { return [] }
      pending.append(token)
      let text = decode(pending)
      guard !text.hasSuffix("\u{FFFD}") else { return [] }
      let scalars = Array(text.unicodeScalars)
      let delta = pendingEmitted < scalars.count
        ? String(String.UnicodeScalarView(scalars[pendingEmitted...])) : ""
      pendingEmitted = scalars.count
      if text.hasSuffix("\n") || pending.count >= 32 { pending = []; pendingEmitted = 0 }
      return delta.isEmpty ? [] : [event(delta)]
    }
  }

  /// Ends the stream: an open message is closed (generation stopped at `<|return|>` or `<|call|>`,
  /// which the token loop does not hand over).
  mutating func finish() -> [Event] {
    defer { phase = .done }
    return phase == .payload ? close() : []
  }

  private func headerText() -> String {
    var text = "", run: [Int] = []
    func flush() { if !run.isEmpty { text += decode(run); run = [] } }
    for token in header {
      if token == ids.channel { flush(); text += HarmonyPrompt.Special.channel.rawValue }
      else if token == ids.constrain { flush(); text += " " + HarmonyPrompt.Special.constrain.rawValue }
      else if token == ids.start { flush() }
      else { run.append(token) }
    }
    flush()
    return text
  }

  private func event(_ text: String) -> Event {
    current.channel == "analysis" ? .reasoning(text) : .answer(text)
  }

  private mutating func close() -> [Event] {
    defer { payload = []; pending = []; pendingEmitted = 0 }
    if streams {
      guard !pending.isEmpty else { return [] }
      let text = decode(pending)
      let scalars = Array(text.unicodeScalars)
      guard pendingEmitted < scalars.count else { return [] }
      return [event(String(String.UnicodeScalarView(scalars[pendingEmitted...])))]
    }
    let raw = decode(payload)
    let recipient = current.recipient ?? ""
    guard recipient.hasPrefix("functions.") else {
      return [.rejected(reason: .undeclaredTool, toolName: recipient, raw: raw)]
    }
    let name = String(recipient.dropFirst("functions.".count))
    guard !name.isEmpty else { return [.rejected(reason: .missingToolName, toolName: nil, raw: raw)] }
    guard toolNames.contains(name) else { return [.rejected(reason: .undeclaredTool, toolName: name, raw: raw)] }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let data = trimmed.data(using: .utf8),
      (try? JSONSerialization.jsonObject(with: data)) is [String: Any] else {
      return [.rejected(reason: .invalidArguments, toolName: name, raw: raw)]
    }
    return [.toolCall(name: name, arguments: trimmed)]
  }
}

extension NativeAPIGeneration {
  /// The token loop for a Harmony model: answer text as chunks, tool calls and rejected calls as
  /// their events. Reasoning accumulates in `reasoning`; an empty chunk tells the reader it grew.
  static func harmonyTextTask(promptTokenCount: Int, context: ModelContext, iterator: TokenIterator,
    tools: [[String: any Sendable]], reasoning: LockedBox<String>) throws
    -> (AsyncStream<Generation>, Task<Void, Never>) {
    let tokenizer = context.tokenizer
    guard let ids = HarmonyOutputParser.SpecialIDs({ tokenizer.convertTokenToId($0.rawValue) }) else {
      throw CoreFailure(code: "unavailable_capability", message: "The model's tokenizer lacks the Harmony special tokens.")
    }
    let names = Set(tools.compactMap { HarmonyPrompt.FunctionTool($0)?.name })
    let (tokens, producer) = generateTokenTask(promptTokenCount: promptTokenCount,
      modelConfiguration: context.configuration, tokenizer: tokenizer, iterator: iterator)
    let (events, continuation) = AsyncStream<Generation>.makeStream()
    let pump = Task {
      var parser = HarmonyOutputParser(ids: ids, toolNames: names) {
        tokenizer.decode(tokenIds: $0, skipSpecialTokens: false)
      }
      func deliver(_ parsed: [HarmonyOutputParser.Event]) {
        for event in parsed {
          switch event {
          case .answer(let text): continuation.yield(.chunk(text))
          case .reasoning(let text):
            reasoning.value += text
            continuation.yield(.chunk(""))
          case .toolCall(let name, let arguments):
            let decoded = (try? JSONDecoder().decode([String: MLXLMCommon.JSONValue].self, from: Data(arguments.utf8))) ?? [:]
            continuation.yield(.toolCall(ToolCall(function: .init(name: name, arguments: decoded))))
          case .rejected(let reason, let name, let raw):
            continuation.yield(.rejectedToolCall(RejectedToolCall(reason: reason, format: .gptOSS, toolName: name, rawText: raw)))
          }
        }
      }
      for await event in tokens {
        switch event {
        case .token(let id): deliver(parser.append(id))
        case .info(let info):
          deliver(parser.finish())
          continuation.yield(.info(info))
        }
      }
      deliver(parser.finish())
      continuation.finish()
    }
    continuation.onTermination = { _ in pump.cancel() }
    let joined = Task {
      await withTaskCancellationHandler { await producer.value; await pump.value } onCancel: { producer.cancel() }
    }
    return (events, joined)
  }
}
