// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2293: the MLX adapter over the routed-expert pager. Kept apart from the pager so the pager and
// its tests stay Foundation-only and runnable without a GPU.

import Foundation
import MLX
import MLXNN

extension NativeRoutedExpertPager {
  /// One paged expert as an MLX array. The bytes are copied out of the pager's cache; the cache
  /// stays bounded, and the array is the caller's to free. A shape whose byte count disagrees with
  /// the checkpoint's expert refuses rather than reinterpreting memory.
  func tensor(layer: Int, expert: Int, shape: [Int], dtype: DType = .float32) throws -> MLXArray {
    let data = try self.expert(layer: layer, expert: expert)
    let elements = shape.reduce(1, *)
    guard data.count == elements * dtype.size else {
      throw CoreFailure(
        code: "invalid_model",
        message: "Expert \(layer).\(expert) is \(data.count) bytes; the model shape needs \(elements * dtype.size).")
    }
    let floats = data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
    return MLXArray(floats, shape).asType(dtype)
  }
}

// MARK: - Production Hybrid Hot-Resident + Cold-Triplet Paged MLX MoE Forward (AE18)

/// Wires `NativeMoECoreHybridCache`, `NativeColdExpertTripletStore`, and
/// `NativeCrossLayerExpertPredictor` directly into a real MLX SwiGLU routed MoE forward step
/// (`specs/routed-expert-paging-prefetch-row-2293.md`). Hot experts execute straight from resident
/// MLX tensors; cold experts load via one contiguous 4096-aligned `pread` + SHA-256 verification
/// and produce bit-identical results to fully resident MoE execution.
final class NativePagedMoEForward: @unchecked Sendable {
  struct ResidentTriplet: @unchecked Sendable {
    /// `[intermediate, hidden]`
    let gate: MLXArray
    /// `[intermediate, hidden]`
    let up: MLXArray
    /// `[hidden, intermediate]`
    let down: MLXArray
  }

  struct Telemetry: Equatable, Sendable {
    var hotHits: Int = 0
    var dynamicHits: Int = 0
    var coldFetches: Int = 0
    var admittedToDynamic: Int = 0
  }

  let hiddenSize: Int
  let intermediateSize: Int
  let coldStore: NativeColdExpertTripletStore
  let predictor: NativeCrossLayerExpertPredictor
  private let lock = NSLock()
  private var residentStatic: [NativeRoutedExpertLayout.Expert: ResidentTriplet]
  private var residentDynamic: [NativeRoutedExpertLayout.Expert: ResidentTriplet] = [:]
  private var hybridCacheByLayer: [Int: NativeMoECoreHybridCache]
  private var telemetryValue = Telemetry()

  init(
    hiddenSize: Int,
    intermediateSize: Int,
    residentStatic: [NativeRoutedExpertLayout.Expert: ResidentTriplet],
    coldStore: NativeColdExpertTripletStore,
    dynamicCapacityPerLayer: Int = 2,
    admissionMinHits: Int = 2,
    predictor: NativeCrossLayerExpertPredictor = NativeCrossLayerExpertPredictor()
  ) {
    self.hiddenSize = hiddenSize
    self.intermediateSize = intermediateSize
    self.residentStatic = residentStatic
    self.coldStore = coldStore
    self.predictor = predictor
    let allLayers = Set(residentStatic.keys.map(\.layer)).union(coldStore.manifest.entries.map(\.layer))
    var caches: [Int: NativeMoECoreHybridCache] = [:]
    for layer in allLayers {
      let hotKeys = Set(residentStatic.keys.filter { $0.layer == layer })
      caches[layer] = NativeMoECoreHybridCache(
        staticHot: hotKeys,
        dynamicCapacity: dynamicCapacityPerLayer,
        admissionMinHits: admissionMinHits)
    }
    self.hybridCacheByLayer = caches
  }

  var telemetry: Telemetry { lock.withLock { telemetryValue } }

  /// Decodes raw float32 bytes from `NativeColdExpertTripletStore.LoadedTriplet` into MLX tensors.
  private func decodeTriplet(_ loaded: NativeColdExpertTripletStore.LoadedTriplet, dtype: DType) throws -> ResidentTriplet {
    let gateCount = intermediateSize * hiddenSize
    let downCount = hiddenSize * intermediateSize
    guard loaded.gate.count == gateCount * 4,
      loaded.up.count == gateCount * 4,
      loaded.down.count == downCount * 4
    else {
      throw CoreFailure(code: "invalid_model", message: "Cold expert triplet byte count does not match [\(intermediateSize), \(hiddenSize)] float32 geometry.")
    }
    func decode(_ data: Data, shape: [Int]) -> MLXArray {
      let values = data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
      let arr = MLXArray(values, shape)
      return dtype == .float32 ? arr : arr.asType(dtype)
    }
    return ResidentTriplet(
      gate: decode(loaded.gate, shape: [intermediateSize, hiddenSize]),
      up: decode(loaded.up, shape: [intermediateSize, hiddenSize]),
      down: decode(loaded.down, shape: [hiddenSize, intermediateSize]))
  }

  /// Resolves one `(layer, expert)` weight triplet from static hot memory, admission-controlled
  /// dynamic cache, or verified contiguous cold-triplet store.
  func resolveTriplet(layer: Int, expert: Int, dtype: DType = .float32) throws -> ResidentTriplet {
    let key = NativeRoutedExpertLayout.Expert(layer: layer, expert: expert)
    if let staticEntry = lock.withLock({ residentStatic[key] }) {
      lock.withLock {
        _ = hybridCacheByLayer[layer]?.access(key)
        telemetryValue.hotHits += 1
      }
      return staticEntry
    }
    if let dynEntry = lock.withLock({ residentDynamic[key] }) {
      lock.withLock {
        _ = hybridCacheByLayer[layer]?.access(key)
        telemetryValue.dynamicHits += 1
      }
      return dynEntry
    }

    let loaded = try coldStore.loadTriplet(layer: layer, expert: expert)
    let triplet = try decodeTriplet(loaded, dtype: dtype)
    lock.withLock {
      telemetryValue.coldFetches += 1
      if var cache = hybridCacheByLayer[layer] {
        let outcome = cache.access(key)
        hybridCacheByLayer[layer] = cache
        if let evicted = outcome.evicted {
          residentDynamic.removeValue(forKey: evicted)
        }
        if outcome.admittedToDynamic {
          residentDynamic[key] = triplet
          telemetryValue.admittedToDynamic += 1
        }
      }
    }
    return triplet
  }

  /// Runs one MLX routed SwiGLU MoE forward for a token vector `x` (`[1, hiddenSize]` or
  /// `[hiddenSize]`) over `(indices, weights)`, accumulating in FP32 in routing order so hybrid
  /// hot+cold paged output is bit-identical to fully resident execution.
  func forward(
    layer: Int,
    x: MLXArray,
    indices: [Int],
    weights: [Float],
    previousLayer: Int? = nil,
    previousExperts: [Int] = []
  ) throws -> MLXArray {
    guard indices.count == weights.count, !indices.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "NativePagedMoEForward requires non-empty matching indices and weights.")
    }
    if let prev = previousLayer {
      for fromExp in previousExperts {
        for toExp in indices {
          predictor.observe(layer: prev, fromExpert: fromExp, toExpert: toExp, decay: 0.98)
        }
      }
    }
    let outDType = x.dtype
    let xRow = x.asType(.float32).reshaped([1, hiddenSize])
    var acc = MLXArray.zeros([1, hiddenSize], dtype: .float32)
    for (expID, w) in zip(indices, weights) {
      let triplet = try resolveTriplet(layer: layer, expert: expID, dtype: .float32)
      let g = matmul(xRow, triplet.gate.asType(.float32).transposed())
      let u = matmul(xRow, triplet.up.asType(.float32).transposed())
      let activated = silu(g) * u
      let d = matmul(activated, triplet.down.asType(.float32).transposed())
      acc = acc + d * MLXArray(w)
    }
    return outDType == .float32 ? acc.reshaped(x.shape) : acc.asType(outDType).reshaped(x.shape)
  }
}
