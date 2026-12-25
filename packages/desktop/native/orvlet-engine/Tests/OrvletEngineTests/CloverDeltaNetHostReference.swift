// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
@testable import OrvletEngine

/// A host f64 transcription of the upstream Clover Gated DeltaNet commit recurrence
/// (`modeling_clover_moe.py`, `recurrent_commit_torch` and its causal-convolution prelude),
/// used to differentially check the engine's device commit on synthetic and real weights.
enum CloverDeltaNetHostReference {
  /// Runs the layer's commit on the host and returns the layer's output as a device array
  /// (the host-gated values pushed through the layer's own `out_proj`).
  static func commit(layer: NativeCloverMoeGatedDeltaNet, hidden: MLXArray) throws -> MLXArray {
    let g = layer.geometry
    let channels = g.convolutionWidth, kernel = g.convolutionKernel
    let length = hidden.dim(1)
    let rawDevice = layer.inProjQKV(hidden)
    let aDevice = layer.inProjA(hidden)
    let bDevice = layer.inProjB(hidden)
    let zDevice = layer.inProjZ(hidden)
    eval(rawDevice, aDevice, bDevice, zDevice)
    let raw = rawDevice.asArray(Float.self).map(Double.init)
    let a = aDevice.asArray(Float.self).map(Double.init)
    let b = bDevice.asArray(Float.self).map(Double.init)
    let z = zDevice.asArray(Float.self).map(Double.init)
    let convWeight = layer.conv1d.weight.asArray(Float.self).map(Double.init)  // [C, K, 1]
    let aLog = layer.aLog.asArray(Float.self).map(Double.init)
    let dtBias = layer.dtBias.asArray(Float.self).map(Double.init)
    let normWeight = layer.norm.weight.asArray(Float.self).map(Double.init)  // [vd]
    try? FileHandle.standardError.write(contentsOf: Data(
      "[clover-ref] pulled raw=\(raw.count) a=\(a.count) conv=\(convWeight.count)\n".utf8))
    let keyWidth = g.keyHeads * g.keyDimensions
    let valueWidth = g.valueHeads * g.valueDimensions
    var convState = [Double](repeating: 0, count: (kernel - 1) * channels)
    var ssm = [Double](repeating: 0, count: g.valueHeads * g.valueDimensions * g.keyDimensions)
    var gated = [Double](repeating: 0, count: length * valueWidth)
    let scale = 1 / (Double(g.keyDimensions).squareRoot())
    func silu(_ value: Double) -> Double {
      value >= 0 ? value / (1 + Darwin.exp(-value)) : value * Darwin.exp(value) / (1 + Darwin.exp(value))
    }
    func sigmoid(_ value: Double) -> Double {
      value >= 0 ? 1 / (1 + Darwin.exp(-value)) : Darwin.exp(value) / (1 + Darwin.exp(value))
    }
    for t in 0..<length {
      // Depthwise causal convolution with SiLU over [conv_state, raw_t].
      var mixed = [Double](repeating: 0, count: channels)
      for c in 0..<channels {
        let sum = convState[c] * convWeight[c * kernel + 0]
          + convState[channels + c] * convWeight[c * kernel + 1]
          + convState[2 * channels + c] * convWeight[c * kernel + 2]
          + raw[t * channels + c] * convWeight[c * kernel + 3]
        mixed[c] = silu(sum)
      }
      convState.removeFirst(channels)
      convState.append(contentsOf: raw[(t * channels)..<((t + 1) * channels)])
      try? FileHandle.standardError.write(contentsOf: Data("[clover-ref] t=\(t)\n".utf8))
      for h in 0..<g.valueHeads {
        try? FileHandle.standardError.write(contentsOf: Data("[clover-ref] t=\(t) h=\(h)\n".utf8))
        let rate = -Darwin.exp(aLog[h]) * softplus(a[t * g.valueHeads + h] + dtBias[h])
        let beta = sigmoid(b[t * g.valueHeads + h])
        let decay = Darwin.exp(rate)
        let qHead = h / (g.valueHeads / g.keyHeads)
        var qNorm = [Double](repeating: 0, count: g.keyDimensions)
        var kNorm = [Double](repeating: 0, count: g.keyDimensions)
        var norm2 = 1e-6
        for d in 0..<g.keyDimensions {
          qNorm[d] = mixed[qHead * g.keyDimensions + d]
          norm2 += qNorm[d] * qNorm[d]
        }
        let qScale = 1 / norm2.squareRoot() * scale
        norm2 = 1e-6
        for d in 0..<g.keyDimensions {
          kNorm[d] = mixed[keyWidth + qHead * g.keyDimensions + d]
          norm2 += kNorm[d] * kNorm[d]
        }
        let kScale = 1 / norm2.squareRoot()
        let stateBase = h * g.valueDimensions * g.keyDimensions
        for d in 0..<g.valueDimensions {
          let row = stateBase + d * g.keyDimensions
          var remembered = 0.0
          for e in 0..<g.keyDimensions { remembered += ssm[row + e] * kNorm[e] * kScale }
          let v = Double(mixed[2 * keyWidth + h * g.valueDimensions + d])
          let delta = (v - remembered) * beta
          for e in 0..<g.keyDimensions {
            ssm[row + e] = ssm[row + e] * decay + delta * kNorm[e] * kScale
          }
        }
        try? FileHandle.standardError.write(contentsOf: Data("[clover-ref] t=\(t) h=\(h) state done\n".utf8))
        for d in 0..<g.valueDimensions {
          let row = stateBase + d * g.keyDimensions
          var output = 0.0
          for e in 0..<g.keyDimensions { output += ssm[row + e] * qNorm[e] * qScale }
          let rms = (output * output / Double(g.valueDimensions) + Double(layer.norm.eps)).squareRoot()
          let zValue = z[t * valueWidth + h * g.valueDimensions + d]
          gated[(t * g.valueHeads + h) * g.valueDimensions + d] =
            output / rms * normWeight[d] * silu(zValue)
        }
      }
    }
    try? FileHandle.standardError.write(contentsOf: Data("[clover-ref] loop done\n".utf8))
    return layer.outProj(
      MLXArray(gated.map(Float.init)).reshaped(1, length, valueWidth))
  }

  private static func softplus(_ value: Double) -> Double {
    value > 20 ? value : Darwin.log(1 + Darwin.exp(value))
  }

  /// The host conv stage for the first `steps` tokens (SiLU of the depthwise causal
  /// convolution over a zero state), flattened `[steps, channels]` as Float.
  static func mixedPrefix(
    raw: [Float], weight: [Float], channels: Int, kernel: Int, steps: Int
  ) -> [Float] {
    let raw = raw.map(Double.init)
    let convWeight = weight.map(Double.init)
    var convState = [Double](repeating: 0, count: (kernel - 1) * channels)
    var output: [Float] = []
    func silu(_ value: Double) -> Double {
      value >= 0 ? value / (1 + Darwin.exp(-value)) : value * Darwin.exp(value) / (1 + Darwin.exp(value))
    }
    for t in 0..<steps {
      for c in 0..<channels {
        let sum = convState[c] * convWeight[c * kernel + 0]
          + convState[channels + c] * convWeight[c * kernel + 1]
          + convState[2 * channels + c] * convWeight[c * kernel + 2]
          + raw[t * channels + c] * convWeight[c * kernel + 3]
        if t == 0, c < 4 {
          try? FileHandle.standardError.write(contentsOf: Data(
            "[clover-ref] host t0 c\(c): w3=\(convWeight[c * kernel + 3]) raw=\(raw[c]) sum=\(sum) silu=\(Float(silu(sum)))\n".utf8))
        }
        output.append(Float(silu(sum)))
        if t == 0, c < 4 {
          try? FileHandle.standardError.write(contentsOf: Data(
            "[clover-ref] host t0 c\(c) appended=\(output[c]) count=\(output.count)\n".utf8))
        }
      }
      convState.removeFirst(channels)
      convState.append(contentsOf: raw[(t * channels)..<((t + 1) * channels)])
    }
    return output
  }
}
