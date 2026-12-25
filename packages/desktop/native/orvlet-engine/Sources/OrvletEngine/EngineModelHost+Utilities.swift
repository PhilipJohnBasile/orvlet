// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Token utilities served by the loaded model (specs/orvlet-engine-runtime-parity.md, "Token
/// utilities"). Each takes a turn in the same arrival-order gate as a chat request, and a named model
/// that is not loaded is loaded for it, as a chat request would be.
extension EngineModelHost: LocalTokenUtilityResponding {
  private func withModelTurn<T: Sendable>(_ name: String?,
    _ body: @Sendable (NativeMLXEngine) async throws -> T) async throws -> (model: String, value: T) {
    let target: String, alias: String?
    if let name {
      (target, alias) = await presetTable().resolve(name)
    } else {
      guard let activeModelID else {
        throw LocalAPIInputError.invalid("No model is loaded in the Orvlet Engine, so name one: GET /v1/models lists the models on this Mac.")
      }
      target = activeModelID; alias = nil
    }
    let turn = try await prepareTurn(model: target, allowsLoad: true, alias: alias, allowShared: false)
    defer { finishRequest(modelID: turn.modelID, shared: turn.shared) }
    let value = try await body(turn.engine)
    return (name ?? target, value)
  }

  func tokenize(model: String?, content: String, addSpecial: Bool, parseSpecial: Bool, pieces: Bool) async throws
    -> (model: String, ids: [Int], pieces: [NativeTokenPiece]?) {
    let result = try await withModelTurn(model) { engine in
      try await engine.tokenize(content, addSpecial: addSpecial, parseSpecial: parseSpecial, pieces: pieces)
    }
    return (result.model, result.value.ids, result.value.pieces)
  }

  func detokenize(model: String?, tokens: [Int]) async throws -> (model: String, content: String) {
    let result = try await withModelTurn(model) { engine in try await engine.detokenize(tokens) }
    return (result.model, result.value)
  }

  func renderPrompt(model: String?, request: LocalInferenceRequest) async throws -> (model: String, prompt: String, tokens: Int) {
    let selected = model ?? activeModelID
    let applied = await utilityRequest(model: selected, request: request)
    let result = try await withModelTurn(selected) { [applied] engine in try await engine.renderPrompt(applied) }
    return (result.model, result.value.prompt, result.value.tokens)
  }

  func countChatInputTokens(model: String?, request: LocalInferenceRequest) async throws -> (model: String, tokens: Int, contextSize: Int) {
    let selected = model ?? activeModelID
    let applied = await utilityRequest(model: selected, request: request)
    let result = try await withModelTurn(selected) { [applied] engine in
      let rendered = try await engine.renderPrompt(applied)
      return (tokens: rendered.tokens, contextSize: await engine.activeContextTokens)
    }
    return (result.model, result.value.tokens, result.value.contextSize)
  }

  private func utilityRequest(model: String?, request: LocalInferenceRequest) async -> LocalInferenceRequest {
    var applied: LocalInferenceRequest
    if let model {
      let (target, alias) = await presetTable().resolve(model)
      applied = await presetTable().applying(model: target, alias: alias, to: request)
      // A checkpoint that always reasons renders with thinking on unless the request says otherwise, as a chat request does
      // (row 2911); without this /apply-template and token counts refused such a model.
      if applied.thinking == nil, await alwaysReasons(model: target) { applied.thinking = true }
    } else { applied = request }
    return applied
  }

  func prepareLookaside(model: String?, request: LocalInferenceRequest, approvedText: [String]) async throws -> (model: String, preparation: NativeLookasidePrepared) {
    let selected = model ?? activeModelID
    let applied = await utilityRequest(model: selected, request: request)
    let result = try await withModelTurn(selected) { [applied] engine in
      try await engine.prepareLookaside(applied, approvedText: approvedText)
    }
    return (result.model, result.value)
  }

}
