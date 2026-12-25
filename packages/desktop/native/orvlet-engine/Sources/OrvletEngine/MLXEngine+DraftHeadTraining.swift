// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md): pure runtime helpers for
// inspecting target compatibility, verifying persisted heads, and executing one bounded
// idle training round against a resident Qwen3 MLX model.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// An attached session-learned draft head bound to one resident checkpoint identity.
struct NativeAttachedSessionDraftHead {
  let checkpointIdentity: String
  let hiddenSize: Int
  let vocabularySize: Int
  let head: NativeDraftHead
  let verification: NativeDraftHeadSpeculator.Verification
  let manifest: NativeDraftHeadStore.Manifest
}

struct NativeDraftHeadTrainingRoundOutcome: Sendable, Equatable {
  let roundsCompleted: Int
  let roundRate: Double
  let baselineRate: Double
  let shippedRate: Double
  let shipped: Bool
  let interrupted: Bool
}

struct NativeSessionDraftHeadSupportCheck: Sendable {
  let supported: Bool
  let reason: String?
  let hiddenSize: Int
  let vocabularySize: Int
}

struct NativeSessionDraftHeadStepResult: @unchecked Sendable {
  let outcome: NativeDraftHeadTrainingRoundOutcome
  let promotedHead: NativeDraftHead?
  let manifest: NativeDraftHeadStore.Manifest
  let verification: NativeDraftHeadSpeculator.Verification
}

enum NativeSessionDraftHeadRuntime {
  static func inspectTarget(_ context: ModelContext) -> NativeSessionDraftHeadSupportCheck {
    do {
      let target = try NativeDraftHeadTarget(model: context.model, stopTokens: context.configuration.eosTokenIds)
      return NativeSessionDraftHeadSupportCheck(
        supported: true, reason: nil, hiddenSize: target.hiddenSize, vocabularySize: target.vocabularySize)
    } catch {
      return NativeSessionDraftHeadSupportCheck(
        supported: false,
        reason: (error as? CoreFailure)?.message ?? String(describing: error),
        hiddenSize: 0,
        vocabularySize: 0
      )
    }
  }

  static func runRound(
    context: ModelContext,
    checkpointIdentity: String,
    modelId: String,
    samples: [NativeDraftTrainingCorpus.Sample],
    corpusTokens: Int,
    previousManifest: NativeDraftHeadStore.Manifest?,
    incumbentHead: NativeDraftHead?,
    existingVerification: NativeDraftHeadSpeculator.Verification?,
    store: NativeDraftHeadStore?,
    shouldContinue: @escaping @Sendable () -> Bool
  ) -> NativeSessionDraftHeadStepResult? {
    guard shouldContinue() else { return nil }
    guard let target = try? NativeDraftHeadTarget(model: context.model, stopTokens: context.configuration.eosTokenIds) else {
      return nil
    }
    let priorRounds = previousManifest?.roundsCompleted ?? 0
    let priorBaseline = previousManifest?.baselineRate
    let incumbentShippedRate = previousManifest?.headFile != nil ? previousManifest?.shippedRate : nil
    var settings = NativeDraftHeadTrainer.Settings()
    settings.seed = 2765 &+ UInt64(priorRounds)
    let trainer = NativeDraftHeadTrainer(
      target: target,
      settings: settings,
      initialHead: incumbentHead,
      initialShippedRate: incumbentShippedRate,
      initialBaselineRate: priorBaseline
    )
    guard trainer.prepare(samples: samples), shouldContinue() else { return nil }
    guard let report = trainer.runRound(shouldContinue: shouldContinue) else { return nil }
    let effectiveBaseline = priorBaseline ?? trainer.baselineRate
    let nextRounds = report.interrupted ? priorRounds : (priorRounds + 1)
    let effectiveShippedRate = report.shipped ? report.rate : (incumbentShippedRate ?? effectiveBaseline)
    let promotedHead = report.shipped ? trainer.shipped : nil
    var verification = existingVerification ?? .exact
    if let promotedHead {
      let heldPrompts = samples.enumerated()
        .filter { $0.offset % settings.heldOutEvery == settings.heldOutEvery - 1 }
        .map { Array($0.element.tokens.prefix(max(1, $0.element.replyStart))) }
      verification = NativeDraftHeadSpeculator.qualifyVerificationMode(
        target: target, head: promotedHead, prompts: heldPrompts, maxTokens: 24)
    }
    var manifest = NativeDraftHeadStore.Manifest(
      checkpointIdentity: checkpointIdentity,
      modelId: modelId,
      hiddenSize: target.hiddenSize,
      vocabularySize: target.vocabularySize,
      roundsCompleted: nextRounds,
      baselineRate: effectiveBaseline,
      shippedRate: effectiveShippedRate,
      lastRoundRate: report.rate,
      acceptanceDelta: effectiveShippedRate - effectiveBaseline,
      corpusSamples: samples.count,
      corpusTokens: corpusTokens,
      verificationMode: verification.rawValue,
      headFile: previousManifest?.headFile,
      headSha256: previousManifest?.headSha256,
      updatedAt: Date().timeIntervalSince1970
    )
    if let store {
      if let promotedHead {
        if let saved = try? store.savePromotedHead(promotedHead, manifest: manifest) {
          manifest = saved
        }
      } else if !report.interrupted {
        try? store.saveManifest(manifest)
      }
    } else if promotedHead != nil {
      manifest.headFile = NativeDraftHeadStore.headFilename
    }
    let outcome = NativeDraftHeadTrainingRoundOutcome(
      roundsCompleted: nextRounds,
      roundRate: report.rate,
      baselineRate: effectiveBaseline,
      shippedRate: effectiveShippedRate,
      shipped: report.shipped,
      interrupted: report.interrupted
    )
    return NativeSessionDraftHeadStepResult(
      outcome: outcome,
      promotedHead: promotedHead,
      manifest: manifest,
      verification: verification
    )
  }
}
