// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// How an API turn becomes the model's chat input: the MLX `UserInput` and the GGUF request body.
///
/// This is the only conversion: `NativeAPIGeneration` (both backends), the draft-model path
/// (`NativeSpeculativeGeneration`) and the token utilities (`/apply-template`, `count_tokens`) all use
/// it, so a rendered prompt has exactly the `prompt_tokens` a chat request reports
/// (specs/orvlet-engine-runtime-parity.md). Thinking follows the request
/// (`chat_template_kwargs.enable_thinking`, `reasoning_effort`; off unless asked,
/// specs/orvlet-engine-cache-and-reasoning.md).
enum NativeChatInput {
  /// Document-ordered JSON schemas for the active turn's `enabledTools` (row 2987), aligned 1:1
  /// with `UserInput.tools` so MLX chat templates that run `tojson` on `tools` match the client's
  /// and Hugging Face reference's key order instead of Swift dictionary hash/sorted order.
  @TaskLocal static var orderedToolSchemas: [ChatTemplateJSON]?

  /// The chat template context that turns thinking on or off for an MLX model.
  static func thinkingContext(configuration: ModelConfiguration, thinking: Bool?, effort: String? = nil,
    date: Date = Date()) throws -> [String: any Sendable]? {
    // A Harmony model always reasons; the request picks its effort
    // (specs/orvlet-engine-harmony-and-tokenizer-repairs.md).
    if HarmonyPrompt.applies(toolCallFormat: configuration.toolCallFormat, modelType: nil) {
      return [HarmonyPrompt.effortKey: HarmonyPrompt.effort(thinking: thinking, requested: effort).rawValue,
        HarmonyPrompt.dateKey: HarmonyPrompt.conversationDate(date)]
    }
    // DeepSeek-V4.1 and template-less DeepSeek-V4-Flash toggle thinking via enable_thinking and accept
    // reasoning_effort (specs/orvlet-engine-deepseek-v41-dsml-tools-row-2462.md).
    if DeepSeekV41Chat.applies(configuration: configuration) {
      var context: [String: any Sendable] = ["enable_thinking": thinking == true]
      if let effort { context["reasoning_effort"] = effort }
      return context
    }
    if let reasoning = configuration.reasoningConfig {
      switch reasoning.promptStrategy {
      case .templateFlag(let key, _):
        if key == "reasoning_effort" {
          return ["reasoning_effort": thinking == true ? (effort ?? "medium") : "none"]
        }
        return try reasoning.promptStrategy.additionalContext(forThinkingEnabled: thinking == true)
      default:
        // Explicit thinking-off (`thinking == false`) on an always-on reasoning model is honored via
        // forced empty-thought prefill in `prepare` (specs/orvlet-engine-cache-and-reasoning.md).
        guard thinking == true || thinking == false else {
          throw CoreFailure(code: "unavailable_capability", message: "This model always reasons by default. Send chat_template_kwargs.enable_thinking: true (or false to force thinking off).")
        }
        return nil
      }
    }
    guard thinking != true else {
      throw CoreFailure(code: "unavailable_capability", message: "This model declares no reasoning protocol, so thinking cannot be turned on. Send the request without enable_thinking or reasoning_effort.")
    }
    return nil
  }

  /// True when `request` explicitly asks to turn thinking off on a local model whose template has
  /// no native off switch (always-on `.alwaysOn`/`.none` or Harmony `gpt-oss`).
  static func usesForcedThinkingOff(configuration: ModelConfiguration, request: LocalInferenceRequest) -> Bool {
    guard request.rawPrompt == nil, request.qualificationInputTokenIDs == nil, request.thinking == false else {
      return false
    }
    if HarmonyPrompt.applies(toolCallFormat: configuration.toolCallFormat, modelType: nil) {
      return true
    }
    guard let reasoning = configuration.reasoningConfig else { return false }
    switch reasoning.promptStrategy {
    case .templateFlag: return false
    case .alwaysOn, .none: return true
    }
  }

  /// Empty-thought closing tokens appended to the prepared prompt when forcing thinking off on an
  /// always-on reasoning model or Harmony `gpt-oss` checkpoint (specs/orvlet-engine-cache-and-reasoning.md).
  static func forcedThinkingOffTokens(
    configuration: ModelConfiguration,
    tokenizer: any MLXLMCommon.Tokenizer,
    promptTokens: [Int],
    request: LocalInferenceRequest
  ) -> [Int] {
    guard usesForcedThinkingOff(configuration: configuration, request: request) else { return [] }
    if HarmonyPrompt.applies(toolCallFormat: configuration.toolCallFormat, modelType: nil) {
      guard let channel = tokenizer.convertTokenToId(HarmonyPrompt.Special.channel.rawValue),
        let message = tokenizer.convertTokenToId(HarmonyPrompt.Special.message.rawValue),
        let end = tokenizer.convertTokenToId(HarmonyPrompt.Special.end.rawValue),
        let start = tokenizer.convertTokenToId(HarmonyPrompt.Special.start.rawValue)
      else { return [] }
      let analysis = tokenizer.encode(text: "analysis", addSpecialTokens: false)
      let assistant = tokenizer.encode(text: "assistant", addSpecialTokens: false)
      guard !analysis.isEmpty, !assistant.isEmpty else { return [] }
      // Prompt ends at `<|start|>assistant`; close an empty analysis block and reopen `<|start|>assistant`
      // so the model immediately enters `final` (or `commentary` for tool calls) with zero analysis tokens.
      return [channel] + analysis + [message, end, start] + assistant
    }
    guard let reasoning = configuration.reasoningConfig else { return [] }
    let start = tokenizer.encode(text: reasoning.startDelimiter, addSpecialTokens: false)
    let ends = ([reasoning.endDelimiter] + reasoning.implicitEndDelimiters)
      .map { tokenizer.encode(text: $0, addSpecialTokens: false) }
      .filter { !$0.isEmpty }
    let endsInside = !start.isEmpty && !ends.isEmpty
      && ReasoningControlProcessor.endsInside(promptTokens, start: start, ends: ends)
    let suffix: String
    if endsInside {
      let tail = tokenizer.decode(tokenIds: Array(promptTokens.suffix(4)), skipSpecialTokens: false)
      suffix = (tail.hasSuffix("\n") ? "" : "\n") + reasoning.endDelimiter + "\n\n"
    } else {
      suffix = reasoning.startDelimiter + "\n\n" + reasoning.endDelimiter + "\n\n"
    }
    return tokenizer.encode(text: suffix, addSpecialTokens: false)
  }

  /// Appends literal token IDs to an `LMInput`, preserving token/mask rank and any attached media.
  private static func appendingTokens(_ suffix: [Int], to input: LMInput) -> LMInput {
    guard !suffix.isEmpty else { return input }
    let tokens = input.text.tokens
    let appendedTokens: MLXArray
    let appendedMask: MLXArray?
    if tokens.ndim == 2 {
      let extra = MLXArray(suffix.map(Int32.init)).asType(tokens.dtype).reshaped([1, suffix.count])
      appendedTokens = MLX.concatenated([tokens, extra], axis: 1)
      if let mask = input.text.mask {
        let extraMask = MLXArray.ones([mask.dim(0), suffix.count], dtype: mask.dtype)
        appendedMask = MLX.concatenated([mask, extraMask], axis: 1)
      } else {
        appendedMask = nil
      }
    } else {
      let extra = MLXArray(suffix.map(Int32.init)).asType(tokens.dtype)
      appendedTokens = MLX.concatenated([tokens, extra], axis: 0)
      if let mask = input.text.mask {
        let extraMask = MLXArray.ones([suffix.count], dtype: mask.dtype)
        appendedMask = MLX.concatenated([mask, extraMask], axis: 0)
      } else {
        appendedMask = nil
      }
    }
    return LMInput(
      text: LMInput.Text(tokens: appendedTokens, mask: appendedMask),
      image: input.image,
      video: input.video
    )
  }

  /// Whether text-only turns with assistant reasoning should bypass `MLXLMCommon.Chat.Message`
  /// (which has no reasoning field) and pass raw OpenAI message dictionaries preserving
  /// `reasoning_content` for Jinja chat templates (specs/qwen-execution-hardening.md).
  static func usesRawReasoningMessages(
    configuration: ModelConfiguration,
    flintReasoning: Bool = false,
    harmony: Bool = false
  ) -> Bool {
    if Inkling2Chat.applies(configuration: configuration) { return true }
    if flintReasoning || harmony || OnyxPrompt.applies(toolCallFormat: configuration.toolCallFormat) {
      return false
    }
    if configuration.reasoningConfig != nil { return true }
    if configuration.toolCallFormat == .qwen35 || configuration.toolCallFormat == .xmlFunction {
      return true
    }
    return configuration.name.lowercased().contains("qwen")
  }

  /// The MLX chat input and the tool schemas the tool-call parser needs.
  static func userInput(configuration: ModelConfiguration, request: LocalInferenceRequest) throws
    -> (input: UserInput, tools: [[String: any Sendable]]) {
    let audios = request.messages.flatMap(\.audios)
    guard audios.count <= EngineAudioInput.maximumAudioParts else {
      throw CoreFailure(code: "invalid_input", message: "The Orvlet Engine accepts one audio input per request.")
    }
    if let audio = audios.first {
      guard request.messages.contains(where: { $0.role == .user && $0.audios.contains(where: { $0 === audio }) }),
        request.messages.flatMap(\.videos).isEmpty else {
        throw CoreFailure(code: "invalid_input", message: "Audio is accepted only in a user message and cannot be combined with video.")
      }
      guard audio.plan != nil else {
        throw CoreFailure(code: "unavailable_capability", message: "The loaded model does not support audio input; audio was refused rather than dropped.")
      }
    }
    // Never the runtime's unbounded frame default: a video reaches the processor only with the plan
    // `NativeMLXEngine.planVideos` chose (specs/orvlet-engine-vision.md, "Video input").
    guard request.messages.flatMap(\.videos).allSatisfy({ $0.plan != nil }) else {
      throw CoreFailure(code: "provider_failure", message: "A video reached the model without a frame plan; it was refused.")
    }
    // Muse Glimmer's Onyx protocol: the request sets the reasoning strength, and thinking off opens the
    // answer frame directly (specs/meta-open-models.md, "Muse Glimmer").
    let additionalContext = OnyxPrompt.applies(toolCallFormat: configuration.toolCallFormat)
      ? OnyxPrompt.context(thinking: request.thinking == true, effort: request.reasoningEffort,
        toolsEnabled: !request.enabledTools.isEmpty)
      : try thinkingContext(configuration: configuration, thinking: request.thinking, effort: request.reasoningEffort)
    let harmony = HarmonyPrompt.applies(toolCallFormat: configuration.toolCallFormat, modelType: nil)
    // Flint's template writes a result inside <tool_response> in call order, as the model was trained to read it.
    let rawToolResults = harmony || passesRawToolResults(toolCallFormat: configuration.toolCallFormat)
      || configuration.reasoningConfig == NativeFlintChat.reasoning
    let tools: [[String: any Sendable]] = try request.enabledTools.map { tool in
      let parameters = try JSONDecoder().decode([String: MLXLMCommon.JSONValue].self, from: tool.parameters)
      return ["type": "function", "function": ["name": tool.name, "description": tool.description,
        "parameters": parameters.mapValues(sendable)] as [String: any Sendable]]
    }
    let calls = Dictionary(uniqueKeysWithValues: request.messages.flatMap(\.toolCalls).map { ($0.id, $0) })
    let flintReasoning = configuration.reasoningConfig == NativeFlintChat.reasoning
    // Row 2140: an assistant turn resent without its reasoning renders the reasoning this engine
    // generated for it, so the conversation keeps the prompt the cached prefix was built from.
    let history = NativeReasoningMemory.history(for: request, model: configuration.name)
    // Row 2462: DeepSeek-V4.1 / template-less DeepSeek-V4-Flash renders raw OpenAI message dictionaries
    // directly through DeepSeekV41Encoding, preserving reasoning_content, raw tool results and call-ordered
    // JSON string arguments while refusing image content honestly.
    if DeepSeekV41Chat.applies(configuration: configuration) {
      guard !history.contains(where: { !$0.images.isEmpty }) else {
        throw CoreFailure(code: "unavailable_capability",
          message: "The loaded DeepSeek-V4/V4.1 checkpoint does not support image inputs; image content was refused rather than dropped.")
      }
      var rawMessages: [[String: any Sendable]] = try history.map { message in
        switch message.role {
        case .system:
          return ["role": "system", "content": message.content]
        case .user:
          return ["role": "user", "content": message.content]
        case .assistant:
          var dict: [String: any Sendable] = ["role": "assistant", "content": message.content]
          if let reasoning = message.reasoning, !reasoning.isEmpty {
            dict["reasoning_content"] = reasoning
          }
          if !message.toolCalls.isEmpty {
            dict["tool_calls"] = message.toolCalls.map { call -> [String: any Sendable] in
              [
                "id": call.id,
                "type": "function",
                "function": [
                  "name": call.name,
                  "arguments": call.arguments,
                ] as [String: any Sendable],
              ]
            }
          }
          return dict
        case .tool:
          var dict: [String: any Sendable] = [
            "role": "tool",
            "content": try validatedContent(message, calls: calls),
          ]
          if let id = message.toolCallID { dict["tool_call_id"] = id }
          if let name = message.toolCallID.flatMap({ calls[$0]?.name }) { dict["name"] = name }
          return dict
        }
      }
      if let instruction = request.policyInstruction {
        if rawMessages.first?["role"] as? String == "system" {
          rawMessages[0]["content"] = (rawMessages[0]["content"] as? String ?? "") + "\n\n" + instruction
        } else {
          rawMessages.insert(["role": "system", "content": instruction], at: 0)
        }
      }
      let input = UserInput(messages: rawMessages, tools: tools.isEmpty ? nil : tools, additionalContext: additionalContext)
      return (input, tools)
    }
    // Text-only turns with assistant reasoning pass raw OpenAI message dictionaries so
    // Jinja chat templates (Qwen3/Qwen3.5/Qwen3-Coder, Inkling-2, Nemotron, GLM, LFM3, etc.)
    // render `message.reasoning_content` and parsed tool-call objects instead of discarding
    // reasoning through `MLXLMCommon.Chat.Message` (specs/qwen-execution-hardening.md).
    let hasMedia = history.contains { !$0.images.isEmpty || !$0.videos.isEmpty || !$0.audios.isEmpty }
    if Self.usesRawReasoningMessages(configuration: configuration, flintReasoning: flintReasoning, harmony: harmony),
      !hasMedia,
      history.contains(where: { $0.role == .assistant && ($0.reasoning?.isEmpty == false) }) {
      var rawMessages: [[String: any Sendable]] = try history.map { message in
        switch message.role {
        case .system:
          return ["role": "system", "content": message.content]
        case .user:
          return ["role": "user", "content": message.content]
        case .assistant:
          var dict: [String: any Sendable] = ["role": "assistant", "content": message.content]
          if let reasoning = message.reasoning, !reasoning.isEmpty {
            dict["reasoning_content"] = reasoning
          }
          if !message.toolCalls.isEmpty {
            dict["tool_calls"] = try message.toolCalls.map { call -> [String: any Sendable] in
              let parsedArgs = ToolArgumentSpellingStore.shared.respelled(
                name: call.name,
                arguments: try JSONDecoder().decode([String: MLXLMCommon.JSONValue].self, from: Data(call.arguments.utf8)))
              return [
                "id": call.id,
                "type": "function",
                "function": [
                  "name": call.name,
                  "arguments": parsedArgs.mapValues(sendable),
                ] as [String: any Sendable],
              ]
            }
          }
          return dict
        case .tool:
          var dict: [String: any Sendable] = [
            "role": "tool",
            "content": try rawToolResults ? validatedContent(message, calls: calls) : resultText(message, calls: calls),
          ]
          if let id = message.toolCallID { dict["tool_call_id"] = id }
          if let name = message.toolCallID.flatMap({ calls[$0]?.name }) { dict["name"] = name }
          return dict
        }
      }
      if let instruction = request.policyInstruction {
        if rawMessages.first?["role"] as? String == "system" {
          rawMessages[0]["content"] = (rawMessages[0]["content"] as? String ?? "") + "\n\n" + instruction
        } else {
          rawMessages.insert(["role": "system", "content": instruction], at: 0)
        }
      }
      let input = UserInput(messages: rawMessages, tools: tools.isEmpty ? nil : tools, additionalContext: additionalContext)
      return (input, tools)
    }
    var messages: [Chat.Message] = try history.map { message in
      switch message.role {
      case .system: .system(message.content)
      // Images reach the model's processor prepared (specs/orvlet-engine-vision.md).
      case .user: .user(message.content, images: message.images.map { .ciImage($0.prepared.ciImage) },
        videos: message.videos.map { .url($0.url) })
      case .assistant:
        .assistant(flintReasoning ? NativeFlintChat.historyContent(reasoning: message.reasoning, content: message.content) : message.content, toolCalls: message.toolCalls.isEmpty ? nil : try message.toolCalls.map {
          ToolCall(function: .init(name: $0.name,
            arguments: ToolArgumentSpellingStore.shared.respelled(name: $0.name,
              arguments: try JSONDecoder().decode([String: MLXLMCommon.JSONValue].self, from: Data($0.arguments.utf8)))), id: $0.id)
        })
      case .tool:
        // Harmony addresses a result by its tool's name; the content is written as is.
        .tool(try rawToolResults ? (flintReasoning ? NativeFlintChat.neutralisedResult(validatedContent(message, calls: calls)) : validatedContent(message, calls: calls)) : resultText(message, calls: calls), id: message.toolCallID, name: message.toolCallID.flatMap { calls[$0]?.name })
      }
    }
    if let instruction = request.policyInstruction {
      if messages.first?.role == .system { messages[0].content += "\n\n" + instruction }
      else { messages.insert(.system(instruction), at: 0) }
    }
    var input = UserInput(chat: messages, tools: tools.isEmpty ? nil : tools, additionalContext: additionalContext)
    // A video's frames follow the engine's plan, never the runtime's unbounded default
    // (specs/orvlet-engine-vision.md, "Video input"). Videos never come with images.
    if let plan = request.messages.flatMap(\.videos).first?.plan {
      if let frames = plan.frames { input.processing.video = .init(targetFrames: frames) }
      if let side = plan.maximumSide { input.processing.resize = CGSize(width: side, height: side) }
    }
    return (input, tools)
  }

  /// The MLX model input for `request`, rendered by the model's chat template. A template that
  /// rejects adjacent same-role messages gets them merged once (specs/orvlet-engine.md, "Role
  /// alternation"); a template that still rejects the conversation fails with
  /// `chat_template_rejected`.
  static func prepare(context: ModelContext, request: LocalInferenceRequest) async throws
    -> (input: LMInput, tools: [[String: any Sendable]]) {
    func attempt(_ request: LocalInferenceRequest) async throws -> (input: LMInput, tools: [[String: any Sendable]]) {
      let (userInput, tools) = try userInput(configuration: context.configuration, request: request)
      let schemas: [ChatTemplateJSON]? = request.enabledTools.isEmpty
        ? nil
        : try request.enabledTools.map { try ChatTemplateJSONReader.parse($0.parameters) }
      let prepared = try await Self.$orderedToolSchemas.withValue(schemas) {
        try await ChatTemplateValidation.preparing { try await context.processor.prepare(input: userInput) }
      }
      let input: LMInput
      if usesForcedThinkingOff(configuration: context.configuration, request: request) {
        let promptTokens = prepared.text.tokens.asArray(Int.self)
        let suffix = forcedThinkingOffTokens(
          configuration: context.configuration,
          tokenizer: context.tokenizer,
          promptTokens: promptTokens,
          request: request
        )
        input = appendingTokens(suffix, to: prepared)
      } else {
        input = prepared
      }
      return (input, tools)
    }
    do {
      return try await retryingStages(request, stages: [laterSystemInPlace, mergingAdjacentRoles], attempt)
    } catch {
      if let jinjaError = jinjaErrorMessage(error) {
        throw rejected(jinjaError)
      }
      throw error
    }
  }

  /// Runs `attempt`, and once more with `merge(value)` when the chat template rejected the first
  /// attempt and merging changed something.
  static func retryingAlternation<Value, Result>(_ value: Value, merge: @escaping (Value) -> Value?,
    _ attempt: (Value) async throws -> Result) async throws -> Result {
    try await retryingStages(value, stages: [merge], attempt)
  }

  /// Runs `attempt`; while the chat template rejects the conversation, applies the next stage that changes
  /// something (each stage sees the previous stage's result) and tries again. Specs: Role alternation and
  /// "Later system messages" (specs/system-message-prefix-stability-row2831.md).
  static func retryingStages<Value, Result>(_ value: Value, stages: [(Value) -> Value?],
    _ attempt: (Value) async throws -> Result) async throws -> Result {
    var current = value
    var detail: String
    do { return try await attempt(current) } catch {
      guard let rejection = templateRejection(error) else { throw error }
      detail = rejection
    }
    for stage in stages {
      guard let next = stage(current) else { continue }
      current = next
      do { return try await attempt(current) } catch {
        guard let rejection = templateRejection(error) else { throw error }
        detail = rejection
      }
    }
    throw rejected(detail)
  }

  /// The template's own message when `error` is a chat template exception: swift-jinja's
  /// `TemplateException` (MLX), or the pinned llama.cpp's `Jinja Exception: ...` (GGUF, and the
  /// isolated custom-template renderer, whose replies carry `LocalModelServer.message(for:)`).
  static func templateRejection(_ error: Error) -> String? {
    if let message = jinjaExceptionMessage(error) { return message }
    guard let failure = error as? CoreFailure else { return nil }
    if failure.code == rejectedCode { return nil }
    guard let range = failure.message.range(of: jinjaMarker) else { return nil }
    let detail = failure.message[range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
    return detail.isEmpty ? "The chat template raised an exception." : detail
  }

  /// swift-jinja's `TemplateException` message (its `message` is internal), or nil for other errors.
  static func jinjaExceptionMessage(_ error: Error) -> String? {
    guard String(reflecting: type(of: error)) == "Jinja.TemplateException" else { return nil }
    let child = Mirror(reflecting: error).children.first { $0.label == "message" }?.value
    let message = (child as? String?)?.flatMap { $0 }?.trimmingCharacters(in: .whitespacesAndNewlines)
    return message.flatMap { $0.isEmpty ? nil : $0 } ?? "The chat template raised an exception."
  }

  /// Deterministic swift-jinja compile/runtime error (not `TemplateException`), mapped to a 400
  /// `chat_template_rejected` instead of a retryable 502.
  static func jinjaErrorMessage(_ error: Error) -> String? {
    guard String(reflecting: type(of: error)) == "Jinja.JinjaError" else { return nil }
    let detail = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
    return detail.isEmpty ? String(describing: error) : detail
  }

  static let jinjaMarker = "Jinja Exception: "
  static let rejectedCode = "chat_template_rejected"
  /// Function tools for a model whose chat template does not render them (specs/orvlet-engine.md,
  /// `supports_tools`).
  static let toolsUnsupportedCode = "tools_unsupported"
  static func toolsUnsupported() -> CoreFailure {
    CoreFailure(code: toolsUnsupportedCode, message: "The loaded model's chat template does not support tool calls. Choose a tool-capable model.")
  }

  static func rejected(_ detail: String) -> CoreFailure {
    CoreFailure(code: rejectedCode, message: "The loaded model's chat template rejected this conversation: \(detail)")
  }

  /// `request` with each run of adjacent system or user messages merged into one, or nil when it has
  /// none. Texts are joined by a blank line; a merged user message keeps every image, video and audio
  /// in order. Assistant and tool messages are never merged.
  static func mergingAdjacentRoles(_ request: LocalInferenceRequest) -> LocalInferenceRequest? {
    var messages: [LocalChatMessage] = []
    for message in request.messages {
      guard let last = messages.last, last.role == message.role, message.role == .system || message.role == .user else {
        messages.append(message); continue
      }
      var merged = LocalChatMessage(role: last.role, content: joined(last.content, message.content))
      merged.images = last.images + message.images
      merged.videos = last.videos + message.videos
      merged.audios = last.audios + message.audios
      messages[messages.count - 1] = merged
    }
    guard messages.count != request.messages.count else { return nil }
    var copy = request
    copy.messages = messages
    return copy
  }

  /// Rewrites only `"messages"` inside a GGUF request JSON while keeping `"tools"` and every other
  /// object's document key order intact (row 2987).
  static func rewritingGGUFMessages(
    in json: String,
    transform: ([ChatTemplateJSON]) -> [ChatTemplateJSON]?
  ) -> String? {
    guard case .object(var pairs) = try? ChatTemplateJSONReader.parse(json),
      let messageIndex = pairs.firstIndex(where: { $0.0 == "messages" }),
      case .array(let messages) = pairs[messageIndex].1,
      let updated = transform(messages) else { return nil }
    pairs[messageIndex] = ("messages", .array(updated))
    return ChatTemplateJSON.object(pairs).compactJSON
  }

  /// The GGUF request JSON (`ggufBody` and its sampling fields) with the same merge, or nil when
  /// nothing merges.
  static func mergingAdjacentRoles(json: String) -> String? {
    rewritingGGUFMessages(in: json) { messages in
      var merged: [ChatTemplateJSON] = []
      for message in messages {
        guard case .object = message, let role = message["role"]?.string else {
          merged.append(message); continue
        }
        if case .object(var lastFields) = merged.last,
          role == "system" || role == "user",
          merged.last?["role"]?.string == role,
          let previous = merged.last?["content"]?.string,
          let content = message["content"]?.string,
          let contentIndex = lastFields.firstIndex(where: { $0.0 == "content" }) {
          lastFields[contentIndex] = ("content", .string(joined(previous, content)))
          merged[merged.count - 1] = .object(lastFields)
        } else {
          merged.append(message)
        }
      }
      return merged.count == messages.count ? nil : merged
    }
  }

  private static func joined(_ first: String, _ second: String) -> String {
    first.isEmpty ? second : second.isEmpty ? first : first + "\n\n" + second
  }

  /// The request body `lab_gguf_generate_chat` and `lab_gguf_render_chat` take: messages, tools, tool
  /// choice and the thinking flag. Generation adds the response schema, log-probabilities and
  /// reasoning control.
  static func ggufBody(_ request: LocalInferenceRequest, rawToolResults: Bool = false, onyx: Bool = false, harmony: Bool = false) throws -> [String: Any] {
    guard request.messages.allSatisfy({ $0.audios.isEmpty }) else {
      throw CoreFailure(code: "unavailable_capability", message: "The loaded GGUF model does not support audio input; audio was refused rather than dropped.")
    }
    // llama.cpp continues a final assistant message as a prefill; a completed one (add_generation_prompt)
    // is supported on MLX models only (specs/meta-open-models.md, "Llama Guard").
    guard request.messages.last?.role != .assistant else {
      throw CoreFailure(code: "unavailable_capability", message: "A conversation that ends with a completed assistant message (add_generation_prompt) is supported on MLX models; this GGUF model would continue it instead.")
    }
    let calls = Dictionary(uniqueKeysWithValues: request.messages.flatMap(\.toolCalls).map { ($0.id, $0) })
    // Row 2140: the same reasoning restoration the MLX renderer applies.
    let history = NativeReasoningMemory.history(for: request, model: nil)
    var messages: [[String: Any]] = try history.map { message in
      let content = try rawToolResults && message.role == .tool ? validatedContent(message, calls: calls)
        : resultText(message, calls: calls)
      var value: [String: Any] = ["role": message.role.rawValue, "content": content]
      if !message.toolCalls.isEmpty { value["tool_calls"] = message.toolCalls.map(\.wire) }
      if let id = message.toolCallID { value["tool_call_id"] = id; value["name"] = calls[id]?.name }
      // A template that reads `reasoning_content` renders the turn's thinking exactly as the engine did.
      if let reasoning = message.reasoning, !reasoning.isEmpty { value["reasoning_content"] = reasoning }
      return value
    }
    if let instruction = request.policyInstruction {
      if messages.first?["role"] as? String == "system" {
        messages[0]["content"] = (messages[0]["content"] as? String ?? "") + "\n\n" + instruction
      } else { messages.insert(["role": "system", "content": instruction], at: 0) }
    }
    let choice: String
    switch request.toolChoice { case .required, .named: choice = "required"; case .none: choice = "none"; case .auto: choice = "auto" }
    var body: [String: Any] = ["messages": messages,
      "tools": try request.enabledTools.map { try $0.wire }, "tool_choice": choice,
      "parallel_tool_calls": request.parallelTools,
      "enable_thinking": request.thinking == true]
    if request.thinking == false { body["force_thinking_off"] = true }
    if !onyx && !harmony, let effort = request.reasoningEffort {
      body["chat_template_kwargs"] = ["reasoning_effort": effort]
    }
    // Muse Glimmer: the request sets the template's reasoning strength (specs/meta-open-models.md).
    if onyx {
      let context = OnyxPrompt.context(thinking: request.thinking == true, effort: request.reasoningEffort,
        toolsEnabled: !request.enabledTools.isEmpty)
      body["chat_template_kwargs"] = [OnyxPrompt.strengthKey: context[OnyxPrompt.strengthKey] as? String ?? "low"]
      // Thinking off and no tool: generation starts in the answer frame, as on MLX.
      if context[OnyxPrompt.answerPrefillKey] as? Bool == true { body["onyx_answer_prefill"] = true }
    }
    // gpt-oss Harmony: the template's effort kwarg gets the same mapping the MLX renderer uses,
    // so both formats answer identically for the same request (and match the reference default).
    if harmony {
      body["chat_template_kwargs"] = [HarmonyPrompt.effortKey:
        HarmonyPrompt.effort(thinking: request.thinking, requested: request.reasoningEffort).rawValue]
    }
    return body
  }

  /// Serializes `body` for `CLabGGUF`, preserving canonical OpenAI tool key order
  /// (`type`, `function` → `name`, `description`, `parameters`) and exact client key order inside
  /// each tool's `parameters` schema instead of alphabetically sorting tool schema keys (row 2987).
  static func encodeGGUFRequestJSON(_ body: [String: Any], orderedTools: [LocalToolDefinition]?) throws -> String {
    guard let orderedTools, body["tools"] != nil else {
      let data = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
      return String(decoding: data, as: UTF8.self)
    }
    var withoutTools = body
    withoutTools.removeValue(forKey: "tools")
    let data = try JSONSerialization.data(withJSONObject: withoutTools, options: [.sortedKeys])
    let base = String(decoding: data, as: UTF8.self)
    guard base.hasPrefix("{"), base.hasSuffix("}") else {
      throw CoreFailure(code: "provider_failure", message: "The GGUF request did not encode as a JSON object.")
    }
    let toolsJSON = try encodedToolsArrayJSON(orderedTools)
    let prefix = String(base.dropLast())
    let separator = prefix.count > 1 ? "," : ""
    return "\(prefix)\(separator)\"tools\":\(toolsJSON)}"
  }

  static func encodedToolsArrayJSON(_ tools: [LocalToolDefinition]) throws -> String {
    var out = "["
    for (index, tool) in tools.enumerated() {
      if index > 0 { out.append(",") }
      let parametersJSON = try ChatTemplateJSONReader.parse(tool.parameters).compactJSON
      out.append("{\"type\":\"function\",\"function\":{\"name\":")
      ChatTemplateJSON.appendEscapedString(tool.name, into: &out)
      out.append(",\"description\":")
      ChatTemplateJSON.appendEscapedString(tool.description, into: &out)
      out.append(",\"parameters\":")
      out.append(parametersJSON)
      out.append("}}")
    }
    out.append("]")
    return out
  }

  /// `ggufBody` as the JSON text the template renderer takes.
  static func ggufRequest(_ request: LocalInferenceRequest, rawToolResults: Bool = false, onyx: Bool = false, harmony: Bool = false) throws -> String {
    let body = try ggufBody(request, rawToolResults: rawToolResults, onyx: onyx, harmony: harmony)
    return try encodeGGUFRequestJSON(body, orderedTools: request.enabledTools)
  }

  /// Tool-call protocols whose chat template already renders a tool result the way the model was
  /// trained to read it, so the result's content goes in as is instead of the association envelope
  /// `resultText` writes (specs/meta-open-models.md, "Tool results"): gpt-oss Harmony and Muse
  /// Glimmer's Onyx frames address a result by its tool's name, and the Llama 3.1+ templates write it
  /// as the `ipython` turn right after its call. Wrapped in the envelope, Llama 3.1 8B and 3.2 3B
  /// described the quoted JSON object instead of answering from the result.
  static func passesRawToolResults(toolCallFormat: ToolCallFormat?) -> Bool {
    switch toolCallFormat {
    case .gptOSS, .atem, .llama3: true
    default: false
    }
  }

  /// The same decision for a GGUF model, from its effective chat template: Muse Glimmer's ATEM
  /// template and the Llama 3.1+ `ipython` tool turn.
  static func passesRawToolResults(ggufTemplate: String) -> Bool {
    ggufTemplate.contains("<atem:function_calls>") || ggufTemplate.contains("ipython")
  }

  /// A tool result's own content, after the same call check `resultText` makes.
  static func validatedContent(_ message: LocalChatMessage, calls: [String: LocalToolCall]) throws -> String {
    _ = try resultText(message, calls: calls)
    return message.content
  }

  static func resultText(_ message: LocalChatMessage, calls: [String: LocalToolCall]) throws -> String {
    guard message.role == .tool else { return message.content }
    guard let id = message.toolCallID, let call = calls[id] else {
      throw CoreFailure(code: "invalid_input", message: "The tool result has no corresponding call.")
    }
    // Some templates (including Qwen3) omit name/call ID fields on tool messages.
    // Preserve the association even for out-of-order results of the same tool.
    // Content remains an opaque string; JSON-looking results are not reinterpreted.
    return String(decoding: try JSONSerialization.data(withJSONObject: [
      "tool_call_id": id, "name": call.name,
      "arguments": JSONSerialization.jsonObject(with: Data(call.arguments.utf8)),
      "content": message.content, "is_error": message.toolResultIsError
    ], options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self)
  }

  static func sendable(_ value: MLXLMCommon.JSONValue) -> any Sendable {
    switch value {
    case .null: NSNull()
    case .bool(let value): value
    case .int(let value): value
    case .double(let value): value
    case .string(let value): value
    case .array(let value): value.map(sendable)
    case .object(let value): value.mapValues(sendable)
    }
  }
}
