// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// A small MLX model that proposes tokens the loaded model verifies (speculative decoding,
/// specs/orvlet-engine-runtime-parity.md, "Draft models"). The engine owns it next to the loaded
/// model and releases both together.
final class NativeDraftModel: @unchecked Sendable {
  static let defaultTokens = 3
  static let tokenRange = 1...8

  let container: ModelContainer
  let selection: LocalMLXModel
  /// The catalog id the load named.
  let id: String
  /// The configured starting depth from the load or preset (specs/orvlet-engine-draft-depth-autotuning-v153-row-1347.md).
  let tokens: Int
  /// The session-local adaptive depth, present only when the load named no `draftTokens`; an
  /// explicit depth is pinned. Reloading the draft returns to `tokens`.
  private let depthTuner: NativeDraftDepthAutotuner?
  var adaptive: Bool { depthTuner != nil }
  /// The depth the next unseeded request's iterator is built with.
  var activeTokens: Int { depthTuner?.currentDepth ?? tokens }
  /// A seeded request always uses the starting depth, so its output is reproducible.
  func depth(seeded: Bool) -> Int { seeded ? tokens : activeTokens }
  /// The draft's weights and its key/value cache at the served context, reserved for as long as it
  /// is loaded.
  private let lease: NativeMemoryLease
  /// The draft's key/value cache from the previous request, kept next to the main model's.
  let reuse = NativePromptReuse()
  private let telemetry = NativeDraftTelemetry()
  /// Adaptive draft length: stop a round's draft when the draft's confidence drops
  /// (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md). nil proposes a fixed count.
  let cutoff: NativeDraftCutoff?
  /// Qualified paged layer count when the draft was loaded with paged caches
  /// (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md); nil for dense caches.
  let pagedLayers: Int?

  private init(container: ModelContainer, selection: LocalMLXModel, id: String, tokens: Int, adaptive: Bool,
    cutoff: NativeDraftCutoff?, lease: NativeMemoryLease, pagedLayers: Int? = nil) {
    self.container = container; self.selection = selection; self.id = id; self.tokens = tokens; self.lease = lease
    self.cutoff = cutoff
    self.pagedLayers = pagedLayers
    depthTuner = adaptive ? NativeDraftDepthAutotuner(initialDepth: tokens) : nil
  }

  /// Mean draft tokens proposed per verification round since the draft loaded (nil before any).
  var meanProposedTokens: Double? { telemetry.meanProposedTokens }

  /// Draft tokens accepted over those proposed since the draft was loaded (nil before any).
  var acceptance: Double? { telemetry.acceptance }

  /// Count-only telemetry for the most recent completed speculative decode.
  var latestVerification: NativeSpeculativeVerification? { telemetry.latestVerification }

  func record(_ telemetry: SpeculativeDecodingTelemetry?) {
    self.telemetry.record(telemetry)
  }

  /// Measured decode feedback from an unseeded request that completed and passed validation with
  /// `depthUsed`. Pinned drafts, empty results and stale depths leave the depth unchanged.
  func recordDepthFeedback(depthUsed: Int, generatedTokens: Int, generationSeconds: Double) {
    depthTuner?.record(depthUsed: depthUsed, generatedTokens: generatedTokens, generationSeconds: generationSeconds)
  }

  /// Checks a draft against the loaded model and loads it. The caller has loaded `main` at a
  /// 16-bit cache with `contextTokens`.
  static func load(_ draft: LocalMLXModel, id: String, tokens: Int?, cutoff: NativeDraftCutoff? = nil, main: LocalMLXModel,
    precision: KVCachePrecision, contextTokens: Int, core: EngineGovernor, paged: Bool = false) async throws -> NativeDraftModel {
    let count = tokens ?? defaultTokens
    guard tokenRange.contains(count) else {
      throw CoreFailure(code: "invalid_input", message: "draftTokens must be from \(tokenRange.lowerBound) to \(tokenRange.upperBound).")
    }
    try check(draft, main: main, precision: precision)
    let cost = draft.cacheGeometry?.cost(.float16) ?? KVCacheCost(bytesPerToken: draft.kvBytesPerToken)
    let estimate = NativeMemoryEstimate(weightsBytes: draft.weightsBytes, cacheBytes: try cost.bytes(tokens: contextTokens),
      overheadBytes: 256 << 20)
    let lease = try core.reserveModelMemory(estimate, job: UUID().uuidString,
      advice: "Load the model with a shorter context or without a draft model.")
    try Task.checkCancellation()
    let container = ModelContainer(context: try await LLMModelFactory.shared._load(
      configuration: draft.loadConfiguration.resolved, tokenizerLoader: NativeMLXTokenizerLoader()))
    try draft.validate()
    let pagedLayers = paged ? try await NativePagedSpeculation.qualifyAndInstall(container, role: "draft") : nil
    return NativeDraftModel(container: container, selection: draft, id: id, tokens: count, adaptive: tokens == nil,
      cutoff: cutoff, lease: lease, pagedLayers: pagedLayers)
  }

  /// A draft must be another MLX text model with the loaded model's vocabulary, and the loaded model
  /// must keep a 16-bit cache (speculative rounds trim both caches together).
  static func check(_ draft: LocalMLXModel, main: LocalMLXModel, precision: KVCachePrecision) throws {
    guard main.loader == .language, draft.loader == .language else {
      throw CoreFailure(code: "unavailable_capability", message: "An MLX draft pairing needs MLX text models for both the loaded model and the draft; a GGUF model takes a GGUF draft.")
    }
    guard !NativeDFlashDraftConfiguration.isPackage(draft.directory) else {
      throw CoreFailure(code: "invalid_input", message: "This is a DFlash 2 draft package; it runs only through the DFlash 2 path, not as an autoregressive draft.")
    }
    guard draft.identity != main.identity else {
      throw CoreFailure(code: "invalid_input", message: "The draft model must be a different, smaller model than the one it drafts for.")
    }
    guard precision == .float16 else {
      throw CoreFailure(code: "unavailable_capability", message: "A draft model needs the loaded model's key/value cache at full precision (16-bit).")
    }
    guard try sameVocabulary(main.directory.appendingPathComponent("tokenizer.json"),
      draft.directory.appendingPathComponent("tokenizer.json")) else {
      throw CoreFailure(code: "invalid_input", message: "The draft model's tokenizer differs from the loaded model's. Choose a draft from the same model family.")
    }
  }

  /// Whether two `tokenizer.json` files define the same vocabulary and added tokens.
  static func sameVocabulary(_ first: URL, _ second: URL) throws -> Bool {
    let a = try Data(contentsOf: first), b = try Data(contentsOf: second)
    if a == b { return true }
    guard let left = try JSONSerialization.jsonObject(with: a) as? [String: Any],
      let right = try JSONSerialization.jsonObject(with: b) as? [String: Any] else { return false }
    func vocabulary(_ object: [String: Any]) -> NSDictionary? {
      ((object["model"] as? [String: Any])?["vocab"]).flatMap { $0 as? [String: Any] }.map { $0 as NSDictionary }
    }
    func added(_ object: [String: Any]) -> [String] {
      (object["added_tokens"] as? [[String: Any]] ?? []).compactMap { token in
        guard let id = token["id"] as? Int, let content = token["content"] as? String else { return nil }
        return "\(id)\u{0}\(content)"
      }.sorted()
    }
    guard let leftVocabulary = vocabulary(left), let rightVocabulary = vocabulary(right) else { return false }
    return leftVocabulary.isEqual(rightVocabulary) && added(left) == added(right)
  }
}

/// The request-level counts shown by the Engine monitor. This mirrors the pinned MLX telemetry;
/// it is deliberately an aggregate for one completed request, not a per-step distribution.
struct NativeSpeculativeVerification: Codable, Sendable, Equatable {
  let roundCount: Int
  let draftTokenCount: Int
  let acceptedDraftTokenCount: Int
  let rejectedDraftTokenCount: Int
  let targetModelCallCount: Int
  let draftModelCallCount: Int
  let targetVerifiedTokenCount: Int
  let emittedTokenCount: Int

  init(_ telemetry: SpeculativeDecodingTelemetry) {
    roundCount = telemetry.roundCount
    draftTokenCount = telemetry.draftTokenCount
    acceptedDraftTokenCount = telemetry.acceptedDraftTokenCount
    rejectedDraftTokenCount = telemetry.rejectedDraftTokenCount
    targetModelCallCount = telemetry.targetModelCallCount
    draftModelCallCount = telemetry.draftModelCallCount
    targetVerifiedTokenCount = telemetry.targetVerifiedTokenCount
    emittedTokenCount = telemetry.emittedTokenCount
  }
}

/// Owns the loaded draft's cumulative acceptance and last completed request summary.
final class NativeDraftTelemetry: @unchecked Sendable {
  private let lock = NSLock()
  private var proposed = 0
  private var accepted = 0
  private var rounds = 0
  private var lastVerification: NativeSpeculativeVerification?

  var acceptance: Double? {
    lock.withLock { proposed > 0 ? Double(accepted) / Double(proposed) : nil }
  }

  var meanProposedTokens: Double? {
    lock.withLock { rounds > 0 ? Double(proposed) / Double(rounds) : nil }
  }

  var latestVerification: NativeSpeculativeVerification? { lock.withLock { lastVerification } }

  func record(_ telemetry: SpeculativeDecodingTelemetry?) {
    guard let telemetry else { return }
    lock.withLock {
      proposed += telemetry.draftTokenCount
      accepted += telemetry.acceptedDraftTokenCount
      rounds += telemetry.roundCount
      lastVerification = NativeSpeculativeVerification(telemetry)
    }
  }
}

/// Carries a value the caller guarantees is used by one task at a time across a `@Sendable` closure.
struct NativeUncheckedBox<Value>: @unchecked Sendable {
  let value: Value
}
