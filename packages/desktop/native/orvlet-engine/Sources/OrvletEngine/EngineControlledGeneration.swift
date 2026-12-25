// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation
import MLX
import MLXLMCommon

/// Requests with `logit_bias`, `banned_strings` or `token_healing`
/// (specs/orvlet-engine-sampling-controls.md). They run here instead of the ordinary loops: no draft
/// model, no kept prompt cache, and no tools, structured output, log-probabilities or thinking (those
/// combinations are refused while parsing).
enum EngineControlledGeneration {
  static func handles(_ request: LocalInferenceRequest) -> Bool { !request.controls.isEmpty }

  /// `LAB_GGUF_ROLLBACK` in lab_gguf_rules.h: the GGUF loop stopped at a banned string.
  static let ggufRollbackStatus: Int32 = 4

  private static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }

  private static func tooManyRollbacks() -> CoreFailure {
    CoreFailure(code: "provider_failure",
      message: "The model kept producing a banned string: \(LocalSamplingControls.maximumRollbacks) rollbacks were not enough. Rephrase the request or remove a banned string.")
  }

  // MARK: MLX

  /// One cached byte table per tokenizer file (token healing and exact token bytes).
  private static let vocabularies = VocabularyCache()

  static func generate(context: ModelContext, request: LocalInferenceRequest, contextLimit: Int,
    kvCacheConfiguration: KVCacheConfiguration? = nil,
    onPromptProgress: (@Sendable (LocalPromptProgress) -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    guard !EngineImageInput.hasAudio(request) else {
      throw CoreFailure(code: "unavailable_capability", message: "Audio input cannot be combined with token healing, logit bias or banned-string controls.")
    }
    let controls = request.controls
    let tokenizer = context.tokenizer
    var promptTokens: [Int]
    if let raw = request.rawPrompt {
      promptTokens = tokenizer.encode(text: raw, addSpecialTokens: true)
      guard !promptTokens.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The prompt has no tokens.") }
    } else {
      let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
      promptTokens = input.text.tokens.asArray(Int.self)
    }
    let vocabulary = vocabularies.value(for: context.configuration)
    // Token healing: back up the last prompt token and let the first sampled token extend its text.
    var healing: (prefix: [UInt8], allowed: [Int])?
    if controls.tokenHealing {
      guard let vocabulary else {
        throw invalid("token_healing needs a tokenizer the engine can read as bytes (byte-level BPE or SentencePiece); this model's cannot be.")
      }
      if promptTokens.count >= 2, let last = promptTokens.last, last < vocabulary.count,
        let bytes = vocabulary.tokenBytes[last], !bytes.isEmpty, UTF8Bytes.valid(bytes) {
        let allowed = vocabulary.tokenBytes.indices.filter { id in
          guard let candidate = vocabulary.tokenBytes[id] else { return false }
          return candidate.count >= bytes.count && candidate.starts(with: bytes)
        }
        promptTokens.removeLast()
        healing = (bytes, allowed)
      }
    }
    let maximumTokens = try LocalAPIRequest.outputTokens(requested: request.maxTokens,
      promptTokens: promptTokens.count, contextTokens: contextLimit)
    let sampling = request.sampling
    let parameters = GenerateParameters(
      maxTokens: maximumTokens, kvCache: kvCacheConfiguration, temperature: Float(request.temperature ?? 0.7),
      topP: Float(sampling.topP ?? 1), topK: sampling.topK ?? 0, minP: Float(sampling.minP ?? 0),
      repetitionPenalty: sampling.repetitionPenalty.map { Float($0) },
      presencePenalty: sampling.presencePenalty.map { Float($0) },
      frequencyPenalty: sampling.frequencyPenalty.map { Float($0) },
      prefill: NativePromptBoundary.prefill, seed: sampling.seed)
    let dryBreakers = NativeDRYSettings(sampling).map { ($0, $0.breakerTokens(vocabulary: vocabulary, tokenizer: tokenizer)) }
    var endTokens = context.configuration.eosTokenIds
    if let eos = tokenizer.eosTokenId { endTokens.insert(eos) }
    if let unknown = tokenizer.unknownTokenId { endTokens.insert(unknown) }
    for token in context.configuration.extraEOSTokens {
      if let id = tokenizer.convertTokenToId(token) { endTokens.insert(id) }
    }
    let modelStops = context.configuration.effectiveStopStrings.sorted().filter { !request.stop.contains($0) }
    let stops = LocalStopSequences(request.stop + modelStops)
    let scanner = BannedStringScanner(controls.bannedStrings)
    func bytes(of token: Int) -> [UInt8] {
      if let vocabulary, token < vocabulary.count, let bytes = vocabulary.tokenBytes[token] { return bytes }
      return Array(tokenizer.decode(tokenIds: [token], skipSpecialTokens: false).utf8)
    }

    onPromptProgress?(LocalPromptProgress(processed: 0, total: promptTokens.count, cached: 0, elapsedMs: 0))
    let started = ContinuousClock.now
    var cache = try context.model.newCache(parameters: parameters)
    var generated: [Int] = []
    var answer: [UInt8] = []
    var ends: [Int] = []
    var bans: [Int] = []
    var banPosition = -1
    var rollbacks = 0

    func segment(feeding input: [Int]) throws -> (TokenIterator, EngineLogitRulesProcessor) {
      let rules = EngineLogitRulesProcessor(bias: controls.logitBias, firstBan: bans,
        firstAllowed: generated.isEmpty ? healing?.allowed : nil)
      var segmentParameters = parameters
      segmentParameters.maxTokens = maximumTokens - generated.count
      let pipeline = NativeSamplingPipeline(parameters: segmentParameters, promptTokens: promptTokens + generated, dry: dryBreakers,
        compiledChain: EngineCompiledGraphCache.chainActive)
      let components = rules.isEmpty ? pipeline.components : pipeline.components.appendingLogitProcessor { rules }
      let iterator = try TokenIterator(input: LMInput(tokens: MLXArray(input.map { Int32($0) })), model: context.model,
        cache: cache, parameters: pipeline.parameters, components: components)
      if let problem = rules.problem { throw invalid(problem) }
      return (iterator, rules)
    }

    var (iterator, _) = try segment(feeding: promptTokens)
    let elapsed = started.duration(to: .now).components
    onPromptProgress?(LocalPromptProgress(processed: promptTokens.count, total: promptTokens.count, cached: 0,
      elapsedMs: Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000)))
    EngineRequestMeter.current?.promptDone()

    var finish = "stop"
    var stopped: String?
    var published = ""
    defer { MLX.Stream.defaultStream.synchronize() }
    loop: while true {
      try Task.checkCancellation()
      guard let token = autoreleasepool(invoking: { iterator.next() }) else { finish = "length"; break }
      if endTokens.contains(token) { break }
      let previous = answer.count
      generated.append(token)
      answer += bytes(of: token)
      ends.append(answer.count)
      guard answer.count <= LocalAPIRequest.maximumResponseBytes else {
        throw CoreFailure(code: "provider_failure", message: "The model response exceeds 4 MiB.")
      }
      if let match = scanner.firstMatch(in: answer, previous: previous) {
        // Roll back to the start of the token holding the match, ban that token there, and go on.
        rollbacks += 1
        guard rollbacks <= LocalSamplingControls.maximumRollbacks else { throw tooManyRollbacks() }
        let position = BannedStringScanner.token(holding: match, ends: ends)
        let banned = generated[position]
        bans = position == banPosition ? bans + [banned] : [banned]
        banPosition = position
        generated.removeSubrange(position...)
        ends.removeSubrange(position...)
        answer.removeSubrange((ends.last ?? 0)...)
        MLX.Stream.defaultStream.synchronize()
        let history = promptTokens + generated
        if canTrimPromptCache(cache), iterator.state == nil, let offset = cache.first?.offset, offset >= history.count - 1 {
          // Keep everything but the last kept token, and feed that token again.
          trimPromptCache(cache, numTokens: offset - (history.count - 1))
          (iterator, _) = try segment(feeding: [history.last!])
        } else {
          cache = try context.model.newCache(parameters: parameters)
          (iterator, _) = try segment(feeding: history)
        }
        continue
      }
      var text = String(decoding: answer, as: UTF8.self)
      if let healing { text = String(decoding: answer.dropFirst(min(healing.prefix.count, answer.count)), as: UTF8.self) }
      if let match = stops.firstMatch(in: text) {
        stopped = match.sequence
        published = match.prefix
        break loop
      }
      let visible = UTF8Bytes.boundary(answer, upTo: scanner.publishable(answer, ends: ends))
      let shown = healing.map { Array(answer[min($0.prefix.count, visible)..<visible]) } ?? Array(answer[..<visible])
      let snapshot = stops.publishable(String(decoding: shown, as: UTF8.self))
      if snapshot.utf8.count > published.utf8.count {
        published = snapshot
        if !controls.defersPublication { await onSnapshot(snapshot) }
      }
    }
    if stopped == nil {
      let text = healing.map { String(decoding: answer.dropFirst(min($0.prefix.count, answer.count)), as: UTF8.self) }
        ?? String(decoding: answer, as: UTF8.self)
      published = text
    }
    await onSnapshot(published)
    try Task.checkCancellation()
    let completion = LocalChatCompletion(text: published, promptTokens: promptTokens.count, outputTokens: generated.count,
      finishReason: stopped != nil ? "stop" : finish,
      stopSequence: stopped.flatMap { request.stop.contains($0) ? $0 : nil })
    try request.validateCompletion(completion)
    return completion
  }

  // MARK: GGUF

  /// Every retry remains in the caller's partition and keeps the configured prefill size.
  /// Shifted positions cannot currently be reconciled with retained rollback token boundaries.
  static func ggufSegmentSampling(_ request: LocalInferenceRequest, prefillChunk: Int?, contextShift: Bool) throws -> [String: Any] {
    guard !contextShift else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Sampling controls cannot be combined with GGUF context shift. Reload the model with context shift off before using logit_bias, banned_strings or token_healing.")
    }
    var sampling = NativeAPIGeneration.ggufSampling(request.sampling)
    sampling["partition"] = request.cachePartition.id
    if let prefillChunk { sampling["prefill_chunk"] = prefillChunk }
    if !request.stop.isEmpty { sampling["stop"] = request.stop }
    return sampling
  }

  static func generate(model: NativeGGUFModel, request: LocalInferenceRequest, contextLimit: Int,
    prefillChunk: Int? = nil, contextShift: Bool = false,
    onPromptProgress: (@Sendable (LocalPromptProgress) -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    let controls = request.controls
    let segmentSampling = try ggufSegmentSampling(request, prefillChunk: prefillChunk, contextShift: contextShift)
    let vocabularySize = Int(lab_gguf_vocab_size(model.pointer))
    if let wrong = controls.logitBias.keys.sorted().first(where: { $0 >= vocabularySize }) {
      throw invalid("The logit_bias token id \(wrong) is outside this model's vocabulary of \(vocabularySize) tokens.")
    }
    // Banned strings need the answer as raw text, so a chat request sends its rendered prompt
    // together with its guarded prompt token IDs (row 1694).
    var base: [UInt8]
    let guardedBaseIDs: [Int]?
    if let raw = request.rawPrompt {
      guard !raw.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The prompt is empty.") }
      base = Array(raw.utf8)
      guardedBaseIDs = nil
    } else {
      let chatJSON = try NativeChatInput.ggufRequest(request, rawToolResults: model.passesRawToolResults, onyx: model.isOnyx, harmony: model.isHarmony)
      base = Array(try await model.render(chatJSON).prompt.utf8)
      guardedBaseIDs = try model.chatPromptTokens(chatJSON).tokens
    }
    var healPrefix: [UInt8]?
    if controls.tokenHealing, let raw = request.rawPrompt {
      let ids = try model.tokenize(raw, addSpecial: true, parseSpecial: true)
      if ids.count >= 2, let last = ids.last {
        let piece = try model.piece(last)
        // A special token's text does not tokenize back to it without special parsing: never healed.
        if !piece.isEmpty, UTF8Bytes.valid(piece), base.count > piece.count, base.suffix(piece.count).elementsEqual(piece),
          try model.tokenize(String(decoding: piece, as: UTF8.self), addSpecial: false, parseSpecial: false) == [last] {
          base.removeLast(piece.count)
          healPrefix = piece
        }
      }
    }
    let maximumTokens = min(request.maxTokens ?? NativeAPIGeneration.ggufResponseTokens, NativeAPIGeneration.ggufResponseTokens)
    let stops = LocalStopSequences(request.stop)
    let kept = LockedBox([UInt8]())
    let keptEnds = LockedBox([Int]())
    let published = LockedBox("")
    let prefix = healPrefix
    @Sendable func visible(_ answer: [UInt8]) -> String {
      let end = UTF8Bytes.boundary(answer, upTo: answer.count)
      let start = min(prefix?.count ?? 0, end)
      return String(decoding: answer[start..<end], as: UTF8.self)
    }
    var keptTokens = 0
    var bans: [[UInt8]] = []
    var rollbacks = 0
    var promptTokens: Int?
    while true {
      try Task.checkCancellation()
      var sampling = segmentSampling
      if !controls.logitBias.isEmpty { sampling["logit_bias"] = controls.ggufBias }
      if !controls.bannedStrings.isEmpty { sampling["banned_strings"] = controls.bannedStrings }
      if !kept.value.isEmpty {
        sampling["retained_output"] = kept.value.map(Int.init)
        sampling["retained_token_ends"] = keptEnds.value
      }
      if !bans.isEmpty { sampling["first_token_ban"] = bans.map { $0.map(Int.init) } }
      if let healPrefix, kept.value.isEmpty { sampling["first_token_prefix"] = healPrefix.map(Int.init) }
      // A prompt must be text: a kept answer that ends inside a character is cut back to it.
      var prompt = base + kept.value
      prompt.removeLast(prompt.count - UTF8Bytes.boundary(prompt, upTo: prompt.count))
      var body: [String: Any] = ["raw_prompt": String(decoding: prompt, as: UTF8.self), "sampling": sampling]
      if let guardedBaseIDs {
        if kept.value.isEmpty {
          body["prompt_ids"] = guardedBaseIDs
        } else {
          let keptLimit = UTF8Bytes.boundary(kept.value, upTo: kept.value.count)
          let keptText = String(decoding: kept.value[0..<keptLimit], as: UTF8.self)
          let keptIDs = keptText.isEmpty ? [] : try model.tokenize(keptText, addSpecial: false, parseSpecial: false)
          body["prompt_ids"] = guardedBaseIDs + keptIDs
        }
      }
      let data = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
      let segmentMaximum = maximumTokens - keptTokens
      guard segmentMaximum > 0 else { break }
      let first = promptTokens == nil
      var progress: (@Sendable (LocalPromptProgress) -> Void)?
      if first {
        let meter = EngineRequestMeter.current
        progress = { (update: LocalPromptProgress) -> Void in
          if update.processed >= update.total { meter?.promptDone() }
          onPromptProgress?(update)
        }
      }
      let snapshot: @Sendable (String) async -> Void = { (text: String) async -> Void in
        // A later rollback can reach an older retained token. SSE cannot retract prior deltas,
        // so banned-string requests publish only their final accepted answer.
        guard !controls.defersPublication else { return }
        let shown = stops.publishable(visible(kept.value + Array(text.utf8)))
        guard shown.utf8.count > published.value.utf8.count else { return }
        published.value = shown
        await onSnapshot(shown)
      }
      let result = try await model.generateChat(request: String(decoding: data, as: UTF8.self),
        contextTokens: contextLimit, maximumTokens: segmentMaximum, temperature: request.temperature ?? 0.7, raw: true,
        onPromptProgress: progress, onSnapshot: snapshot)
      if first { promptTokens = result.usage.promptTokens }
      let object = (try? JSONSerialization.jsonObject(with: result.json) as? [String: Any]) ?? [:]
      if let rollback = object["rollback"] as? [String: Any] {
        rollbacks += 1
        guard rollbacks <= LocalSamplingControls.maximumRollbacks else { throw tooManyRollbacks() }
        guard let keep = rollback["keep"] as? [Int], let ban = rollback["ban"] as? [Int], let tokens = rollback["keep_tokens"] as? Int,
          let ends = rollback["ends"] as? [Int],
          tokens == ends.count, keep.allSatisfy({ (0...255).contains($0) }),
          ban.allSatisfy({ (0...255).contains($0) }),
          ends.allSatisfy({ $0 >= 0 && $0 <= keep.count }),
          zip(ends, ends.dropFirst()).allSatisfy({ pair in pair.0 <= pair.1 }), (ends.last ?? 0) == keep.count else {
          throw CoreFailure(code: "provider_failure", message: "The GGUF runtime returned an invalid rollback.")
        }
        let banBytes = ban.map { UInt8(truncatingIfNeeded: $0) }
        // The same position as the last rollback keeps its bans; a new position starts over.
        bans = keep.count == kept.value.count ? bans + [banBytes] : [banBytes]
        kept.value = keep.map { UInt8($0) }
        keptEnds.value = ends
        keptTokens = tokens
        continue
      }
      guard let content = object["content"] as? String else {
        throw CoreFailure(code: "provider_failure", message: "The GGUF runtime returned no answer.")
      }
      let full = visible(kept.value + Array(content.utf8))
      let match = stops.firstMatch(in: full)
      let outputTokens = keptTokens + result.usage.outputTokens
      let completion = LocalChatCompletion(text: match?.prefix ?? full, promptTokens: promptTokens ?? 0,
        outputTokens: outputTokens, finishReason: match != nil ? "stop" : result.usage.outputTokens >= segmentMaximum ? "length" : "stop",
        stopSequence: match?.sequence)
      try request.validateCompletion(completion)
      await onSnapshot(completion.text)
      return completion
    }
    let text = visible(kept.value)
    let completion = LocalChatCompletion(text: text, promptTokens: promptTokens ?? 0, outputTokens: keptTokens, finishReason: "length")
    await onSnapshot(text)
    return completion
  }
}

/// The byte table of the last tokenizer asked for (building one reads tokenizer.json).
private final class VocabularyCache: @unchecked Sendable {
  private let lock = NSLock()
  private var entry: (path: String, value: StructuredOutputVocabulary?)?

  func value(for configuration: ModelConfiguration) -> StructuredOutputVocabulary? {
    let directory: URL
    switch configuration.tokenizerSource {
    case .directory(let url)?: directory = url
    default:
      guard case .directory(let url) = configuration.id else { return nil }
      directory = url
    }
    let file = directory.appendingPathComponent("tokenizer.json")
    if let entry = lock.withLock({ entry }), entry.path == file.path { return entry.value }
    let value = try? StructuredOutputVocabulary(tokenizerFile: file)
    lock.withLock { entry = (file.path, value) }
    return value
  }
}
