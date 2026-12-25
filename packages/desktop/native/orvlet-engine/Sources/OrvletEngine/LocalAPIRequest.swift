// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: accepts sampling settings (top_p, top_k, min_p, seed,
// presence and frequency penalties) and applies them instead of refusing them; structured output,
// strict tools and log-probabilities (specs/orvlet-engine-structured-output.md); a replaceable format
// instruction for typed decisions (specs/orvlet-engine-decisions.md); image input
// in user messages (specs/orvlet-engine-vision.md).

import Foundation

/// Provider-neutral values cross the HTTP/engine boundary. JSON stays encoded
/// until it reaches a tokenizer or a wire encoder, never an untyped actor hop.
public struct LocalToolDefinition: Sendable, Equatable {
  public let name: String
  public let description: String
  public let parameters: Data
  /// `strict: true`: the arguments must match `parameters`, which is in the supported subset.
  public var strict = false
  /// `defer_loading: true`: the schema stays out of the prompt until a `tool_reference` names the tool
  /// (specs/orvlet-engine-deferred-tools.md).
  public var deferred = false

  var wire: [String: Any] {
    get throws {
      ["type": "function", "function": ["name": name, "description": description,
        "parameters": try JSONSerialization.jsonObject(with: parameters)]]
    }
  }
}

public struct LocalToolCall: Sendable, Equatable {
  public let id: String
  public let name: String
  /// Canonical JSON object, not executable source.
  public let arguments: String

  public init(id: String, name: String, arguments: String) {
    self.id = id; self.name = name; self.arguments = arguments
  }

  var wire: [String: Any] {
    ["id": id, "type": "function", "function": ["name": name, "arguments": arguments]]
  }
  var anthropicBlock: [String: Any] {
    get throws {
      ["type": "tool_use", "id": id, "name": name,
        "input": try JSONSerialization.jsonObject(with: Data(arguments.utf8))]
    }
  }
}

public enum LocalToolChoice: Sendable, Equatable {
  case auto, none, required, named(String)
}

/// Sampling settings a request may carry (OpenAI and Anthropic names map here).
public struct LocalSampling: Sendable, Equatable {
  public var topP: Double?
  public var topK: Int?
  public var minP: Double?
  public var seed: UInt64?
  public var presencePenalty: Double?
  public var frequencyPenalty: Double?
  public var repetitionPenalty: Double?
  /// DRY sampling (specs/orvlet-engine-runtime-parity.md, "DRY sampling"); off without a positive multiplier.
  public var dryMultiplier: Double?
  public var dryBase: Double?
  public var dryAllowedLength: Int?
  public var dryPenaltyLastN: Int?
  public var drySequenceBreakers: [String]?
  public init() {}
}

public struct LocalInferenceRequest: Sendable, Equatable {
  /// Internal opt-in only for an explicitly owned local benchmark receipt.
  var qualificationTokenIDsRequested = false
  /// `/v1/completions` opt-ins (row 2023): alternatives per scored prompt token, and the reply's token fingerprint.
  var promptLogprobs: Int? = nil
  var replyFingerprintRequested = false
  /// Owned stdio qualification only; no wire/API parser assigns this field.
  var qualificationInputTokenIDs: [Int]? = nil
  /// Owned benchmark stage clocks only (specs/orvlet-engine-runtime-parity.md, "Benchmark stages");
  /// no wire/API parser assigns this field. The collector receives the request's own stage marks.
  var stageClocks: NativeStageClocks? = nil
  /// Owned benchmark fault injection only: the raw-token pump fails after this many raw tokens to
  /// exercise the producer-error path. Declared instrumentation, never a wire option.
  var producerFaultAfterTokens: Int? = nil
  /// Owned test instrumentation only (row 2258): the reply text the model is forced to write, then its turn-end token.
  var forcedReply: String? = nil
  /// Owned test instrumentation only (row 2673): exact reply token ids forced before the turn-end token, so ordinary-token
  /// spellings of added markers can be exercised on a real model without `tokenizer.encode` collapsing them to special ids.
  var forcedReplyTokens: [Int]? = nil
  public var excludeThinkingBlocks: Bool?
  public var messages: [LocalChatMessage]
  public let tools: [LocalToolDefinition]
  public let toolChoice: LocalToolChoice
  public let parallelTools: Bool
  public var maxTokens: Int?
  public var temperature: Double?
  /// Where generation ends, before the sequence (OpenAI `stop`, Anthropic
  /// `stop_sequences`).
  public var stop: [String] = []
  /// Sampling settings the client asked for; nil keeps the engine's default.
  public var sampling = LocalSampling()
  /// Structured output the answer must follow; nil for free text.
  public var responseFormat: LocalResponseFormat?
  var constrainedMode: NativeDraftConditionedDecoding.Mode = .direct
  var draftMaxTokens = NativeDraftConditionedDecoding.defaultDraftTokens
  /// An explicit setting overrides the experimental DFlash environment default.
  var copyProposalInjection: Bool?
  /// Log-probabilities to report: nil for none, else the alternatives per token (0…20).
  public var logprobs: Int?
  /// llama.cpp's `n_keep` for GGUF context shift: prompt tokens never discarded, -1 for all.
  public var nKeep: Int?
  /// False for the Ollama-compatible routes, which never load or replace a model.
  public var allowsModelLoad = true
  /// `ttl`: idle seconds for the slot this request loads (0 = no idle limit); ignored when the slot
  /// was already resident (specs/orvlet-engine-runtime-parity.md, "Residency set at load or by a request").
  public var ttlSeconds: Int?
  /// System One must preserve the complete state and reserve its full candidate allowance.
  var requiresFullContext = false
  /// The kept-cache partition (`prompt_cache_key`, `cache_salt`;
  /// specs/orvlet-engine-cache-and-reasoning.md). Requests of different partitions never share a prefix.
  public var cachePartition = PromptCachePartition.forCaller(key: nil, salt: nil)
  /// The local runtime's per-request allowance to use the automatic disk tier. Missing or malformed
  /// values never enable persistence; temporary sessions keep this false in the runtime adapter.
  public var automaticPromptCacheEligible = false
  /// A one-shot side request (title, summary, classifier; row 2228/2287): it never takes, replaces or
  /// evicts a kept conversation cache and keeps none of its own.
  public var oneShot = false
  /// Row 2765 (`orvlet_draft_training_excluded`): true for private, ephemeral, redacted, or phone-local
  /// chats that must never be recorded into the idle draft-head training corpus.
  public var draftTrainingExcluded = false
  /// `orvlet_compaction`: this request may fold older turns into a memory note instead of being
  /// refused when it overflows the window (specs/orvlet-engine.md, row 2017).
  public var compactionRequested = false
  /// `orvlet_research`: server-run web search and page reads for this request (row 2021).
  public var researchRequested = false
  /// Set when the request carries the server's research context.
  var researchContext = false
  /// Thinking asked for (`chat_template_kwargs.enable_thinking`, `reasoning_effort`); nil keeps it off.
  public var thinking: Bool?
  /// `orvlet_speculation` (row 2585): the agent's saved speculation choice for this request. `auto`
  /// keeps whatever the model was loaded with; `off` disables speculation for this request; `self`
  /// proposes with GGUF n-gram self-speculation even when the model was loaded without it. A choice
  /// that needs a draft model or MTP head cannot be switched per request: those weights are part of
  /// the load, so `auto` keeps them.
  var speculationRequest: NativeGGUFSelfSpeculation.Request = .auto
  /// `orvlet_lookaside_candidates` (row 2357): bounded token-id snippets from the workspace lookaside
  /// store, proposed by the engine's speculative verifier. Malformed or oversized input is dropped.
  var lookasideCandidates: [[Int32]]? = nil
  var lookasidePreparationLease: String? = nil
  var lookasideRequestBinding: String? = nil
  /// `chat_template_kwargs.force_nonempty_content` (default true): a reply that ends inside or right after its reasoning with an
  /// empty answer carries the reasoning text as `content` on the OpenAI chat route (row 2261).
  public var forceNonemptyContent = true
  /// The `reasoning_effort` sent, if any; Harmony models render it (specs/orvlet-engine-harmony-and-tokenizer-repairs.md).
  public var reasoningEffort: String?
  /// Un-collapsed reasoning effort level (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)
  /// preserved for activation-steered models (`raon1_mini`) that distinguish `xhigh` and `max` from `high`.
  public var rawReasoningEffort: String? = nil
  /// Whether the control route may end this request's reasoning early (`reasoning_control`).
  public var reasoningControl = true
  /// TensorFold row 1703: reasoning token cap (`thinking_budget`), answer reserve (`thinking_reserve`)
  /// and 32-gram Wyhash verbatim reasoning loop detector (`loop_guard`).
  public var thinkingBudget: Int? = nil
  public var thinkingReserve: Int? = nil
  public var loopGuard = false
  /// Optional per-request VLM visual token ceiling (`max_image_tokens`, 64...16384;
  /// specs/vision-ocr-preset-and-gguf-batching.md).
  public var maxImageTokens: Int? = nil
  /// Row 3084: opt-in fuzzy word-level loop guard (`reasoning_loop`: off, stop or conclude).
  public var reasoningLoop: ReasoningLoopMode = .off
  /// Row 3454: blocks premature EOS inside an unclosed `<think>` span (`strict_thinking`, or CLI `--strict-thinking`).
  public var strictThinking: Bool? = nil
  var effectiveStrictThinking: Bool {
    StrictThinkingEosGuard.resolveEnabled(requestOverride: strictThinking)
  }
  /// Replaces the response format's system instruction; empty adds none (typed decisions, which
  /// write their own instruction so every scored option sees the same prompt).
  public var formatInstruction: String?
  /// A raw completion's prompt (`/v1/completions`), tokenized as sent without a chat template
  /// (specs/orvlet-engine-runtime-parity.md, "Raw completions"). `messages` then holds the prompt as
  /// one user message, for admission estimates only.
  public var rawPrompt: String?
  /// Structured Fill-in-the-Middle prompt (`/v1/fim/completions`, `specs/orvlet-engine-wisp21-eagle3.md`),
  /// assembled into exact neutralized token IDs by the runtime tokenizer.
  public var fimPrompt: LocalFIMPromptSpec? = nil
  /// Request-local original text used only as target-verified draft proposals.
  public var prediction: String?
  /// Stream prompt-processing progress (`return_progress`; streamed OpenAI chat and completions only).
  public var returnProgress = false
  /// Stream model-load events while this request's model loads (`return_load_progress`; streamed
  /// OpenAI chat only; specs/orvlet-engine-load-progress.md).
  public var returnLoadProgress = false
  /// `logit_bias`, `banned_strings` and `token_healing` (specs/orvlet-engine-sampling-controls.md).
  public var controls = LocalSamplingControls()
  /// A request-local llama.cpp-style adapter selection (`lora`; specs/orvlet-engine-lora-adapters.md).
  /// nil keeps the profile the host would otherwise choose; an empty array disables every adapter.
  var lora: [EngineLoraAdapterScale]?
  /// True for requests that arrived through the local HTTP listener, which inherit the process-wide
  /// `/lora-adapters` defaults. Control-channel and in-process callers keep their load profile.
  var appliesAPIAdapterDefaults = EngineLoraAdapterScope.localHTTP

  var needsToolProtocol: Bool {
    !tools.isEmpty || messages.contains { $0.role == .tool || !$0.toolCalls.isEmpty }
  }
  /// Tools and stop sequences need the engine's own generation loop; the
  /// Foundation Models bridge offers neither to a client.
  var needsDirectGeneration: Bool {
    needsToolProtocol || !stop.isEmpty || responseFormat != nil || logprobs != nil || thinking == true
      || rawPrompt != nil || fimPrompt != nil || !controls.isEmpty
  }
  var enabledTools: [LocalToolDefinition] {
    switch toolChoice {
    case .none: []
    case .named(let name): tools.filter { $0.name == name }
    default: tools
    }
  }
  // Tool choice controls definitions for the next response, never the retained
  // calls/results in history. Avoid adding competing system instructions on a
  // result-only continuation; validate every generated call against this choice.
  var policyInstruction: String? {
    var parts: [String] = []
    switch toolChoice {
    case .required: parts.append("For this response, call at least one of the provided tools.")
    case .named(let name): parts.append("For this response, call the provided tool \(name).")
    case .none, .auto: break
    }
    if !parallelTools && toolChoice != .none { parts.append("Make at most one tool call in this response.") }
    if let responseFormat {
      let instruction = formatInstruction ?? responseFormat.instruction(thinking: thinking == true)
      if !instruction.isEmpty { parts.append(instruction) }
    }
    return parts.isEmpty ? nil : parts.joined(separator: " ")
  }

  /// Validate proposals as a complete batch before exposing any call to a client.
  /// A failed choice or malformed output is never replaced with an invented call.
  func validateCompletion(_ completion: LocalChatCompletion) throws {
    guard completion.text.utf8.count <= LocalAPIRequest.maximumResponseBytes, completion.promptTokens >= 0, completion.outputTokens >= 0,
      ["stop", "length", "tool_calls", "tool_call_in_reasoning"].contains(completion.finishReason),
      completion.toolCalls.count <= (parallelTools ? 8 : 1) else { throw outputError("Invalid or oversized model completion.") }
    let names = Set(enabledTools.map(\.name))
    var ids = Set(messages.flatMap(\.toolCalls).map(\.id))
    for call in completion.toolCalls {
      guard names.contains(call.name), LocalAPIRequest.validID(call.id), ids.insert(call.id).inserted else {
        let undeclared = completion.toolCalls.map(\.name).filter { !names.contains($0) }
        throw outputError("The model proposed an undeclared tool or duplicate call identity.",
          undeclaredToolNames: undeclared)
      }
      do { _ = try LocalAPIRequest.arguments(call.arguments) }
      catch { throw outputError("The model produced invalid tool arguments.") }
      if let tool = enabledTools.first(where: { $0.name == call.name }), tool.strict {
        guard (try? StructuredSchema(json: tool.parameters))?.validate(text: call.arguments) == true else {
          throw outputError("The model's arguments for the strict tool \(call.name) do not match its schema. No tool call was returned.")
        }
      }
    }
    // Structured output is complete JSON only when generation ended normally (not at the length limit).
    if let responseFormat, completion.finishReason == "stop", completion.toolCalls.isEmpty {
      guard responseFormat.validate(text: completion.text) else {
        if case .regex = responseFormat { throw outputError("The model's answer does not match the requested regular expression (guided_regex).") }
        throw outputError("The model's answer does not match the requested JSON format.")
      }
    }
    guard completion.toolCalls.isEmpty == (completion.finishReason != "tool_calls") else {
      throw outputError("The model returned tool calls without a complete tool turn.")
    }
    // An answer stopped by a sequence ends before it, and no answer carries one.
    let stops = LocalStopSequences(stop)
    guard stops.firstMatch(in: completion.text) == nil,
      completion.stopSequence.map({ stops.sequences.contains($0) && completion.finishReason == "stop" }) ?? true else {
      throw outputError("The model's answer does not end at the requested stop sequence.")
    }
    if completion.finishReason != "length", completion.toolCalls.isEmpty {
      switch toolChoice {
      case .required, .named: throw outputError("The model did not make the requested tool call. Retry or choose a stronger tool-capable model.")
      default: break
      }
    }
  }

  private func outputError(_ message: String, undeclaredToolNames: [String] = []) -> CoreFailure {
    CoreFailure(code: "provider_failure", message: message, undeclaredToolNames: undeclaredToolNames)
  }
}

enum LocalAPIInputError: Error, CustomStringConvertible {
  case invalid(String)
  var description: String { switch self { case .invalid(let message): message } }
}

/// Both dialects normalize here, so validation, limits and correlation cannot
/// drift between them. Images outside user messages, remote image URLs and custom tools are refused;
/// their meaning is never silently stripped to obtain a text-only request.
struct LocalAPIRequest: Sendable {
  let model: String?
  var inference: LocalInferenceRequest
  let stream: Bool
  let includeUsage: Bool

  /// Sized for agent clients. Claude Code, Codex and OpenCode send the whole
  /// conversation, every tool schema and a max_tokens of 32000 or more on every
  /// turn, whatever the model. The endpoint used to refuse more than 4096 output
  /// tokens, 128 messages, 192 KiB of request or 32 KiB of tool arguments, so an
  /// agent's first request was a 400. The model's context window, checked after
  /// tokenizing, is the real bound; these only stop a malformed request from
  /// exhausting memory.
  static let maximumBodyBytes = 8 * 1024 * 1024
  static let maximumMessages = 4096
  /// Messages after Anthropic tool_result blocks become separate tool turns.
  static let maximumTurns = 16_384
  static let maximumTools = 256
  static let maximumOutputTokens = 1_048_576
  static let maximumArgumentBytes = 1024 * 1024
  static let maximumResponseBytes = 4 * 1024 * 1024

  /// How many tokens a response may use: what the client asked for, or the rest
  /// of the window when it asked for nothing, and never more than the window
  /// leaves after the prompt. A request larger than that is clamped rather than
  /// refused; an answer that reaches the clamp reports finish_reason "length".
  static func outputTokens(requested: Int?, promptTokens: Int, contextTokens: Int, requiresFullContext: Bool = false) throws -> Int {
    let available = contextTokens - promptTokens
    if requiresFullContext, available < (requested ?? 1) {
      throw CoreFailure(code: "context_too_large", message: "System One requires the complete prompt and candidate allowance to fit the context window. Shorten the state or load a longer context; input was not truncated.",
        promptTokens: promptTokens, contextTokens: contextTokens)
    }
    guard available > 0 else {
      throw CoreFailure(code: "context_too_large", message: "The conversation and tool schemas use \(promptTokens) tokens of this model's \(contextTokens)-token context window, leaving no room for a response. Shorten them; tool history was not discarded.",
        promptTokens: promptTokens, contextTokens: contextTokens)
    }
    return min(requested ?? available, available)
  }

  init(body: Data, anthropic: Bool) throws {
    // Inline images/audio may take the body up to 40 MiB; the rest stays within 8 MiB (vision/audio specs).
    guard body.count <= EngineImageLimits.maximumChatBodyBytes else { throw Self.invalid("The request exceeds 40 MiB. Send less inline media or shorten the conversation.") }
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
      let rawMessages = object["messages"] as? [[String: Any]], !rawMessages.isEmpty, rawMessages.count <= Self.maximumMessages else {
      throw Self.invalid("A JSON body with 1–\(Self.maximumMessages) messages is required.")
    }
    // Counted before any image is decoded (specs/orvlet-engine-vision.md, "Limits").
    try EngineImageInput.checkImageCount(rawMessages, system: anthropic ? object["system"] : nil)
    try Self.validateOptions(object, anthropic: anthropic)
    // Deferred tools (row 2545): tool_reference parts name the deferred tools to expand; they are
    // replaced by a short text note so the history stays well formed.
    var referenced = Set<String>()
    let scanned = rawMessages.map { Self.rewriteReferences($0, into: &referenced) }
    let rawTools: [ChatTemplateJSON]? = {
      guard Self.present(object["tools"]) != nil,
        let ordered = try? ChatTemplateJSONReader.parse(body),
        case .array(let items) = ordered["tools"] else { return nil }
      return items
    }()
    let declared = try Self.tools(object["tools"], rawTools: rawTools, anthropic: anthropic)
    let known = Set(declared.map(\.name))
    if let unknown = referenced.subtracting(known).sorted().first {
      throw Self.invalid("tool_reference names \(unknown), which is not declared in tools. Declare the tool (with defer_loading) before referencing it.")
    }
    let tools = declared.filter { !$0.deferred || referenced.contains($0.name) }
    let choice = try Self.choice(object["tool_choice"], tools: tools, anthropic: anthropic)
    var parallel = try Self.boolean(object["parallel_tool_calls"], name: "parallel_tool_calls") ?? true
    if anthropic, let selection = object["tool_choice"] as? [String: Any],
      let disabled = try Self.boolean(selection["disable_parallel_tool_use"], name: "disable_parallel_tool_use") {
      parallel = !disabled
    }
    var messages: [LocalChatMessage] = []
    let budget = EngineImageBudget()
    if anthropic, let system = Self.present(object["system"]) {
      try EngineImageInput.refuseOutsideUser(system, role: "system")
      try EngineImageInput.refuseAudioOutsideUser(system, role: "system")
      messages.append(.init(role: .system, content: try Self.text(system)))
    }
    for message in scanned {
      if anthropic { messages += try Self.anthropicMessage(message, budget: budget) }
      else { messages.append(try Self.openAIMessage(message, budget: budget)) }
    }
    messages = EngineImageInput.hoistToolResultImages(messages)
    // `add_generation_prompt: true` (OpenAI route) says a final assistant message is a completed turn
    // to read, not a prefill to continue: what a safety classifier such as Llama Guard needs to rate
    // an agent's reply (specs/meta-open-models.md, "Llama Guard").
    let completedAssistant = try anthropic ? false
      : (Self.boolean(object["add_generation_prompt"], name: "add_generation_prompt") ?? false)
    try Self.validateHistory(messages, finalAssistantCompleted: completedAssistant)
    try EngineImageInput.validate(messages, bodyBytes: body.count)
    model = object["model"] as? String
    stream = try Self.boolean(object["stream"], name: "stream") ?? false
    includeUsage = anthropic || ((object["stream_options"] as? [String: Any])?["include_usage"] as? Bool ?? false)
    var inference = LocalInferenceRequest(messages: messages, tools: tools, toolChoice: choice, parallelTools: parallel,
      maxTokens: object["max_tokens"] as? Int ?? object["max_completion_tokens"] as? Int,
      temperature: object["temperature"] as? Double,
      stop: try Self.stopSequences(object[anthropic ? "stop_sequences" : "stop"], anthropic: anthropic))
    inference.excludeThinkingBlocks = try Self.boolean(object["exclude_thinking_blocks"], name: "exclude_thinking_blocks")
    inference.sampling = try Self.sampling(object)
    inference.responseFormat = try Self.responseFormat(object, anthropic: anthropic)
    if !anthropic {
      if let value = object["constrained_mode"] {
        guard let name = value as? String, let mode = NativeDraftConditionedDecoding.Mode(rawValue: name) else {
          throw Self.invalid("constrained_mode must be direct or draft-conditioned.")
        }
        inference.constrainedMode = mode
      }
      if let maximum = try Self.integer(object, "draft_max_tokens", 1...1024) {
        inference.draftMaxTokens = Int(maximum)
      }
      if object["copyProposalInjection"] is NSNull {
        throw Self.invalid("copyProposalInjection must be a boolean.")
      }
      inference.copyProposalInjection = try Self.boolean(object["copyProposalInjection"], name: "copyProposalInjection")
    }
    // guided_regex (vLLM's field): the whole answer matches a regular expression.
    if let pattern = Self.present(object["guided_regex"]) {
      guard !anthropic else { throw Self.invalid("guided_regex is available on /v1/chat/completions and /v1/completions.") }
      guard let text = pattern as? String else { throw Self.invalid("guided_regex must be a string.") }
      guard inference.responseFormat == nil else { throw Self.invalid("guided_regex cannot be combined with response_format.") }
      // The syntax is checked here (linear); the automaton is built off the cooperative pool before
      // generation (RegexGrammar.prepare).
      _ = try RegexGrammar.syntax(text)
      inference.responseFormat = .regex(pattern: text)
    }
    inference.logprobs = try Self.logprobs(object, anthropic: anthropic)
    inference.prediction = try Self.prediction(object, anthropic: anthropic)
    if anthropic {
      let thinking = try Self.anthropicThinking(object, maxTokens: inference.maxTokens)
      inference.thinking = thinking.on
      inference.thinkingBudget = thinking.budget
    }
    if inference.responseFormat != nil, !inference.enabledTools.isEmpty {
      throw Self.invalid("Structured output cannot be combined with enabled tools: the answer is constrained to JSON from its first token, so no tool could be called. Send tools and the response format in separate requests, or set tool_choice to none.")
    }
    if case .regex = inference.responseFormat, inference.logprobs != nil {
      throw Self.invalid("logprobs is not supported together with guided_regex.")
    }
    inference.cachePartition = try Self.cachePartition(object)
    inference.ttlSeconds = try Self.ttl(object) ?? Self.promptCacheRetentionSeconds(object)
    let automaticCacheEligibility = object["orvlet_prompt_cache_eligible"]
    guard !(automaticCacheEligibility is NSNull) else {
      throw Self.invalid("orvlet_prompt_cache_eligible must be a boolean.")
    }
    inference.automaticPromptCacheEligible = try Self.boolean(automaticCacheEligibility,
      name: "orvlet_prompt_cache_eligible") ?? false
    if object["orvlet_one_shot"] is NSNull { throw Self.invalid("orvlet_one_shot must be a boolean.") }
    inference.oneShot = try Self.boolean(object["orvlet_one_shot"], name: "orvlet_one_shot") ?? false
    if inference.oneShot { inference.automaticPromptCacheEligible = false }
    if object["orvlet_draft_training_excluded"] is NSNull {
      throw Self.invalid("orvlet_draft_training_excluded must be a boolean.")
    }
    inference.draftTrainingExcluded = try Self.boolean(
      object["orvlet_draft_training_excluded"], name: "orvlet_draft_training_excluded") ?? false
    if object["orvlet_compaction"] is NSNull { throw Self.invalid("orvlet_compaction must be a boolean.") }
    inference.compactionRequested = try Self.boolean(object["orvlet_compaction"], name: "orvlet_compaction") ?? false
    if object["orvlet_research"] is NSNull { throw Self.invalid("orvlet_research must be a boolean.") }
    inference.researchRequested = try Self.boolean(object["orvlet_research"], name: "orvlet_research") ?? false
    if object["orvlet_speculation"] is NSNull { throw Self.invalid("orvlet_speculation must be auto, off or self.") }
    if let raw = Self.present(object["orvlet_speculation"]) {
      guard let text = raw as? String, let request = NativeGGUFSelfSpeculation.Request(rawValue: text) else {
        throw Self.invalid("orvlet_speculation must be auto, off or self.")
      }
      inference.speculationRequest = request
    }
    inference.lookasideCandidates = Self.lookasideCandidates(object["orvlet_lookaside_candidates"])
    if let lease = object["orvlet_lookaside_preparation"] as? String, !lease.isEmpty, lease.utf8.count <= 4096 {
      inference.lookasidePreparationLease = lease
      inference.lookasideRequestBinding = try NativeLookasidePreparationAuthority.requestBinding(object)
    }
    if !anthropic, let value = Self.present(object["n_keep"]) {
      guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue == number.doubleValue.rounded(), (-1...1_048_576).contains(number.intValue) else {
        throw Self.invalid("n_keep must be an integer from -1 to 1048576.")
      }
      inference.nKeep = number.intValue
    }
    if let maxImage = try Self.integer(
      object, "max_image_tokens",
      Double(NativeLoadProfile.maxImageTokensRange.lowerBound)...Double(NativeLoadProfile.maxImageTokensRange.upperBound)
    ) {
      inference.maxImageTokens = Int(maxImage)
    }
    if !anthropic {
      inference.thinking = try Self.thinking(object)
      inference.reasoningEffort = try Self.normalizedReasoningEffort(object["reasoning_effort"])
      inference.rawReasoningEffort = try Self.preservedReasoningEffort(object["reasoning_effort"])
      inference.reasoningControl = try Self.boolean(object["reasoning_control"], name: "reasoning_control") ?? true
      if let tb = try Self.integer(object, "thinking_budget", 1...Double(Self.maximumOutputTokens)) {
        inference.thinkingBudget = Int(tb)
      }
      if let tr = try Self.integer(object, "thinking_reserve", 0...Double(Self.maximumOutputTokens)) {
        inference.thinkingReserve = Int(tr)
      }
      inference.loopGuard = try Self.boolean(object["loop_guard"], name: "loop_guard") ?? false
      if let raw = Self.present(object["reasoning_loop"]) {
        guard let text = raw as? String, let mode = ReasoningLoopMode(rawValue: text) else {
          throw Self.invalid("reasoning_loop must be off, stop or conclude.")
        }
        inference.reasoningLoop = mode
      }
      if object["strict_thinking"] is NSNull {
        throw Self.invalid("strict_thinking must be a boolean.")
      }
      inference.strictThinking = try Self.boolean(object["strict_thinking"], name: "strict_thinking")
      if let kwargs = Self.present(object["chat_template_kwargs"]) as? [String: Any] {
        inference.forceNonemptyContent = try Self.boolean(kwargs["force_nonempty_content"], name: "force_nonempty_content") ?? true
      }
      if inference.thinking == nil && (inference.thinkingBudget != nil || (inference.thinkingReserve ?? 0) > 0) {
        inference.thinking = true
      }
      inference.returnProgress = try Self.boolean(object["return_progress"], name: "return_progress") ?? false
      if inference.returnProgress, !stream {
        throw Self.invalid("return_progress needs stream: true; progress is reported in the stream.")
      }
      inference.returnLoadProgress = try Self.boolean(object["return_load_progress"], name: "return_load_progress") ?? false
      if inference.returnLoadProgress, !stream {
        throw Self.invalid("return_load_progress needs stream: true; load progress is reported in the stream.")
      }
      // Row 2210: thinking and structured output may be combined. The reasoning runs free and the
      // answer is constrained from the model's closing reasoning delimiter on
      // (specs/orvlet-engine-structured-output.md, "Thinking and structured output").
      if inference.thinking == true, inference.logprobs != nil {
        throw Self.invalid("logprobs is not supported while thinking. Turn thinking off for this request.")
      }
    } else if Self.present(object["reasoning_control"]) != nil || Self.present(object["reasoning_effort"]) != nil
      || Self.present(object["chat_template_kwargs"]) != nil {
      throw Self.invalid("reasoning_control, reasoning_effort and chat_template_kwargs are available on /v1/chat/completions only.")
    }
    inference.controls = try LocalSamplingControls.parse(object, route: anthropic ? .messages : .chat)
    try inference.controls.validate(inference)
    if anthropic {
      guard object["lora"] == nil else { throw Self.invalid("lora is available on /v1/chat/completions and /v1/completions.") }
    } else {
      inference.lora = try EngineLoraAdaptersAPI.requestSelection(in: object)
    }
    try NativeDraftConditionedDecoding.validate(inference)
    self.inference = inference
  }

  /// `prompt_cache_key` (OpenAI) and `cache_salt` (vMLX) name the kept-cache partition
  /// (specs/orvlet-engine-cache-and-reasoning.md, "Prompt cache partitions").
  static func cachePartition(_ object: [String: Any]) throws -> PromptCachePartition {
    func value(_ name: String) throws -> String? {
      guard let raw = present(object[name]) else { return nil }
      guard let text = raw as? String, PromptCachePartition.validValue(text) else {
        throw invalid("\(name) must be a string of 1–256 bytes without control characters.")
      }
      return text
    }
    return PromptCachePartition.forCaller(key: try value("prompt_cache_key"), salt: try value("cache_salt"))
  }

  /// Normalizes OpenAI-compatible `reasoning_effort` values, accepting builtin provider template
  /// aliases (`"off"` -> `"none"`, `"xhigh"` / `"max"` -> `"high"`) alongside standard levels.
  static func normalizedReasoningEffort(_ raw: Any?, fieldName: String = "reasoning_effort") throws -> String? {
    guard let effort = try preservedReasoningEffort(raw, fieldName: fieldName) else { return nil }
    switch effort {
    case "xhigh", "max":
      return "high"
    default:
      return effort
    }
  }

  /// Preserves distinct effort levels (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)
  /// with only `"off"` normalized to `"none"`, for models whose steering schedules distinguish
  /// `xhigh` and `max` from `high` (`specs/orvlet-engine-raon1-mini.md`).
  static func preservedReasoningEffort(_ raw: Any?, fieldName: String = "reasoning_effort") throws -> String? {
    guard let value = present(raw) else { return nil }
    guard let effort = value as? String else {
      throw invalid("\(fieldName) must be none, off, minimal, low, medium, high, xhigh or max.")
    }
    switch effort {
    case "none", "minimal", "low", "medium", "high", "xhigh", "max":
      return effort
    case "off":
      return "none"
    default:
      throw invalid("\(fieldName) must be none, off, minimal, low, medium, high, xhigh or max.")
    }
  }

  /// OpenAI-compatible thinking switches: `chat_template_kwargs.enable_thinking` (MLX LM, vLLM, oMLX)
  /// and `reasoning_effort` (`none`/`off` off; `minimal`, `low`, `medium`, `high`/`xhigh` on). Nil
  /// when neither is sent (thinking stays off).
  static func thinking(_ object: [String: Any]) throws -> Bool? {
    var flag: Bool?
    if let kwargs = present(object["chat_template_kwargs"]) {
      guard let kwargs = kwargs as? [String: Any], Set(kwargs.keys).isSubset(of: ["enable_thinking", "force_nonempty_content"]) else {
        throw invalid("chat_template_kwargs supports only enable_thinking and force_nonempty_content; other template arguments are not applied by the local engine.")
      }
      flag = try boolean(kwargs["enable_thinking"], name: "enable_thinking")
    }
    if let effort = try normalizedReasoningEffort(object["reasoning_effort"]) {
      let on = effort != "none"
      if let flag, flag != on {
        throw invalid("chat_template_kwargs.enable_thinking and reasoning_effort disagree.")
      }
      flag = on
    }
    if flag == nil, let topLevel = try boolean(object["enable_thinking"], name: "enable_thinking") {
      flag = topLevel
    }
    return flag
  }

  /// Anthropic `thinking`: `{type: enabled, budget_tokens}` or `{type: adaptive}` turn reasoning on
  /// for this request; `{type: disabled}`, `{type: between_tools}`, or absent leaves initial thinking
  /// off (row 2204, specs/orvlet-engine-cache-and-reasoning.md). A budget must leave room for the answer.
  static func anthropicThinking(_ object: [String: Any], maxTokens: Int?) throws -> (on: Bool?, budget: Int?) {
    guard let value = present(object["thinking"]) else { return (nil, nil) }
    guard let thinking = value as? [String: Any], let type = thinking["type"] as? String else {
      throw invalid("thinking must be an object with a type.")
    }
    switch type {
    case "disabled", "between_tools":
      guard Set(thinking.keys) == ["type"] else { throw invalid("thinking of type \(type) takes no other fields.") }
      return (false, nil)
    case "adaptive":
      guard Set(thinking.keys) == ["type"] else {
        throw invalid("thinking of type adaptive takes no other fields; put output_config.effort on the request instead.")
      }
      return (true, nil)
    case "enabled":
      guard Set(thinking.keys).isSubset(of: ["type", "budget_tokens"]), let raw = thinking["budget_tokens"] else {
        throw invalid("thinking of type enabled requires budget_tokens.")
      }
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.rounded() == number.doubleValue, number.doubleValue >= 1,
        number.doubleValue <= Double(maximumOutputTokens) else {
        throw invalid("thinking.budget_tokens must be a positive integer.")
      }
      if let maxTokens, number.intValue >= maxTokens {
        throw invalid("thinking.budget_tokens must be smaller than max_tokens.")
      }
      return (true, number.intValue)
    default:
      throw invalid("thinking type must be enabled, adaptive, disabled or between_tools.")
    }
  }

  /// OpenAI `response_format`; Anthropic `output_config.format` (and the deprecated `output_format`).
  static func responseFormat(_ object: [String: Any], anthropic: Bool) throws -> LocalResponseFormat? {
    if anthropic {
      if let format = present(object["response_format"]) {
        guard let format = format as? [String: Any], format.count == 1, format["type"] as? String == "text" else {
          throw invalid("Use output_config.format for structured output on /v1/messages.")
        }
      }
      var formats: [Any] = []
      if let config = present(object["output_config"]) {
        guard let config = config as? [String: Any], Set(config.keys).isSubset(of: ["format"]) else {
          throw invalid("Only output_config.format is supported; other output_config settings are not applied by the local engine.")
        }
        if let format = present(config["format"]) { formats.append(format) }
      }
      if let format = present(object["output_format"]) { formats.append(format) }
      guard formats.count <= 1 else { throw invalid("Send output_config.format or output_format, not both.") }
      guard let format = formats.first else { return nil }
      guard let format = format as? [String: Any], format["type"] as? String == "json_schema",
        Set(format.keys).isSubset(of: ["type", "schema"]), let schema = format["schema"] else {
        throw invalid("The output format must be {\"type\": \"json_schema\", \"schema\": {...}}.")
      }
      return .jsonSchema(schema: try schemaText(schema))
    }
    guard let format = present(object["response_format"]) else { return nil }
    guard let format = format as? [String: Any] else { throw invalid("response_format must be an object.") }
    switch format["type"] as? String {
    case "text":
      guard format.count == 1 else { throw invalid("response_format of type text takes no other fields.") }
      return nil
    case "json_object":
      guard format.count == 1 else { throw invalid("response_format of type json_object takes no other fields.") }
      return .jsonObject
    case "json_schema":
      guard Set(format.keys).isSubset(of: ["type", "json_schema"]), let definition = format["json_schema"] as? [String: Any],
        Set(definition.keys).isSubset(of: ["name", "description", "schema", "strict"]) else {
        throw invalid("response_format json_schema must be {\"type\": \"json_schema\", \"json_schema\": {\"name\", \"schema\", \"strict\"}}.")
      }
      _ = try boolean(definition["strict"], name: "strict")
      if let name = present(definition["name"]), !(name is String) { throw invalid("json_schema.name must be a string.") }
      guard let schema = present(definition["schema"]) else { throw invalid("response_format json_schema requires json_schema.schema.") }
      return .jsonSchema(schema: try schemaText(schema))
    default:
      throw invalid("response_format type must be text, json_object or json_schema.")
    }
  }

  /// The canonical text of a schema, after checking it compiles in the supported subset.
  static func schemaText(_ schema: Any) throws -> String {
    guard JSONSerialization.isValidJSONObject(schema) || schema is NSNumber,
      let data = try? JSONSerialization.data(withJSONObject: schema, options: [.sortedKeys, .withoutEscapingSlashes, .fragmentsAllowed])
    else { throw invalid("The JSON Schema must be an object.") }
    _ = try StructuredSchema(json: data)
    return String(decoding: data, as: UTF8.self)
  }

  /// OpenAI `logprobs` and `top_logprobs` (0…20). The Anthropic API has no log-probabilities.
  static func logprobs(_ object: [String: Any], anthropic: Bool) throws -> Int? {
    let enabled = try boolean(object["logprobs"], name: "logprobs") ?? false
    let top = present(object["top_logprobs"])
    if anthropic {
      guard !enabled, top == nil else { throw invalid("logprobs is not available on /v1/messages; use /v1/chat/completions.") }
      return nil
    }
    guard let top else { return enabled ? 0 : nil }
    guard let number = top as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.rounded() == number.doubleValue,
      (0...20).contains(number.doubleValue) else { throw invalid("top_logprobs must be an integer from 0 to 20.") }
    guard enabled else { throw invalid("top_logprobs requires logprobs: true.") }
    return number.intValue
  }

  private static func number(_ object: [String: Any], _ key: String, _ range: ClosedRange<Double>) throws -> Double? {
    guard let value = present(object[key]) else { return nil }
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite,
      range.contains(n.doubleValue) else {
      throw invalid("\(key) must be a number from \(range.lowerBound) to \(range.upperBound).")
    }
    return n.doubleValue
  }

  private static func sampling(_ object: [String: Any]) throws -> LocalSampling {
    var sampling = LocalSampling()
    sampling.topP = try number(object, "top_p", 0...1)
    sampling.topK = try integer(object, "top_k", 0...100_000).map { Int($0) }
    sampling.minP = try number(object, "min_p", 0...1)
    sampling.seed = try integer(object, "seed", 0...Double(UInt32.max)).map { UInt64($0) }
    sampling.presencePenalty = try number(object, "presence_penalty", -2...2)
    sampling.frequencyPenalty = try number(object, "frequency_penalty", -2...2)
    sampling.repetitionPenalty = try number(object, "repetition_penalty", 0...10)
    sampling.dryMultiplier = try number(object, "dry_multiplier", 0...100)
    sampling.dryBase = try number(object, "dry_base", 1...10)
    sampling.dryAllowedLength = try integer(object, "dry_allowed_length", 1...1000).map { Int($0) }
    sampling.dryPenaltyLastN = try integer(object, "dry_penalty_last_n", -1...1_048_576).map { Int($0) }
    if let breakers = present(object["dry_sequence_breakers"]) {
      guard let list = breakers as? [String], list.count <= 16, list.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 64 }) else {
        throw invalid("dry_sequence_breakers must be at most 16 non-empty strings of at most 64 bytes.")
      }
      sampling.drySequenceBreakers = list
    }
    return sampling
  }

  private static func integer(_ object: [String: Any], _ key: String, _ range: ClosedRange<Double>) throws -> Double? {
    guard let value = try number(object, key, range) else { return nil }
    guard value.rounded() == value else { throw invalid("\(key) must be an integer.") }
    return value
  }

  func resolveModel(from identifiers: [String]) -> ModelResolution {
    resolveModel(in: identifiers.map { LocalModelListing(id: $0, loaded: true) })
  }

  /// A named model must be listed; it need not be loaded, since naming it
  /// loads it. A request naming none gets the first loaded model.
  func resolveModel(in listing: [LocalModelListing]) -> ModelResolution {
    // With nothing listed, a named model is "none loaded", not "unknown": the
    // unknown reply lists what is served, and that list would be empty.
    guard !listing.isEmpty else { return .noneLoaded }
    guard let model, !model.isEmpty else {
      return listing.first(where: \.loaded).map { .resolved($0.id) } ?? .unnamed
    }
    return listing.contains { $0.id == model } ? .resolved(model) : .unknown(model)
  }

  /// Row 2927: a task preset's `prompt_cache_retention` fills `ttl` only when the request
  /// did not set `ttl`. A slot that is already resident keeps its own residency.
  static func promptCacheRetentionSeconds(_ object: [String: Any]) -> Int? {
    guard let raw = present(object["prompt_cache_retention"]) as? String else { return nil }
    switch raw {
    case "5m": return 300
    case "1h": return 3600
    default: return nil
    }
  }

  /// The optional `ttl` extension field: an integer from 0 to 86,400 seconds.
  static func ttl(_ object: [String: Any]) throws -> Int? {
    guard let value = present(object["ttl"]) else { return nil }
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue.isFinite, number.doubleValue.rounded() == number.doubleValue,
      Double(EngineSlotResidency.secondsRange.lowerBound)...Double(EngineSlotResidency.secondsRange.upperBound) ~= number.doubleValue else {
      throw invalid("ttl must be a whole number of seconds from 0 to 86400.")
    }
    return number.intValue
  }

  private static func validateOptions(_ object: [String: Any], anthropic: Bool) throws {
    // Each dialect names its stop sequences; the other dialect's name is refused. Anthropic's
    // `thinking` object is parsed below (row 2204); OpenAI's top-level `thinking` is not a field.
    var refused = [anthropic ? "stop" : "stop_sequences", "function_call"]
    if !anthropic { refused.append("thinking") }
    for key in refused where present(object[key]) != nil {
      guard !isNoOp(key, object[key]) else { continue }
      throw invalid("The local API does not support \(key); the setting will not be silently ignored.")
    }
    if let legacy = present(object["functions"]), (legacy as? [Any])?.isEmpty != true {
      throw invalid("Use function tools in tools, not the legacy functions field.")
    }
    for key in ["n"] where present(object[key]) != nil {
      guard let number = object[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue == 1 else { throw invalid("\(key) is not supported with this value.") }
    }
    if let model = present(object["model"]), !(model is String) { throw invalid("model must be a string.") }
    for key in ["max_tokens", "max_completion_tokens"] where present(object[key]) != nil {
      guard let n = object[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
        n.doubleValue.isFinite, n.doubleValue.rounded() == n.doubleValue,
        (1...Double(maximumOutputTokens)).contains(n.doubleValue) else {
        throw invalid("\(key) must be a positive integer. A response is also bounded by the model's context window.")
      }
    }
    if let a = object["max_tokens"] as? Int, let b = object["max_completion_tokens"] as? Int, a != b {
      throw invalid("max_tokens and max_completion_tokens conflict.")
    }
    if let value = present(object["temperature"]) {
      guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
        n.doubleValue.isFinite, (0...2).contains(n.doubleValue) else { throw invalid("temperature must be between 0 and 2.") }
    }
    if let options = present(object["stream_options"]) {
      guard !anthropic, let options = options as? [String: Any], Set(options.keys).isSubset(of: ["include_usage"]) else {
        throw invalid("Only stream_options.include_usage is supported.")
      }
      _ = try boolean(options["include_usage"], name: "include_usage")
    }
  }

  static func prediction(_ object: [String: Any], anthropic: Bool) throws -> String? {
    guard let value = object["prediction"] else { return nil }
    guard !anthropic else { throw invalid("prediction is available only on the OpenAI completion routes.") }
    guard let prediction = value as? [String: Any], Set(prediction.keys) == Set(["type", "content"]),
      prediction["type"] as? String == "content", let content = prediction["content"] as? String,
      !content.isEmpty, content.count <= 32_000, content.utf8.count <= 128_000 else {
      throw invalid("prediction must contain only type: content and a nonempty content string of at most 32000 characters.")
    }
    return content
  }

  /// A value that asks for nothing is not a setting to refuse: an empty stop
  /// list in the other dialect's name, top_p 1 or thinking disabled leave
  /// generation exactly as it is, and agent clients send them on every request.
  private static func isNoOp(_ key: String, _ value: Any?) -> Bool {
    switch key {
    case "stop", "stop_sequences": return (value as? [Any])?.isEmpty == true
    case "top_p":
      guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return false }
      return number.doubleValue == 1
    case "thinking":
      guard let object = value as? [String: Any] else { return false }
      return object.count == 1 && object["type"] as? String == "disabled"
    default: return false
    }
  }

  /// OpenAI takes one string or a list; Anthropic takes a list. At most 16
  /// non-empty sequences of up to 1 KiB each.
  private static func stopSequences(_ value: Any?, anthropic: Bool) throws -> [String] {
    guard let value = present(value) else { return [] }
    let list: [Any]
    if !anthropic, let one = value as? String { list = [one] }
    else if let many = value as? [Any] { list = many }
    else { throw invalid(anthropic ? "stop_sequences must be a list of strings." : "stop must be a string or a list of strings.") }
    guard list.count <= 16 else { throw invalid("At most 16 stop sequences are supported.") }
    return try list.map { item in
      guard let text = item as? String, !text.isEmpty, text.utf8.count <= 1024 else {
        throw invalid("Each stop sequence must be a non-empty string of at most 1 KiB.")
      }
      return text
    }
  }

  /// Replaces `tool_reference` parts (top-level, or inside tool-result content) with a text note and
  /// collects the names (`tool_name`, or `name`).
  static func rewriteReferences(_ message: [String: Any], into names: inout Set<String>) -> [String: Any] {
    func walk(_ value: Any) -> Any {
      if let parts = value as? [Any] {
        return parts.map { part -> Any in
          guard var dict = part as? [String: Any] else { return part }
          if dict["type"] as? String == "tool_reference" {
            let name = (dict["tool_name"] as? String) ?? (dict["name"] as? String) ?? ""
            names.insert(name)
            return ["type": "text", "text": "Tool loaded: \(name)"] as [String: Any]
          }
          if let inner = dict["content"], inner is [Any] { dict["content"] = walk(inner) }
          return dict
        }
      }
      return value
    }
    var copy = message
    if let content = message["content"] { copy["content"] = walk(content) }
    return copy
  }

  private static func tools(_ value: Any?, rawTools: [ChatTemplateJSON]? = nil, anthropic: Bool) throws -> [LocalToolDefinition] {
    guard let value = present(value) else { return [] }
    guard let definitions = value as? [[String: Any]], definitions.count <= maximumTools else { throw invalid("tools must contain at most \(maximumTools) function definitions.") }
    var names = Set<String>()
    return try definitions.enumerated().map { index, item in
      let definition: [String: Any]
      let orderedDefinition: ChatTemplateJSON?
      if anthropic {
        guard item["type"] == nil || item["type"] as? String == "custom" else { throw invalid("Only client-defined function tools are supported.") }
        definition = item
        orderedDefinition = rawTools.flatMap { index < $0.count ? $0[index] : nil }
      } else {
        guard item["type"] as? String == "function", let function = item["function"] as? [String: Any] else {
          throw invalid("Only type:function tools are supported.")
        }
        definition = function
        orderedDefinition = rawTools.flatMap { index < $0.count ? $0[index]["function"] : nil }
      }
      guard let name = definition["name"] as? String, validName(name), names.insert(name).inserted else { throw invalid("Tool names must be unique, 1–64 ASCII letters, digits, underscores or hyphens.") }
      let strict = try boolean(definition["strict"], name: "strict") == true
      if let description = present(definition["description"]), !(description is String) { throw invalid("Tool descriptions must be strings.") }
      let key = anthropic ? "input_schema" : "parameters"
      let schema: Data
      if definition[key] == nil {
        schema = Data(#"{"type":"object","properties":{}}"#.utf8)
      } else if let orderedSchema = orderedDefinition?[key] {
        schema = try orderedObjectJSON(orderedSchema, maximum: 32_768)
      } else {
        schema = try objectJSON(definition[key], maximum: 32_768)
      }
      let parsed = try JSONSerialization.jsonObject(with: schema) as? [String: Any]
      guard parsed?["type"] as? String == "object" else { throw invalid("Function parameters must be an object schema.") }
      if strict {
        do { _ = try StructuredSchema(json: schema) }
        catch { throw invalid("The strict tool \(name): \(error)") }
      }
      var tool = LocalToolDefinition(name: name, description: definition["description"] as? String ?? "", parameters: schema)
      tool.strict = strict
      tool.deferred = try boolean(definition["defer_loading"] ?? item["defer_loading"], name: "defer_loading") == true
      return tool
    }
  }

  private static func choice(_ value: Any?, tools: [LocalToolDefinition], anthropic: Bool) throws -> LocalToolChoice {
    guard let value = present(value) else { return tools.isEmpty ? .none : .auto }
    let choice: LocalToolChoice
    if anthropic, let object = value as? [String: Any] {
      switch object["type"] as? String {
      case "auto": choice = .auto
      case "none": choice = .none
      case "any": choice = .required
      case "tool":
        guard let name = object["name"] as? String else { throw invalid("tool_choice requires a tool name.") }; choice = .named(name)
      default: throw invalid("Unsupported tool_choice.")
      }
      guard Set(object.keys).isSubset(of: ["type", "name", "disable_parallel_tool_use"]) else { throw invalid("Unsupported tool_choice options.") }
    } else if !anthropic, let name = value as? String {
      switch name { case "auto": choice = .auto; case "none": choice = .none; case "required": choice = .required
      default: throw invalid("Unsupported tool_choice.") }
    } else if !anthropic, let object = value as? [String: Any], object["type"] as? String == "function",
      let function = object["function"] as? [String: Any], let name = function["name"] as? String {
      choice = .named(name)
    } else { throw invalid("Unsupported tool_choice.") }
    switch choice {
    case .required: guard !tools.isEmpty else { throw invalid("Required tool selection needs tools.") }
    case .named(let name): guard tools.contains(where: { $0.name == name }) else { throw invalid("The selected tool is not defined in tools.") }
    default: break
    }
    return choice
  }

  private static func openAIMessage(_ value: [String: Any], budget: EngineImageBudget) throws -> LocalChatMessage {
    let name = value["role"] as? String
    guard let role = (name == "developer" ? "system" : name).flatMap(LocalChatMessage.Role.init(rawValue:)),
      value["function_call"] == nil else { throw invalid("Unsupported message role or legacy function call.") }
    var calls: [LocalToolCall] = []
    if let raw = present(value["tool_calls"]) {
      guard role == .assistant, let raw = raw as? [[String: Any]], !raw.isEmpty, raw.count <= 8 else { throw invalid("Only assistant messages may contain 1–8 tool calls.") }
      calls = try raw.map { call in
        guard call["type"] as? String == "function", let id = call["id"] as? String, validID(id),
          let function = call["function"] as? [String: Any], let name = function["name"] as? String, validName(name),
          let input = function["arguments"] as? String else { throw invalid("Malformed function call.") }
        return .init(id: id, name: name, arguments: try arguments(input))
      }
    }
    // Images and audio are accepted in user messages only (vision/audio input specs).
    var images: [LocalImageInput] = [], videos: [LocalVideoInput] = []
    var audios: [LocalAudioInput] = []
    let content: String
    if role == .tool, present(value["content"]) != nil {
      try EngineImageInput.refuseAudioOutsideUser(value["content"], role: "tool")
      let result = try EngineImageInput.toolResultContent(value["content"], budget: budget)
      content = result.text; images = result.images
    } else if role == .user {
      let parsed = try EngineImageInput.openAIUserContent(value["content"], budget: budget)
      content = parsed.text; images = parsed.images; videos = parsed.videos
      audios = parsed.audio.map { [$0] } ?? []
    } else {
      try EngineImageInput.refuseOutsideUser(value["content"], role: name ?? role.rawValue)
      try EngineImageInput.refuseAudioOutsideUser(value["content"], role: name ?? role.rawValue)
      content = !calls.isEmpty && present(value["content"]) == nil ? "" : try text(value["content"])
    }
    let id = value["tool_call_id"] as? String
    guard role == .tool ? (id.map(validID) == true) : value["tool_call_id"] == nil else { throw invalid("Tool results require a tool_call_id and the tool role.") }
    var message = LocalChatMessage(role: role, content: content, toolCalls: calls, toolCallID: id)
    message.images = images
    message.videos = videos
    message.audios = audios
    if role == .assistant {
      if let reasoning = present(value["reasoning_content"]) {
        guard let reasoning = reasoning as? String else { throw invalid("reasoning_content must be a string.") }
        message.reasoning = reasoning
      } else if let reasoning = present(value["reasoning"]) {
        guard let reasoning = reasoning as? String else { throw invalid("reasoning must be a string.") }
        message.reasoning = reasoning
      }
    }
    return message
  }

  private static func anthropicMessage(_ value: [String: Any], budget: EngineImageBudget) throws -> [LocalChatMessage] {
    guard let role = (value["role"] as? String).flatMap(LocalChatMessage.Role.init(rawValue:)),
      role == .user || role == .assistant, value["tool_calls"] == nil, value["tool_call_id"] == nil,
      value["function_call"] == nil else { throw invalid("Anthropic messages require user or assistant content blocks.") }
    if let content = value["content"] as? String { return [.init(role: role, content: content)] }
    guard let blocks = value["content"] as? [[String: Any]], !blocks.isEmpty else { throw invalid("Message content must contain text or tool blocks.") }
    var content = "", calls: [LocalToolCall] = [], results: [LocalChatMessage] = []
    var images: [LocalImageInput] = []
    var reasoning = ""
    var sawText = false
    for block in blocks {
      switch block["type"] as? String {
      case "text":
        guard calls.isEmpty, let text = block["text"] as? String else { throw invalid("Text after tool_use is not supported; keep text before tool calls.") }
        content += text; sawText = true
      case "image":
        // Images are accepted in user messages only (specs/orvlet-engine-vision.md).
        guard role == .user else { throw invalid("Images are accepted in user messages only, not in assistant content; they are refused rather than dropped.") }
        guard images.count < EngineImageLimits.maximumImages else { throw invalid("The Orvlet Engine does not support images beyond \(EngineImageLimits.maximumImages) in one request (the whole conversation).") }
        images.append(try EngineImageInput.anthropicImage(block, budget: budget)); sawText = true
      case "tool_use":
        guard role == .assistant, let id = block["id"] as? String, validID(id),
          let name = block["name"] as? String, validName(name) else { throw invalid("Malformed assistant tool_use block.") }
        calls.append(.init(id: id, name: name, arguments: String(decoding: try objectJSON(block["input"], maximum: maximumArgumentBytes), as: UTF8.self)))
      case "tool_result":
        guard role == .user, !sawText, let id = block["tool_use_id"] as? String, validID(id) else { throw invalid("Tool results must precede text in the next user message.") }
        try EngineImageInput.refuseAudioInToolResult(block["content"])
        let result = try EngineImageInput.toolResultContent(block["content"] ?? "", budget: budget)
        var message = LocalChatMessage(role: .tool, content: result.text, toolCallID: id,
          toolResultIsError: try boolean(block["is_error"], name: "is_error") ?? false)
        message.images = result.images
        results.append(message)
      case "thinking":
        // A resent thinking block carries the reasoning the model wrote, under this process's
        // signature; a tampered block is refused rather than rendered (row 2204).
        guard role == .assistant, let text = block["thinking"] as? String,
          let signature = block["signature"] as? String else { throw invalid("Malformed assistant thinking block.") }
        guard EngineThinkingSignature.verify(signature, for: text) else {
          throw invalid("The thinking block signature is not valid. Resend the block exactly as the model returned it.")
        }
        reasoning += text; sawText = true
      case "redacted_thinking":
        guard role == .assistant, let data = block["data"] as? String else { throw invalid("Malformed assistant redacted_thinking block.") }
        // This process's sealed blocks render their reasoning again; a foreign block is accepted as
        // opaque and contributes no text, which is all its owner could render too.
        if let text = EngineThinkingSignature.openRedacted(data) { reasoning += text; sawText = true }
      default: throw invalid("Only text, thinking, redacted_thinking, image, tool_use and text tool_result blocks are supported. Other media must not be dropped.")
      }
    }
    guard calls.count <= 8 else { throw invalid("At most 8 tool calls per assistant turn are supported.") }
    if sawText || !calls.isEmpty || !reasoning.isEmpty {
      var message = LocalChatMessage(role: role, content: content, toolCalls: calls)
      message.images = images
      message.reasoning = reasoning.isEmpty ? nil : reasoning
      results.append(message)
    }
    return results
  }

  private static func validateHistory(_ messages: [LocalChatMessage], finalAssistantCompleted: Bool = false) throws {
    guard messages.count <= maximumTurns else { throw invalid("The conversation has more than \(maximumTurns) messages and tool results.") }
    guard let last = messages.last, last.role == .user || last.role == .tool
      || (finalAssistantCompleted && last.role == .assistant && last.toolCalls.isEmpty) else {
      throw invalid("End the conversation with a user message or completed tool results. Assistant prefills are not supported"
        + " (send add_generation_prompt: true when a final assistant message is a completed turn to answer).")
    }
    var seen = Set<String>(), pending = Set<String>()
    for message in messages {
      if message.role == .tool {
        guard let id = message.toolCallID, pending.remove(id) != nil else { throw invalid("A tool result has no matching pending call, or was provided twice.") }
      } else {
        guard pending.isEmpty else { throw invalid("Provide every pending tool result before the next conversation message.") }
        for call in message.toolCalls {
          guard seen.insert(call.id).inserted else { throw invalid("Tool call IDs must be unique across the conversation.") }
          pending.insert(call.id)
        }
      }
    }
    guard pending.isEmpty else { throw invalid("One or more tool calls have no result.") }
  }

  static func arguments(_ value: String) throws -> String {
    guard value.utf8.count <= maximumArgumentBytes, let decoded = try? JSONSerialization.jsonObject(with: Data(value.utf8)) else { throw invalid("Tool arguments must be a JSON object of at most 1 MiB.") }
    return String(decoding: try objectJSON(decoded, maximum: maximumArgumentBytes), as: UTF8.self)
  }
  static func validName(_ value: String) -> Bool {
    (1...64).contains(value.utf8.count) && value.utf8.allSatisfy { (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 95 || $0 == 45 }
  }
  static func validID(_ value: String) -> Bool {
    (1...128).contains(value.utf8.count) && value.utf8.allSatisfy { (33...126).contains($0) }
  }
  private static func objectJSON(_ value: Any?, maximum: Int) throws -> Data {
    guard let object = value as? [String: Any], validDepth(object), JSONSerialization.isValidJSONObject(object) else { throw invalid("Expected a JSON object with nesting no deeper than 32 levels.") }
    let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
    guard data.count <= maximum else { throw invalid("Tool schema or arguments exceed \(maximum / 1024) KiB.") }
    return data
  }
  /// Preserves client JSON key order for tool parameter schemas (row 2987) with the same depth and
  /// byte limits as `objectJSON`.
  private static func orderedObjectJSON(_ value: ChatTemplateJSON, maximum: Int) throws -> Data {
    guard case .object = value, value.validDepth(maximum: 32) else {
      throw invalid("Expected a JSON object with nesting no deeper than 32 levels.")
    }
    let data = Data(value.compactJSON.utf8)
    guard data.count <= maximum else { throw invalid("Tool schema or arguments exceed \(maximum / 1024) KiB.") }
    return data
  }
  private static func validDepth(_ value: Any, depth: Int = 0) -> Bool {
    guard depth <= 32 else { return false }
    if let object = value as? [String: Any] { return object.values.allSatisfy { validDepth($0, depth: depth + 1) } }
    if let array = value as? [Any] { return array.allSatisfy { validDepth($0, depth: depth + 1) } }
    return true
  }
  private static func text(_ value: Any?) throws -> String {
    if let text = value as? String { return text }
    guard let blocks = value as? [[String: Any]], !blocks.isEmpty else { throw invalid("Content must be text or text blocks.") }
    return try blocks.map {
      guard $0["type"] as? String == "text", let text = $0["text"] as? String else { throw invalid("Only text content is supported. Images and other content must not be dropped.") }; return text
    }.joined()
  }
  /// Row 2357: bounded token ids from the workspace lookaside store. Malformed, out-of-range or
  /// oversized input is dropped silently (no request fails because a proposal was bad).
  private static func lookasideCandidates(_ value: Any?) -> [[Int32]]? {
    guard let value = present(value) else { return nil }
    guard let raw = value as? [Any], !raw.isEmpty,
      raw.count <= NativeLookasideCandidateSource.maximumWireBlocks else { return nil }
    var blocks: [[Int32]] = []
    var total = 0
    for entry in raw {
      guard let numbers = entry as? [Any], numbers.count >= 2 else { return nil }
      var block: [Int32] = []
      block.reserveCapacity(numbers.count)
      for number in numbers {
        guard let number = number as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue == number.doubleValue.rounded(),
          number.int64Value >= 0, number.int64Value <= Int64(Int32.max) else { return nil }
        block.append(Int32(number.int64Value))
      }
      total += block.count
      guard total <= NativeLookasideCandidateSource.maximumWireTokens else { return nil }
      blocks.append(block)
    }
    return blocks
  }
  private static func boolean(_ value: Any?, name: String) throws -> Bool? {
    guard let value = present(value) else { return nil }
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { throw invalid("\(name) must be a boolean.") }
    return number.boolValue
  }
  private static func present(_ value: Any?) -> Any? { value is NSNull ? nil : value }
  private static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }
}
