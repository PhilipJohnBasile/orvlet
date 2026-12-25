// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// One running chat request's reasoning control (specs/orvlet-engine-cache-and-reasoning.md,
/// "Reasoning control"): the control route asks it to end the model's reasoning early, and the
/// generation (MLX: `ReasoningControlProcessor`; GGUF: llama.cpp's reasoning-budget sampler) carries
/// it out. It carries no request content.
final class EngineReasoningControl: @unchecked Sendable {
  enum State: Equatable {
    /// Generation has not started, or it is not thinking.
    case idle
    /// Thinking with control armed; the end has not been asked for.
    case armed
    /// Asked to end; the engine is closing the reasoning.
    case ending
    /// The reasoning is over (naturally or forced).
    case over
  }

  enum Outcome: Equatable {
    case accepted
    case notThinking
    case notArmed
    case alreadyEnding
    case alreadyOver
  }

  /// Outcome of an engine-initiated reasoning loop-guard early close. Kept distinct from
  /// `Outcome` so the five-case HTTP `/v1/chat/completions/control` contract stays intact.
  enum LoopGuardOutcome: Equatable {
    case loopClosed
    case notThinking
    case notArmed
    case alreadyEnding
    case alreadyOver
  }

  /// The running request's control, set by the server for the request's task.
  @TaskLocal static var current: EngineReasoningControl?

  let completionID: String
  let partition: PromptCachePartition
  private let lock = NSLock()
  private var state = State.idle
  private var thinking = false
  private var onEnd: (@Sendable () -> Void)?
  private var _loopCountOverride: Int? = nil
  private var _closedByLoopGuard = false

  init(completionID: String, partition: PromptCachePartition) {
    self.completionID = completionID
    self.partition = partition
  }

  var currentState: State { lock.withLock { state } }
  /// True once the end was asked for and not yet carried out.
  var endRequested: Bool { lock.withLock { state == .ending } }
  /// Active temporary recurrent-loop override installed by a loop-guard early close until reasoning finishes.
  var loopCountOverride: Int? { lock.withLock { _loopCountOverride } }
  /// True when the current or most recently completed reasoning span was closed by the loop guard.
  var closedByLoopGuard: Bool { lock.withLock { _closedByLoopGuard } }

  /// Resolves the effective recurrent loop depth for the current step, honoring any active
  /// loop-guard override clamped to `[1, max(1, defaultLoops)]`.
  func effectiveLoopCount(defaultLoops: Int) -> Int {
    let clampedDefault = max(1, defaultLoops)
    guard let override = loopCountOverride else { return clampedDefault }
    return min(clampedDefault, max(1, override))
  }

  /// Generation started: `thinking` whether the request thinks, `armed` whether it may be ended.
  /// `onEnd` (GGUF) is called when the end is asked for.
  func begin(thinking: Bool, armed: Bool, onEnd: (@Sendable () -> Void)? = nil) {
    lock.withLock {
      self.thinking = thinking
      state = thinking && armed ? .armed : .idle
      self.onEnd = onEnd
      _loopCountOverride = nil
      _closedByLoopGuard = false
    }
  }

  private func requestEndLocked(
    loopGuard: Bool,
    loopCountOverride: Int?
  ) -> (outcome: Outcome, callback: (@Sendable () -> Void)?) {
    switch state {
    case .armed:
      state = .ending
      if loopGuard {
        _closedByLoopGuard = true
        if let loopCountOverride {
          _loopCountOverride = max(1, loopCountOverride)
        }
      }
      return (.accepted, onEnd)
    case .ending: return (.alreadyEnding, nil)
    case .over: return (.alreadyOver, nil)
    case .idle: return (thinking ? .notArmed : .notThinking, nil)
    }
  }

  /// The control route: end the reasoning now.
  func requestEnd() -> Outcome {
    let (outcome, callback) = lock.withLock {
      requestEndLocked(loopGuard: false, loopCountOverride: nil)
    }
    callback?()
    return outcome
  }

  /// Engine loop guard: automatically close a runaway thinking turn using the exact same atomic
  /// closing transition as `requestEnd()`, optionally lowering recurrent loop depth during the
  /// closing tail until `finishReasoning()` clears the override.
  func requestLoopGuardEnd(loopCountOverride: Int? = nil) -> LoopGuardOutcome {
    let (outcome, callback) = lock.withLock {
      requestEndLocked(loopGuard: true, loopCountOverride: loopCountOverride)
    }
    callback?()
    switch outcome {
    case .accepted: return .loopClosed
    case .notThinking: return .notThinking
    case .notArmed: return .notArmed
    case .alreadyEnding: return .alreadyEnding
    case .alreadyOver: return .alreadyOver
    }
  }

  /// The reasoning ended (the model closed it, or the forced end finished).
  func finishReasoning() {
    lock.withLock {
      if state != .idle { state = .over }
      _loopCountOverride = nil
    }
  }

  /// Generation ended.
  func end() {
    lock.withLock {
      state = thinking ? .over : .idle
      onEnd = nil
      _loopCountOverride = nil
    }
  }
}

/// The running requests' controls, by completion id and by partition (the control route).
final class EngineRequestControls: @unchecked Sendable {
  private let lock = NSLock()
  private var byID: [String: EngineReasoningControl] = [:]

  func register(_ control: EngineReasoningControl) {
    lock.withLock { byID[control.completionID] = control }
  }

  func unregister(_ control: EngineReasoningControl) {
    lock.withLock { if byID[control.completionID] === control { byID.removeValue(forKey: control.completionID) } }
  }

  func find(id: String) -> EngineReasoningControl? {
    lock.withLock { byID[id] }
  }

  /// The running request of a partition that is thinking (or the latest of them).
  func find(partition: PromptCachePartition) -> EngineReasoningControl? {
    lock.withLock {
      let matching = byID.values.filter { $0.partition == partition }
      return matching.first { $0.currentState == .armed || $0.currentState == .ending } ?? matching.first
    }
  }
}

/// Splits generated text into reasoning and answer at the model's reasoning delimiters
/// (`<think>` … `</think>`), incrementally. A delimiter split across chunks is held back until it
/// resolves. The answer never contains the delimiters, nor the blank line a template writes after
/// the end delimiter.
struct ReasoningTextSplitter: Sendable {
  enum Mode: Sendable { case undecided, reasoning, answer }
  let start: String
  let end: String
  private(set) var mode: Mode
  private var held = ""
  private var trimLeading = false
  /// When the end delimiter is a dedicated token, how many times the model sampled that token
  /// (row 1694). The end delimiter written with ordinary tokens then stays reasoning text.
  var sampledEnds: (@Sendable () -> Int)? = nil
  private var acceptedEnds = 0

  /// `startsInside`: the prompt already opened the reasoning (the template wrote the start delimiter).
  init(start: String, end: String, startsInside: Bool) {
    self.start = start
    self.end = end
    mode = startsInside ? .reasoning : .undecided
  }

  /// Result of `appendObservingTransition(_:)`, reporting both emitted spans and whether this
  /// chunk closed the reasoning block into `.answer`.
  struct AppendResult: Equatable, Sendable {
    let reasoning: String
    let content: String
    let transitionedToAnswer: Bool
    var transitionedToEmptyAnswer: Bool {
      transitionedToAnswer && content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
  }

  /// Appends a chunk; returns the new reasoning and answer text.
  mutating func append(_ chunk: String) -> (reasoning: String, content: String) {
    let result = appendObservingTransition(chunk)
    return (result.reasoning, result.content)
  }

  /// Appends a chunk while reporting whether the splitter transitioned from `.reasoning` to
  /// `.answer` during this chunk so engine callers can run prompt tool-call recovery immediately
  /// at the close delimiter rather than waiting for stream EOS.
  mutating func appendObservingTransition(_ chunk: String) -> AppendResult {
    var text = held + chunk
    held = ""
    var reasoning = "", content = ""
    var transitionedToAnswer = false
    loop: while !text.isEmpty {
      switch mode {
      case .undecided:
        let trimmed = text.drop(while: \.isWhitespace)
        if trimmed.hasPrefix(start) {
          mode = .reasoning
          text = String(trimmed.dropFirst(start.count))
          continue
        }
        // The opening delimiter may still be arriving.
        if start.hasPrefix(trimmed) { held = text; break loop }
        mode = .answer
      case .reasoning:
        if let range = text.range(of: end) {
          if let sampledEnds, sampledEnds() <= acceptedEnds {
            // Ordinary tokens spelled the delimiter: it is reasoning text, not the end of reasoning.
            reasoning += text[..<range.upperBound]
            text = String(text[range.upperBound...])
            continue
          }
          acceptedEnds += 1
          reasoning += text[..<range.lowerBound]
          text = String(text[range.upperBound...])
          mode = .answer
          trimLeading = true
          transitionedToAnswer = true
          continue
        }
        let keep = Self.partialSuffix(of: text, marker: end)
        reasoning += text.dropLast(keep)
        held = String(text.suffix(keep))
        break loop
      case .answer:
        if trimLeading {
          text = String(text.drop { $0 == "\n" })
          if text.isEmpty { break loop }
          trimLeading = false
        }
        content += text
        text = ""
      }
    }
    return AppendResult(
      reasoning: reasoning,
      content: content,
      transitionedToAnswer: transitionedToAnswer)
  }

  /// Whatever is still held back when generation ends.
  mutating func finish() -> (reasoning: String, content: String) {
    defer { held = "" }
    return mode == .reasoning ? (held, "") : ("", held)
  }

  /// How many trailing characters of `text` could begin `marker`.
  static func partialSuffix(of text: String, marker: String) -> Int {
    for length in stride(from: min(marker.count - 1, text.count), to: 0, by: -1)
    where text.hasSuffix(String(marker.prefix(length))) { return length }
    return 0
  }
}

/// Removes every `<|channel>` … `<channel|>` span from a Gemma 4 answer generated with thinking
/// off, incrementally (specs/orvlet-engine-audio-input.md, "Gemma 4 channel markers"). With thinking
/// off the Gemma 4 template already writes an empty thought channel; a model that opens another one
/// would otherwise put the markers, and any text between them, into `message.content`. A marker split
/// across chunks is held back until it resolves; an unterminated span is dropped.
struct ChannelSpanFilter: Sendable {
  static let start = "<|channel>"
  static let end = "<channel|>"
  private var inside = false
  private var held = ""
  private var trimLeading = false
  /// When `<|channel>` is a dedicated token, how many times the model sampled that token (row 1694).
  var sampledStarts: (@Sendable () -> Int)? = nil
  private var acceptedStarts = 0

  /// Whether a model uses the Gemma 4 channel convention (its tool-call format is Gemma 4's).
  static func applies(toolCallFormat: ToolCallFormat?) -> Bool { toolCallFormat == .gemma4 }

  mutating func append(_ chunk: String) -> String {
    var text = held + chunk
    held = ""
    var output = ""
    while !text.isEmpty {
      if inside {
        guard let range = text.range(of: Self.end) else {
          held = String(text.suffix(ReasoningTextSplitter.partialSuffix(of: text, marker: Self.end)))
          return output
        }
        text = String(text[range.upperBound...])
        inside = false
        trimLeading = true
        continue
      }
      if trimLeading {
        text = String(text.drop { $0 == "\n" })
        if text.isEmpty { break }
        trimLeading = false
      }
      if let range = text.range(of: Self.start) {
        if let sampledStarts, sampledStarts() <= acceptedStarts {
          output += text[..<range.upperBound]
          text = String(text[range.upperBound...])
          continue
        }
        acceptedStarts += 1
        output += text[..<range.lowerBound]
        text = String(text[range.upperBound...])
        inside = true
        continue
      }
      let keep = ReasoningTextSplitter.partialSuffix(of: text, marker: Self.start)
      output += text.dropLast(keep)
      held = String(text.suffix(keep))
      text = ""
    }
    return output
  }

  /// Text still held when generation ends: a partial opening marker is answer text.
  mutating func finish() -> String {
    defer { held = "" }
    return inside ? "" : held
  }
}

/// The MLX logit processor that ends a model's reasoning on request
/// (specs/orvlet-engine-cache-and-reasoning.md, "Reasoning control").
///
/// It tracks the reasoning start and end token sequences in what the model generates. Once the
/// control asks for the end while the model is inside its reasoning, it forces `forced` (the
/// model's declared budget transition and end delimiter), one token at a time through the normal
/// sampler, so the key/value cache and the text stay coherent; then the model writes its answer.
/// When the end is asked for while an end delimiter is half generated, the delimiter finishes on
/// its own. Token ids are read one step late (the newest token is still on the GPU), except while
/// a decision is due.
final class ReasoningControlProcessor: LogitProcessor, @unchecked Sendable {
  private enum State: Equatable { case observing, forcing(Int), finished }

  private let start: [Int]
  private let ends: [[Int]]
  let forced: [Int]
  private let control: EngineReasoningControl?
  private let forceImmediately: Bool
  private let lock = NSLock()
  private(set) var inside: Bool
  private var pending: [Int] = []
  private var state = State.observing
  private var deferred: [MLXArray] = []
  /// Token ids observed so far (tests).
  private(set) var observed: [Int] = []

  init(start: [Int], ends: [[Int]], forced: [Int], promptTokens: [Int], control: EngineReasoningControl?,
    forceImmediately: Bool = false) {
    self.start = start
    self.ends = ends.filter { !$0.isEmpty }
    self.forced = forced
    self.control = control
    self.forceImmediately = forceImmediately
    inside = Self.endsInside(promptTokens, start: start, ends: self.ends)
  }

  /// Whether a prompt leaves the model inside its reasoning (the template opened it).
  static func endsInside(_ tokens: [Int], start: [Int], ends: [[Int]]) -> Bool {
    func last(_ sequence: [Int]) -> Int? {
      guard !sequence.isEmpty, tokens.count >= sequence.count else { return nil }
      for index in stride(from: tokens.count - sequence.count, through: 0, by: -1)
      where Array(tokens[index..<(index + sequence.count)]) == sequence { return index }
      return nil
    }
    guard let opened = last(start) else { return false }
    return ends.compactMap(last).allSatisfy { $0 < opened }
  }

  /// The processor for a model's reasoning protocol, or nil when the tokenizer cannot encode it.
  static func make(reasoning: ReasoningConfig, tokenizer: any MLXLMCommon.Tokenizer, promptTokens: [Int],
    control: EngineReasoningControl?, forceImmediately: Bool = false) -> ReasoningControlProcessor? {
    let start = tokenizer.encode(text: reasoning.startDelimiter, addSpecialTokens: false)
    let ends = ([reasoning.endDelimiter] + reasoning.implicitEndDelimiters).map { tokenizer.encode(text: $0, addSpecialTokens: false) }
    let forcedText: String
    if forceImmediately {
      forcedText = reasoning.endDelimiter + "\n\n"
    } else {
      let transition = reasoning.budgetTransition ?? ReasoningBudgetTransition(afterEndDelimiter: "\n\n")
      forcedText = transition.beforeEndDelimiter + reasoning.endDelimiter + transition.afterEndDelimiter
    }
    let forced = tokenizer.encode(text: forcedText, addSpecialTokens: false)
    guard !start.isEmpty, !ends.contains(where: \.isEmpty), !forced.isEmpty else { return nil }
    return ReasoningControlProcessor(start: start, ends: ends, forced: forced, promptTokens: promptTokens,
      control: control, forceImmediately: forceImmediately)
  }

  func copy() -> ReasoningControlProcessor {
    lock.lock(); defer { lock.unlock() }
    let copy = ReasoningControlProcessor(start: start, ends: ends, forced: forced, promptTokens: [],
      control: control, forceImmediately: forceImmediately)
    copy.inside = inside; copy.pending = pending; copy.state = state
    return copy
  }

  func prompt(_ prompt: MLXArray) {}

  func process(logits: MLXArray) -> MLXArray {
    lock.lock(); defer { lock.unlock() }
    if state == .observing, (forceImmediately || control?.endRequested == true) {
      // A decision is due: read every sampled token so the state is exact.
      drain(keeping: 0)
      if state == .observing, inside, pending.isEmpty { state = .forcing(0) }
    }
    guard case .forcing(let index) = state, index < forced.count else { return logits }
    let size = logits.dim(-1)
    guard forced[index] >= 0, forced[index] < size else { return logits }
    var values = [Float](repeating: -.infinity, count: size)
    values[forced[index]] = 0
    return logits + MLXArray(values).asType(logits.dtype)
  }

  func didSample(token: MLXArray) {
    lock.lock(); defer { lock.unlock() }
    guard state != .finished else { return }
    deferred.append(token)
    drain(keeping: state == .observing ? 1 : 0)
  }

  /// Feeds token ids directly (tests).
  func observe(_ id: Int) {
    lock.lock(); defer { lock.unlock() }
    consume(id)
  }

  /// Whether the processor is forcing the end now (tests).
  var isForcing: Bool {
    lock.lock(); defer { lock.unlock() }
    if case .forcing = state { return true }
    return false
  }

  private func drain(keeping: Int) {
    while deferred.count > keeping, state != .finished {
      consume(deferred.removeFirst().reshaped(-1)[0].item(Int.self))
    }
    if state == .finished { deferred.removeAll() }
  }

  private func consume(_ id: Int) {
    observed.append(id)
    switch state {
    case .finished: return
    case .forcing(let index):
      guard index < forced.count, id == forced[index] else {
        // Another component overrode the constraint: stand down rather than corrupt the answer.
        state = .finished; control?.finishReasoning(); return
      }
      if index + 1 == forced.count { state = .finished; inside = false; control?.finishReasoning() }
      else { state = .forcing(index + 1) }
    case .observing:
      pending.append(id)
      if inside {
        if ends.contains(pending) {
          pending.removeAll(); inside = false; state = .finished; control?.finishReasoning(); return
        }
        pending = longestProperPrefixSuffix(pending, of: ends)
      } else {
        if pending == start {
          pending.removeAll(); inside = true
          return
        }
        pending = longestProperPrefixSuffix(pending, of: [start])
      }
    }
  }

  private func longestProperPrefixSuffix(_ tokens: [Int], of sequences: [[Int]]) -> [Int] {
    let maximum = min(tokens.count, (sequences.map(\.count).max() ?? 1) - 1)
    guard maximum > 0 else { return [] }
    for length in stride(from: maximum, through: 1, by: -1) {
      let suffix = Array(tokens.suffix(length))
      if sequences.contains(where: { $0.count > length && $0.starts(with: suffix) }) { return suffix }
    }
    return []
  }
}


/// Counts how often a dedicated marker token was sampled (row 1694). Sampled tokens are kept as
/// arrays and read only when the count is asked for, so the generation pipeline is not synchronized
/// on every step.
final class DedicatedMarkerCounter: LogitProcessor, @unchecked Sendable {
  let id: Int
  private let lock = NSLock()
  private var pending: [MLXArray] = []
  private var seen = 0

  init(id: Int) { self.id = id }

  /// The dedicated id of `marker` when it is one added token of `tokenizer`, else nil.
  static func dedicatedID(_ marker: String, tokenizer: any MLXLMCommon.Tokenizer) -> Int? {
    guard let id = tokenizer.convertTokenToId(marker), tokenizer.encode(text: marker, addSpecialTokens: false) == [id] else { return nil }
    return id
  }

  /// The dedicated opener spelling and token id for a model's tool-call format when it is a single added token (rows 1694, 2673).
  static func dedicatedToolOpener(toolCallFormat: ToolCallFormat?, tokenizer: any MLXLMCommon.Tokenizer)
    -> (spelling: String, id: Int)? {
    for candidate in toolOpenerCandidates(toolCallFormat) {
      if let id = dedicatedID(candidate, tokenizer: tokenizer) {
        return (candidate, id)
      }
    }
    return nil
  }

  /// The dedicated opener token id for a model's tool-call format when it is a single added token (row 1694).
  static func dedicatedToolOpenerID(toolCallFormat: ToolCallFormat?, tokenizer: any MLXLMCommon.Tokenizer) -> Int? {
    dedicatedToolOpener(toolCallFormat: toolCallFormat, tokenizer: tokenizer)?.id
  }

  /// Model-configured stop strings excluding single-token added markers already enforced at the
  /// token-ID loop (`NativeRingTokenLoop.stopTokenIDs` / `generateTokenTask`), so ordinary tokens
  /// spelling `<|im_end|>` or `<end_of_turn>` never truncate literal output (row 2673).
  static func textOnlyModelStopStrings(
    modelConfiguration: ModelConfiguration,
    tokenizer: any MLXLMCommon.Tokenizer
  ) -> Set<String> {
    let stopTokenIDs = NativeRingTokenLoop.stopTokenIDs(
      modelConfiguration: modelConfiguration,
      tokenizer: tokenizer)
    return modelConfiguration.effectiveStopStrings.filter { stop in
      guard let id = dedicatedID(stop, tokenizer: tokenizer) else { return true }
      return !stopTokenIDs.contains(id)
    }
  }

  /// The opener spellings whose dedicated token must have been sampled before a call counts.
  static func toolOpenerCandidates(_ toolCallFormat: ToolCallFormat?) -> [String] {
    switch toolCallFormat {
    // Framed token protocols decode by token ID already; Llama 3.1+ write bare JSON calls with no
    // opener at all (`{"name": …, "parameters": …}`), so `<|python_tag|>` cannot gate calls
    // (specs/meta-open-models.md).
    case .gptOSS, .atem, .llama3: []
    case .some(let format) where format != .json:
      format.createParser().startTag.map { [$0] } ?? []
    default: ["<tool_call>", "<|tool_call>", "<｜tool▁calls▁begin｜>", "<｜tool▁call▁begin｜>", "[TOOL_CALLS]"]
    }
  }

  func prompt(_ prompt: MLXArray) {}
  func process(logits: MLXArray) -> MLXArray { logits }
  func didSample(token: MLXArray) {
    lock.withLock {
      pending.append(token)
      // Older tokens were already evaluated by the iterator; reading them does not stall it.
      if pending.count > 512 { drain(keepingLast: 8) }
    }
  }

  var count: Int { lock.withLock { drain(keepingLast: 0); return seen } }

  private func drain(keepingLast keep: Int) {
    let ready = max(0, pending.count - keep)
    for token in pending.prefix(ready) where token.asArray(Int.self).contains(id) { seen += 1 }
    pending.removeFirst(ready)
  }

  func copy() -> DedicatedMarkerCounter {
    lock.withLock {
      let copy = DedicatedMarkerCounter(id: id)
      copy.pending = pending; copy.seen = seen
      return copy
    }
  }
}

extension LocalInferenceRequest {
  /// The answer text on the OpenAI chat wire. A reply that ended inside or right after its reasoning with an empty answer
  /// and no tool call carries the reasoning as `content`, unless `chat_template_kwargs.force_nonempty_content` is false
  /// (row 2261). A turn typed `tool_call_in_reasoning` keeps its empty answer: its reasoning holds raw call text that a
  /// client must not read as an answer.
  func answerText(_ completion: LocalChatCompletion, promptOwnsReasoning: Bool = false) -> String {
    // A prompt-owned span cut at the length limit is unfinished reasoning, never an answer (row 2461).
    if promptOwnsReasoning, completion.finishReason == "length" { return completion.text }
    // A reply cut at the length limit while still thinking is unfinished reasoning, never an answer: its `content`
    // stays empty instead of copying `reasoning_content` (coordinator decision 2026-11-09, row 2459; every reasoning model).
    guard forceNonemptyContent, completion.finishReason != "length", completion.toolCalls.isEmpty,
      completion.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      completion.finishReason != "tool_call_in_reasoning",
      let reasoning = completion.reasoning,
      !reasoning.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return completion.text }
    return reasoning
  }
}
