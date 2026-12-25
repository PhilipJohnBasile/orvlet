// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: image tokens in a call's admission (specs/orvlet-engine-vision.md).

import Foundation
import MLX
import MLXLMCommon

/// One MLX turn's memory reservation.
///
/// The fixed working memory is reserved first, and the key/value cache is
/// reserved from what each model call can hold: `NativeTurnAdmissionPlan` is the
/// arithmetic, this is where it meets the shared governor and Metal's wired
/// limit. A tool loop's later calls hold every earlier tool result, so the
/// reservation grows with them; a call that only says "hi" reserves a few
/// thousand tokens, not the model's window.
actor NativeMLXTurnAdmission {
  private let core: EngineGovernor
  private let policy: NativeMLXWiredPolicy
  private let plan: NativeTurnAdmissionPlan
  private let tokenizer: any MLXLMCommon.Tokenizer
  private let phasePricing: NativeMLXPhasePricing?
  private let additionalWorkspaceBytes: UInt64
  private let preferredChunk: Int?
  /// The chunk of the request partition's retained cache entry; tried first so memory-priced chunk
  /// selection does not change the prompt-cache identity between turns (row 1450 / fixed-boundary-v4).
  private let retainedChunk: Int?
  private let reclaimIdle: (@Sendable () -> (cleared: Int, tokens: Int))?
  private var phaseReservedBytes: UInt64 = 0
  private(set) var selectedPrefillChunk: Int?
  private(set) var phaseReceipt: NativeMLXPhasePricing.Candidate?
  /// What the last phase admission priced, chose and reclaimed (nil on the fixed path).
  private(set) var phaseAdmissionReceipt: NativeMLXPhaseAdmissionReceipt?
  /// A cache precision this model could load with that stores tokens in less
  /// memory, to suggest when a turn does not fit. Nil when there is none.
  private let smallerPrecision: KVCachePrecision?
  private var began = false
  private var leases: [NativeMemoryLease] = []
  private var tickets: [WiredMemoryTicket] = []
  private(set) var heldTokens = 0
  /// Why the last admission failed. Kept because the SDK session may wrap what
  /// a model call throws, and the person should read this one.
  private(set) var refusal: CoreFailure?

  init(
    core: EngineGovernor, policy: NativeMLXWiredPolicy, plan: NativeTurnAdmissionPlan,
    tokenizer: any MLXLMCommon.Tokenizer, smallerPrecision: KVCachePrecision? = nil,
    phasePricing: NativeMLXPhasePricing? = nil, preferredChunk: Int? = nil, retainedChunk: Int? = nil,
    additionalWorkspaceBytes: UInt64 = 0, reclaimIdle: (@Sendable () -> (cleared: Int, tokens: Int))? = nil
  ) {
    self.retainedChunk = retainedChunk
    self.core = core; self.policy = policy; self.plan = plan; self.tokenizer = tokenizer
    self.smallerPrecision = smallerPrecision
    self.phasePricing = phasePricing; self.preferredChunk = preferredChunk; self.reclaimIdle = reclaimIdle
    self.additionalWorkspaceBytes = additionalWorkspaceBytes
  }

  /// Fixed profiles reserve now; phase profiles reserve their complete peak after counting.
  func begin() async throws {
    guard !began else { return }
    if phasePricing == nil {
      var estimate = plan.baseEstimate
      let scratch = estimate.scratchBytes.addingReportingOverflow(additionalWorkspaceBytes)
      guard !scratch.overflow else { throw CoreFailure(code: "invalid_input", message: "Model phase memory geometry overflows.") }
      estimate.scratchBytes = scratch.partialValue
      try await reserve(estimate)
    }
    began = true
  }

  /// Grow the reservation to cover one model call before it runs. `imageTokens` is the estimate
  /// for the call's images (specs/orvlet-engine-vision.md, "Limits").
  func admit(_ turn: NativeTurnText, imageTokens: Int = 0, literalTokenCount: Int? = nil) async throws {
    if let count = literalTokenCount, !(1...32768).contains(count) {
      throw CoreFailure(code: "invalid_input", message: "Invalid literal input admission count.")
    }
    refusal = nil
    // Counting a large tool loop's prompt costs real time, and most calls fit
    // what an earlier one reserved: skip it when even the byte bound fits.
    let bound = plan.callTokens(
      textTokens: (literalTokenCount ?? NativeTurnAdmissionPlan.textTokenBound(utf8Bytes: turn.text.utf8.count)) + imageTokens,
      messages: turn.messages, tools: turn.tools)
    guard bound > heldTokens, heldTokens < plan.contextTokens else { return }
    // A text far larger than the window is refused from a leading part of it, before the whole
    // is tokenized (a multi-megabyte prompt took seconds to count only to be refused).
    if literalTokenCount == nil { try refuseOversizedEarly(turn.text) }
    let counted = literalTokenCount ?? tokenizer.encode(text: turn.text, addSpecialTokens: false).count
    do {
      if let refusal = plan.refusal(textTokens: counted) { throw refusal }
      let tokens = plan.callTokens(textTokens: counted + imageTokens, messages: turn.messages, tools: turn.tools)
      if let phasePricing {
        let prompt = plan.callTokens(textTokens: counted + imageTokens, messages: turn.messages, tools: turn.tools)
          - max(0, plan.maximumTokens)
        try await admitPhase(phasePricing, promptTokens: prompt, totalTokens: tokens)
        return
      }
      guard let growth = try plan.growth(covering: tokens, held: heldTokens) else { return }
      // Named only if it is refused: what response limit or cache would fit.
      let advice = core.memoryStatus().flatMap { status in
        try? plan.advice(
          tokens: tokens, held: heldTokens, availableBytes: status.availableBytes,
          smallerPrecision: smallerPrecision, runningStreams: max(0, core.activeReservationCount() - 1))
      }
      try await reserve(growth.estimate, advice: advice)
      heldTokens = growth.tokens
    } catch let failure as CoreFailure {
      refusal = failure
      throw failure
    }
  }

  /// Every candidate obtains the same governor's lease before any model forward.
  private func admitPhase(_ pricing: NativeMLXPhasePricing, promptTokens: Int, totalTokens: Int) async throws {
    let candidates = NativeMLXPhasePricing.retainedFirst(try pricing.candidates(plan: plan, promptTokens: promptTokens,
      totalTokens: totalTokens, preferredChunk: selectedPrefillChunk ?? preferredChunk),
      retainedChunk: selectedPrefillChunk == nil ? retainedChunk : nil)
    var lastFailure: CoreFailure?
    var prices: [NativeMLXPhaseAdmissionReceipt.Price] = []
    for candidate in candidates {
      let peak = try candidate.estimate.total().addingReportingOverflow(additionalWorkspaceBytes)
      guard !peak.overflow else { throw CoreFailure(code: "invalid_input", message: "Model phase memory geometry overflows.") }
      prices.append(.init(chunk: candidate.chunk, peakBytes: peak.partialValue,
        prefillBytes: candidate.prefillBytes, decodeBytes: candidate.decodeBytes))
    }
    var reclaimed: (cleared: Int, tokens: Int)?
    func record(_ chunk: Int?) {
      phaseAdmissionReceipt = NativeMLXPhaseAdmissionReceipt(candidates: prices, selectedChunk: chunk,
        reclaimedEntries: reclaimed?.cleared ?? 0, reclaimedTokens: reclaimed?.tokens ?? 0,
        reclaimAttempted: reclaimed != nil)
    }
    for attempt in 0...1 {
      for (candidate, price) in zip(candidates, prices) {
        let total = price.peakBytes
        let added = total > phaseReservedBytes ? total - phaseReservedBytes : 0
        do {
          if added > 0 { try await reserve(NativeMemoryEstimate(scratchBytes: added)) }
          phaseReservedBytes = max(phaseReservedBytes, total)
          selectedPrefillChunk = candidate.chunk
          phaseReceipt = candidate
          heldTokens = try plan.growth(covering: candidate.totalTokens, held: 0)?.tokens ?? 0
          record(candidate.chunk)
          return
        } catch let failure as CoreFailure {
          guard failure.code == "resource_pressure", core.systemConditions.memoryPressure < 2 else {
            record(nil)
            throw failure
          }
          lastFailure = failure
        }
      }
      guard attempt == 0, let reclaimIdle else { break }
      reclaimed = reclaimIdle()
    }
    record(nil)
    throw lastFailure ?? CoreFailure(code: "resource_pressure", message: "This model's prefill and decode phases do not fit the current memory budget.")
  }

  /// Optionally reserve the extra cache row and one additional forward's working space used by
  /// parallel draft candidates. Refusal selects the existing single-draft path for this request.
  func admitParallelCandidateRow(draftCache: KVCacheCost) async -> Bool {
    guard began, heldTokens > 0 else { return false }
    do {
      let targetBytes = try plan.cache.bytes(tokens: heldTokens)
      let draftBytes = try draftCache.bytes(tokens: heldTokens)
      let (cacheBytes, overflow) = targetBytes.addingReportingOverflow(draftBytes)
      guard !overflow else { return false }
      try await reserve(NativeMemoryEstimate(cacheBytes: cacheBytes, scratchBytes: NativeTurnAdmissionPlan.scratchBytes))
      return true
    } catch {
      // This is an optional optimization. Keep the already-admitted request alive and let the
      // caller use the established one-row speculative iterator.
      return false
    }
  }

  /// Bytes of leading text counted per context token before the whole text is. Text of ordinary
  /// languages and code averages 3–5 bytes per token, so a leading part this long holds more tokens
  /// than the window whenever the whole text is far too large.
  static let earlyCheckBytesPerToken = 8
  /// Tokens a cut through a word can add or remove at the end of the leading part.
  static let earlyCheckMargin = 8

  /// Refuses when a leading part of `text` (cut at whitespace, so pre-tokenization is unchanged
  /// before the cut) already holds more tokens than the window. Otherwise the whole text is counted.
  func refuseOversizedEarly(_ text: String) throws {
    let limit = plan.contextTokens.multipliedReportingOverflow(by: Self.earlyCheckBytesPerToken)
    guard !limit.overflow, text.utf8.count > limit.partialValue,
      let leading = Self.leadingText(text, maximumBytes: limit.partialValue) else { return }
    let counted = tokenizer.encode(text: String(leading), addSpecialTokens: false).count - Self.earlyCheckMargin
    guard counted > plan.contextTokens, let failure = plan.refusal(textTokens: counted) else { return }
    refusal = failure
    throw failure
  }

  /// The longest prefix of at most `maximumBytes` UTF-8 bytes that ends just after whitespace, or nil.
  static func leadingText(_ text: String, maximumBytes: Int) -> Substring? {
    let utf8 = text.utf8
    guard maximumBytes > 0, utf8.count > maximumBytes else { return nil }
    var end = utf8.index(utf8.startIndex, offsetBy: maximumBytes)
    while end > utf8.startIndex {
      let previous = utf8.index(before: end)
      if [0x20, 0x0A, 0x09, 0x0D].contains(utf8[previous]) { break }
      end = previous
    }
    guard end > utf8.startIndex, let cut = end.samePosition(in: text) else { return nil }
    return text[..<cut]
  }

  /// End the wired tickets, then release the reservations. Call only after the
  /// generation has unwound, so no tensor of this turn is still referenced.
  func end() async {
    for ticket in tickets {
      _ = await ticket.end()
    }
    tickets.removeAll()
    leases.removeAll()
  }

  private func reserve(_ estimate: NativeMemoryEstimate, advice: String? = nil) async throws {
    // The governor decides; the wired ticket follows only once it has agreed,
    // so a ticket never waits for capacity the governor would refuse.
    let lease = try core.reserveModelMemory(estimate, job: UUID().uuidString, advice: advice)
    // TEMPORARY A/B: ORVLET_TMP_TURN_RESERVATION=1 keeps turn tickets out of MLX's wired limit.
    let kind: WiredMemoryTicketKind =
      ProcessInfo.processInfo.environment["ORVLET_TMP_TURN_RESERVATION"] == "1" ? .reservation : .active
    let size = Int(try estimate.total())
    let ticket = policy.ticket(size: size, kind: kind)
    _ = await ticket.start()
    leases.append(lease)
    tickets.append(ticket)
  }
}

/// Diagnostic receipt of one phase-priced MLX admission (specs/orvlet-engine-phase-admission-row-1450.md).
/// Byte values are the governor reservations priced before any model forward, not measurements.
struct NativeMLXPhaseAdmissionReceipt: Sendable, Equatable {
  struct Price: Sendable, Equatable {
    let chunk: Int
    let peakBytes: UInt64
    let prefillBytes: UInt64
    let decodeBytes: UInt64
  }

  /// Distinct candidates in trial order (largest affordable chunk first).
  let candidates: [Price]
  /// The admitted chunk, or nil when every candidate was refused.
  let selectedChunk: Int?
  /// Completed idle hot-cache entries released before the retry, and their prompt tokens.
  let reclaimedEntries: Int
  let reclaimedTokens: Int
  /// True when the first pass was refused and idle reclamation ran once.
  let reclaimAttempted: Bool
}

extension NativeTurnText {
  /// A local API request as NativeAPIGeneration renders it.
  init(_ request: LocalInferenceRequest) {
    var parts: [String] = []
    for message in request.messages {
      // A tool result is rendered with its call's id and name around it.
      var content = message.content
      for audio in message.audios { content = content.replacingOccurrences(of: audio.placeholder, with: "") }
      var lines = [content, message.toolCallID ?? ""]
      for call in message.toolCalls { lines += [call.id, call.name, call.arguments] }
      parts.append(lines.joined(separator: "\n"))
    }
    if let raw = request.rawPrompt { parts = [raw] }
    parts.append(request.policyInstruction ?? "")
    let tools: [String] = request.enabledTools.map { tool in
      [tool.name, tool.description, String(decoding: tool.parameters, as: UTF8.self)].joined(separator: "\n")
    }
    self.init(parts: parts, tools: tools)
  }
}
