// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// The head's split-versus-solo decision (specs/orvlet-engine-distributed-split-revert-row-2178.md,
/// ledger row 2178). A multi-Mac layer split is only kept while its measured decode is at least 80%
/// of the head's own solo decode; below that the head drops the stages and serves alone.
///
/// The policy is pure: it never reads a clock or a model, so the decision is the same for a session
/// on two Macs and for a unit test with a simulated peer. An unusable measurement (missing,
/// non-finite, zero, or a split that emitted no decodable token) never reverts: a split is kept
/// unless a real measurement says it is slow.
enum DistributedSplitRevertPolicy {
  /// The row's threshold: a split below this fraction of the solo rate is dropped.
  static let threshold = 0.8

  enum Decision: Equatable {
    /// `ratio` is nil when the measurement was unusable; `reason` then says why.
    case keep(ratio: Double?, reason: String?)
    case revert(ratio: Double)
  }

  /// `solo` and `split` are decode tokens per second, measured over the same emitted-token count.
  static func decision(solo: Double, split: Double) -> Decision {
    guard solo.isFinite, split.isFinite, solo > 0 else {
      return .keep(ratio: nil, reason: "the decode rates are not usable numbers")
    }
    guard split > 0 else {
      return .keep(ratio: nil, reason: "the split emitted no decodable token to time")
    }
    let ratio = split / solo
    return ratio < threshold ? .revert(ratio: ratio) : .keep(ratio: ratio, reason: nil)
  }
}

/// One head-only decode of the same model the split serves. The head loads the whole checkpoint
/// through the pinned single-node loader (the loader `compareWithSingleNode` uses), prefill and
/// decode exactly as the split path does, and releases the container when the caller drops it.
final class DistributedSoloSession: @unchecked Sendable {
  struct Result: Sendable {
    let promptTokens: Int
    let generatedTokens: [Int]
    let text: String
    let finishReason: String
    let timeToFirstTokenSeconds: Double
    let prefillTokensPerSecond: Double
    let decodeTokensPerSecond: Double
  }

  let directory: URL
  let maxTokens: Int
  let chat: Bool
  private let container: ModelContainer
  private let tokenizer: any MLXLMCommon.Tokenizer
  let loadSeconds: Double

  private init(directory: URL, maxTokens: Int, chat: Bool, container: ModelContainer,
    tokenizer: any MLXLMCommon.Tokenizer, loadSeconds: Double) {
    self.directory = directory
    self.maxTokens = maxTokens
    self.chat = chat
    self.container = container
    self.tokenizer = tokenizer
    self.loadSeconds = loadSeconds
  }

  static func load(directory: URL, maxTokens: Int, chat: Bool) async throws -> DistributedSoloSession {
    let started = Date()
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: directory)
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    return DistributedSoloSession(directory: directory, maxTokens: maxTokens, chat: chat, container: container,
      tokenizer: tokenizer, loadSeconds: Date().timeIntervalSince(started))
  }

  /// Greedy decode of one prompt. The sampler is the plain path's argmax over the last row; no
  /// draft, cache reuse or speculative state participates.
  func generate(prompt: String) async throws -> Result {
    let tokenizer = self.tokenizer
    let maximum = maxTokens
    let promptTokens: [Int]
    if chat {
      promptTokens = try tokenizer.applyChatTemplate(messages: [["role": "user", "content": prompt]])
    } else {
      promptTokens = tokenizer.encode(text: prompt)
    }
    guard !promptTokens.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "The prompt tokenized to nothing.")
    }
    let eos = Set([tokenizer.eosTokenId, tokenizer.unknownTokenId].compactMap { $0 })
    return try await container.perform { context in
      let caches = try context.model.newCache(parameters: nil)
      let prefillStarted = Date()
      var logits = context.model(MLXArray(promptTokens.map { Int32($0) })[.newAxis, .ellipsis], cache: caches)[0, -1, 0...]
      var next = argMax(logits).item(Int.self)
      let firstTokenSeconds = Date().timeIntervalSince(prefillStarted)
      var generated = [next]
      let decodeStarted = Date()
      while generated.count < maximum, !eos.contains(next) {
        logits = context.model(MLXArray([Int32(next)])[.newAxis, .ellipsis], cache: caches)[0, -1, 0...]
        next = argMax(logits).item(Int.self)
        generated.append(next)
      }
      let decodeSeconds = Date().timeIntervalSince(decodeStarted)
      let decoded = generated.filter { !eos.contains($0) }
      let finish = eos.contains(next) ? "stop" : "length"
      return Result(promptTokens: promptTokens.count, generatedTokens: generated,
        text: tokenizer.decode(tokenIds: decoded), finishReason: finish,
        timeToFirstTokenSeconds: firstTokenSeconds,
        prefillTokensPerSecond: Double(promptTokens.count) / max(firstTokenSeconds, 1e-9),
        decodeTokensPerSecond: generated.count > 1 ? Double(generated.count - 1) / max(decodeSeconds, 1e-9) : 0)
    }
  }
}
