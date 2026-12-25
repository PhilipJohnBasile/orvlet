// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Connects `NativeFlintMegakernel` to the model's single-token step (specs/orvlet-engine-flint-megakernel-row-2040.md).
///
/// The first single-token step on a set of caches copies them into the kernel's bank storage ("adopts" them): the full-attention layers'
/// keys and values as bfloat16, and each sliding layer's last 513 positions in time order. Every later step on those caches runs the
/// kernel, which appends the new token's keys and values to the banks itself. The cache objects are not updated by those steps, so
/// they describe the prompt only: a multi-token forward on caches that already decoded through the kernel is a programming error.
extension NativeFlintModel {
  /// Packs the weights into banks and builds the kernel. Throws when the chip or the shapes are not the verified ones.
  func enableMegakernel() throws {
    guard megakernel == nil else { return }
    megakernel = try NativeFlintMegakernel(model: self)
  }

  func disableMegakernel() { megakernelSession = nil }

  private func slidingWindow(of layer: KVCache) -> (keys: MLXArray, values: MLXArray)? {
    let state = layer.state
    guard state.count == 2 else { return nil }
    let meta = layer.metaState
    let wrapped = meta.count > 6 && meta[6] == "true"
    let index = Int(meta[4]) ?? 0
    func ordered(_ array: MLXArray) -> MLXArray {
      wrapped ? concatenated([array[.ellipsis, index..., 0...], array[.ellipsis, ..<index, 0...]], axis: 2) : array
    }
    let keys = ordered(state[0]), values = ordered(state[1])
    let valid = min(keys.dim(2), NativeFlintMegakernel.localWindow)
    return (keys[.ellipsis, (keys.dim(2) - valid)..., 0...], values[.ellipsis, (values.dim(2) - valid)..., 0...])
  }

  func adopt(_ cache: [KVCache], kernel: NativeFlintMegakernel) -> NativeFlintMegakernel.Session? {
    guard let firstGlobal = kernel.globalLayers.firstIndex(of: true) else { return nil }
    let position = cache[firstGlobal].offset
    guard position > 0, position < NativeFlintMegakernel.blockTokens * NativeFlintMegakernel.maximumBlocks else { return nil }
    let storage = kernel.makeStorage()
    storage.grow(to: position + 1)
    for (layer, entry) in cache.enumerated() {
      if kernel.globalLayers[layer] {
        let keys: MLXArray, values: MLXArray
        if let mixed = entry as? NativeFlintMixedKVCache {
          (keys, values) = mixed.dequantizedHistory(dtype: .bfloat16)
        } else {
          let state = entry.state
          guard state.count == 2 else { return nil }
          keys = state[0][.ellipsis, ..<position, 0...]; values = state[1][.ellipsis, ..<position, 0...]
        }
        kernel.write(storage, layer: layer, offset: 0, keys: keys, values: values)
      } else {
        guard let window = slidingWindow(of: entry) else { return nil }
        kernel.write(storage, layer: layer, offset: 0, keys: window.keys, values: window.values)
      }
    }
    return NativeFlintMegakernel.Session(storage: storage, position: position, limit: NativeFlintMegakernel.blockTokens * NativeFlintMegakernel.maximumBlocks)
  }

  /// The logits of the next position from the kernel, or nil when these caches cannot be adopted (the caller then runs the native path).
  func megakernelLogits(token: MLXArray, cache: [KVCache]) -> MLXArray? {
    guard let kernel = megakernel else { return nil }
    let owner = ObjectIdentifier(cache[0] as AnyObject)
    if megakernelSession?.owner != owner {
      guard let session = adopt(cache, kernel: kernel) else { return nil }
      megakernelSession = (owner, session)
    }
    guard let session = megakernelSession?.session else { return nil }
    return kernel.step(session, token: token).reshaped(1, 1, NativeFlintMegakernel.vocabulary)
  }
}

extension NativeFlintModel {
  /// Enables the resident kernel after a load-time parity check against the native path, and reports why not when it stays off.
  /// `ORVLET_ENGINE_FLINT_MEGAKERNEL=0` keeps the native path (for comparisons). Returns a one-line note for the engine log, or nil.
  func enableMegakernelIfVerified() -> String? {
    if ProcessInfo.processInfo.environment["ORVLET_ENGINE_FLINT_MEGAKERNEL"] == "0" { return "resident Flint kernel switched off by ORVLET_ENGINE_FLINT_MEGAKERNEL=0" }
    if let reason = NativeFlintMegakernel.unsupportedReason() { return "resident Flint kernel not used: \(reason)" }
    do {
      let vocabulary = configuration.vocabularySize
      let prompt = (0..<96).map { Int32(($0 * 7919 + 13) % max(2, vocabulary - 1) + 1) }
      let steps = 8
      // Native reference: greedy from the prompt, keeping each step's logits.
      var tokens: [Int32] = []
      var reference: [MLXArray] = []
      let nativeCache = try newCache(parameters: nil)
      var logits = self(MLXArray(prompt)[.newAxis, .ellipsis], cache: nativeCache)[0, -1].asType(.float32)
      for _ in 0..<steps {
        eval(logits)
        reference.append(logits)
        let next = Int32(argMax(logits, axis: -1).item(Int.self))
        tokens.append(next)
        logits = self(MLXArray([next])[.newAxis, .ellipsis], cache: nativeCache)[0, -1].asType(.float32)
      }
      try enableMegakernel()
      let cache = try newCache(parameters: nil)
      var kernelLogits = self(MLXArray(prompt)[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
      var agree = 0
      for step in 0..<steps {
        eval(kernelLogits)
        if argMax(kernelLogits, axis: -1).item(Int.self) == Int(tokens[step]) { agree += 1 }
        kernelLogits = self(MLXArray([tokens[step]])[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
      }
      megakernelSession = nil
      guard agree >= steps - 1 else {
        megakernel = nil
        return "resident Flint kernel off: its first \(steps) tokens agreed with the native path on \(agree) steps"
      }
      return "resident Flint kernel on (parity \(agree)/\(steps))"
    } catch {
      megakernel = nil
      return "resident Flint kernel off: \(error)"
    }
  }
}
