// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Routed EXL3 experts (exllamav3@151539c7 layout, sushi pack contract); see
// specs/exl3-sushi-packs.md.

import Foundation
import MLX
import MLXNN

/// One stacked EXL3 bank under the checkpoint names
/// `…switch_mlp.{gate,up,down}_proj.{trellis,suh,svh}`. The zero placeholders
/// only let strict weight loading shape-check the checkpoint.
final class NativeEXL3Projection: Module {
  @ParameterInfo(key: "trellis") var trellis: MLXArray
  @ParameterInfo(key: "suh") var suh: MLXArray
  @ParameterInfo(key: "svh") var svh: MLXArray

  init(experts: Int, input: Int, output: Int, rate: NativeEXL3Rate) {
    precondition(input.isMultiple(of: 128) && output.isMultiple(of: 128))
    _trellis.wrappedValue = MLXArray.zeros([experts, input / 16, output / 16, rate.halfwords], dtype: .uint16)
    _suh.wrappedValue = MLXArray.zeros([experts, input], dtype: .float16)
    _svh.wrappedValue = MLXArray.zeros([experts, output], dtype: .float16)
  }

  /// `x` `[rows, in]` F32 routed to `experts` `[rows]` U32 → `[rows, out]` F32.
  func project(_ x: MLXArray, experts: MLXArray, decode: NativeEXL3Decode) throws -> MLXArray {
    let kernels = NativeEXL3Kernels.shared
    let prepared = try kernels.rotate(x, scale: suh, experts: experts, scaleFirst: true)
    let inner = try kernels.innerGEMV(prepared, trellis: trellis, experts: experts, decode: decode)
    return try kernels.rotate(inner, scale: svh, experts: experts, scaleFirst: false)
  }
}

/// Routed SwiGLU experts over EXL3 banks with the same `callRouted` contract
/// as the JANGH backends: router-weighted sum of `down(silu(gate) * up)` per
/// selected expert, F32 throughout, one final cast to the input dtype.
final class NativeEXL3RoutedExperts: Module {
  @ModuleInfo(key: "gate_proj") var gate: NativeEXL3Projection
  @ModuleInfo(key: "up_proj") var up: NativeEXL3Projection
  @ModuleInfo(key: "down_proj") var down: NativeEXL3Projection
  let decode: NativeEXL3Decode
  let hiddenDimensions: Int
  let expertCount: Int

  init(
    experts: Int, hidden: Int, intermediate: Int, decode: NativeEXL3Decode,
    gateRate: NativeEXL3Rate, upRate: NativeEXL3Rate, downRate: NativeEXL3Rate
  ) throws {
    guard experts > 0, hidden > 0, intermediate > 0, hidden.isMultiple(of: 128),
      intermediate.isMultiple(of: 128)
    else { throw NativeEXL3Error.invalid("EXL3 routed experts need 128-aligned dimensions.") }
    self.decode = decode
    hiddenDimensions = hidden
    expertCount = experts
    _gate.wrappedValue = NativeEXL3Projection(experts: experts, input: hidden, output: intermediate, rate: gateRate)
    _up.wrappedValue = NativeEXL3Projection(experts: experts, input: hidden, output: intermediate, rate: upRate)
    _down.wrappedValue = NativeEXL3Projection(experts: experts, input: intermediate, output: hidden, rate: downRate)
    super.init()
  }

  /// Builds the backend for one qwen4_exp layer from admitted shard banks.
  convenience init(qwen4Exp c: NativeQwen4ExpContract, quant: NativeEXL3ExpertQuant, banks: [NativeEXL3Bank]) throws {
    func rate(_ role: String) throws -> NativeEXL3Rate {
      let matches = banks.filter { $0.prefix.hasSuffix(".mlp.switch_mlp." + role) }
      guard matches.count == 1, matches[0].experts == c.expertCount else {
        throw NativeEXL3Error.invalid("EXL3 routed experts need exactly one \(role) bank per layer.")
      }
      return matches[0].rate
    }
    try self.init(
      experts: c.expertCount, hidden: c.hiddenDimensions, intermediate: c.expertDimensions,
      decode: quant.decode, gateRate: try rate("gate_proj"), upRate: try rate("up_proj"),
      downRate: try rate("down_proj"))
  }

  func routed(_ input: MLXArray, indices: MLXArray, scores: MLXArray) throws -> MLXArray {
    guard input.dim(-1) == hiddenDimensions, indices.shape == scores.shape, indices.ndim == input.ndim,
      indices.shape.dropLast() == input.shape.dropLast(), indices.dim(-1) > 0
    else { throw NativeEXL3Error.invalid("EXL3 routed operands do not match the expert geometry.") }
    let tokens = input.size / hiddenDimensions, routes = indices.dim(-1)
    let x = input.reshaped(tokens, hiddenDimensions).asType(.float32)
    let experts = indices.reshaped(tokens * routes).asType(.uint32)
    let tokenRows = MLXArray((0..<(tokens * routes)).map { Int32($0 / routes) })
    let rows = take(x, tokenRows, axis: 0)
    let g = try gate.project(rows, experts: experts, decode: decode)
    let u = try up.project(rows, experts: experts, decode: decode)
    let d = try down.project(silu(g) * u, experts: experts, decode: decode)
    let weighted = d.reshaped(tokens, routes, hiddenDimensions)
      * scores.reshaped(tokens, routes, 1).asType(.float32)
    return weighted.sum(axis: 1).asType(input.dtype).reshaped(input.shape)
  }

  /// Nonthrowing module forward; violated invariants fail closed via the request latch and
  /// never substitute another expert format or abort the host process.
  func callRouted(_ input: MLXArray, indices: MLXArray, scores: MLXArray) -> MLXArray {
    do { return try routed(input, indices: indices, scores: scores) } catch {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "EXL3 routed execution rejected an admitted bank: \(error)")
      return MLXArray.zeros(input.shape, dtype: input.dtype)
    }
  }
}
