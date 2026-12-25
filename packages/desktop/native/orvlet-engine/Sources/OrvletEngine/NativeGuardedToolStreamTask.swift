// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// MLX tool-protocol stream adapter that activates `ToolCallProcessor` only when the model emits
/// the format's dedicated added tool-call opener token (rows 1694, 2673;
/// specs/orvlet-engine-deepinfer-rows-1691-1694.md).
///
/// When ordinary tokens spell `<tool_call>…</tool_call>` or `{…}` without sampling the dedicated
/// opener token ID, their detokenized text bypasses `ToolCallProcessor` and streams directly as
/// literal `.chunk` content instead of being swallowed or rejected as a malformed tool call.
/// Framed token protocols (`gptOSS`, `atem`) and opener-less formats (`llama3`) delegate to
/// `MLXLMCommon.generateTask` unchanged.
enum NativeGuardedToolStreamTask {
  static func make<T: TokenIteratorProtocol>(
    promptTokenCount: Int,
    modelConfiguration: ModelConfiguration,
    tokenizer: any Tokenizer,
    iterator: consuming T,
    tools: [[String: any Sendable]]?,
    toolCallPolicy: ToolCallPolicy = .init(),
    startsInsideThinking: Bool = false,
    trackThinkingTags: Bool = false
  ) -> (events: AsyncStream<Generation>, producer: Task<Void, Never>) {
    if DeepSeekV41Chat.usesDSMLToolParser(configuration: modelConfiguration, tokenizer: tokenizer) {
      return DeepSeekV41DSMLStreamTask.make(
        promptTokenCount: promptTokenCount,
        modelConfiguration: modelConfiguration,
        tokenizer: tokenizer,
        iterator: iterator,
        tools: tools,
        startsInsideThinking: startsInsideThinking,
        trackThinkingTags: trackThinkingTags)
    }
    if Inkling2Chat.usesInklingStreamParser(configuration: modelConfiguration, tokenizer: tokenizer) {
      return Inkling2StreamTask.make(
        promptTokenCount: promptTokenCount,
        modelConfiguration: modelConfiguration,
        tokenizer: tokenizer,
        iterator: iterator,
        tools: tools,
        trackThinkingTags: trackThinkingTags)
    }
    let format = modelConfiguration.toolCallFormat ?? .json
    guard format != .gptOSS, format != .atem,
      let dedicated = DedicatedMarkerCounter.dedicatedToolOpener(toolCallFormat: format, tokenizer: tokenizer)
    else {
      return generateTask(
        promptTokenCount: promptTokenCount,
        modelConfiguration: modelConfiguration,
        tokenizer: tokenizer,
        iterator: iterator,
        tools: tools,
        toolCallPolicy: toolCallPolicy)
    }

    let (tokens, producer) = generateTokenTask(
      promptTokenCount: promptTokenCount,
      modelConfiguration: modelConfiguration,
      tokenizer: tokenizer,
      iterator: iterator)
    let stopStrings = DedicatedMarkerCounter.textOnlyModelStopStrings(
      modelConfiguration: modelConfiguration,
      tokenizer: tokenizer)
    let (events, continuation) = AsyncStream<Generation>.makeStream()

    let pump = Task {
      var detokenizer = NaiveStreamingDetokenizer(tokenizer: tokenizer)
      var stopFilter = GuardedStopStringFilter(stopStrings: stopStrings)
      var activeProcessor: ToolCallProcessor?
      var pendingDedicatedOpens = 0
      var stoppedByFilter = false

      func yieldOutputs(_ outputs: [ToolCallProcessor.Output]) -> (completedCalls: Int, terminated: Bool) {
        var completed = 0
        for output in outputs {
          let event: Generation
          switch output {
          case .response(let text):
            guard !text.isEmpty else { continue }
            event = .chunk(text)
          case .toolCall(let call):
            completed += 1
            event = .toolCall(call)
          case .rejectedToolCall(let rejection):
            completed += 1
            event = .rejectedToolCall(rejection)
          }
          if case .terminated = continuation.yield(event) {
            return (completed, true)
          }
        }
        return (completed, false)
      }

      func feed(_ text: String, openedOnThisStep: Bool) -> Bool {
        guard !text.isEmpty else { return true }
        if activeProcessor == nil && pendingDedicatedOpens == 0 {
          if case .terminated = continuation.yield(.chunk(text)) { return false }
          return true
        }
        if activeProcessor == nil {
          let processor = ToolCallProcessor(format: format, tools: tools, toolCallPolicy: toolCallPolicy)
          let payload: String
          if openedOnThisStep, let range = text.range(of: dedicated.spelling) {
            let prefix = String(text[..<range.lowerBound])
            if !prefix.isEmpty, case .terminated = continuation.yield(.chunk(prefix)) { return false }
            payload = String(text[range.lowerBound...])
          } else {
            payload = text
          }
          let outcome = yieldOutputs(processor.processChunkOutputs(payload))
          if outcome.terminated { return false }
          if outcome.completedCalls > 0 {
            pendingDedicatedOpens = max(0, pendingDedicatedOpens - outcome.completedCalls)
            activeProcessor = pendingDedicatedOpens > 0 ? processor : nil
          } else {
            activeProcessor = processor
          }
          return true
        }
        let processor = activeProcessor!
        let outcome = yieldOutputs(processor.processChunkOutputs(text))
        if outcome.terminated { return false }
        if outcome.completedCalls > 0 {
          pendingDedicatedOpens = max(0, pendingDedicatedOpens - outcome.completedCalls)
          if pendingDedicatedOpens == 0 {
            activeProcessor = nil
          }
        }
        return true
      }

      var finalInfo: GenerateCompletionInfo?
      for await event in tokens {
        switch event {
        case .token(let id):
          guard !stoppedByFilter else { continue }
          let opened = (id == dedicated.id)
          if opened { pendingDedicatedOpens += 1 }
          detokenizer.append(token: id)
          guard let rawChunk = detokenizer.next() else { continue }
          let filtered = stopFilter.process(rawChunk)
          if let text = filtered.text, !feed(text, openedOnThisStep: opened) {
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
        _ = feed(tail, openedOnThisStep: false)
      }
      if let processor = activeProcessor {
        _ = yieldOutputs(processor.processEOSOutputs())
        activeProcessor = nil
      }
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

struct GuardedStopStringFilter {
  private let stopStrings: [String]
  private var buffer = ""
  private var stopped = false

  init(stopStrings: Set<String>) {
    self.stopStrings = stopStrings.filter { !$0.isEmpty }.sorted {
      $0.count == $1.count ? $0 < $1 : $0.count > $1.count
    }
  }

  mutating func process(_ chunk: String) -> (text: String?, stopped: Bool) {
    guard !stopped else { return (nil, true) }
    guard !stopStrings.isEmpty else { return (chunk.isEmpty ? nil : chunk, false) }
    buffer += chunk
    if let range = earliestStopRange(in: buffer) {
      let text = String(buffer[..<range.lowerBound])
      buffer = ""
      stopped = true
      return (text.isEmpty ? nil : text, true)
    }
    let keep = longestPrefixSuffixLength(in: buffer)
    let end = buffer.index(buffer.endIndex, offsetBy: -keep)
    let text = String(buffer[..<end])
    buffer = String(buffer[end...])
    return (text.isEmpty ? nil : text, false)
  }

  mutating func finish() -> String? {
    guard !stopStrings.isEmpty, !stopped, !buffer.isEmpty else { return nil }
    defer { buffer = "" }
    return buffer
  }

  private func earliestStopRange(in text: String) -> Range<String.Index>? {
    var earliest: Range<String.Index>?
    for stop in stopStrings {
      guard let range = text.range(of: stop) else { continue }
      if let current = earliest, current.lowerBound <= range.lowerBound { continue }
      earliest = range
    }
    return earliest
  }

  private func longestPrefixSuffixLength(in text: String) -> Int {
    var longest = 0
    for stop in stopStrings {
      let limit = min(text.count, stop.count - 1)
      guard limit > longest else { continue }
      for length in stride(from: limit, through: longest + 1, by: -1)
      where text.suffix(length) == stop.prefix(length) {
        longest = length
        break
      }
    }
    return longest
  }
}
