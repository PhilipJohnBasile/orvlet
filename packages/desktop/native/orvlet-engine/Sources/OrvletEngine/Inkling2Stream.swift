// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Thinking Machines Inkling-2 chat-protocol detection, control-marker filtering, and streaming
/// tool-call parsing (`specs/orvlet-engine-inkling-family.md`).
///
/// Inkling-2 emits framed turns using dedicated special tokens:
/// - Thinking: `<|message_model|><|content_thinking|>…<|end_message|>`
/// - Text: `<|message_model|><|content_text|>…<|end_message|>`
/// - Tool call: `<|message_model|><name><|content_invoke_tool_json|>{"name":…,"args":{…}}<|end_message|>`
/// - Turn terminator: `<|content_model_end_sampling|>` / `<|endoftext|>`
enum Inkling2Chat {
  static let messageModel = "<|message_model|>"
  static let contentThinking = "<|content_thinking|>"
  static let contentText = "<|content_text|>"
  static let contentInvokeToolJSON = "<|content_invoke_tool_json|>"
  static let contentInvokeToolText = "<|content_invoke_tool_text|>"
  static let endMessage = "<|end_message|>"
  static let endSampling = "<|content_model_end_sampling|>"
  static let endOfText = "<|endoftext|>"

  static let allControlMarkers: [String] = [
    messageModel,
    contentThinking,
    contentText,
    contentInvokeToolJSON,
    contentInvokeToolText,
    endMessage,
    endSampling,
    endOfText,
    "<|start_message|>",
  ]

  static func applies(configuration: ModelConfiguration) -> Bool {
    configuration.reasoningConfig?.startDelimiter == contentThinking
  }

  static func usesInklingStreamParser(
    configuration: ModelConfiguration,
    tokenizer: any Tokenizer
  ) -> Bool {
    guard tokenizer.convertTokenToId(messageModel) != nil,
      tokenizer.convertTokenToId(contentText) != nil,
      tokenizer.convertTokenToId(contentInvokeToolJSON) != nil,
      tokenizer.convertTokenToId(endMessage) != nil
    else { return false }
    return applies(configuration: configuration) || tokenizer.convertTokenToId(endSampling) != nil
  }

  /// Strips Inkling-2 structural framing tokens from a decoded text string, optionally discarding
  /// any `<|content_thinking|>…<|end_message|>` spans when thinking output is disabled.
  static func stripControlMarkers(_ raw: String, stripThinkingSpans: Bool) -> String {
    var text = raw
    if stripThinkingSpans {
      var out = ""
      var cursor = text.startIndex
      while cursor < text.endIndex {
        guard let start = text.range(of: contentThinking, range: cursor ..< text.endIndex) else {
          out += text[cursor...]
          break
        }
        out += text[cursor ..< start.lowerBound]
        let afterStart = start.upperBound
        let endCandidates = [endMessage, contentText, contentInvokeToolJSON, contentInvokeToolText, endSampling, endOfText]
        var earliestEnd: Range<String.Index>?
        for marker in endCandidates {
          if let range = text.range(of: marker, range: afterStart ..< text.endIndex) {
            if earliestEnd == nil || range.lowerBound < earliestEnd!.lowerBound {
              earliestEnd = range
            }
          }
        }
        if let end = earliestEnd {
          cursor = text[end] == endMessage ? end.upperBound : end.lowerBound
        } else {
          break
        }
      }
      text = out
    }
    for marker in allControlMarkers {
      text = text.replacingOccurrences(of: marker, with: "")
    }
    return text
  }
}

/// Streaming marker stripper for plain (`rawText`) Inkling-2 turns without function tools.
/// Holds back partial control-marker prefixes across chunk boundaries so no `<|...|>` token leaks.
struct Inkling2TextMarkerFilter: Sendable {
  private let trackThinking: Bool
  private var inThinking = false
  private var pending = ""

  private static let strippedMarkers: [String] = [
    Inkling2Chat.messageModel,
    Inkling2Chat.contentText,
    Inkling2Chat.endMessage,
    Inkling2Chat.endSampling,
    Inkling2Chat.endOfText,
  ]

  init(trackThinking: Bool) {
    self.trackThinking = trackThinking
  }

  static func forContext(configuration: ModelConfiguration, tokenizer: any Tokenizer, thinking: Bool) -> Self? {
    guard Inkling2Chat.usesInklingStreamParser(configuration: configuration, tokenizer: tokenizer) else {
      return nil
    }
    return Self(trackThinking: thinking)
  }

  mutating func append(_ chunk: String) -> String {
    guard !chunk.isEmpty else { return "" }
    pending += chunk
    return drain(final: false)
  }

  mutating func finish() -> String {
    drain(final: true)
  }

  private mutating func drain(final: Bool) -> String {
    var out = ""
    while !pending.isEmpty {
      if inThinking {
        if let end = earliestMarker(in: pending, markers: [
          Inkling2Chat.endMessage, Inkling2Chat.contentText, Inkling2Chat.endSampling, Inkling2Chat.endOfText,
        ]) {
          let matched = String(pending[end])
          if trackThinking {
            out += pending[..<end.lowerBound]
            out += matched == Inkling2Chat.endMessage ? Inkling2Chat.endMessage : Inkling2Chat.endMessage
          }
          pending = matched == Inkling2Chat.endMessage ? String(pending[end.upperBound...]) : String(pending[end.lowerBound...])
          inThinking = false
          continue
        }
        let keep = final ? 0 : partialPrefixKeep(in: pending, markers: [
          Inkling2Chat.endMessage, Inkling2Chat.contentText, Inkling2Chat.endSampling, Inkling2Chat.endOfText,
        ])
        let cut = pending.index(pending.endIndex, offsetBy: -keep)
        if trackThinking { out += pending[..<cut] }
        pending = String(pending[cut...])
        break
      }

      let markers = [Inkling2Chat.contentThinking] + Self.strippedMarkers
      if let match = earliestMarker(in: pending, markers: markers) {
        out += pending[..<match.lowerBound]
        let token = String(pending[match])
        pending = String(pending[match.upperBound...])
        if token == Inkling2Chat.contentThinking {
          inThinking = true
          if trackThinking { out += Inkling2Chat.contentThinking }
        }
        continue
      }
      let keep = final ? 0 : partialPrefixKeep(in: pending, markers: markers)
      let cut = pending.index(pending.endIndex, offsetBy: -keep)
      out += pending[..<cut]
      pending = String(pending[cut...])
      break
    }
    return out
  }

  private func earliestMarker(in text: String, markers: [String]) -> Range<String.Index>? {
    var earliest: Range<String.Index>?
    for marker in markers {
      if let range = text.range(of: marker) {
        if earliest == nil || range.lowerBound < earliest!.lowerBound {
          earliest = range
        }
      }
    }
    return earliest
  }

  private func partialPrefixKeep(in text: String, markers: [String]) -> Int {
    var keep = 0
    for marker in markers {
      keep = max(keep, ReasoningTextSplitter.partialSuffix(of: text, marker: marker))
    }
    return keep
  }
}

/// Incremental streaming parser for Inkling-2 framed turns (thinking, prose, and
/// `<|message_model|><name><|content_invoke_tool_json|>{"name":…,"args":{…}}<|end_message|>` tool calls).
struct Inkling2StreamParser: Sendable {
  enum Event: Equatable, Sendable {
    case text(String)
    case toolCall(id: String, name: String, arguments: String)
    case rejected(reason: RejectedToolCall.Reason, toolName: String?, raw: String, detail: String)
  }

  private enum Mode: Equatable {
    case idle
    case header
    case thinking
    case text
    case toolJSON(headerName: String)
    case toolText(headerName: String)
    case failed
  }

  let allowedToolNames: Set<String>?
  let trackThinkingTags: Bool
  let maxBufferBytes: Int
  private var mode: Mode = .idle
  private var buffer = ""
  private var callSequence = 0

  private static let headerTerminators: [String] = [
    Inkling2Chat.contentThinking,
    Inkling2Chat.contentText,
    Inkling2Chat.contentInvokeToolJSON,
    Inkling2Chat.contentInvokeToolText,
    Inkling2Chat.endMessage,
    Inkling2Chat.endSampling,
    Inkling2Chat.endOfText,
  ]

  private static let frameMarkers: [String] = [
    Inkling2Chat.messageModel,
    Inkling2Chat.contentThinking,
    Inkling2Chat.contentText,
    Inkling2Chat.contentInvokeToolJSON,
    Inkling2Chat.contentInvokeToolText,
    Inkling2Chat.endMessage,
    Inkling2Chat.endSampling,
    Inkling2Chat.endOfText,
  ]

  init(
    allowedToolNames: Set<String>? = nil,
    trackThinkingTags: Bool = false,
    maxBufferBytes: Int = LocalAPIRequest.maximumArgumentBytes
  ) {
    self.allowedToolNames = allowedToolNames
    self.trackThinkingTags = trackThinkingTags
    self.maxBufferBytes = max(1024, maxBufferBytes)
  }

  static func allowedNames(from tools: [[String: any Sendable]]?) -> Set<String>? {
    guard let tools, !tools.isEmpty else { return nil }
    var names: Set<String> = []
    for tool in tools {
      let fn = (tool["function"] as? [String: any Sendable]) ?? tool
      if let name = fn["name"] as? String, !name.isEmpty {
        names.insert(name)
      }
    }
    return names.isEmpty ? nil : names
  }

  mutating func append(_ chunk: String) -> [Event] {
    guard !chunk.isEmpty, mode != .failed else { return [] }
    buffer += chunk
    var events: [Event] = []
    drain(into: &events, final: false)
    return events
  }

  mutating func finish() -> [Event] {
    guard mode != .failed else { return [] }
    var events: [Event] = []
    drain(into: &events, final: true)
    return events
  }

  private mutating func drain(into events: inout [Event], final: Bool) {
    loop: while !buffer.isEmpty {
      switch mode {
      case .failed:
        buffer = ""
        break loop

      case .idle:
        if let match = earliestMarker(in: buffer, markers: Self.frameMarkers) {
          let before = String(buffer[..<match.lowerBound])
          if !before.isEmpty { events.append(.text(before)) }
          let token = String(buffer[match])
          buffer = String(buffer[match.upperBound...])
          switch token {
          case Inkling2Chat.messageModel:
            mode = .header
          case Inkling2Chat.contentThinking:
            mode = .thinking
            if trackThinkingTags { events.append(.text(Inkling2Chat.contentThinking)) }
          case Inkling2Chat.contentText:
            mode = .text
          case Inkling2Chat.contentInvokeToolJSON:
            mode = .toolJSON(headerName: "")
          case Inkling2Chat.contentInvokeToolText:
            mode = .toolText(headerName: "")
          case Inkling2Chat.endMessage, Inkling2Chat.endSampling, Inkling2Chat.endOfText:
            break
          default:
            break
          }
          continue loop
        }
        let keep = final ? 0 : partialPrefixKeep(in: buffer, markers: Self.frameMarkers)
        let cut = buffer.index(buffer.endIndex, offsetBy: -keep)
        let prose = String(buffer[..<cut])
        if !prose.isEmpty { events.append(.text(prose)) }
        buffer = String(buffer[cut...])
        break loop

      case .header:
        // Header holds either empty string (text/thinking) or tool name before `<|content_invoke_tool_json|>`.
        if let match = earliestMarker(in: buffer, markers: Self.headerTerminators) {
          let headerText = String(buffer[..<match.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
          let token = String(buffer[match])
          buffer = String(buffer[match.upperBound...])
          switch token {
          case Inkling2Chat.contentThinking:
            mode = .thinking
            if trackThinkingTags { events.append(.text(Inkling2Chat.contentThinking)) }
          case Inkling2Chat.contentText:
            mode = .text
          case Inkling2Chat.contentInvokeToolJSON:
            mode = .toolJSON(headerName: headerText)
          case Inkling2Chat.contentInvokeToolText:
            mode = .toolText(headerName: headerText)
          case Inkling2Chat.endMessage, Inkling2Chat.endSampling, Inkling2Chat.endOfText:
            mode = .idle
          default:
            mode = .idle
          }
          continue loop
        }
        if final {
          // Unframed text after `<|message_model|>` without a content token.
          let trimmed = buffer
          if !trimmed.isEmpty { events.append(.text(trimmed)) }
          buffer = ""
          mode = .idle
        } else if buffer.utf8.count > 256 {
          // Tool names are short; if no content marker arrived, flush as prose rather than stalling indefinitely.
          let keep = partialPrefixKeep(in: buffer, markers: Self.headerTerminators)
          let cut = buffer.index(buffer.endIndex, offsetBy: -keep)
          let prose = String(buffer[..<cut])
          if !prose.isEmpty { events.append(.text(prose)) }
          buffer = String(buffer[cut...])
          mode = .text
        }
        break loop

      case .thinking:
        let stopMarkers = [
          Inkling2Chat.endMessage, Inkling2Chat.messageModel, Inkling2Chat.contentText,
          Inkling2Chat.contentInvokeToolJSON, Inkling2Chat.endSampling, Inkling2Chat.endOfText,
        ]
        if let match = earliestMarker(in: buffer, markers: stopMarkers) {
          let content = String(buffer[..<match.lowerBound])
          let token = String(buffer[match])
          if trackThinkingTags {
            if !content.isEmpty { events.append(.text(content)) }
            events.append(.text(Inkling2Chat.endMessage))
          }
          if token == Inkling2Chat.endMessage {
            buffer = String(buffer[match.upperBound...])
            mode = .idle
          } else {
            buffer = String(buffer[match.lowerBound...])
            mode = .idle
          }
          continue loop
        }
        let keep = final ? 0 : partialPrefixKeep(in: buffer, markers: stopMarkers)
        let cut = buffer.index(buffer.endIndex, offsetBy: -keep)
        let chunk = String(buffer[..<cut])
        if trackThinkingTags, !chunk.isEmpty { events.append(.text(chunk)) }
        buffer = String(buffer[cut...])
        if final { mode = .idle }
        break loop

      case .text:
        if let match = earliestMarker(in: buffer, markers: Self.frameMarkers) {
          let content = String(buffer[..<match.lowerBound])
          if !content.isEmpty { events.append(.text(content)) }
          let token = String(buffer[match])
          if token == Inkling2Chat.endMessage || token == Inkling2Chat.endSampling || token == Inkling2Chat.endOfText {
            buffer = String(buffer[match.upperBound...])
          } else {
            buffer = String(buffer[match.lowerBound...])
          }
          mode = .idle
          continue loop
        }
        let keep = final ? 0 : partialPrefixKeep(in: buffer, markers: Self.frameMarkers)
        let cut = buffer.index(buffer.endIndex, offsetBy: -keep)
        let content = String(buffer[..<cut])
        if !content.isEmpty { events.append(.text(content)) }
        buffer = String(buffer[cut...])
        if final { mode = .idle }
        break loop

      case .toolJSON(let headerName):
        if buffer.utf8.count > maxBufferBytes {
          events.append(.rejected(
            reason: .malformedSyntax, toolName: headerName.isEmpty ? nil : headerName, raw: "",
            detail: "Inkling-2 tool invocation exceeded \(maxBufferBytes) bytes."))
          buffer = ""
          mode = .failed
          break loop
        }
        let terminators = [Inkling2Chat.endMessage, Inkling2Chat.endSampling, Inkling2Chat.endOfText]
        if let match = earliestMarker(in: buffer, markers: terminators) {
          let payload = String(buffer[..<match.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
          buffer = String(buffer[match.upperBound...])
          mode = .idle
          events.append(parseToolJSONPayload(payload, headerName: headerName))
          continue loop
        }
        if final {
          let payload = buffer.trimmingCharacters(in: .whitespacesAndNewlines)
          buffer = ""
          mode = .idle
          if payload.isEmpty {
            events.append(.rejected(
              reason: .incompleteOutput, toolName: headerName.isEmpty ? nil : headerName, raw: "",
              detail: "Stream ended before the Inkling-2 tool invocation closed."))
          } else {
            events.append(parseToolJSONPayload(payload, headerName: headerName))
          }
        }
        break loop

      case .toolText(let headerName):
        let terminators = [Inkling2Chat.endMessage, Inkling2Chat.endSampling, Inkling2Chat.endOfText]
        if let match = earliestMarker(in: buffer, markers: terminators) {
          let payload = String(buffer[..<match.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
          buffer = String(buffer[match.upperBound...])
          mode = .idle
          if payload.hasPrefix("{") {
            events.append(parseToolJSONPayload(payload, headerName: headerName))
          } else {
            events.append(.rejected(
              reason: .malformedSyntax, toolName: headerName.isEmpty ? nil : headerName, raw: payload,
              detail: "Unsupported non-JSON Inkling-2 tool invocation."))
          }
          continue loop
        }
        if final {
          let raw = buffer
          buffer = ""
          mode = .idle
          events.append(.rejected(
            reason: .incompleteOutput, toolName: headerName.isEmpty ? nil : headerName, raw: raw,
            detail: "Stream ended before the Inkling-2 text tool invocation closed."))
        }
        break loop
      }
    }
  }

  private mutating func parseToolJSONPayload(_ payload: String, headerName: String) -> Event {
    guard let data = payload.data(using: .utf8),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      return .rejected(
        reason: .malformedSyntax, toolName: headerName.isEmpty ? nil : headerName, raw: payload,
        detail: "Inkling-2 tool call payload is not a valid JSON object.")
    }
    let resolvedName = ((object["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines))
      .flatMap { $0.isEmpty ? nil : $0 } ?? (headerName.isEmpty ? nil : headerName)
    guard let name = resolvedName else {
      return .rejected(
        reason: .missingToolName, toolName: nil, raw: payload,
        detail: "Inkling-2 tool call did not specify a function name.")
    }
    if let allowedToolNames, !allowedToolNames.contains(name) {
      return .rejected(
        reason: .undeclaredTool, toolName: name, raw: payload,
        detail: "Inkling-2 proposed undeclared tool '\(name)'.")
    }
    let rawArgs: Any? = object["args"] ?? object["arguments"]
    let argsObject: [String: Any]
    if let dict = rawArgs as? [String: Any] {
      argsObject = dict
    } else if let str = rawArgs as? String,
      let parsed = try? JSONSerialization.jsonObject(with: Data(str.utf8)) as? [String: Any] {
      argsObject = parsed
    } else if rawArgs == nil || rawArgs is NSNull {
      argsObject = [:]
    } else {
      return .rejected(
        reason: .invalidArguments, toolName: name, raw: payload,
        detail: "Inkling-2 tool call arguments must be a JSON object.")
    }
    guard let argsData = try? JSONSerialization.data(withJSONObject: argsObject, options: [.sortedKeys]),
      let argsJSON = String(data: argsData, encoding: .utf8)
    else {
      return .rejected(
        reason: .invalidArguments, toolName: name, raw: payload,
        detail: "Inkling-2 tool call arguments could not be encoded as JSON.")
    }
    callSequence += 1
    let id = "call_inkling_\(callSequence)_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(12))"
    return .toolCall(id: id, name: name, arguments: argsJSON)
  }

  private func earliestMarker(in text: String, markers: [String]) -> Range<String.Index>? {
    var earliest: Range<String.Index>?
    for marker in markers {
      if let range = text.range(of: marker) {
        if earliest == nil || range.lowerBound < earliest!.lowerBound {
          earliest = range
        }
      }
    }
    return earliest
  }

  private func partialPrefixKeep(in text: String, markers: [String]) -> Int {
    var keep = 0
    for marker in markers {
      keep = max(keep, ReasoningTextSplitter.partialSuffix(of: text, marker: marker))
    }
    return keep
  }
}

/// Token-stream adapter that drives `Inkling2StreamParser` over `generateTokenTask`, gating tool
/// dispatch on sampling the dedicated `<|content_invoke_tool_json|>` / `<|content_invoke_tool_text|>`
/// token ID (row 1694) so literal markers spelled in prose never fire tool calls.
enum Inkling2StreamTask {
  static func make<T: TokenIteratorProtocol>(
    promptTokenCount: Int,
    modelConfiguration: ModelConfiguration,
    tokenizer: any Tokenizer,
    iterator: consuming T,
    tools: [[String: any Sendable]]?,
    trackThinkingTags: Bool = false
  ) -> (events: AsyncStream<Generation>, producer: Task<Void, Never>) {
    let (tokens, producer) = generateTokenTask(
      promptTokenCount: promptTokenCount,
      modelConfiguration: modelConfiguration,
      tokenizer: tokenizer,
      iterator: iterator)
    var stopStrings = DedicatedMarkerCounter.textOnlyModelStopStrings(
      modelConfiguration: modelConfiguration,
      tokenizer: tokenizer)
    if DedicatedMarkerCounter.dedicatedID(Inkling2Chat.endSampling, tokenizer: tokenizer) == nil {
      stopStrings.insert(Inkling2Chat.endSampling)
    }
    let dedicatedToolJSONID = DedicatedMarkerCounter.dedicatedID(Inkling2Chat.contentInvokeToolJSON, tokenizer: tokenizer)
    let dedicatedToolTextID = DedicatedMarkerCounter.dedicatedID(Inkling2Chat.contentInvokeToolText, tokenizer: tokenizer)
    let allowedNames = Inkling2StreamParser.allowedNames(from: tools)
    let (events, continuation) = AsyncStream<Generation>.makeStream()

    let pump = Task {
      var detokenizer = NaiveStreamingDetokenizer(tokenizer: tokenizer)
      var stopFilter = GuardedStopStringFilter(stopStrings: stopStrings)
      var parser = Inkling2StreamParser(
        allowedToolNames: allowedNames,
        trackThinkingTags: trackThinkingTags)
      var sampledToolOpeners = 0
      var dispatchedToolCalls = 0
      var stoppedByFilter = false

      func emit(_ parsed: [Inkling2StreamParser.Event]) -> Bool {
        for item in parsed {
          let generation: Generation
          switch item {
          case .text(let text):
            guard !text.isEmpty else { continue }
            generation = .chunk(text)
          case .toolCall(let id, let name, let arguments):
            if dedicatedToolJSONID != nil || dedicatedToolTextID != nil {
              guard sampledToolOpeners > dispatchedToolCalls else { continue }
            }
            dispatchedToolCalls += 1
            guard let decoded = try? JSONDecoder().decode([String: MLXLMCommon.JSONValue].self, from: Data(arguments.utf8)) else {
              generation = .rejectedToolCall(RejectedToolCall(
                reason: .invalidArguments, format: .json, toolName: name, callID: id,
                rawText: arguments, detail: "Inkling-2 tool arguments could not be decoded as a JSON object."))
              break
            }
            generation = .toolCall(ToolCall(function: .init(name: name, arguments: decoded), id: id))
          case .rejected(let reason, let toolName, let raw, let detail):
            if dedicatedToolJSONID != nil || dedicatedToolTextID != nil {
              guard sampledToolOpeners > dispatchedToolCalls else { continue }
            }
            dispatchedToolCalls += 1
            generation = .rejectedToolCall(RejectedToolCall(
              reason: reason, format: .json, toolName: toolName, rawText: raw, detail: detail))
          }
          if case .terminated = continuation.yield(generation) {
            return false
          }
        }
        return true
      }

      var finalInfo: GenerateCompletionInfo?
      for await event in tokens {
        switch event {
        case .token(let id):
          guard !stoppedByFilter else { continue }
          if id == dedicatedToolJSONID || id == dedicatedToolTextID {
            sampledToolOpeners += 1
          }
          detokenizer.append(token: id)
          guard let rawChunk = detokenizer.next() else { continue }
          let filtered = stopFilter.process(rawChunk)
          if let text = filtered.text, !emit(parser.append(text)) {
            producer.cancel()
            stoppedByFilter = true
            continue
          }
          if filtered.stopped {
            stoppedByFilter = true
            producer.cancel()
          }
        case .info(let info):
          finalInfo = info
        }
      }

      if !stoppedByFilter, let tail = stopFilter.finish() {
        _ = emit(parser.append(tail))
      }
      _ = emit(parser.finish())
      if let info = finalInfo {
        let resolvedInfo = stoppedByFilter && info.stopReason == .cancelled
          ? GenerateCompletionInfo(
            promptTokenCount: info.promptTokenCount,
            cachedPromptTokenCount: info.cachedPromptTokenCount,
            generationTokenCount: info.generationTokenCount,
            promptTime: info.promptTime,
            generationTime: info.generateTime,
            stopReason: .stop,
            proposedDraftTokens: info.proposedDraftTokens,
            acceptedDraftTokens: info.acceptedDraftTokens,
            passthroughReason: info.passthroughReason,
            speculativeDecodingTelemetry: info.speculativeDecodingTelemetry)
          : info
        _ = continuation.yield(.info(resolvedInfo))
      }
      continuation.finish()
    }

    continuation.onTermination = { termination in
      if case .cancelled = termination {
        producer.cancel()
        pump.cancel()
      }
    }
    let joined = Task {
      await withTaskCancellationHandler {
        await producer.value
        await pump.value
      } onCancel: {
        producer.cancel()
      }
    }
    return (events, joined)
  }
}
