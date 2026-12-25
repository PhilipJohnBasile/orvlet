// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2018: after a reply finishes, the engine prefills the conversation *through that reply* into
/// the retained prompt cache while it is idle, so the user's next turn starts decoding without
/// re-reading the previous answer and its usage reports the reused tokens
/// (specs/orvlet-engine-idle-prefill-row-2018.md).
///
/// One plan is held at a time: a newer reply replaces an older one, and a new request cancels the
/// plan before it can take a turn, so an idle prefill can never run over a conversation that has
/// already moved on. The plan renders the conversation exactly as the next request will render it:
/// the finished reply is appended as an assistant message carrying its answer only, so the turn's
/// own thinking is not replayed into the history (row 2169).
///
/// The prefill itself is the cache-warming turn the engine already owns (`warmCache`): it takes the
/// same partition, the same reuse key and the same chat rendering a real request would, and it
/// generates no token.
enum EngineIdlePrefill {
  /// Quiet time after the last reply before the prefill may run ("quiet for a few seconds", row
  /// 2169); tests shorten it.
  static let delay = LockedBox<Duration>(.seconds(3))
  /// Tests turn it off to compare an unchanged conversation against a cold prefill.
  static let enabled = LockedBox<Bool>(true)

  /// The conversation a finished reply leaves behind, and where it belongs.
  struct Plan: Sendable {
    let model: String
    let identity: String
    let partition: PromptCachePartition
    /// This plan's identity: a newer plan (or a cancel) makes an older one non-current.
    let issued = UUID().uuidString
    let request: LocalInferenceRequest
  }

  /// The waiting plan and its timer, identified by the plan's own `issued` id.
  private final class State: @unchecked Sendable {
    let lock = NSLock()
    var pending: Plan?
    var task: Task<Void, Never>?
  }
  private static let state = State()

  /// Builds the prefill of the conversation `request` served, with `reply` appended. Nil when the
  /// request is one the engine keeps no cache for (a one-shot side request, a raw prompt, an image
  /// or audio turn) or when the idle prefill is switched off.
  static func plan(request: LocalInferenceRequest, reply: LocalChatCompletion,
    model: String, identity: String) -> Plan? {
    guard enabled.value, !request.oneShot, request.rawPrompt == nil, request.prediction == nil,
      request.qualificationInputTokenIDs == nil,
      !EngineImageInput.hasImages(request), !EngineImageInput.hasAudio(request) else { return nil }
    var continued = request
    // The reply is appended as the next request will send it: its answer (and any tool calls it
    // proposed), without the reasoning of the turn that produced it.
    continued.messages.append(LocalChatMessage(role: .assistant, content: reply.text,
      toolCalls: reply.toolCalls))
    continued.allowsModelLoad = false
    continued.returnProgress = false
    continued.returnLoadProgress = false
    return Plan(model: model, identity: identity, partition: request.cachePartition, request: continued)
  }

  /// Waits `delay` and runs `plan`, replacing any plan already waiting.
  static func install(_ plan: Plan, run: @escaping @Sendable (Plan) async -> Void) {
    let wait = delay.value
    let state = Self.state
    state.lock.lock()
    state.pending = plan
    state.task?.cancel()
    state.task = Task {
      try? await Task.sleep(for: wait)
      guard !Task.isCancelled, let current = state.lock.withLock({ state.pending?.issued == plan.issued ? state.pending : nil }) else { return }
      await run(current)
      state.lock.withLock { if state.pending?.issued == plan.issued { state.pending = nil } }
    }
    state.lock.unlock()
  }

  /// Drops the waiting plan: a new request took the model before the quiet time was over.
  static func cancel() {
    let state = Self.state
    state.lock.lock()
    state.pending = nil
    state.task?.cancel()
    state.task = nil
    state.lock.unlock()
  }

  /// Whether this plan is still the newest one to run (a later reply or a new request superseded it).
  static func stillCurrent(_ plan: Plan) -> Bool {
    let state = Self.state
    return state.lock.withLock { state.pending?.issued == plan.issued }
  }

  /// Tests: whether a plan is waiting for its quiet time.
  static func waitingForTesting() -> Bool {
    let state = Self.state
    return state.lock.withLock { state.pending != nil }
  }
}
