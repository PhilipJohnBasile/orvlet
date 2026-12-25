// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import MLXLLM
import MLXVLM

/// Full-prompt forward sizes, including the final forward that produces the raw row.
/// A partial hit is safe only when both prompts used the same earlier forward shapes.
struct NativePromptSchedule: Equatable {
  static let sharedBatchMaximumChunk = 64
  let chunks: [Int]
  var tokens: Int { chunks.reduce(0, +) }
  var ends: [Int] {
    var position = 0
    return chunks.map { position += $0; return position }
  }
  var encoded: String { chunks.map(String.init).joined(separator: ",") }

  init?(_ chunks: [Int]) {
    guard !chunks.isEmpty, chunks.count <= 32768, chunks.allSatisfy({ (1...Int(Int32.max)).contains($0) }),
      chunks.reduce(Int64(0), { $0 + Int64($1) }) <= Int64(Int32.max) else { return nil }
    self.chunks = chunks
  }

  init?(encoded: String, tokens: Int) {
    let parts = encoded.split(separator: ",", omittingEmptySubsequences: false)
    let values = parts.compactMap { Int($0) }
    guard values.count == parts.count, let plan = Self(values), plan.tokens == tokens,
      plan.encoded == encoded else { return nil }
    self = plan
  }

  /// `reservesFinalToken`: a prompt longer than one step ends with a separate 1-token forward that
  /// produces the raw row (fixed-boundary-v4 for prompts the boundary prepares itself). Chunk edges
  /// before it stay at multiples of the step from position 0.
  /// `evenTail`: cut the last full chunk and its stub into two equal chunks (row 2157); the edges in
  /// front of them stay on the fixed grid, so a kept prefix is unaffected.
  static func standard(tokens: Int, prefill: PrefillParameters = NativePromptBoundary.prefill,
    reservesFinalToken: Bool = false, evenTail: Bool = false) -> Self? {
    guard tokens > 0 else { return nil }
    let ceiling = prefill.resolvedStepSize()
    if prefill.chunking == .remainder {
      if evenTail, reservesFinalToken, tokens > ceiling,
        let even = NativeEvenPrefillChunks.chunks(tokens: tokens - 1, step: ceiling) {
        // The reserved token is the logits forward the fixed schedule already ends with.
        return Self(even + [1])
      }
      var chunks: [Int] = [], left = tokens
      while left > ceiling { chunks.append(ceiling); left -= ceiling }
      if reservesFinalToken, tokens > ceiling, left > 1 {
        chunks.append(left - 1)
        chunks.append(1)
      } else {
        chunks.append(left)
      }
      return Self(chunks)
    }
    guard prefill.chunking == .balanced else { return nil }
    guard tokens > ceiling, let size = prefill.chunkLength(forChunking: tokens - 1) else { return Self([tokens]) }
    var chunks: [Int] = [], position = 0
    while tokens - position > 1 {
      let count = min(size, tokens - position - 1)
      chunks.append(count); position += count
    }
    chunks.append(tokens - position)
    return Self(chunks)
  }

  static func forModel(_ model: any LanguageModel, tokens: Int, prefill: PrefillParameters = NativePromptBoundary.prefill,
    evenTail: Bool = false) -> Self? {
    // The fused-decode decorator forwards preparation to its base (row 1582).
    if let fused = model as? MegakernelDecodeModel { return forModel(fused.base, tokens: tokens, prefill: prefill, evenTail: evenTail) }
    if let batched = model as? MLXDecodeBatchModel {
      return batched.promptSchedule(tokens: tokens, prefill: prefill)
    }
    if let adapter = model as? LabQuantizedKVModelAdapter {
      var adjusted = prefill
      adjusted.stepSize = min(prefill.stepSize ?? adapter.prefillChunk, adapter.prefillChunk)
      // The wrapper keeps its own preparation, so its schedule is the runtime's native shape.
      guard forModel(adapter.base, tokens: tokens, prefill: adjusted) != nil else { return nil }
      return standard(tokens: tokens, prefill: adjusted, evenTail: evenTail)
    }
    // The page adapter (rows 1121, 1272) forwards every call to its base, so it keeps the base's schedule.
    if let paged = model as? LabPagedKVModelAdapter { return forModel(paged.base, tokens: tokens, prefill: prefill, evenTail: evenTail) }
    // So does the float16 attention adapter (it changes only the attention caches' storage).
    if let half = model as? NativeHalfPrecisionKVModelAdapter { return forModel(half.base, tokens: tokens, prefill: prefill, evenTail: evenTail) }
    guard preparesItself(model) else { return nil }
    return standard(tokens: tokens, prefill: prefill, reservesFinalToken: true, evenTail: evenTail)
  }

  /// Row 2157: the schedule the request prefills on. A cold miss on a stateless full-attention model
  /// may cut its tail evenly; a resumed prefix or a checkpointed model (`preservesFixedGrid: true`)
  /// keeps the fixed schedule so complete step-size chunk boundaries remain aligned and capturable.
  static func prefill(_ fixed: Self?, model: any LanguageModel, tokens: Int,
    parameters: PrefillParameters = NativePromptBoundary.prefill, reused: Bool,
    preservesFixedGrid: Bool = false) -> Self? {
    guard fixed != nil, !reused, !preservesFixedGrid else { return fixed }
    return forModel(model, tokens: tokens, prefill: parameters, evenTail: true) ?? fixed
  }

  /// Generic text models (plus media-free text routes on `Inkling2VLM` and `Gemma4`) whose prompt
  /// the boundary forwards itself along this fixed schedule.
  /// The pinned registry's only LLMModel input-prepare overrides have custom math.
  /// Qwen35's prepare() initializes weights; it does not replace input preparation.
  static func preparesItself(_ model: any LanguageModel) -> Bool {
    if let fused = model as? MegakernelDecodeModel { return preparesItself(fused.base) }
    if let paged = model as? LabPagedKVModelAdapter { return preparesItself(paged.base) }
    if let half = model as? NativeHalfPrecisionKVModelAdapter { return preparesItself(half.base) }
    return (model is any LLMModel || model is Inkling2VLM || model is Gemma4)
      && !(model is Gemma3TextModel) && !(model is Gemma3nTextModel)
      && !(model is MLXDecodeBatchModel) && !(model is LabQuantizedKVModelAdapter)
  }

  func sharedPrefix(with next: Self, maximum: Int) -> Int {
    var count = 0
    for (old, new) in zip(chunks, next.chunks) {
      guard old == new, count + old <= maximum, count + old < next.tokens else { break }
      count += old
    }
    return count
  }

  func remaining(after prefix: Int) -> [Int]? {
    guard prefix > 0, let index = ends.firstIndex(of: prefix), index + 1 < chunks.count else { return nil }
    return Array(chunks.dropFirst(index + 1))
  }

  /// The schedule that prefills `prefix` tokens in this schedule's chunks and then `tail` — used when
  /// a request forwards a tail the fixed grid did not plan (row 2181's short verify pass).
  func extended(at prefix: Int, by tail: [Int]) -> Self {
    guard let index = ends.firstIndex(of: prefix) else { return self }
    return Self(Array(chunks.prefix(index + 1)) + tail) ?? self
  }
}

/// Observes existing progress without capturing an unsafe mutable array in a Sendable callback.
final class NativePromptScheduleObservation: @unchecked Sendable {
  private let lock = NSLock()
  private var positions: [Int] = []
  func record(_ position: Int) { lock.withLock { if positions.count <= 32768 { positions.append(position) } } }
  func matches(_ schedule: NativePromptSchedule) -> Bool { lock.withLock { positions == schedule.ends } }
}
