// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Routed codebook experts follow the JANGH2 contract and Osaurus vmlx-swift
// (MIT) decode block semantics; see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: banks as MLX module parameters, decode/prefill routing and strict shape checks.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// One codebook bank: packed lsb-bitstream codes plus per-output-row fp16
/// scales. The lazy zero placeholders exist only so strict weight loading can
/// shape-check the checkpoint; loading replaces them before any evaluation.
final class NativeJANGHProjection: Module {
  @ParameterInfo(key: "tq2_packed") var packed: MLXArray
  @ParameterInfo(key: "tq2_scales") var scales: MLXArray

  init(experts: Int, input: Int, output: Int, bits: Int) {
    let width = input.multipliedReportingOverflow(by: bits)
    precondition(!width.overflow && width.partialValue.isMultiple(of: 32))
    _packed.wrappedValue = MLXArray.zeros(
      [experts, output, width.partialValue / 32], dtype: .uint32)
    _scales.wrappedValue = MLXArray.zeros([experts, output], dtype: .float16)
  }
}

/// Decode-block composition over owned banks. Decode (small batches) uses the
/// fused codebook matvec kernels; prefill (large batches) runs the tiled
/// packed GEMM kernels over expert-sorted rows without expanding any bank.
final class NativeJANGHRoutedBlock {
  /// The six bank arrays one routed call reads. Resident calls use the module's banks; a
  /// streaming load (row 1269) passes a compact bank of only the experts the call routes to.
  struct Banks {
    let gatePacked: MLXArray, gateScales: MLXArray
    let upPacked: MLXArray, upScales: MLXArray
    let downPacked: MLXArray, downScales: MLXArray
    var experts: Int { gatePacked.dim(0) }
  }

  private let gate: NativeJANGHProjection
  private let up: NativeJANGHProjection
  private let down: NativeJANGHProjection
  private let gateUpKernel: NativeJANGHFusedGateUpKernel
  private let downKernel: NativeJANGHWeightedDownKernel
  private let decodeMatrix: NativeJANGHDecodeMatrixKernel
  private let prefillKernels: NativeJANGHPrefillKernels
  private let rowRotation = NativeJANGHRowRotation()
  private let inputRotation: NativeJANGHFormatContract.Rotation
  private let expertCount: Int
  private let hiddenDimensions: Int
  /// Optional clamped-SwiGLU bound (`gate <= limit`, `|up| <= limit`, both
  /// before the activation). Nil keeps the plain SwiGLU of existing callers.
  private let activationLimit: Float?

  init(
    contract: NativeJANGHFormatContract, parentModule: String,
    gate: NativeJANGHProjection, up: NativeJANGHProjection, down: NativeJANGHProjection,
    hiddenDimensions: Int, activationLimit: Float? = nil,
    prefillVariant: NativeJANGHPrefillKernels.Variant = NativeJANGHPrefillKernels.automaticVariant
  ) throws {
    if let activationLimit, !activationLimit.isFinite || activationLimit <= 0 {
      throw NativeJANGHMetadata.invalid("invalid SwiGLU limit")
    }
    self.activationLimit = activationLimit
    self.gate = gate
    self.up = up
    self.down = down
    self.hiddenDimensions = hiddenDimensions
    expertCount = gate.packed.dim(0)
    downKernel = try NativeJANGHWeightedDownKernel(
      contract: contract, module: parentModule + ".down_proj")
    gateUpKernel = try NativeJANGHFusedGateUpKernel(
      contract: contract, gateModule: parentModule + ".gate_proj",
      upModule: parentModule + ".up_proj", outputRotation: downKernel.inputRotation)
    decodeMatrix = try NativeJANGHDecodeMatrixKernel(
      contract: contract, module: parentModule + ".gate_proj")
    prefillKernels = try NativeJANGHPrefillKernels(
      contract: contract, gateModule: parentModule + ".gate_proj",
      upModule: parentModule + ".up_proj", downModule: parentModule + ".down_proj",
      variant: prefillVariant)
    inputRotation = contract.projections[parentModule + ".gate_proj"]!.rotation
  }

  private var residentBanks: Banks {
    Banks(
      gatePacked: gate.packed, gateScales: gate.scales, upPacked: up.packed, upScales: up.scales,
      downPacked: down.packed, downScales: down.scales)
  }

  func routed(
    _ input: MLXArray, indices: MLXArray, scores: MLXArray,
    outputDType: DType, banks: Banks? = nil, training: Bool = false
  ) throws -> MLXArray {
    let resident = banks == nil
    let banks = banks ?? residentBanks
    guard input.ndim == 2, indices.ndim == 2, indices.dim(0) == input.dim(0),
      scores.shape == indices.shape, scores.dtype == .float32,
      indices.dtype == .uint32, indices.dim(-1) > 0
    else { throw NativeJANGHMetadata.invalid("invalid JANGH routed shape") }
    if indices.size < 64 {
      return try decode(input, indices: indices, scores: scores, outputDType: outputDType, banks: banks)
    }
    return try prefill(input, indices: indices, scores: scores, outputDType: outputDType,
      banks: resident ? nil : banks, training: training)
  }

  /// Vendor decode contract: F32 dots and route reduction, final cast only.
  private func decode(
    _ input: MLXArray, indices: MLXArray, scores: MLXArray, outputDType: DType, banks: Banks
  ) throws -> MLXArray {
    let prepared = try gateUpKernel.prepareInputForFusedDecode(input)
    let hidden = try gateUpKernel.activatePreparedInput(
      prepared, gatePacked: banks.gatePacked, gateScales: banks.gateScales,
      upPacked: banks.upPacked, upScales: banks.upScales, indices: indices, limit: activationLimit)
    return try downKernel.projectPreparedHidden(
      hidden, preparedBasis: downKernel.inputRotation,
      packed: banks.downPacked, scales: banks.downScales,
      indices: indices, scores: scores, outputDType: outputDType)
  }

  /// Batched path: (token, route) rows are sorted by expert on the GPU and
  /// split (by device-built descriptors, no host synchronization) into 32-, 64- or 128-row tiles (per prefill variant) per expert run; the
  /// tiled packed GEMM kernels decode codebook tiles in threadgroup memory with
  /// F32 accumulation. Route
  /// reduction stays F32, matching the decode contract.
  func prefill(
    _ input: MLXArray, indices: MLXArray, scores: MLXArray, outputDType: DType, banks: Banks? = nil,
    training: Bool = false
  ) throws -> MLXArray {
    let resident = banks == nil
    let banks = banks ?? residentBanks
    let tokens = input.dim(0), routes = indices.dim(-1), width = input.dim(-1)
    let prepared = try preparedInput(input)
    let idsFlat = indices.flattened()
    let candidate = resident ? NativeMoEPrefillPacking.pack(
      prepared, indices: indices, layout: .residentJANGH, training: training) : nil
    let order: MLXArray, inverse: MLXArray, sortedInput: MLXArray
    if let candidate {
      order = candidate.order
      inverse = candidate.inverse
      sortedInput = candidate.input
    } else {
      order = argSort(idsFlat)
      inverse = argSort(order)
      let pairTokens = floorDivide(
        MLXArray(Int32(0)..<Int32(tokens * routes)), MLXArray(Int32(routes)))
      sortedInput = take(prepared, take(pairTokens, order), axis: 0)
    }
    // Descriptors stay on the GPU: no host copy of expert ids per layer.
    let tileArray = NativeJANGHPrefillKernels.deviceTiles(
      expertIds: idsFlat, experts: banks.experts, rowTile: prefillKernels.rowTile)
    let hidden = try prefillKernels.gateUp(
      sortedInput, gatePacked: banks.gatePacked, gateScales: banks.gateScales,
      upPacked: banks.upPacked, upScales: banks.upScales, tiles: tileArray, limit: activationLimit)
    let sortedScores = take(scores.flattened(), order)
    let weighted = try prefillKernels.down(
      hidden, packed: banks.downPacked, scales: banks.downScales, tiles: tileArray, scores: sortedScores)
    let restored = take(weighted, inverse, axis: 0).reshaped(tokens, routes, width)
    return restored.sum(axis: 1).asType(outputDType)
  }

  /// Rotated F32 inputs gathered in expert order, the host copy of sorted
  /// expert ids (validated), and the sort permutation with its inverse.
  private func preparedInput(_ input: MLXArray) throws -> MLXArray {
    let prepared = input.asType(.float32)
    return inputRotation == .hadamard32
      ? try rowRotation(prepared, outputDType: .float32) : prepared
  }

  private func sortRows(
    _ input: MLXArray, indices: MLXArray
  ) throws -> (MLXArray, [UInt32], MLXArray, MLXArray) {
    let tokens = input.dim(0), routes = indices.dim(-1)
    let prepared = try preparedInput(input)
    let pairTokens = MLXArray(
      (0..<(tokens * routes)).map { Int32($0 / routes) })
    let idsFlat = indices.flattened()
    let order = argSort(idsFlat)
    let inverse = argSort(order)
    let sortedInput = take(prepared, take(pairTokens, order), axis: 0)
    let sortedIds = try take(idsFlat, order).asArray(UInt32.self)
    guard sortedIds.allSatisfy({ $0 < UInt32(expertCount) }) else {
      throw NativeJANGHMetadata.invalid("JANGH routed expert id out of range")
    }
    return (sortedInput, sortedIds, order, inverse)
  }

  /// Test reference only: the former prefill that expands each active
  /// expert's banks to F32 weights and multiplies with MLX GEMM on `stream`
  /// (the CPU stream gives an exact-F32 reference; MLX's GPU F32 GEMM can
  /// deviate by ~1e-3 relative on some Apple GPUs).
  func referencePrefill(
    _ input: MLXArray, indices: MLXArray, scores: MLXArray, outputDType: DType,
    stream: StreamOrDevice = .default
  ) throws -> MLXArray {
    let tokens = input.dim(0), routes = indices.dim(-1), width = input.dim(-1)
    let (sortedInput, sortedIds, _, inverse) = try sortRows(input, indices: indices)
    var runOutputs: [MLXArray] = []
    var runStart = 0
    while runStart < sortedIds.count {
      var runEnd = runStart + 1
      let expert = sortedIds[runStart]
      while runEnd < sortedIds.count, sortedIds[runEnd] == expert { runEnd += 1 }
      defer { runStart = runEnd }
      guard expert < UInt32(expertCount) else {
        throw NativeJANGHMetadata.invalid("JANGH routed expert id out of range")
      }
      let x = sortedInput[runStart..<runEnd]
      let gateWeights = try decodeMatrix.decode(
        packed: NativeJANGHBankSlice.row(gate.packed, expert: Int(expert)),
        scales: NativeJANGHBankSlice.row(gate.scales, expert: Int(expert)),
        inputDimensions: hiddenDimensions, outputDType: .float32)
      let upWeights = try decodeMatrix.decode(
        packed: NativeJANGHBankSlice.row(up.packed, expert: Int(expert)),
        scales: NativeJANGHBankSlice.row(up.scales, expert: Int(expert)),
        inputDimensions: hiddenDimensions, outputDType: .float32)
      let g = matmul(x, gateWeights.swappedAxes(-1, -2), stream: stream)
      let u = matmul(x, upWeights.swappedAxes(-1, -2), stream: stream)
      var h: MLXArray
      if let activationLimit {
        h = silu(minimum(g, MLXArray(activationLimit)))
          * clip(u, min: MLXArray(-activationLimit), max: MLXArray(activationLimit))
      } else {
        h = silu(g) * u
      }
      if downKernel.inputRotation == .hadamard32 {
        h = try rowRotation(h, outputDType: .float32)
      }
      let downWeights = try decodeMatrix.decode(
        packed: NativeJANGHBankSlice.row(down.packed, expert: Int(expert)),
        scales: NativeJANGHBankSlice.row(down.scales, expert: Int(expert)),
        inputDimensions: h.dim(-1), outputDType: .float32)
      runOutputs.append(matmul(h, downWeights.swappedAxes(-1, -2), stream: stream))
    }
    guard !runOutputs.isEmpty else {
      throw NativeJANGHMetadata.invalid("JANGH prefill produced no expert runs")
    }
    let sortedOutput = concatenated(runOutputs, axis: 0)
    guard sortedOutput.dim(0) == tokens * routes else {
      throw NativeJANGHMetadata.invalid("JANGH prefill run coverage mismatch")
    }
    let restored = take(sortedOutput, inverse, axis: 0).reshaped(tokens, routes, width)
    let weighted = (restored * scores.expandedDimensions(axis: -1)).sum(axis: 1)
    return weighted.asType(outputDType)
  }

  /// Test reference only: the vendor precision contract for prefill. Banks
  /// decode to `dtype` (level x scale rounded once), activations, GEMM
  /// outputs, SwiGLU, H32 rotations, router weighting and the route sum all
  /// stay in `dtype` (GEMM accumulation is MLX's F32). Admission compares a
  /// reduced-precision kernel's error against this path's error.
  func vendorPrecisionPrefill(
    _ input: MLXArray, indices: MLXArray, scores: MLXArray, dtype: DType = .bfloat16
  ) throws -> MLXArray {
    let tokens = input.dim(0), routes = indices.dim(-1), width = input.dim(-1)
    var x = input.asType(dtype)
    if inputRotation == .hadamard32 { x = try rowRotation(x, outputDType: dtype) }
    let flat = indices.flattened().asType(.uint32)
    let ids = try flat.asArray(UInt32.self)
    let tokenOf = MLXArray((0..<(tokens * routes)).map { Int32($0 / routes) })
    var rows = [MLXArray](repeating: MLXArray.zeros([0]), count: tokens * routes)
    var byExpert: [UInt32: [Int]] = [:]
    for (pair, expert) in ids.enumerated() { byExpert[expert, default: []].append(pair) }
    for (expert, pairs) in byExpert.sorted(by: { $0.key < $1.key }) {
      guard expert < UInt32(expertCount) else {
        throw NativeJANGHMetadata.invalid("JANGH routed expert id out of range")
      }
      let pick = MLXArray(pairs.map { Int32($0) })
      let xs = take(x, take(tokenOf, pick), axis: 0)
      func bank(_ p: NativeJANGHProjection, _ k: Int) throws -> MLXArray {
        try decodeMatrix.decode(
          packed: NativeJANGHBankSlice.row(p.packed, expert: Int(expert)),
          scales: NativeJANGHBankSlice.row(p.scales, expert: Int(expert)),
          inputDimensions: k, outputDType: dtype)
      }
      // The decode-matrix kernel is the gate bank's; test banks share one bit width.
      let gw = try bank(gate, hiddenDimensions), uw = try bank(up, hiddenDimensions)
      let dw = try bank(down, gate.scales.dim(1))
      let g = matmul(xs, gw.swappedAxes(-1, -2))
      let u = matmul(xs, uw.swappedAxes(-1, -2))
      var h: MLXArray
      if let limit = activationLimit {
        let l = MLXArray(limit, dtype: dtype)
        h = silu(minimum(g, l)) * clip(u, min: -l, max: l)
      } else {
        h = silu(g) * u
      }
      h = h.asType(dtype)
      if downKernel.inputRotation == .hadamard32 { h = try rowRotation(h, outputDType: dtype) }
      let y = matmul(h, dw.swappedAxes(-1, -2))
      for (i, pair) in pairs.enumerated() { rows[pair] = y[i] }
    }
    let stackedRows = stacked(rows, axis: 0).reshaped(tokens, routes, width)
    let weighted = stackedRows * scores.asType(dtype).expandedDimensions(axis: -1)
    return weighted.sum(axis: 1).asType(dtype)
  }
}

enum NativeJANGHBankSlice {
  /// One expert's bank rows without copying the full bank: packed banks are
  /// `[experts, output, words]` and scale banks `[experts, output]`.
  static func row(_ bank: MLXArray, expert: Int) -> MLXArray {
    bank[expert]
  }
}

/// Routed experts for `switch_mlp` when the pack declares JANGH2 banks.
final class NativeJANGHExperts: Module, NativeNaiveN05RoutedExperts {
  @ModuleInfo(key: "gate_proj") var gate: NativeJANGHProjection
  @ModuleInfo(key: "up_proj") var up: NativeJANGHProjection
  @ModuleInfo(key: "down_proj") var down: NativeJANGHProjection
  private let block: NativeJANGHRoutedBlock
  private let inputDimensions: Int
  /// The decoder layer these banks belong to.
  let layer: Int
  /// Set when the load streams routed experts beyond the resident budget (row 1269); the
  /// module's own banks are then placeholders and every call reads a compact bank instead.
  private(set) var streaming: NativeJANGHExpertStore?

  init(
    contract: NativeJANGHFormatContract, layer: Int, config: NativeNaiveN05Contract
  ) throws {
    let parent = "model.layers.\(layer).mlp.switch_mlp"
    let experts = config.expertCount
    _gate.wrappedValue = NativeJANGHProjection(
      experts: experts, input: config.hiddenDimensions, output: config.expertDimensions,
      bits: try Self.bits(contract, parent + ".gate_proj"))
    _up.wrappedValue = NativeJANGHProjection(
      experts: experts, input: config.hiddenDimensions, output: config.expertDimensions,
      bits: try Self.bits(contract, parent + ".up_proj"))
    _down.wrappedValue = NativeJANGHProjection(
      experts: experts, input: config.expertDimensions, output: config.hiddenDimensions,
      bits: try Self.bits(contract, parent + ".down_proj"))
    inputDimensions = config.hiddenDimensions
    self.layer = layer
    block = try NativeJANGHRoutedBlock(
      contract: contract, parentModule: parent,
      gate: _gate.wrappedValue, up: _up.wrappedValue, down: _down.wrappedValue,
      hiddenDimensions: config.hiddenDimensions)
    super.init()
    self.train(false)
  }

  /// Row 1547 profiling only (`ORVLET_ENGINE_DIAG_ROUTE_SYNC=1`): resident loads read each routed
  /// call's ids on the host, as the streaming store must, so that cost can be measured on its own.
  static let diagnosticRouteSync = ["1", "2"].contains(ProcessInfo.processInfo.environment["ORVLET_ENGINE_DIAG_ROUTE_SYNC"] ?? "")
  static let diagnosticRouteSyncRemap = ProcessInfo.processInfo.environment["ORVLET_ENGINE_DIAG_ROUTE_SYNC"] == "2"
  static let diagnosticTrace = diagnosticRouteSync ? NativeExpertRoutingTrace.fromEnvironment() : nil

  /// Switch this layer to the streaming store and drop the mapped banks, so no GPU command ever
  /// references them (Metal keeps every page of a no-copy buffer it used wired). The shapes are
  /// checked against the store before anything changes.
  func streamExperts(from store: NativeJANGHExpertStore) throws {
    let expected = [gate, up, down].map { [$0.packed.shape, $0.scales.shape] }
    try store.validate(layer: layer, shapes: expected)
    for projection in [gate, up, down] {
      projection.update(parameters: ModuleParameters.unflattened([
        "tq2_packed": MLXArray.zeros([1, 1, 1], dtype: .uint32),
        "tq2_scales": MLXArray.zeros([1, 1], dtype: .float16),
      ]))
    }
    streaming = store
  }

  private static func bits(
    _ contract: NativeJANGHFormatContract, _ module: String
  ) throws -> Int {
    guard let projection = contract.projections[module] else {
      throw NativeJANGHMetadata.invalid("missing JANGH projection \(module)")
    }
    return projection.bits
  }

  func callRouted(_ input: MLXArray, indices: MLXArray, scores: MLXArray) -> MLXArray {
    precondition(
      input.ndim >= 2 && input.dim(-1) == inputDimensions,
      "JANGH routed input does not match admitted architecture")
    precondition(
      indices.ndim == input.ndim && indices.shape.dropLast() == input.shape.dropLast()
        && indices.dim(-1) > 0 && scores.shape == indices.shape,
      "JANGH routed indices and scores must match token dimensions")
    let tokens = input.size / inputDimensions
    let routes = indices.dim(-1)
    do {
      var routedIndices = indices.reshaped(tokens, routes).asType(.uint32)
      var banks: NativeJANGHRoutedBlock.Banks?
      if let streaming {
        (routedIndices, banks) = try streaming.compactBanks(
          layer: layer, indices: routedIndices, input: input.reshaped(tokens, inputDimensions))
      } else if Self.diagnosticRouteSync {
        // Row 1547 profiling only: the resident path with the streaming path's per-layer host sync.
        let started = DispatchTime.now().uptimeNanoseconds
        let host = routedIndices.asArray(UInt32.self)
        // Mode 2 also replaces the evaluated ids with a new host-built array, as the store does.
        if Self.diagnosticRouteSyncRemap { routedIndices = MLXArray(host, routedIndices.shape) }
        Self.diagnosticTrace?.record(layer: layer, tokens: tokens, syncNs: DispatchTime.now().uptimeNanoseconds - started,
          fetchNs: 0, misses: 0, ids: host, started: started)
      }
      let result = try block.routed(
        input.reshaped(tokens, inputDimensions),
        indices: routedIndices,
        scores: scores.reshaped(tokens, routes).asType(.float32),
        outputDType: input.dtype, banks: banks, training: training)
      precondition(
        result.shape == [tokens, inputDimensions] && result.dtype == input.dtype,
        "JANGH routed output violates admitted architecture")
      return result.reshaped(input.shape)
    } catch {
      // Module forwards are non-throwing throughout MLXNN; fail closed through the request latch
      // instead of aborting an in-process embedding host.
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "JANGH routed execution rejected admitted bank: \(error)")
      return MLXArray.zeros(input.shape, dtype: input.dtype)
    }
  }
}
