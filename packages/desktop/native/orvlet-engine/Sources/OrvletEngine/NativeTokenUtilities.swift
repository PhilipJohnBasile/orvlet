// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation
import MLX
import MLXLMCommon

/// One token of a `/tokenize` answer with pieces.
struct NativeTokenPiece: Sendable, Equatable {
  let id: Int
  let bytes: [UInt8]
}

/// Tokenization, detokenization and prompt rendering with the loaded model
/// (specs/orvlet-engine-runtime-parity.md, "Token utilities"). The caller holds the engine's turn.
extension NativeMLXEngine {
  static let maximumUtilityTokens = 1_048_576

  /// Active serving context window of the currently loaded model (0 when unloaded).
  var activeContextTokens: Int { selection?.contextTokens ?? 0 }

  func tokenize(_ text: String, addSpecial: Bool, parseSpecial: Bool, pieces: Bool) throws
    -> (ids: [Int], pieces: [NativeTokenPiece]?) {
    guard text.utf8.count <= LocalAPIRequest.maximumBodyBytes else {
      throw LocalAPIInputError.invalid("content exceeds 8 MiB.")
    }
    if let ggufModel {
      let ids = try ggufModel.tokenize(text, addSpecial: addSpecial, parseSpecial: parseSpecial)
      return (ids, pieces ? try ids.map { NativeTokenPiece(id: $0, bytes: try ggufModel.piece($0)) } : nil)
    }
    guard let tokenizer, let selection else { throw CoreFailure(code: "unavailable_capability", message: "Load a model first.") }
    guard parseSpecial else {
      throw LocalAPIInputError.invalid("parse_special: false is not supported for MLX models; their tokenizers always parse special tokens.")
    }
    let ids = tokenizer.encode(text: text, addSpecialTokens: addSpecial)
    guard pieces else { return (ids, nil) }
    let vocabulary = structuredVocabulary(selection)
    return (ids, ids.map { id in
      if let vocabulary, id < vocabulary.count, let bytes = vocabulary.tokenBytes[id] { return NativeTokenPiece(id: id, bytes: bytes) }
      return NativeTokenPiece(id: id, bytes: Array(tokenizer.decode(tokenIds: [id], skipSpecialTokens: false).utf8))
    })
  }

  func detokenize(_ ids: [Int]) throws -> String {
    guard ids.count <= Self.maximumUtilityTokens else { throw LocalAPIInputError.invalid("At most \(Self.maximumUtilityTokens) tokens.") }
    if let ggufModel { return try ggufModel.detokenize(ids) }
    guard let tokenizer, let selection else { throw CoreFailure(code: "unavailable_capability", message: "Load a model first.") }
    let limit = structuredVocabulary(selection)?.count
    for id in ids where id < 0 || (limit.map { id >= $0 } ?? (tokenizer.convertIdToToken(id) == nil)) {
      throw LocalAPIInputError.invalid("The token id \(id) is outside this model's vocabulary.")
    }
    return tokenizer.decode(tokenIds: ids, skipSpecialTokens: false)
  }

  /// The prompt generation would prefill for `request`, and its token count.
  func renderPrompt(_ request: LocalInferenceRequest) async throws -> (prompt: String, tokens: Int) {
    // A text model would drop images from the rendering (specs/orvlet-engine-vision.md).
    try EngineVisionLoader.checkImages(request, acceptsImages: acceptsImages, gguf: ggufModel != nil, acceptsVideo: acceptsVideo)
    if let ggufModel {
      guard !request.needsToolProtocol || ggufModel.supportsTools else {
        throw NativeChatInput.toolsUnsupported()
      }
      return try await ggufModel.render(NativeChatInput.ggufRequest(request, rawToolResults: ggufModel.passesRawToolResults, onyx: ggufModel.isOnyx, harmony: ggufModel.isHarmony))
    }
    guard let container else { throw CoreFailure(code: "unavailable_capability", message: "Load a model first.") }
    guard !request.needsToolProtocol || supportsTools else {
      throw NativeChatInput.toolsUnsupported()
    }
    try await planVideos(request)
    try await planAudios(request)
    return try await container.perform { context in
      let (processed, _) = try await NativeChatInput.prepare(context: context, request: request)
      let audios = request.messages.flatMap(\.audios)
      let prepared = if let audio = audios.first {
        try EngineAudioInput.preparedInput(processed, audio: audio, tokenizer: context.tokenizer)
      } else { processed }
      let tokens = prepared.text.tokens.asArray(Int.self)
      return (context.tokenizer.decode(tokenIds: tokens, skipSpecialTokens: false), tokens.count)
    }
  }

  func prepareLookaside(_ request: LocalInferenceRequest, approvedText: [String]) async throws -> NativeLookasidePrepared {
    guard let selection, let container, ggufModel == nil, let binding = request.lookasideRequestBinding,
      !EngineImageInput.hasImages(request), !EngineImageInput.hasAudio(request) else {
      throw CoreFailure(code: "unavailable_capability", message: "Lookaside preparation requires a loaded text MLX model.")
    }
    guard !request.needsToolProtocol || supportsTools else { throw NativeChatInput.toolsUnsupported() }
    let prepared = try await container.perform { context in
      let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
      let prompt = input.text.tokens.asArray(Int.self)
      let approved = approvedText.map { Array(context.tokenizer.encode(text: $0, addSpecialTokens: false).suffix(4096)) }
      return (prompt, approved)
    }
    guard prepared.0.count <= Self.maximumUtilityTokens else {
      throw LocalAPIInputError.invalid("The formatted lookaside prompt exceeds the token utility limit.")
    }
    let revision = NativeLookasidePreparationAuthority.revision(target: selection.identity, template: selection.chatTemplate?.digest)
    let lease = await NativeLookasidePreparationAuthority.shared.issue(target: selection.identity, request: binding, promptTokens: prepared.0)
    return NativeLookasidePrepared(tokenizerRevision: revision, promptTokens: prepared.0, approvedTokens: prepared.1, lease: lease)
  }

}

extension NativeGGUFModel {
  func tokenize(_ text: String, addSpecial: Bool, parseSpecial: Bool) throws -> [Int] {
    var error = [CChar](repeating: 0, count: 1024)
    let length = text.utf8.count
    var capacity = max(16, length + 8)
    for _ in 0..<2 {
      var tokens = [Int32](repeating: 0, count: capacity)
      var count = 0
      let status = text.withCString { bytes in
        lab_gguf_tokenize(pointer, bytes, length, addSpecial, parseSpecial, &tokens, capacity, &count, &error, error.count)
      }
      if status == 0 { return tokens.prefix(count).map(Int.init) }
      if status == 2 { capacity = count; continue }
      throw CoreFailure(code: "provider_failure", message: Self.message(error))
    }
    throw CoreFailure(code: "provider_failure", message: "GGUF tokenization returned inconsistent sizes.")
  }

  /// The token ids a chat request body (`messages`, `tools`, `enable_thinking`, `tool_choice`) would
  /// prefill, with the control-token guard applied, and the guard's outcome (row 1694).
  func chatPromptTokens(_ requestJSON: String) throws -> (tokens: [Int], outcome: String) {
    var error = [CChar](repeating: 0, count: 1024)
    var outcome = [CChar](repeating: 0, count: 512)
    var capacity = max(64, requestJSON.utf8.count + 64)
    for _ in 0..<2 {
      var tokens = [Int32](repeating: 0, count: capacity)
      var count = 0
      let status = requestJSON.withCString {
        lab_gguf_chat_prompt_tokens(pointer, $0, &tokens, capacity, &count, &outcome, outcome.count, &error, error.count)
      }
      if status == 0 { return (tokens.prefix(count).map(Int.init), Self.message(outcome)) }
      if status == 2 { capacity = count; continue }
      throw CoreFailure(code: "provider_failure", message: Self.message(error))
    }
    throw CoreFailure(code: "provider_failure", message: "GGUF chat tokenization returned inconsistent sizes.")
  }

  /// Parses `tokens` as the answer to a chat request body exactly as GGUF generation parses its output,
  /// with the row 1694 output marker guard: a marker counts only where its dedicated token id produced it.
  /// Returns the OpenAI-compatible message JSON (with `_orvlet_neutralized_markers`).
  func parseChatOutput(_ requestJSON: String, tokens: [Int]) throws -> [String: Any] {
    guard tokens.allSatisfy({ $0 >= 0 && $0 <= Int(Int32.max) }) else {
      throw LocalAPIInputError.invalid("Token ids must be non-negative integers in this model's vocabulary.")
    }
    let ids = tokens.map { Int32($0) }
    var error = [CChar](repeating: 0, count: 1024)
    var size = max(4096, tokens.count * 64)
    for _ in 0..<3 {
      var result = [CChar](repeating: 0, count: size)
      let status = requestJSON.withCString {
        lab_gguf_parse_chat_output(pointer, $0, ids, ids.count, &result, result.count, &error, error.count)
      }
      if status == 2 { size *= 8; continue }
      guard status == 0 else { throw CoreFailure(code: "provider_failure", message: Self.message(error)) }
      let data = Data(result.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) })
      guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw CoreFailure(code: "provider_failure", message: "The GGUF output parse returned no message.")
      }
      return object
    }
    throw CoreFailure(code: "provider_failure", message: "The GGUF output parse exceeds its buffer.")
  }

  func piece(_ id: Int) throws -> [UInt8] {
    var buffer = [CChar](repeating: 0, count: 256)
    var written = lab_gguf_token_piece(pointer, Int32(clamping: id), &buffer, buffer.count)
    if written < 0, -written > buffer.count {
      buffer = [CChar](repeating: 0, count: Int(-written))
      written = lab_gguf_token_piece(pointer, Int32(clamping: id), &buffer, buffer.count)
    }
    guard written >= 0 else { throw LocalAPIInputError.invalid("The token id \(id) is outside this model's vocabulary.") }
    return buffer.prefix(Int(written)).map { UInt8(bitPattern: $0) }
  }

  func detokenize(_ ids: [Int]) throws -> String {
    guard ids.allSatisfy({ $0 >= 0 && $0 <= Int(Int32.max) }) else {
      throw LocalAPIInputError.invalid("Token ids must be non-negative integers in this model's vocabulary.")
    }
    let tokens = ids.map { Int32($0) }
    var error = [CChar](repeating: 0, count: 1024)
    var size = max(64, tokens.count * 8)
    for _ in 0..<2 {
      var text = [CChar](repeating: 0, count: size)
      var written = 0
      let status = lab_gguf_detokenize(pointer, tokens, tokens.count, &text, text.count, &written, &error, error.count)
      if status == 0 { return String(decoding: text.prefix(written).map { UInt8(bitPattern: $0) }, as: UTF8.self) }
      if status == 2 { size = written + 1; continue }
      let message = Self.message(error)
      throw message.contains("vocabulary") ? LocalAPIInputError.invalid(message) as Error
        : CoreFailure(code: "provider_failure", message: message)
    }
    throw CoreFailure(code: "provider_failure", message: "GGUF detokenization returned inconsistent sizes.")
  }

  /// The prompt a chat turn would prefill, with the same role-alternation merge generation makes.
  func render(_ requestJSON: String) async throws -> (prompt: String, tokens: Int) {
    try await NativeChatInput.retryingStages(requestJSON, stages: [NativeChatInput.laterSystemInPlace(json:), NativeChatInput.mergingAdjacentRoles(json:)]) {
      try await renderAttempt($0)
    }
  }

  private func renderAttempt(_ requestJSON: String) async throws -> (prompt: String, tokens: Int) {
    let requestJSON = try await preparedRequest(requestJSON)
    var error = [CChar](repeating: 0, count: 2048)
    var prompt = [CChar](repeating: 0, count: 16 * 1024 * 1024 + 1)
    var tokens: Int32 = 0
    let status = requestJSON.withCString { json in
      lab_gguf_render_chat(pointer, json, &prompt, prompt.count, &tokens, &error, error.count)
    }
    guard status == 0 else { throw CoreFailure(code: "provider_failure", message: Self.message(error)) }
    return (String(decoding: prompt.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) }, as: UTF8.self), Int(tokens))
  }

  static func message(_ bytes: [CChar]) -> String {
    String(decoding: bytes.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) }, as: UTF8.self)
  }
}
