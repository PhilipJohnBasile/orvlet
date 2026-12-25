// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Incremental streaming parser for DeepSeek-V4 / V4.1 / V4-Flash spaced DSML parallel tool calls
/// (specs/orvlet-engine-deepseek-v41-dsml-tools-row-2462.md).
///
/// Handles arbitrary chunk boundaries (including 1-character splits across the fullwidth-bar
/// `\u{FF5C}DSML\u{FF5C}` delimiter), optional leading `<think>...</think>` reasoning spans,
/// zero-leakage withholding of `<DSML calls>` and its separating newlines, per-invoke emission of
/// parallel tool calls with guaranteed-unique IDs, and fail-closed EOF/malformed-syntax rejections.
struct DeepSeekV41DSMLStreamParser: Sendable {
  enum Event: Equatable, Sendable {
    /// Text safe to emit downstream (reasoning before `</think>` or assistant prose).
    case text(String)
    /// One complete, validated tool invocation from inside a DSML `calls` block.
    case toolCall(id: String, namespace: String?, name: String, arguments: String)
    /// Malformed, unspaced, undeclared, duplicate-parameter, oversized, or truncated DSML output.
    case rejected(reason: RejectedToolCall.Reason, toolName: String?, raw: String, detail: String)
  }

  private enum State: Equatable {
    case maybeThinking
    case insideThinking
    case scanningText
    case inCallsBlock
    case afterCallsBlock
    case failed
  }

  private struct Rejection: Error {
    let reason: RejectedToolCall.Reason
    let toolName: String?
    let detail: String
  }

  static let dsml = DeepSeekV41Encoding.dsml
  static let dsmlTagStart = "<\(dsml)"
  static let dsmlCloseStart = "</\(dsml)"
  static let dsmlPartialStart = "<\u{FF5C}"
  static let dsmlPartialCloseStart = "</\u{FF5C}"
  static let callsOpen = "<\(dsml)\(DeepSeekV41Encoding.callsName)>"
  static let callsClose = "</\(dsml)\(DeepSeekV41Encoding.callsName)>"
  static let invokeOpenPrefix = "<\(dsml)\(DeepSeekV41Encoding.invokeName)"
  static let invokeClose = "</\(dsml)\(DeepSeekV41Encoding.invokeName)>"
  static let paramOpenPrefix = "<\(dsml)\(DeepSeekV41Encoding.parameterName)"
  static let paramClose = "</\(dsml)\(DeepSeekV41Encoding.parameterName)>"

  let allowedToolNames: Set<String>?
  let maxBufferBytes: Int
  private var state: State
  private var buffer = ""
  private var thinkingTail = ""
  private var emittedCallsInBlock = 0
  private var seenCallIDs: Set<String> = []

  init(
    allowedToolNames: Set<String>? = nil,
    startsInsideThinking: Bool = false,
    trackThinkingTags: Bool = false,
    maxBufferBytes: Int = LocalAPIRequest.maximumArgumentBytes
  ) {
    self.allowedToolNames = allowedToolNames
    self.maxBufferBytes = max(1024, maxBufferBytes)
    if startsInsideThinking {
      self.state = .insideThinking
    } else if trackThinkingTags {
      self.state = .maybeThinking
    } else {
      self.state = .scanningText
    }
  }

  /// Extracts declared tool names (including optional `namespace::name` spellings) from OpenAI tool schemas.
  static func allowedNames(from tools: [[String: any Sendable]]?) -> Set<String>? {
    guard let tools else { return nil }
    var names: Set<String> = []
    for tool in tools {
      let function = (tool["function"] as? [String: any Sendable]) ?? tool
      guard let rawName = function["name"] as? String, !rawName.isEmpty else { continue }
      let explicitNamespace: String? = {
        if let ns = tool["namespace"] as? String, !ns.isEmpty { return ns }
        if let nsObj = tool["namespace"] as? [String: any Sendable], let ns = nsObj["name"] as? String, !ns.isEmpty {
          return ns
        }
        if let ns = function["namespace"] as? String, !ns.isEmpty { return ns }
        if let nsObj = function["namespace"] as? [String: any Sendable], let ns = nsObj["name"] as? String, !ns.isEmpty {
          return ns
        }
        return nil
      }()
      if let (ns, bare) = try? DeepSeekV41Encoding.splitToolName(rawName, namespace: explicitNamespace) {
        names.insert(ns.map { "\($0)::\(bare)" } ?? bare)
      } else {
        names.insert(rawName)
      }
    }
    return names
  }

  /// Decodes a JSON object text into MLXLMCommon's `[String: JSONValue]` dictionary.
  static func decodeJSONValueObject(_ jsonText: String) -> [String: MLXLMCommon.JSONValue]? {
    try? JSONDecoder().decode([String: MLXLMCommon.JSONValue].self, from: Data(jsonText.utf8))
  }

  /// Feeds one incremental chunk of decoded text and returns all ready events in order.
  mutating func append(_ chunk: String) -> [Event] {
    guard !chunk.isEmpty, state != .failed else { return [] }
    buffer += chunk
    var events: [Event] = []
    drain(into: &events)
    return events
  }

  /// Flushes buffered state at end-of-stream. Ordinary partial text flushes cleanly; truncated or
  /// unclosed DSML markers emit `.rejected(reason: .incompleteOutput, ...)` without leaking tags.
  mutating func finish() -> [Event] {
    guard state != .failed else { return [] }
    var events: [Event] = []
    switch state {
    case .maybeThinking:
      state = .scanningText
      drain(into: &events)
      if state == .scanningText { finishScanningText(into: &events) }
    case .insideThinking:
      if !buffer.isEmpty {
        events.append(.text(buffer))
        buffer = ""
      }
      thinkingTail = ""
    case .scanningText:
      finishScanningText(into: &events)
    case .inCallsBlock:
      events.append(.rejected(
        reason: .incompleteOutput, toolName: nil, raw: buffer,
        detail: "Stream ended before the DSML calls block closed."))
      buffer = ""
      state = .failed
    case .afterCallsBlock:
      let remaining = buffer.drop(while: Self.isASCIIWhitespace)
      if !remaining.isEmpty {
        events.append(.rejected(
          reason: .malformedSyntax, toolName: nil, raw: String(remaining),
          detail: "Unexpected trailing content after DSML calls block."))
        state = .failed
      }
      buffer = ""
    case .failed:
      break
    }
    return events
  }

  // MARK: - State Machine

  private mutating func drain(into events: inout [Event]) {
    loop: while !buffer.isEmpty {
      switch state {
      case .maybeThinking:
        let trimmed = buffer.drop(while: \.isWhitespace)
        if trimmed.isEmpty { break loop }
        if trimmed.hasPrefix(DeepSeekV41Encoding.thinkingStart) {
          let openEnd = trimmed.index(trimmed.startIndex, offsetBy: DeepSeekV41Encoding.thinkingStart.count)
          let prefix = String(buffer[..<openEnd])
          if !prefix.isEmpty { events.append(.text(prefix)) }
          buffer = String(buffer[openEnd...])
          thinkingTail = ""
          state = .insideThinking
          continue loop
        }
        if DeepSeekV41Encoding.thinkingStart.hasPrefix(trimmed) {
          break loop
        }
        state = .scanningText
        continue loop

      case .insideThinking:
        let combined = thinkingTail + buffer
        if let endRange = combined.range(of: DeepSeekV41Encoding.thinkingEnd) {
          let endUTF8 = combined.utf8.distance(from: combined.utf8.startIndex, to: endRange.upperBound)
          let consumedUTF8 = max(0, endUTF8 - thinkingTail.utf8.count)
          let split = buffer.utf8.index(buffer.utf8.startIndex, offsetBy: consumedUTF8)
          let reasoningPart = String(buffer[..<split])
          if !reasoningPart.isEmpty { events.append(.text(reasoningPart)) }
          buffer = String(buffer[split...])
          thinkingTail = ""
          state = .scanningText
          continue loop
        }
        events.append(.text(buffer))
        thinkingTail = String(combined.unicodeScalars.suffix(DeepSeekV41Encoding.thinkingEnd.unicodeScalars.count - 1))
        buffer = ""
        break loop

      case .scanningText:
        if let openRange = buffer.range(of: Self.dsmlTagStart) {
          if let closeRange = buffer.range(of: Self.dsmlCloseStart), closeRange.lowerBound < openRange.lowerBound {
            emitProseBeforeTag(at: closeRange.lowerBound, into: &events)
            let raw = String(buffer[closeRange.lowerBound...])
            events.append(.rejected(
              reason: .malformedSyntax, toolName: nil, raw: raw,
              detail: "Unexpected closing DSML tag outside a calls block."))
            buffer = ""
            state = .failed
            break loop
          }
          let (prose, separator) = Self.splitTrailingSeparator(buffer[..<openRange.lowerBound])
          if !prose.isEmpty { events.append(.text(prose)) }
          let after = buffer[openRange.lowerBound...]
          if after.hasPrefix(Self.callsOpen) {
            buffer = String(after.dropFirst(Self.callsOpen.count))
            emittedCallsInBlock = 0
            state = .inCallsBlock
            continue loop
          }
          if Self.callsOpen.hasPrefix(after) {
            buffer = separator + String(after)
            break loop
          }
          events.append(.rejected(
            reason: .malformedSyntax, toolName: nil, raw: String(after),
            detail: "Unexpected or unspaced DSML tag outside a calls block."))
          buffer = ""
          state = .failed
          break loop
        }
        if let closeRange = buffer.range(of: Self.dsmlCloseStart) {
          emitProseBeforeTag(at: closeRange.lowerBound, into: &events)
          let raw = String(buffer[closeRange.lowerBound...])
          events.append(.rejected(
            reason: .malformedSyntax, toolName: nil, raw: raw,
            detail: "Unexpected closing DSML tag outside a calls block."))
          buffer = ""
          state = .failed
          break loop
        }
        let openKeep = ReasoningTextSplitter.partialSuffix(of: buffer, marker: Self.dsmlTagStart)
        let closeKeep = ReasoningTextSplitter.partialSuffix(of: buffer, marker: Self.dsmlCloseStart)
        let tagKeep = max(openKeep, closeKeep)
        let beforeTagEnd = buffer.index(buffer.endIndex, offsetBy: -tagKeep)
        let flushCut = Self.trailingSeparatorStart(in: buffer[..<beforeTagEnd])
        let safeProse = String(buffer[..<flushCut])
        if !safeProse.isEmpty { events.append(.text(safeProse)) }
        buffer = String(buffer[flushCut...])
        break loop

      case .inCallsBlock:
        if buffer.utf8.count > maxBufferBytes {
          events.append(.rejected(
            reason: .resourceLimitExceeded, toolName: nil, raw: buffer,
            detail: "DSML tool-call block exceeded the \(maxBufferBytes)-byte parser limit."))
          buffer = ""
          state = .failed
          break loop
        }
        let trimmed = buffer.drop(while: Self.isASCIIWhitespace)
        if trimmed.isEmpty {
          buffer = ""
          break loop
        }
        if trimmed.startIndex != buffer.startIndex {
          buffer = String(trimmed)
        }
        if buffer.hasPrefix(Self.callsClose) {
          buffer = String(buffer.dropFirst(Self.callsClose.count))
          if emittedCallsInBlock == 0 {
            events.append(.rejected(
              reason: .malformedSyntax, toolName: nil, raw: Self.callsClose,
              detail: "DSML calls block contained no tool invocations."))
            buffer = ""
            state = .failed
            break loop
          }
          state = .afterCallsBlock
          continue loop
        }
        if Self.callsClose.hasPrefix(buffer) {
          break loop
        }
        if buffer.hasPrefix(Self.invokeOpenPrefix) {
          if let closeRange = buffer.range(of: Self.invokeClose) {
            if let earlyCallsClose = buffer.range(of: Self.callsClose), earlyCallsClose.lowerBound < closeRange.lowerBound {
              events.append(.rejected(
                reason: .malformedSyntax, toolName: nil, raw: buffer,
                detail: "DSML calls block closed before its invoke block ended."))
              buffer = ""
              state = .failed
              break loop
            }
            let span = String(buffer[..<closeRange.upperBound])
            buffer = String(buffer[closeRange.upperBound...])
            switch parseInvoke(span) {
            case .success(let parsed):
              let id = nextCallID()
              emittedCallsInBlock += 1
              events.append(.toolCall(id: id, namespace: parsed.namespace, name: parsed.name, arguments: parsed.arguments))
              continue loop
            case .failure(let rejection):
              events.append(.rejected(
                reason: rejection.reason, toolName: rejection.toolName, raw: span, detail: rejection.detail))
              buffer = ""
              state = .failed
              break loop
            }
          }
          if buffer.range(of: Self.callsClose) != nil {
            events.append(.rejected(
              reason: .malformedSyntax, toolName: nil, raw: buffer,
              detail: "DSML calls block closed with an unclosed invoke block."))
            buffer = ""
            state = .failed
            break loop
          }
          break loop
        }
        if Self.invokeOpenPrefix.hasPrefix(buffer) {
          break loop
        }
        events.append(.rejected(
          reason: .malformedSyntax, toolName: nil, raw: buffer,
          detail: "Unexpected content or unspaced tag inside DSML calls block."))
        buffer = ""
        state = .failed
        break loop

      case .afterCallsBlock:
        let trimmed = buffer.drop(while: Self.isASCIIWhitespace)
        if trimmed.isEmpty {
          buffer = ""
          break loop
        }
        if trimmed.startIndex != buffer.startIndex {
          buffer = String(trimmed)
        }
        if buffer.hasPrefix(DeepSeekV41Encoding.eos) {
          buffer = String(buffer.dropFirst(DeepSeekV41Encoding.eos.count))
          continue loop
        }
        if DeepSeekV41Encoding.eos.hasPrefix(buffer) {
          break loop
        }
        events.append(.rejected(
          reason: .malformedSyntax, toolName: nil, raw: buffer,
          detail: "Unexpected trailing content after DSML calls block."))
        buffer = ""
        state = .failed
        break loop

      case .failed:
        buffer = ""
        break loop
      }
    }
  }

  private mutating func finishScanningText(into events: inout [Event]) {
    guard !buffer.isEmpty else { return }
    let partialOpen = buffer.range(of: Self.dsmlPartialStart)
    let partialClose = buffer.range(of: Self.dsmlPartialCloseStart)
    let earliest: Range<String.Index>? = switch (partialOpen, partialClose) {
    case (.some(let a), .some(let b)): a.lowerBound <= b.lowerBound ? a : b
    case (.some(let a), .none): a
    case (.none, .some(let b)): b
    case (.none, .none): nil
    }
    if let earliest {
      let (prose, _) = Self.splitTrailingSeparator(buffer[..<earliest.lowerBound])
      if !prose.isEmpty { events.append(.text(prose)) }
      let raw = String(buffer[earliest.lowerBound...])
      events.append(.rejected(
        reason: .incompleteOutput, toolName: nil, raw: raw,
        detail: "Stream ended with an incomplete DSML tag."))
      buffer = ""
      state = .failed
      return
    }
    events.append(.text(buffer))
    buffer = ""
  }

  private func emitProseBeforeTag(at index: String.Index, into events: inout [Event]) {
    let (prose, _) = Self.splitTrailingSeparator(buffer[..<index])
    if !prose.isEmpty { events.append(.text(prose)) }
  }

  private mutating func nextCallID() -> String {
    while true {
      let candidate = "call_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
      if seenCallIDs.insert(candidate).inserted { return candidate }
    }
  }

  // MARK: - Single-Invoke Parser

  private func parseInvoke(_ span: String) -> Result<DeepSeekV41Encoding.ToolCall, Rejection> {
    guard span.hasPrefix(Self.invokeOpenPrefix), span.hasSuffix(Self.invokeClose) else {
      return .failure(.init(reason: .malformedSyntax, toolName: nil, detail: "Malformed DSML invoke envelope."))
    }
    let inner = span.dropFirst(Self.invokeOpenPrefix.count).dropLast(Self.invokeClose.count)
    guard let firstScalar = inner.unicodeScalars.first, firstScalar == " " || firstScalar == "\t" else {
      return .failure(.init(reason: .malformedSyntax, toolName: nil, detail: "DSML invoke header must separate attributes with whitespace."))
    }
    guard let headerEnd = inner.firstIndex(of: ">") else {
      return .failure(.init(reason: .malformedSyntax, toolName: nil, detail: "DSML invoke opening tag is missing '>'."))
    }
    let header = inner[..<headerEnd].drop(while: Self.isASCIIWhitespace)
    guard header.hasPrefix("name=\""), header.hasSuffix("\""), header.count >= "name=\"\"".count else {
      return .failure(.init(reason: .malformedSyntax, toolName: nil, detail: "DSML invoke header must declare name=\"...\"."))
    }
    let rawName = String(header.dropFirst(6).dropLast(1))
    guard !rawName.isEmpty else {
      return .failure(.init(reason: .missingToolName, toolName: nil, detail: "DSML invoke declared an empty tool name."))
    }
    let namespace: String?
    let bareName: String
    do {
      (namespace, bareName) = try DeepSeekV41Encoding.splitToolName(rawName)
    } catch {
      return .failure(.init(reason: .malformedSyntax, toolName: rawName, detail: "Invalid DSML tool name '\(rawName)'."))
    }
    guard !bareName.isEmpty else {
      return .failure(.init(reason: .missingToolName, toolName: rawName, detail: "DSML invoke declared an empty tool name."))
    }
    let fullName = namespace.map { "\($0)::\(bareName)" } ?? bareName
    if let allowedToolNames, !allowedToolNames.contains(fullName) {
      return .failure(.init(reason: .undeclaredTool, toolName: fullName, detail: "Tool '\(fullName)' was not declared in this request."))
    }

    var rest = inner[inner.index(after: headerEnd)...]
    var arguments: [(key: String, value: String, isString: Bool)] = []
    var seenKeys: Set<String> = []

    while true {
      rest = rest.drop(while: Self.isASCIIWhitespace)
      if rest.isEmpty { break }
      guard rest.hasPrefix(Self.paramOpenPrefix) else {
        return .failure(.init(reason: .malformedSyntax, toolName: fullName, detail: "Expected spaced DSML parameter tag inside invoke."))
      }
      let afterOpen = rest.dropFirst(Self.paramOpenPrefix.count)
      guard let paramFirst = afterOpen.unicodeScalars.first, paramFirst == " " || paramFirst == "\t" else {
        return .failure(.init(reason: .malformedSyntax, toolName: fullName, detail: "DSML parameter tag must separate attributes with whitespace."))
      }
      guard let closeRange = afterOpen.range(of: Self.paramClose) else {
        return .failure(.init(reason: .malformedSyntax, toolName: fullName, detail: "DSML parameter tag is missing its closing tag."))
      }
      let paramBody = afterOpen[..<closeRange.lowerBound]
      rest = afterOpen[closeRange.upperBound...]

      let trimmedHead = paramBody.drop(while: { $0 == " " || $0 == "\t" })
      guard trimmedHead.hasPrefix("name=\""), let split = trimmedHead.range(of: "\" string=\"") else {
        return .failure(.init(reason: .malformedSyntax, toolName: fullName, detail: "DSML parameter header must declare name=\"...\" string=\"true|false\"."))
      }
      let keyStart = trimmedHead.index(trimmedHead.startIndex, offsetBy: 6)
      let key = String(trimmedHead[keyStart..<split.lowerBound])
      guard !key.isEmpty else {
        return .failure(.init(reason: .malformedSyntax, toolName: fullName, detail: "DSML parameter declared an empty name."))
      }
      guard seenKeys.insert(key).inserted else {
        return .failure(.init(reason: .invalidArguments, toolName: fullName, detail: "Duplicate DSML parameter '\(key)'."))
      }
      let afterStringAttr = trimmedHead[split.upperBound...]
      let isString: Bool
      let rawValue: String
      if afterStringAttr.hasPrefix("true\">") {
        isString = true
        rawValue = String(afterStringAttr.dropFirst(6))
      } else if afterStringAttr.hasPrefix("false\">") {
        isString = false
        rawValue = String(afterStringAttr.dropFirst(7)).trimmingCharacters(in: .whitespacesAndNewlines)
        do {
          _ = try ChatTemplateJSONReader.parse(rawValue)
        } catch {
          return .failure(.init(
            reason: .invalidArguments, toolName: fullName,
            detail: "DSML parameter '\(key)' with string=\"false\" is not valid JSON."))
        }
      } else {
        return .failure(.init(reason: .malformedSyntax, toolName: fullName, detail: "DSML parameter string attribute must be \"true\" or \"false\"."))
      }
      arguments.append((key: key, value: rawValue, isString: isString))
    }

    let json = "{" + arguments.map { entry in
      DeepSeekV41Encoding.quote(entry.key) + ": " + (entry.isString ? DeepSeekV41Encoding.quote(entry.value) : entry.value)
    }.joined(separator: ", ") + "}"
    guard Self.decodeJSONValueObject(json) != nil else {
      return .failure(.init(reason: .invalidArguments, toolName: fullName, detail: "DSML invoke arguments did not form a valid JSON object."))
    }
    return .success(DeepSeekV41Encoding.ToolCall(namespace: namespace, name: bareName, arguments: json))
  }

  /// Start index of at most two trailing `\n` characters (the separator preceding `<DSML calls>`) in `text`.
  private static func trailingSeparatorStart(in text: Substring) -> String.Index {
    var cut = text.endIndex
    var count = 0
    while count < 2, cut > text.startIndex {
      let prev = text.index(before: cut)
      guard text[prev] == "\n" else { break }
      cut = prev
      count += 1
    }
    return cut
  }

  /// Splits at most two trailing `\n` characters (the separator preceding `<DSML calls>`) from `text`.
  private static func splitTrailingSeparator(_ text: Substring) -> (prose: String, separator: String) {
    let cut = trailingSeparatorStart(in: text)
    return (String(text[..<cut]), String(text[cut...]))
  }

  private static func isASCIIWhitespace(_ character: Character) -> Bool {
    character == " " || character == "\t" || character == "\n" || character == "\r"
  }
}

/// Token-stream adapter that drives `DeepSeekV41DSMLStreamParser` over `generateTokenTask` and emits
/// `MLXLMCommon.Generation` events (`.chunk`, `.toolCall`, `.rejectedToolCall`, `.info`).
enum DeepSeekV41DSMLStreamTask {
  static func make<T: TokenIteratorProtocol>(
    promptTokenCount: Int,
    modelConfiguration: ModelConfiguration,
    tokenizer: any Tokenizer,
    iterator: consuming T,
    tools: [[String: any Sendable]]?,
    startsInsideThinking: Bool = false,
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
    // Also stop if the model writes its EOS token text when not registered as a single stop ID.
    if DedicatedMarkerCounter.dedicatedID(DeepSeekV41Encoding.eos, tokenizer: tokenizer) == nil {
      stopStrings.insert(DeepSeekV41Encoding.eos)
    }
    let allowedNames = DeepSeekV41DSMLStreamParser.allowedNames(from: tools)
    let (events, continuation) = AsyncStream<Generation>.makeStream()

    let pump = Task {
      var detokenizer = NaiveStreamingDetokenizer(tokenizer: tokenizer)
      var stopFilter = GuardedStopStringFilter(stopStrings: stopStrings)
      var parser = DeepSeekV41DSMLStreamParser(
        allowedToolNames: allowedNames,
        startsInsideThinking: startsInsideThinking,
        trackThinkingTags: trackThinkingTags)
      var stoppedByFilter = false

      func emit(_ parsed: [DeepSeekV41DSMLStreamParser.Event]) -> Bool {
        for item in parsed {
          let generation: Generation
          switch item {
          case .text(let text):
            guard !text.isEmpty else { continue }
            generation = .chunk(text)
          case .toolCall(let id, let namespace, let name, let arguments):
            let fullName = namespace.map { "\($0)::\(name)" } ?? name
            guard let decoded = DeepSeekV41DSMLStreamParser.decodeJSONValueObject(arguments) else {
              generation = .rejectedToolCall(RejectedToolCall(
                reason: .invalidArguments, format: .json, toolName: fullName, callID: id,
                rawText: arguments, detail: "DSML tool arguments could not be decoded as a JSON object."))
              break
            }
            generation = .toolCall(ToolCall(function: .init(name: fullName, arguments: decoded), id: id))
          case .rejected(let reason, let toolName, let raw, let detail):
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
