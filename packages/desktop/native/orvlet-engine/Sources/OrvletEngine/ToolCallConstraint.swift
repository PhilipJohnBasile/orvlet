// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon

/// The bytes of one tool call between its opener and closer tokens, for the `json` tool-call family
/// (`<tool_call>` … `</tool_call>`; specs/orvlet-engine-structured-output.md, "Constrained tool calls
/// on MLX"): `{"name": "<tool>", "arguments": <arguments>}`, the arguments matching that tool's schema.
struct ToolCallEnvelope: TokenByteMatcher, Sendable {
  enum State: Hashable, Sendable {
    /// Writing the fixed head; `node` is a node of the head trie (0: before `{`, `ws` bytes seen).
    case head(ws: UInt8, node: Int32)
    /// Writing the arguments of tool `tool`.
    case arguments(tool: Int32, inner: StructuredOutputMatcher.State)
    /// The arguments are complete; `ws` whitespace bytes before the closing `}`.
    case afterArguments(ws: UInt8)
    /// The envelope is closed; `ws` whitespace bytes after it.
    case closed(ws: UInt8)
  }

  static let maximumLeadingWhitespace: UInt8 = 2
  static let maximumInnerWhitespace: UInt8 = 8
  static let maximumTrailingWhitespace: UInt8 = 2

  let names: [String]
  let matchers: [StructuredOutputMatcher]
  /// The head trie: children per node, and the tool whose head ends at a node (-1: none).
  private let children: [[UInt8: Int32]]
  private let toolAt: [Int32]

  /// `schemas`: each tool's compiled parameters, in the order of `names`.
  init(names: [String], schemas: [StructuredSchema], argumentKeys: [String] = ["arguments"]) {
    precondition(names.count == schemas.count && !names.isEmpty && !argumentKeys.isEmpty)
    self.names = names
    matchers = schemas.map { StructuredOutputMatcher(schema: $0) }
    var children: [[UInt8: Int32]] = [[:]], toolAt: [Int32] = [-1]
    for (index, name) in names.enumerated() {
      for key in argumentKeys {
        var node = 0
        for byte in Self.head(name, argumentKey: key) {
          if let next = children[node][byte] { node = Int(next); continue }
          children.append([:]); toolAt.append(-1)
          children[node][byte] = Int32(children.count - 1)
          node = children.count - 1
        }
        toolAt[node] = Int32(index)
      }
    }
    self.children = children
    self.toolAt = toolAt
  }

  /// The fixed bytes before a tool's arguments. Tool names are ASCII letters, digits, `_` and `-`
  /// (checked when the request is parsed), so they need no JSON escaping.
  static func head(_ name: String, argumentKey: String = "arguments") -> [UInt8] {
    Array(#"{"name": ""#.utf8) + Array(name.utf8) + Array(#"", ""#.utf8) + Array(argumentKey.utf8) + Array(#"": "#.utf8)
  }

  var initial: State { .head(ws: 0, node: 0) }

  private static func isWhitespace(_ byte: UInt8) -> Bool { byte == 0x20 || byte == 0x0A || byte == 0x0D || byte == 0x09 }

  func advance(_ state: State, byte: UInt8) -> State? {
    switch state {
    case .head(let ws, let node):
      if node == 0, Self.isWhitespace(byte) {
        return ws < Self.maximumLeadingWhitespace ? .head(ws: ws + 1, node: 0) : nil
      }
      guard let child = children[Int(node)][byte] else { return nil }
      let tool = toolAt[Int(child)]
      if tool >= 0 { return .arguments(tool: tool, inner: matchers[Int(tool)].initial) }
      return .head(ws: 0, node: child)
    case .arguments(let tool, let inner):
      let matcher = matchers[Int(tool)]
      if let next = matcher.advance(inner, byte: byte) { return .arguments(tool: tool, inner: next) }
      guard matcher.canEnd(inner) else { return nil }
      if Self.isWhitespace(byte) { return .afterArguments(ws: 1) }
      return byte == 0x7D ? .closed(ws: 0) : nil  // }
    case .afterArguments(let ws):
      if Self.isWhitespace(byte) { return ws < Self.maximumInnerWhitespace ? .afterArguments(ws: ws + 1) : nil }
      return byte == 0x7D ? .closed(ws: 0) : nil
    case .closed(let ws):
      return Self.isWhitespace(byte) && ws < Self.maximumTrailingWhitespace ? .closed(ws: ws + 1) : nil
    }
  }

  func advance(_ state: State, bytes: some Sequence<UInt8>) -> State? {
    var current = state
    for byte in bytes {
      guard let next = advance(current, byte: byte) else { return nil }
      current = next
    }
    return current
  }

  func plainStringBudget(_ state: State) -> Int? {
    guard case .arguments(let tool, let inner) = state else { return nil }
    return matchers[Int(tool)].plainStringBudget(inner)
  }

  /// Whether the closer may follow.
  func isComplete(_ state: State) -> Bool {
    if case .closed = state { return true }
    return false
  }
}

/// The MLX logit processor for constrained tool calls (specs/orvlet-engine-structured-output.md,
/// "Constrained tool calls on MLX"). Outside a call it masks only the opener token, and only while a
/// reasoning segment is open; after the model chooses the opener it allows only tokens that keep the
/// call a prefix of a valid envelope, and the closer once the envelope is complete.
///
/// Each sampled token is read at the next `process`, so a decision is always exact.
final class ToolCallConstraintProcessor: LogitProcessor, @unchecked Sendable {
  enum Phase: Hashable, Sendable {
    case free
    case call(ToolCallGrammar.State)
  }

  let envelope: ToolCallGrammar
  private let vocabulary: StructuredOutputVocabulary
  let key: String
  let opener: Int
  let closer: Int
  /// Every token id that closes a complete call (for single-closer families, `[closer]`; for Llama 3
  /// and Mistral, `<|eom_id|>` and/or EOS tokens).
  let closers: Set<Int>
  /// When true (Mistral `[TOOL_CALLS]`), emitting `opener` after a complete call commits that call
  /// and immediately opens the next call in the chain.
  let chainOnOpener: Bool
  private let endTokens: Set<Int>
  private let reasoningStart: [Int]
  private let reasoningEnds: [[Int]]
  private let control: EngineReasoningControl?
  private let lock = NSLock()
  private(set) var phase = Phase.free
  private(set) var insideReasoning: Bool
  private var recent: [Int] = []
  private var pending: MLXArray?
  /// Compact 1-byte-per-token Bool masks (`true` = allowed), 4x smaller than Float32 masks.
  private var masks: [ToolCallGrammar.State: MLXArray] = [:]
  static let maximumCachedMasks = 128
  private var openerMask: MLXArray?
  /// Set when the envelope had no token to offer or a token left it (not expected).
  private(set) var deadEnd = false
  /// Calls whose closer was generated (tests).
  private(set) var completedCalls = 0

  init(envelope: ToolCallGrammar, vocabulary: StructuredOutputVocabulary, key: String, opener: Int, closer: Int,
    closers: Set<Int>? = nil, chainOnOpener: Bool = false,
    endTokens: Set<Int>, reasoningStart: [Int], reasoningEnds: [[Int]], insideReasoning: Bool, control: EngineReasoningControl?) {
    self.envelope = envelope
    self.vocabulary = vocabulary
    self.key = key
    self.opener = opener
    self.closer = closer
    self.closers = closers ?? [closer]
    self.chainOnOpener = chainOnOpener
    self.endTokens = endTokens
    self.reasoningStart = reasoningStart
    self.reasoningEnds = reasoningEnds.filter { !$0.isEmpty }
    self.insideReasoning = insideReasoning
    self.control = control
  }

  func copy() -> ToolCallConstraintProcessor {
    lock.lock(); defer { lock.unlock() }
    let copy = ToolCallConstraintProcessor(envelope: envelope, vocabulary: vocabulary, key: key, opener: opener, closer: closer,
      closers: closers, chainOnOpener: chainOnOpener,
      endTokens: endTokens, reasoningStart: reasoningStart, reasoningEnds: reasoningEnds, insideReasoning: insideReasoning,
      control: control)
    copy.phase = phase; copy.recent = recent; copy.pending = pending; copy.deadEnd = deadEnd
    copy.completedCalls = completedCalls
    return copy
  }

  func prompt(_ prompt: MLXArray) {}

  func process(logits: MLXArray) -> MLXArray {
    lock.lock(); defer { lock.unlock() }
    if let token = pending {
      pending = nil
      consume(token.reshaped(-1)[0].item(Int.self))
    }
    let size = logits.dim(-1)
    switch phase {
    case .free:
      guard reasoningOpen, opener < size else { return logits }
      return logits + openerMask(size).asType(logits.dtype)
    case .call(let state):
      let allowed = mask(for: state, size)
      return MLX.where(allowed, logits, MLXArray(-Float.infinity, dtype: logits.dtype))
    }
  }

  func didSample(token: MLXArray) {
    lock.lock(); defer { lock.unlock() }
    if let earlier = pending { consume(earlier.reshaped(-1)[0].item(Int.self)) }
    pending = token
  }

  /// Feeds a token id directly (tests).
  func observe(_ id: Int) {
    lock.lock(); defer { lock.unlock() }
    consume(id)
  }

  /// The token ids allowed next (tests); nil when nothing is masked.
  func allowedNext(vocabularySize: Int) -> Set<Int>? {
    lock.lock(); defer { lock.unlock() }
    switch phase {
    case .free:
      guard reasoningOpen else { return nil }
      return Set(0..<vocabularySize).subtracting([opener])
    case .call(let state):
      return Set(allowedIDs(for: state).filter { $0 < vocabularySize })
    }
  }

  /// Open reasoning, or the reasoning control closing it now.
  private var reasoningOpen: Bool { insideReasoning || control?.currentState == .ending }

  private func openerMask(_ size: Int) -> MLXArray {
    if let openerMask, openerMask.dim(-1) == size { return openerMask }
    var values = [Float](repeating: 0, count: size)
    values[opener] = -.infinity
    let mask = MLXArray(values)
    openerMask = mask
    return mask
  }

  private func allowedIDs(for state: ToolCallGrammar.State) -> [Int] {
    var allowed = vocabulary.allowedTokens(schemaKey: key, envelope, state).map { Int($0) }
    let complete = envelope.isComplete(state)
    if complete {
      allowed.append(contentsOf: closers.sorted())
      if chainOnOpener { allowed.append(opener) }
    }
    if allowed.isEmpty {
      // Not expected: let the call end and the validation after generation decide.
      deadEnd = true
      allowed = Array(closers.union(endTokens)).sorted()
    }
    return allowed
  }

  /// Plain string content per id (`StructuredOutputVocabulary.plainCharacters`) on the device,
  /// and the mask of every plain id for an unbounded string.
  private var plainTable: MLXArray?
  private var unboundedPlainMask: MLXArray?

  /// Inside a string most of the vocabulary is allowed: the plain ids come from one comparison
  /// on the device and only the other allowed ids are written, instead of building the whole
  /// mask on the CPU (specs/orvlet-engine-structured-output.md, "Mask cost").
  private func stringMask(for state: ToolCallGrammar.State, budget: Int, _ size: Int) -> MLXArray? {
    let special = vocabulary.specialAllowedTokens(schemaKey: key, envelope, state).map { Int32($0) }.filter { Int($0) < size }
    guard budget > 0 || !special.isEmpty else { return nil }
    if plainTable == nil || plainTable!.dim(0) != size {
      var table = vocabulary.plainCharacters
      if table.count < size { table += [Int32](repeating: .max, count: size - table.count) }
      plainTable = MLXArray(Array(table.prefix(size)))
      unboundedPlainMask = nil
    }
    var base: MLXArray
    if budget >= Int(Int32.max - 1) {
      if unboundedPlainMask == nil {
        unboundedPlainMask = plainTable! .< Int32.max
      }
      base = unboundedPlainMask!
    } else {
      base = plainTable! .<= Int32(budget)
    }
    if !special.isEmpty { base[MLXArray(special)] = MLXArray(true) }
    return base
  }

  private func mask(for state: ToolCallGrammar.State, _ size: Int) -> MLXArray {
    if let cached = masks[state], cached.dim(-1) == size { return cached }
    if let budget = envelope.plainStringBudget(state), !envelope.isComplete(state),
      let mask = stringMask(for: state, budget: budget, size) {
      if masks.count < Self.maximumCachedMasks { masks[state] = mask }
      return mask
    }
    var values = [Bool](repeating: false, count: size)
    for id in allowedIDs(for: state) where id >= 0 && id < size { values[id] = true }
    let mask = MLXArray(values)
    if masks.count < Self.maximumCachedMasks { masks[state] = mask }
    return mask
  }

  private func consume(_ id: Int) {
    switch phase {
    case .free:
      if id == opener, !reasoningOpen {
        phase = .call(envelope.initial)
        recent.removeAll()
        return
      }
      trackReasoning(id)
    case .call(let state):
      if chainOnOpener, id == opener, envelope.isComplete(state) {
        completedCalls += 1
        phase = .call(envelope.initial)
        return
      }
      if closers.contains(id), envelope.isComplete(state) {
        phase = .free
        completedCalls += 1
        return
      }
      guard id >= 0, id < vocabulary.count, let bytes = vocabulary.tokenBytes[id],
        let next = envelope.advance(state, bytes: bytes) else {
        // Another component overrode the mask: stand down; validation decides.
        deadEnd = true
        phase = .free
        return
      }
      phase = .call(next)
    }
  }

  private func trackReasoning(_ id: Int) {
    guard !reasoningStart.isEmpty else { return }
    recent.append(id)
    let longest = max(reasoningStart.count, reasoningEnds.map(\.count).max() ?? 0)
    if recent.count > longest { recent.removeFirst(recent.count - longest) }
    if insideReasoning {
      if reasoningEnds.contains(where: { recent.count >= $0.count && Array(recent.suffix($0.count)) == $0 }) {
        insideReasoning = false
        recent.removeAll()
      }
    } else if recent.count >= reasoningStart.count, Array(recent.suffix(reasoningStart.count)) == reasoningStart {
      insideReasoning = true
      recent.removeAll()
    }
  }
}

/// Builds the constraint for a request, or says why the request falls back to validation only.
enum ToolCallConstraint {
  /// Families with an envelope, keyed by the tool-call parser id (`GET /orvlet/parsers`).
  static let supportedParsers: Set<String> = [
    ToolCallFormat.json.rawValue,
    ToolCallFormat.qwen35.rawValue,
    ToolCallFormat.xmlFunction.rawValue,
    flintParser,
    ToolCallFormat.llama3.rawValue,
    ToolCallFormat.mistral.rawValue,
    ToolCallFormat.gemma4.rawValue,
    ToolCallFormat.gemma.rawValue,
    ToolCallFormat.kimiK2.rawValue,
    ToolCallFormat.minimaxM2.rawValue,
  ]
  /// Flint's call format is `glm4` text with dedicated argument tokens; it is constrained under its own parser id so
  /// other `glm4` models, which write newlines between elements, keep validation only.
  static let flintParser = "flint-glm4"
  static let opener = "<tool_call>"
  static let closer = "</tool_call>"
  static let gemma4Opener = "<|tool_call>"
  static let gemma4Closer = "<tool_call|>"
  static let gemmaOpener = "<start_function_call>"
  static let gemmaCloser = "<end_function_call>"
  static let llama3Opener = "<|python_tag|>"
  static let llama3Closer = "<|eom_id|>"
  static let mistralOpener = "[TOOL_CALLS]"
  static let kimiK2Opener = "<|tool_call_begin|>"
  static let kimiK2Closer = "<|tool_call_end|>"
  static let minimaxM2Opener = "<minimax:tool_call>"
  static let minimaxM2Closer = "</minimax:tool_call>"
  /// Set only by the real-model tests to measure the unconstrained baseline; never set by the engine.
  static let disabledForComparison = LockedBox(false)

  enum Decision {
    case constrained(ToolCallConstraintProcessor)
    case fallback(cause: String, message: String)
  }

  /// The tool-call parser id of a model configuration (as `EngineParsers.mlx` reports it).
  static func parser(_ configuration: ModelConfiguration) -> String {
    if DeepSeekV41Chat.usesDSMLToolParser(configuration: configuration) {
      return DeepSeekV41Chat.parserName
    }
    if configuration.reasoningConfig == NativeFlintChat.reasoning, configuration.toolCallFormat == NativeFlintChat.toolCallFormat {
      return flintParser
    }
    return configuration.toolCallFormat?.rawValue ?? ToolCallFormat.json.rawValue
  }

  /// Each enabled tool's compiled parameters: its schema when it is in the supported subset, any
  /// JSON object otherwise (a strict tool's schema was already checked when the request was parsed).
  static func schemas(_ tools: [LocalToolDefinition]) -> [StructuredSchema] {
    tools.map { (try? StructuredSchema(json: $0.parameters)) ?? StructuredSchema.anyObject }
  }

  static func key(parser: String, tools: [LocalToolDefinition]) -> String {
    var hash = SHA256()
    hash.update(data: Data(("tool-call-envelope\u{0}" + parser).utf8))
    for tool in tools {
      hash.update(data: Data(("\u{0}" + tool.name + "\u{0}").utf8))
      hash.update(data: tool.parameters)
    }
    return "tools:" + hash.finalize().map { String(format: "%02x", $0) }.joined()
  }

  /// `tokenID` returns the single token a text encodes to, or nil when it is not exactly one token.
  static func decide(parser: String, tools: [LocalToolDefinition], vocabulary: StructuredOutputVocabulary?,
    tokenID: (String) -> Int?, endTokens: Set<Int>, reasoning: (start: [Int], ends: [[Int]])?, promptTokens: [Int],
    control: EngineReasoningControl?) -> Decision {
    guard !tools.isEmpty else { return .fallback(cause: "no_tools", message: "no tools are enabled") }
    guard supportedParsers.contains(parser) else { return .fallback(cause: "no_envelope", message: "the \(parser) tool-call format has no envelope yet") }
    guard let vocabulary else { return .fallback(cause: "vocabulary_unreadable", message: "the model's vocabulary cannot be read") }
    // A dedicated token has no bytes in the table: an added token (often past the base vocabulary,
    // as Qwen's `<tool_call>` is), never ordinary text the model could also write piecewise.
    func dedicated(_ id: Int) -> Bool { id >= 0 && (id >= vocabulary.count || vocabulary.tokenBytes[id] == nil) }

    let opener: Int
    let primaryCloser: Int
    let closers: Set<Int>
    let chainOnOpener: Bool
    let envelope: ToolCallGrammar

    switch parser {
    case ToolCallFormat.llama3.rawValue:
      guard let open = tokenID(Self.llama3Opener), dedicated(open) else {
        return .fallback(cause: "no_call_markers", message: "the llama3 call opener is not a dedicated token of this model")
      }
      var closeSet = endTokens
      if let eom = tokenID(Self.llama3Closer), dedicated(eom), eom != open {
        closeSet.insert(eom)
      }
      closeSet.remove(open)
      guard let firstClose = closeSet.min() else {
        return .fallback(cause: "no_call_markers", message: "the llama3 call closer is not a dedicated token of this model")
      }
      opener = open
      primaryCloser = firstClose
      closers = closeSet
      chainOnOpener = false
      envelope = .json(ToolCallEnvelope(names: tools.map(\.name), schemas: schemas(tools), argumentKeys: ["parameters", "arguments"]))

    case ToolCallFormat.mistral.rawValue:
      guard let open = tokenID(Self.mistralOpener), dedicated(open) else {
        return .fallback(cause: "no_call_markers", message: "the mistral call opener is not a dedicated token of this model")
      }
      guard vocabulary.hasMistralArgsMarker else {
        return .fallback(cause: "no_argument_markers", message: "the mistral [ARGS] separator is not a dedicated token of this model")
      }
      var closeSet = endTokens
      closeSet.remove(open)
      guard let firstClose = closeSet.min() else {
        return .fallback(cause: "no_call_markers", message: "the mistral end token is unavailable")
      }
      opener = open
      primaryCloser = firstClose
      closers = closeSet
      chainOnOpener = true
      envelope = .mistral(ToolCallMistralEnvelope(names: tools.map(\.name), schemas: schemas(tools)))

    case ToolCallFormat.gemma4.rawValue:
      guard let open = tokenID(Self.gemma4Opener), let close = tokenID(Self.gemma4Closer),
        open != close, dedicated(open), dedicated(close) else {
        return .fallback(cause: "no_call_markers", message: "the gemma4 call opener and closer are not dedicated tokens of this model")
      }
      guard vocabulary.hasGemma4QuoteMarker else {
        return .fallback(cause: "no_argument_markers", message: "the gemma4 quote marker is not a dedicated token of this model")
      }
      guard let gemma = ToolCallGemmaEnvelope(names: tools.map(\.name), schemas: schemas(tools), escapeByte: StructuredOutputVocabulary.gemma4QuoteMarkerByte) else {
        return .fallback(cause: "too_many_parameters", message: "a tool declares more than \(ToolCallGemmaEnvelope.maximumParameters) parameters")
      }
      opener = open
      primaryCloser = close
      closers = [close]
      chainOnOpener = false
      envelope = .gemma(gemma)

    case ToolCallFormat.gemma.rawValue:
      guard let open = tokenID(Self.gemmaOpener), let close = tokenID(Self.gemmaCloser),
        open != close, dedicated(open), dedicated(close) else {
        return .fallback(cause: "no_call_markers", message: "the gemma call opener and closer are not dedicated tokens of this model")
      }
      guard vocabulary.hasGemmaEscapeMarker else {
        return .fallback(cause: "no_argument_markers", message: "the gemma escape marker is not a dedicated token of this model")
      }
      guard let gemma = ToolCallGemmaEnvelope(names: tools.map(\.name), schemas: schemas(tools), escapeByte: StructuredOutputVocabulary.gemmaEscapeMarkerByte) else {
        return .fallback(cause: "too_many_parameters", message: "a tool declares more than \(ToolCallGemmaEnvelope.maximumParameters) parameters")
      }
      opener = open
      primaryCloser = close
      closers = [close]
      chainOnOpener = false
      envelope = .gemma(gemma)

    case ToolCallFormat.kimiK2.rawValue:
      guard let open = tokenID(Self.kimiK2Opener), let close = tokenID(Self.kimiK2Closer),
        open != close, dedicated(open), dedicated(close) else {
        return .fallback(cause: "no_call_markers", message: "the kimi_k2 call opener and closer are not dedicated tokens of this model")
      }
      guard vocabulary.hasKimiK2ArgsMarker else {
        return .fallback(cause: "no_argument_markers", message: "the kimi_k2 argument delimiter is not a dedicated token of this model")
      }
      opener = open
      primaryCloser = close
      closers = [close]
      chainOnOpener = false
      envelope = .kimiK2(ToolCallKimiK2Envelope(names: tools.map(\.name), schemas: schemas(tools)))

    case ToolCallFormat.minimaxM2.rawValue:
      guard let open = tokenID(Self.minimaxM2Opener), let close = tokenID(Self.minimaxM2Closer),
        open != close, dedicated(open), dedicated(close) else {
        return .fallback(cause: "no_call_markers", message: "the minimax_m2 call opener and closer are not dedicated tokens of this model")
      }
      guard let xml = ToolCallXMLEnvelope(names: tools.map(\.name), schemas: schemas(tools), style: .minimaxM2) else {
        return .fallback(cause: "too_many_parameters", message: "a tool declares more than \(ToolCallXMLEnvelope.maximumParameters) parameters")
      }
      opener = open
      primaryCloser = close
      closers = [close]
      chainOnOpener = false
      envelope = .xml(xml)

    default:
      guard let open = tokenID(Self.opener), let close = tokenID(Self.closer), open != close,
        dedicated(open), dedicated(close) else {
        return .fallback(cause: "no_call_markers", message: "the call opener and closer are not dedicated tokens of this model")
      }
      opener = open
      primaryCloser = close
      closers = [close]
      chainOnOpener = false
      if parser == ToolCallFormat.json.rawValue {
        envelope = .json(ToolCallEnvelope(names: tools.map(\.name), schemas: schemas(tools)))
      } else if parser == flintParser {
        guard vocabulary.hasStructuralMarkers else { return .fallback(cause: "no_argument_markers", message: "the argument tags are not dedicated tokens of this model") }
        guard let flint = ToolCallFlintEnvelope(names: tools.map(\.name), schemas: schemas(tools)) else {
          return .fallback(cause: "too_many_parameters", message: "a tool declares more than \(ToolCallFlintEnvelope.maximumParameters) parameters")
        }
        envelope = .flint(flint)
      } else {
        guard let xml = ToolCallXMLEnvelope(names: tools.map(\.name), schemas: schemas(tools)) else {
          return .fallback(cause: "too_many_parameters", message: "a tool declares more than \(ToolCallXMLEnvelope.maximumParameters) parameters")
        }
        envelope = .xml(xml)
      }
    }

    var start: [Int] = [], ends: [[Int]] = [], inside = false
    if let reasoning, !reasoning.start.isEmpty, !reasoning.ends.contains(where: \.isEmpty) {
      start = reasoning.start; ends = reasoning.ends
      inside = ReasoningControlProcessor.endsInside(promptTokens, start: start, ends: ends)
    }
    return .constrained(ToolCallConstraintProcessor(envelope: envelope, vocabulary: vocabulary,
      key: key(parser: parser, tools: tools), opener: opener, closer: primaryCloser,
      closers: closers, chainOnOpener: chainOnOpener, endTokens: endTokens,
      reasoningStart: start, reasoningEnds: ends, insideReasoning: inside, control: control))
  }

  /// The constraint for an MLX chat request, or nil (validation only).
  static func make(context: ModelContext, request: LocalInferenceRequest, vocabulary: StructuredOutputVocabulary?,
    promptTokens: [Int], control: EngineReasoningControl?) -> ToolCallConstraintProcessor? {
    makeReporting(context: context, request: request, vocabulary: vocabulary, promptTokens: promptTokens, control: control).processor
  }

  /// `make` plus the grammar status for the response: `armed`, `armed:schema_outside_subset`, or
  /// `skipped:<cause>` (nil when the request offers no tools).
  static func makeReporting(context: ModelContext, request: LocalInferenceRequest, vocabulary: StructuredOutputVocabulary?,
    promptTokens: [Int], control: EngineReasoningControl?) -> (processor: ToolCallConstraintProcessor?, status: String?) {
    guard !request.enabledTools.isEmpty else { return (nil, nil) }
    guard !disabledForComparison.value, request.rawPrompt == nil, request.qualificationInputTokenIDs == nil else {
      return (nil, "skipped:disabled")
    }
    let tokenizer = context.tokenizer
    var endTokens = context.configuration.eosTokenIds
    if let eos = tokenizer.eosTokenId { endTokens.insert(eos) }
    let reasoning = context.configuration.reasoningConfig.map { config in
      (start: tokenizer.encode(text: config.startDelimiter, addSpecialTokens: false),
       ends: ([config.endDelimiter] + config.implicitEndDelimiters).map { tokenizer.encode(text: $0, addSpecialTokens: false) })
    }
    let decision = decide(parser: parser(context.configuration), tools: request.enabledTools, vocabulary: vocabulary,
      tokenID: { text in
        let ids = tokenizer.encode(text: text, addSpecialTokens: false)
        return ids.count == 1 ? ids[0] : nil
      }, endTokens: endTokens, reasoning: reasoning, promptTokens: promptTokens, control: control)
    let status = Self.status(for: decision, tools: request.enabledTools)
    if case .constrained(let processor) = decision { return (processor, status) }
    return (nil, status)
  }

  static func status(for decision: Decision, tools: [LocalToolDefinition]) -> String {
    switch decision {
    case .fallback(let cause, _): return "skipped:" + cause
    case .constrained:
      return tools.contains { (try? StructuredSchema(json: $0.parameters)) == nil } ? "armed:schema_outside_subset" : "armed"
    }
  }
}
