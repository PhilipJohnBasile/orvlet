// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN

/// `orvlet-engine tensor-bridge ops|vae-decode`: measures the Apple tensor bridge against the MLX
/// operations it replaces and prints one JSON receipt (specs/orvlet-engine-apple-tensor-bridge.md).
enum EngineAppleTensorBridgeCommand {
  static let usage = """
    usage: orvlet-engine tensor-bridge ops [--iterations N]
           orvlet-engine tensor-bridge vae-decode --model <Stable Diffusion folder> [--size 512] [--runs 3] [--dtype float32|float16]
    """
  /// float32: the bridge against MLX float32 (TF32 off), relative to the reference magnitude; pixels:
  /// the SD1.5 VAE reference test's absolute bound. float16: both float16 paths are compared with a
  /// float32 reference, and the bridge may be at most `float16ErrorFactor` times as far from it as
  /// MLX's own float16 result (with a floor of `float16Floor` relative), so it adds no precision loss
  /// beyond float16's.
  static let float32Tolerance: Float = 1e-4
  static let pixelTolerance: Float = 1e-3
  static let float16ErrorFactor: Float = 2
  static let float16Floor: Float = 1e-3

  /// The float16 acceptance bound for a bridge result given MLX float16's own error.
  static func float16Bound(mlxError: Float, magnitude: Float) -> Float {
    max(float16ErrorFactor * mlxError, float16Floor * max(1, magnitude))
  }

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    do {
      guard let mode = arguments.first else { throw CoreFailure(code: "invalid_input", message: usage) }
      let options = try parse(Array(arguments.dropFirst()))
      let receipt: [String: Any]
      switch mode {
      case "ops": receipt = try operations(iterations: Int(options["iterations"] ?? "5") ?? 5)
      case "vae-decode":
        guard let model = options["model"] else { throw CoreFailure(code: "invalid_input", message: usage) }
        receipt = try vaeDecode(folder: URL(fileURLWithPath: model), size: Int(options["size"] ?? "512") ?? 512,
          runs: Int(options["runs"] ?? "3") ?? 3, dtype: options["dtype"] == "float16" ? .float16 : .float32)
      default: throw CoreFailure(code: "invalid_input", message: usage)
      }
      var object = receipt
      object["object"] = "orvlet.tensor-bridge"
      object["mode"] = mode
      object["chip"] = EngineBandwidthEstimate.chipName ?? NSNull()
      object["label"] = "Measured on this Mac; no speed-up is claimed beyond these numbers."
      let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
      write(String(decoding: data, as: UTF8.self))
      return 0
    } catch {
      FileHandle.standardError.write(Data("orvlet-engine tensor-bridge: \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }

  private static func parse(_ arguments: [String]) throws -> [String: String] {
    var result: [String: String] = [:]
    var index = 0
    while index < arguments.count {
      let key = arguments[index]
      guard key.hasPrefix("--"), index + 1 < arguments.count else { throw CoreFailure(code: "invalid_input", message: usage) }
      result[String(key.dropFirst(2))] = arguments[index + 1]
      index += 2
    }
    return result
  }

  private static func median(_ values: [Double]) -> Double {
    let sorted = values.sorted()
    return sorted.isEmpty ? 0 : sorted[sorted.count / 2]
  }

  private static func timed(_ body: () throws -> MLXArray) rethrows -> (MLXArray, Double) {
    let start = DispatchTime.now().uptimeNanoseconds
    let value = try body()
    eval(value)
    return (value, Double(DispatchTime.now().uptimeNanoseconds - start) / 1e9)
  }

  static func phasesObject(_ p: EngineAppleTensorBridge.Phases) -> [String: Any] {
    ["admissionSeconds": p.admissionSeconds, "allocateSeconds": p.allocateSeconds, "copyInSeconds": p.copyInSeconds,
     "compileSeconds": p.compileSeconds, "dispatchSeconds": p.dispatchSeconds, "copyOutSeconds": p.copyOutSeconds,
     "inputEvaluationSeconds": p.inputEvaluationSeconds, "bridgeSeconds": p.bridgeSeconds,
     "copiedInputs": p.copiedInputs, "stagingBytes": p.stagingBytes]
  }

  /// One qualified case: bridge versus MLX on the same Engine-owned inputs.
  private static func measure(name: String, iterations: Int, dtype: DType,
    bridge: (EngineAppleTensorBridge.Context) throws -> (MLXArray, EngineAppleTensorBridge.Phases),
    reference: () -> MLXArray, float32Reference: () -> MLXArray,
    context: EngineAppleTensorBridge.Context) throws -> [String: Any] {
    var first: EngineAppleTensorBridge.Phases?
    var steady: [EngineAppleTensorBridge.Phases] = []
    var bridgeTotals: [Double] = [], referenceTotals: [Double] = []
    var output: MLXArray?
    for index in 0 ..< iterations + 1 {
      let start = DispatchTime.now().uptimeNanoseconds
      let (value, phases) = try bridge(context)
      bridgeTotals.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1e9)
      if index == 0 { first = phases } else { steady.append(phases) }
      output = value
      referenceTotals.append(timed(reference).1)
    }
    let expected = reference()
    var (maxAbsolute, maxReference) = EngineAppleTensorBridge.difference(output!, expected)
    var tolerance = float32Tolerance * max(1, maxReference)
    var float16Comparison: Any = NSNull()
    if dtype == .float16 {
      let exact = float32Reference()
      let (bridgeError, magnitude) = EngineAppleTensorBridge.difference(output!, exact)
      let (mlxError, _) = EngineAppleTensorBridge.difference(expected, exact)
      float16Comparison = ["bridgeErrorVsFloat32": Double(bridgeError), "mlxFloat16ErrorVsFloat32": Double(mlxError),
        "bridgeVsMlxFloat16": Double(maxAbsolute)]
      (maxAbsolute, maxReference) = (bridgeError, magnitude)
      tolerance = float16Bound(mlxError: mlxError, magnitude: magnitude)
    }
    let steadyBridge = median(Array(bridgeTotals.dropFirst())), steadyReference = median(Array(referenceTotals.dropFirst()))
    return [
      "name": name, "dtype": "\(dtype)", "iterations": iterations, "outputShape": output!.shape,
      "maxAbsoluteError": Double(maxAbsolute), "maxReferenceMagnitude": Double(maxReference),
      "tolerance": Double(tolerance), "withinTolerance": maxAbsolute <= tolerance,
      "float16Comparison": float16Comparison,
      "firstCall": phasesObject(first!),
      "steadyMedian": [
        "dispatchSeconds": median(steady.map(\.dispatchSeconds)), "copyInSeconds": median(steady.map(\.copyInSeconds)),
        "copyOutSeconds": median(steady.map(\.copyOutSeconds)), "allocateSeconds": median(steady.map(\.allocateSeconds)),
        "compileSeconds": median(steady.map(\.compileSeconds)), "admissionSeconds": median(steady.map(\.admissionSeconds)),
      ],
      "bridgeWallSecondsMedian": steadyBridge, "mlxWallSecondsMedian": steadyReference,
      "bridgeOverMlx": steadyReference > 0 ? steadyBridge / steadyReference : NSNull(),
      "copiedInputs": first!.copiedInputs,
    ]
  }

  private static func refusalCode(_ body: () throws -> Any) -> String {
    do { _ = try body(); return "accepted" } catch { return (error as? CoreFailure)?.code ?? "failed" }
  }

  static func operations(iterations: Int) throws -> [String: Any] {
    let governor = EngineGovernor(observeSystem: false)
    let owner = EngineAppleTensorBridge.Owner(label: "tensor-bridge ops")
    // The owner's own tensors are admitted first, like a model's weights.
    var ownerEstimate = NativeMemoryEstimate()
    ownerEstimate.weightsBytes = 64 * 1024 * 1024
    let ownerLease = try governor.reserveModelMemory(ownerEstimate, job: "tensor-bridge owner")
    let context = EngineAppleTensorBridge.Context(owner: owner, governor: governor, isCancelled: { false })
    MLXRandom.seed(1287)
    var cases: [[String: Any]] = []
    for dtype in [DType.float32, .float16] {
      for (m, k, n) in [(256, 512, 384), (1024, 1024, 1024)] {
        let a = MLXRandom.normal([m, k]).asType(dtype), b = MLXRandom.normal([k, n]).asType(dtype)
        cases.append(try measure(name: "matmul \(m)x\(k)x\(n)", iterations: iterations, dtype: dtype,
          bridge: { try EngineAppleTensorBridge.matmul(a, b, context: $0) }, reference: { matmul(a, b) },
          float32Reference: { matmul(a.asType(.float32), b.asType(.float32)) }, context: context))
      }
      for (label, input, kernel, parameters, withBias) in [
        ("conv2d 3x3 p1 64x64x128→128 bias", [1, 64, 64, 128], [128, 3, 3, 128],
          EngineAppleTensorBridge.ConvolutionParameters(padding: (1, 1)), true),
        ("conv2d 3x3 s2 p1 128x128x64→64", [1, 128, 128, 64], [64, 3, 3, 64],
          EngineAppleTensorBridge.ConvolutionParameters(stride: (2, 2), padding: (1, 1)), false),
        ("conv2d 3x3 d2 p2 32x48x32→16 bias", [2, 32, 48, 32], [16, 3, 3, 32],
          EngineAppleTensorBridge.ConvolutionParameters(padding: (2, 2), dilation: (2, 2)), true),
      ] {
        let x = MLXRandom.normal(input).asType(dtype), w = (MLXRandom.normal(kernel) * 0.05).asType(dtype)
        let bias = withBias ? MLXRandom.normal([kernel[0]]).asType(dtype) : nil
        cases.append(try measure(name: label, iterations: iterations, dtype: dtype,
          bridge: { try EngineAppleTensorBridge.conv2d(x, weight: w, bias: bias, parameters: parameters, context: $0) },
          reference: {
            let y = conv2d(x, w, stride: .init(parameters.stride), padding: .init(parameters.padding),
              dilation: .init(parameters.dilation))
            return bias.map { y + $0 } ?? y
          },
          float32Reference: {
            let y = conv2d(x.asType(.float32), w.asType(.float32), stride: .init(parameters.stride),
              padding: .init(parameters.padding), dilation: .init(parameters.dilation))
            return bias.map { y + $0.asType(.float32) } ?? y
          }, context: context))
      }
    }

    // Refusals: each must refuse before any staging and leave the owner's admission unchanged.
    let reservedBefore = governor.reservedBytes
    let a = MLXRandom.normal([8, 8]), b = MLXRandom.normal([8, 8])
    var refusals: [String: String] = [:]
    refusals["bfloat16"] = refusalCode { try EngineAppleTensorBridge.matmul(a.asType(.bfloat16), b.asType(.bfloat16), context: context) }
    refusals["int32"] = refusalCode { try EngineAppleTensorBridge.matmul(a.asType(.int32), b.asType(.int32), context: context) }
    refusals["mixedDType"] = refusalCode { try EngineAppleTensorBridge.matmul(a, b.asType(.float16), context: context) }
    refusals["rank"] = refusalCode { try EngineAppleTensorBridge.matmul(a.reshaped(1, 8, 8), b, context: context) }
    refusals["innerDimension"] = refusalCode { try EngineAppleTensorBridge.matmul(a, MLXRandom.normal([4, 8]), context: context) }
    refusals["cpuDevice"] = refusalCode {
      try Device.withDefaultDevice(.cpu) { try EngineAppleTensorBridge.matmul(a, b, context: context) }
    }
    let expiredOwner = EngineAppleTensorBridge.Owner(label: "unloaded model")
    expiredOwner.expire()
    refusals["expiredOwner"] = refusalCode {
      try EngineAppleTensorBridge.matmul(a, b, context: .init(owner: expiredOwner, governor: governor, isCancelled: { false }))
    }
    refusals["cancelled"] = refusalCode {
      try EngineAppleTensorBridge.matmul(a, b, context: .init(owner: owner, governor: governor, isCancelled: { true }))
    }
    // A governor with no room: the bridge is refused and the caller keeps its MLX path.
    let full = EngineGovernor(budget: NativeMemoryBudget(physical: 8 << 30, recommended: 1 << 20),
      observeSystem: false, systemAvailable: { 0 })
    refusals["admission"] = refusalCode {
      try EngineAppleTensorBridge.matmul(a, b, context: .init(owner: owner, governor: full, isCancelled: { false }))
    }
    let reservedAfter = governor.reservedBytes
    return withExtendedLifetime(ownerLease) {
      [
        "cases": cases,
        "allWithinTolerance": cases.allSatisfy { ($0["withinTolerance"] as? Bool) == true },
        "refusals": refusals,
        "ownerReservationBytesBefore": reservedBefore, "ownerReservationBytesAfter": reservedAfter,
        "ownerReservationUnchanged": reservedBefore == reservedAfter && reservedAfter == ownerLease.bytes,
        "tolerances": ["float32Relative": float32Tolerance, "float16ErrorFactor": float16ErrorFactor,
          "float16FloorRelative": float16Floor],
      ]
    }
  }
}
