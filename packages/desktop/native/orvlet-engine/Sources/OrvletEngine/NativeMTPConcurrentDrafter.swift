// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// A Sendable hand-off for the container-owned drafter model.
final class NativeMTPDrafterBox: @unchecked Sendable {
  let model: any MTPDrafterModel
  init(model: any MTPDrafterModel) { self.model = model }
}

/// Serializes the drafter's module calls while letting several MTP streams own their generation
/// loops at the same time (rows 2020/2126/2133/2298). The container's serial-access lock is held
/// only while a model is fetched or a draft call runs, never for a whole generation. Per-stream
/// caches live in the iterator-owned `MTPDrafterState`, not on the module.
final class NativeSerializedMTPDrafter: Module, MTPDrafterModel {
  let base: any MTPDrafterModel
  let lock: NSLock

  init(base: any MTPDrafterModel, lock: NSLock) {
    self.base = base
    self.lock = lock
    super.init()
  }

  var maximumBlockSize: Int? { base.maximumBlockSize }
  var requiresSharedTargetKV: Bool { base.requiresSharedTargetKV }
  var requiresPromptPrefill: Bool { base.requiresPromptPrefill }
  var requiresGreedySampling: Bool { base.requiresGreedySampling }

  private func withTargetGraph<T>(_ target: any LanguageModel, _ body: () -> T) -> T {
    lock.withLock {
      if let batched = target as? MLXDecodeBatchModel {
        return batched.withTargetGraph(body)
      }
      return body()
    }
  }

  func draftBlock(target: any LanguageModel, lastToken: MLXArray, lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)], positionDeltas: MLXArray?, queryOffset: Int,
    blockSize: Int, sampler: any LogitSampler) -> MLXArray {
    withTargetGraph(target) {
      base.draftBlock(target: target, lastToken: lastToken, lastHidden: lastHidden, sharedKV: sharedKV,
        positionDeltas: positionDeltas, queryOffset: queryOffset, blockSize: blockSize, sampler: sampler)
    }
  }
}

/// The stateful variant (Qwen's private draft cache), with the same shared serialization.
final class NativeSerializedStatefulMTPDrafter: Module, StatefulMTPDrafterModel {
  let base: any StatefulMTPDrafterModel
  let lock: NSLock
  let promptState: NativeWisp21DraftPrefill?

  init(base: any StatefulMTPDrafterModel, lock: NSLock, promptState: NativeWisp21DraftPrefill? = nil) {
    self.promptState = promptState
    self.base = base
    self.lock = lock
    super.init()
  }

  var maximumBlockSize: Int? { base.maximumBlockSize }
  var requiresSharedTargetKV: Bool { base.requiresSharedTargetKV }
  var requiresPromptPrefill: Bool { base.requiresPromptPrefill }
  var requiresGreedySampling: Bool { base.requiresGreedySampling }

  private func withTargetGraph<T>(_ target: any LanguageModel, _ body: () -> T) -> T {
    lock.withLock {
      if let batched = target as? MLXDecodeBatchModel {
        return batched.withTargetGraph(body)
      }
      return body()
    }
  }

  func makeState(parameters: GenerateParameters?) -> MTPDrafterState {
    lock.withLock {
      if let retained = promptState?.take() { return MTPDrafterState(cache: retained) }
      return base.makeState(parameters: parameters)
    }
  }

  func prepareDrafterState(target: any LanguageModel, promptTokens: MLXArray, targetHidden: MLXArray,
    firstBonus: MLXArray, positionDeltas: MLXArray?, state: inout MTPDrafterState,
    sampler: any LogitSampler) {
    withTargetGraph(target) {
      base.prepareDrafterState(target: target, promptTokens: promptTokens, targetHidden: targetHidden,
        firstBonus: firstBonus, positionDeltas: positionDeltas, state: &state, sampler: sampler)
      promptState?.capture(state.cache, promptCount: promptTokens.dim(-1))
    }
  }

  func draftBlock(target: any LanguageModel, lastToken: MLXArray, lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)], positionDeltas: MLXArray?, queryOffset: Int,
    blockSize: Int, sampler: any LogitSampler) -> MLXArray {
    withTargetGraph(target) {
      base.draftBlock(target: target, lastToken: lastToken, lastHidden: lastHidden, sharedKV: sharedKV,
        positionDeltas: positionDeltas, queryOffset: queryOffset, blockSize: blockSize, sampler: sampler)
    }
  }

  func draftBlock(target: any LanguageModel, lastToken: MLXArray, lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)], positionDeltas: MLXArray?, queryOffset: Int,
    blockSize: Int, state: inout MTPDrafterState, sampler: any LogitSampler) -> MLXArray {
    withTargetGraph(target) {
      base.draftBlock(target: target, lastToken: lastToken, lastHidden: lastHidden, sharedKV: sharedKV,
        positionDeltas: positionDeltas, queryOffset: queryOffset, blockSize: blockSize, state: &state,
        sampler: sampler)
    }
  }

  func commitDrafterState(target: any LanguageModel, targetHidden: MLXArray, draftTokens: MLXArray,
    acceptedCount: Int, finalToken: MLXArray, positionDeltas: MLXArray?, state: inout MTPDrafterState,
    sampler: any LogitSampler) {
    withTargetGraph(target) {
      base.commitDrafterState(target: target, targetHidden: targetHidden, draftTokens: draftTokens,
        acceptedCount: acceptedCount, finalToken: finalToken, positionDeltas: positionDeltas,
        state: &state, sampler: sampler)
    }
  }
}

enum NativeMTPDrafterSerialization {
  /// `ORVLET_MTP_CONCURRENT_DRAFT=1` lets several streams build draft graphs at once. The default
  /// serializes the head's module calls: MLX modules are not concurrently reentrant and an
  /// eight-stream burst exposed that as a fatal eval without a primitive.
  static let draftsConcurrently =
    ProcessInfo.processInfo.environment["ORVLET_MTP_CONCURRENT_DRAFT"] == "1"

  static func wrap(_ model: any MTPDrafterModel, lock: NSLock) -> any MTPDrafterModel {
    guard draftsConcurrently else {
      if let stateful = model as? any StatefulMTPDrafterModel {
        return NativeSerializedStatefulMTPDrafter(base: stateful, lock: lock)
      }
      return NativeSerializedMTPDrafter(base: model, lock: lock)
    }
    return model
  }
}
