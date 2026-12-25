// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

/// Cheap rollback of Qwen3.5 Gated DeltaNet state after a partially accepted speculative verify
/// block (specs/orvlet-engine-bonsai-speculative-decoding.md, "Recurrent rollback").
///
/// A verify forward over `[anchor, d1 … dk]` leaves every GDN layer's conv and recurrent state at
/// the end of the block. When only the first `kept` rows survive, the stock adapters restore the
/// pre-block snapshot and re-run the whole target over the kept rows. This replays only the part of
/// each GDN layer that carries state across tokens: the depthwise conv over the layer's own
/// projected rows and the gated-delta recurrence. Its inputs are recorded during the verify forward
/// by capture modules that replace each GDN layer's `conv1d`, `in_proj_a` and `in_proj_b` (same
/// weights, same computation, including the quantized `in_proj_a`/`in_proj_b` of a 4- or 8-bit
/// checkpoint; they record only while a task-local sink is set and only for multi-token forwards,
/// so plain and compiled decoding are unchanged).
///
/// The replay uses the GDN body's own operations in its own order (`Qwen35GatedDeltaNet.forward`,
/// general path): conv1d, silu, split, q/k RMS normalization with the same scales, then the pinned
/// `gatedDeltaUpdate`. No projection, attention or MLP is re-run.
final class NativeGDNCaptureSink: @unchecked Sendable {
  /// Per GDN layer index: the conv input `[1, convKernel - 1 + T, convDim]` (old conv state + this
  /// forward's projected rows), and the forward's `a` and `b` rows `[1, T, Hv]`.
  var convInputs: [Int: MLXArray] = [:]
  var a: [Int: MLXArray] = [:]
  var b: [Int: MLXArray] = [:]
}

enum NativeGDNCapture {
  @TaskLocal static var sink: NativeGDNCaptureSink?
}

/// A GDN layer's depthwise conv that also records its input during a captured multi-token forward.
final class NativeGDNCaptureConv1d: Conv1d {
  let layerIndex: Int

  init(replacing conv: Conv1d, layerIndex: Int) {
    self.layerIndex = layerIndex
    super.init(inputChannels: conv.weight.dim(2) * conv.groups,
      outputChannels: conv.weight.dim(0), kernelSize: conv.weight.dim(1), stride: conv.stride,
      padding: conv.padding, dilation: conv.dilation, groups: conv.groups, bias: conv.bias != nil)
    var parameters: [String: MLXArray] = ["weight": conv.weight]
    if let bias = conv.bias { parameters["bias"] = bias }
    update(parameters: ModuleParameters.unflattened(parameters))
  }

  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    // Only the general (multi-row) path is recorded; a decode step's single row is never traced into.
    if x.ndim == 3, x.dim(1) > weight.dim(1), let sink = NativeGDNCapture.sink { sink.convInputs[layerIndex] = x }
    return super.callAsFunction(x)
  }
}

/// A GDN layer's `in_proj_a` or `in_proj_b` (plain projections) that records its output during a
/// captured multi-token forward.
final class NativeGDNCaptureLinear: Linear {
  enum Role: Sendable, Equatable { case a, b }
  let layerIndex: Int
  let role: Role

  init(replacing linear: Linear, layerIndex: Int, role: Role) {
    self.layerIndex = layerIndex
    self.role = role
    super.init(weight: linear.weight, bias: linear.bias)
  }

  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    let y = super.callAsFunction(x)
    if x.ndim == 3, x.dim(1) > 1, let sink = NativeGDNCapture.sink {
      switch role {
      case .a: sink.a[layerIndex] = y
      case .b: sink.b[layerIndex] = y
      }
    }
    return y
  }
}

/// The same capture for a quantized `in_proj_a`/`in_proj_b` (an MLX 4- or 8-bit checkpoint, rows
/// 2014/2143). The subclass keeps the source layer's packed weight, scales and biases, so the output
/// is the same quantized matrix product; it only records the result while a capture sink is set.
final class NativeGDNCaptureQuantizedLinear: QuantizedLinear {
  let layerIndex: Int
  let role: NativeGDNCaptureLinear.Role

  init(replacing linear: QuantizedLinear, layerIndex: Int, role: NativeGDNCaptureLinear.Role) {
    self.layerIndex = layerIndex
    self.role = role
    super.init(weight: linear.weight, bias: linear.bias, scales: linear.scales, biases: linear.biases,
      groupSize: linear.groupSize, bits: linear.bits, mode: linear.mode, globalScale: linear.globalScale)
  }

  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    let y = super.callAsFunction(x)
    if x.ndim == 3, x.dim(1) > 1, let sink = NativeGDNCapture.sink {
      switch role {
      case .a: sink.a[layerIndex] = y
      case .b: sink.b[layerIndex] = y
      }
    }
    return y
  }
}

/// The installed captures of one hybrid target and the replay that rebuilds its GDN state.
final class NativeGDNRecurrentReplay: @unchecked Sendable {
  struct Layer {
    /// Index of the layer's cache entry (the decoder layer index).
    let index: Int
    let conv: Conv1d
    let aLog: MLXArray
    let dtBias: MLXArray
    let keyHeads: Int, keyDim: Int, valueHeads: Int, valueDim: Int
    var keyWidth: Int { keyHeads * keyDim }
  }

  let layers: [Layer]

  private init(layers: [Layer]) { self.layers = layers }

  /// Installs captures into every GDN layer of a Qwen3.5 hybrid whose `in_proj_a`/`in_proj_b` are
  /// unfused projections (plain or quantized, row 2014), or returns nil when the model does not have
  /// that layout. The caller invalidates compiled traces when anything was replaced.
  /// Prepared fusion owns these named views; installing wrappers would invalidate it.
  static func preparedProjectionSources(_ model: any LanguageModel) -> Set<String> {
    if let model = model as? Qwen35TextModel { return model.preparedGDNProjectionSourcePaths }
    if let model = model as? Qwen35Model { return model.preparedGDNProjectionSourcePaths }
    return []
  }

  static func install(model: any LanguageModel) throws -> (replay: NativeGDNRecurrentReplay, replaced: Bool)? {
    guard preparedProjectionSources(model).isEmpty else { return nil }
    let isPrismVision = (model is MLXVLM.Qwen35) && NativePrismHadamard.containsRotatedProjections(model)
    guard model is Qwen35Model || model is Qwen35TextModel || model is NativePrismHadamardQwen35Model || isPrismVision else { return nil }
    let module: Module = model
    let prefix = (model is Qwen35Model || model is NativePrismHadamardQwen35Model || isPrismVision) ? "language_model." : ""
    let named = Dictionary(module.namedModules(), uniquingKeysWith: { first, _ in first })
    var result: [Layer] = []
    var replaced = false
    var index = 0
    while let layer = named[prefix + "model.layers.\(index)"] {
      defer { index += 1 }
      guard let gdn = named[prefix + "model.layers.\(index).linear_attn"] else { continue }
      guard let conv = named[prefix + "model.layers.\(index).linear_attn.conv1d"] as? Conv1d,
        let a = named[prefix + "model.layers.\(index).linear_attn.in_proj_a"] as? Linear,
        let b = named[prefix + "model.layers.\(index).linear_attn.in_proj_b"] as? Linear
      else { return nil }
      let parameters = Dictionary(gdn.parameters().flattened(), uniquingKeysWith: { first, _ in first })
      guard let aLog = parameters["A_log"], let dtBias = parameters["dt_bias"],
        let geometry = Self.geometry(gdn), conv.weight.ndim == 3,
        conv.weight.dim(0) == 2 * geometry.keyHeads * geometry.keyDim + geometry.valueHeads * geometry.valueDim
      else { return nil }
      var updates: [(String, Module)] = []
      let captureConv: Conv1d
      if let existing = conv as? NativeGDNCaptureConv1d, existing.layerIndex == index {
        captureConv = existing
      } else {
        captureConv = NativeGDNCaptureConv1d(replacing: conv, layerIndex: index)
        updates.append(("conv1d", captureConv))
      }
      if !isCapture(a, layerIndex: index, role: .a), let wrapped = Self.capture(a, layerIndex: index, role: .a) {
        updates.append(("in_proj_a", wrapped))
      }
      if !isCapture(b, layerIndex: index, role: .b), let wrapped = Self.capture(b, layerIndex: index, role: .b) {
        updates.append(("in_proj_b", wrapped))
      }
      if !updates.isEmpty {
        try gdn.update(modules: ModuleChildren.unflattened(updates), verify: .none)
        replaced = true
      }
      _ = layer
      result.append(Layer(index: index, conv: captureConv, aLog: aLog, dtBias: dtBias,
        keyHeads: geometry.keyHeads, keyDim: geometry.keyDim, valueHeads: geometry.valueHeads,
        valueDim: geometry.valueDim))
    }
    guard !result.isEmpty else { return nil }
    return (NativeGDNRecurrentReplay(layers: result), replaced)
  }

  private static func isCapture(_ linear: Linear, layerIndex: Int, role: NativeGDNCaptureLinear.Role) -> Bool {
    if let existing = linear as? NativeGDNCaptureLinear { return existing.layerIndex == layerIndex }
    if let existing = linear as? NativeGDNCaptureQuantizedLinear {
      return existing.layerIndex == layerIndex && existing.role == role
    }
    return false
  }

  /// A capture layer with the source projection's own weights: the plain Linear wrapper for an
  /// unquantized projection, the QuantizedLinear wrapper for a 4/8-bit one (row 2014's 4-bit 27B).
  private static func capture(_ linear: Linear, layerIndex: Int,
    role: NativeGDNCaptureLinear.Role) -> Linear? {
    if let quantized = linear as? QuantizedLinear {
      return NativeGDNCaptureQuantizedLinear(replacing: quantized, layerIndex: layerIndex, role: role)
    }
    return NativeGDNCaptureLinear(replacing: linear, layerIndex: layerIndex, role: role)
  }

  /// The GDN module's own head geometry, read from its stored properties.
  private static func geometry(_ gdn: Module) -> (keyHeads: Int, keyDim: Int, valueHeads: Int, valueDim: Int)? {
    var values: [String: Int] = [:]
    for child in Mirror(reflecting: gdn).children {
      if let label = child.label, let value = child.value as? Int { values[label] = value }
    }
    guard let keyHeads = values["numKHeads"], let keyDim = values["headKDim"], let valueHeads = values["numVHeads"],
      let valueDim = values["headVDim"], keyHeads > 0, keyDim > 0, valueHeads > 0, valueDim > 0,
      valueHeads % keyHeads == 0 else { return nil }
    return (keyHeads, keyDim, valueHeads, valueDim)
  }

  /// Whether `sink` holds a complete record of a `rows`-row forward for every layer.
  func complete(_ sink: NativeGDNCaptureSink, rows: Int) -> Bool {
    layers.allSatisfy { layer in
      guard let input = sink.convInputs[layer.index], let a = sink.a[layer.index], let b = sink.b[layer.index] else {
        return false
      }
      return input.dim(1) == rows + layer.conv.weight.dim(1) - 1 && a.dim(1) == rows && b.dim(1) == rows
    }
  }

  /// Rebuilds each GDN cache as if only the first `kept` rows of the recorded forward had run, from
  /// the recurrent state saved before it. `kept` is at least 1.
  func replay(_ sink: NativeGDNCaptureSink, kept: Int, recurrentBefore: [Int: MLXArray], cache: [KVCache],
    offsetBefore: [Int: Int]) throws {
    for layer in layers {
      guard let mamba = cache[layer.index] as? MambaCache, let input = sink.convInputs[layer.index],
        let a = sink.a[layer.index], let b = sink.b[layer.index], let recurrent = recurrentBefore[layer.index],
        let offset = offsetBefore[layer.index] else {
        throw CoreFailure(code: "provider_failure", message: "The recurrent rollback has no record of a Gated DeltaNet layer.")
      }
      let taps = layer.conv.weight.dim(1)
      let convInput = input[0..., ..<(taps - 1 + kept), 0...]
      let convState = contiguous(convInput[0..., kept..., 0...])
      // The conv's own operation, called directly so a replay is never recorded as a forward.
      var convolved = conv1d(convInput, layer.conv.weight, stride: layer.conv.stride, padding: layer.conv.padding,
        dilation: layer.conv.dilation, groups: layer.conv.groups)
      if let bias = layer.conv.bias { convolved = convolved + bias }
      let convOut = silu(convolved)
      let split = MLX.split(convOut, indices: [layer.keyWidth, 2 * layer.keyWidth], axis: -1)
      let batch = convOut.dim(0)
      let q = split[0].reshaped(batch, kept, layer.keyHeads, layer.keyDim)
      let k = split[1].reshaped(batch, kept, layer.keyHeads, layer.keyDim)
      let v = split[2].reshaped(batch, kept, layer.valueHeads, layer.valueDim)
      let dtype = q.dtype
      let invScale = pow(Float(layer.keyDim), -0.5)
      let qNormed = MLXArray(pow(invScale, 2)).asType(dtype) * MLXFast.rmsNorm(q, weight: MLXArray.mlxNone, eps: 1e-6)
      let kNormed = MLXArray(invScale).asType(dtype) * MLXFast.rmsNorm(k, weight: MLXArray.mlxNone, eps: 1e-6)
      // Row 2166: the kept rows are tokens plain decoding steps one at a time.
      let (_, state, _) = OrvletGatedDeltaKernel.$sequentialSteps.withValue(true) {
        gatedDeltaUpdate(q: qNormed, k: kNormed, v: v, a: a[0..., ..<kept, 0...],
          b: b[0..., ..<kept, 0...], aLog: layer.aLog, dtBias: layer.dtBias, state: recurrent, mask: nil, useKernel: true)
      }
      // Position bookkeeping moves as the runtime's own forward moved it over the whole block: the
      // pinned mlx-swift-lm 3.32.3 GDN forward leaves `offset` alone (it advances `lengths` only),
      // an older one advanced it by the rows (specs/dflash2-speculation.md, "Recurrence-only rollback").
      let forwardAdvancedOffset = mamba.offset != offset
      mamba.state = [convState, state]
      mamba.offset = forwardAdvancedOffset ? offset + kept : offset
    }
  }
}
