// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1287: the Apple tensor bridge (specs/orvlet-engine-apple-tensor-bridge.md).

import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct AppleTensorBridgeRow1287Tests {
  init() { MetalLibraryAnchor.register }

  private func context(governor: EngineGovernor? = EngineGovernor(observeSystem: false),
    owner: EngineAppleTensorBridge.Owner = .init(label: "test"), cancelled: Bool = false) -> EngineAppleTensorBridge.Context {
    .init(owner: owner, governor: governor, isCancelled: { cancelled })
  }

  private func code(_ body: () throws -> Any) -> String {
    do { _ = try body(); return "accepted" } catch { return (error as? CoreFailure)?.code ?? "\(error)" }
  }

  @Test func matmulMatchesMLXInFloat32AndFloat16() throws {
    MLXRandom.seed(1)
    for (dtype, tolerance) in [(DType.float32, Float(1e-4)), (.float16, Float(1e-2))] {
      let a = MLXRandom.normal([64, 96]).asType(dtype), b = MLXRandom.normal([96, 48]).asType(dtype)
      let (output, phases) = try EngineAppleTensorBridge.matmul(a, b, context: context())
      #expect(output.dtype == dtype)
      #expect(output.shape == [64, 48])
      // The exact reference is MLX on the CPU in float32: MLX's GPU matmul uses TF32 unless
      // MLX_ENABLE_TF32=0, which only the engine binary sets.
      let reference = Device.withDefaultDevice(.cpu) { matmul(a.asType(.float32), b.asType(.float32)) }
      let values = output.asType(.float32).asArray(Float.self)
      let nonFinite = values.filter { !$0.isFinite }.count
      #expect(nonFinite == 0, "\(dtype) non-finite outputs")
      let (error, magnitude) = EngineAppleTensorBridge.difference(output, reference)
      #expect(error <= tolerance * max(1, magnitude), "\(dtype) error \(error)")
      #expect(phases.copiedInputs == 2)
      #expect(phases.stagingBytes == UInt64(64 * 48 * dtype.size + a.nbytes + b.nbytes))
    }
  }

  /// Repeated float16 calls (the zero-copy wrap once failed here intermittently): every output must
  /// be finite and within bound.
  @Test func repeatedFloat16CallsAreStable() throws {
    MLXRandom.seed(3)
    do {
      for _ in 0 ..< 30 {
        let a = MLXRandom.normal([64, 96]).asType(.float16), b = MLXRandom.normal([96, 48]).asType(.float16)
        let context = EngineAppleTensorBridge.Context(owner: .init(label: "f16"), governor: EngineGovernor(observeSystem: false),
          isCancelled: { false })
        let (output, _) = try EngineAppleTensorBridge.matmul(a, b, context: context)
        let reference = Device.withDefaultDevice(.cpu) { matmul(a.asType(.float32), b.asType(.float32)) }
        let nonFinite = output.asType(.float32).asArray(Float.self).filter { !$0.isFinite }.count
        #expect(nonFinite == 0)
        let (error, magnitude) = EngineAppleTensorBridge.difference(output, reference)
        #expect(error <= 1e-2 * max(1, magnitude), "\(error)")
      }
    }
  }

  @Test func convolutionMatchesMLXWithStrideDilationPaddingAndBias() throws {
    MLXRandom.seed(2)
    let x = MLXRandom.normal([2, 17, 23, 8])
    for (stride, padding, dilation) in [((1, 1), (1, 1), (1, 1)), ((2, 2), (1, 1), (1, 1)), ((1, 2), (2, 0), (2, 1))] {
      let module = Conv2d(inputChannels: 8, outputChannels: 5, kernelSize: 3, stride: .init(stride),
        padding: .init(padding), dilation: .init(dilation))
      let (output, _) = try EngineAppleTensorBridge.conv2d(module, x, context: context())
      let expected = Device.withDefaultDevice(.cpu) { module(x) }
      #expect(output.shape == expected.shape)
      let (error, magnitude) = EngineAppleTensorBridge.difference(output, expected)
      #expect(error <= 1e-4 * max(1, magnitude), "stride \(stride) padding \(padding) dilation \(dilation): \(error)")
    }
  }

  @Test func unsupportedTensorsAndDevicesAreRefusedWithoutConversion() throws {
    let a = MLXRandom.normal([4, 4]), b = MLXRandom.normal([4, 4])
    #expect(code { try EngineAppleTensorBridge.matmul(a.asType(.bfloat16), b.asType(.bfloat16), context: context()) } == "unsupported_tensor")
    #expect(code { try EngineAppleTensorBridge.matmul(a.asType(.int32), b.asType(.int32), context: context()) } == "unsupported_tensor")
    #expect(code { try EngineAppleTensorBridge.matmul(a, b.asType(.float16), context: context()) } == "unsupported_tensor")
    #expect(code { try EngineAppleTensorBridge.matmul(a.reshaped(1, 4, 4), b, context: context()) } == "unsupported_tensor")
    #expect(code { try EngineAppleTensorBridge.matmul(a, MLXRandom.normal([3, 4]), context: context()) } == "unsupported_tensor")
    let grouped = Conv2d(inputChannels: 4, outputChannels: 4, kernelSize: 1, groups: 2)
    #expect(code { try EngineAppleTensorBridge.conv2d(grouped, MLXRandom.normal([1, 4, 4, 4]), context: context()) } == "unsupported_tensor")
    #expect(code { try Device.withDefaultDevice(.cpu) { try EngineAppleTensorBridge.matmul(a, b, context: context()) } } == "unsupported_device")
  }

  @Test func expiredOwnerCancellationAndAdmissionRefuseAndKeepReservations() throws {
    let governor = EngineGovernor(observeSystem: false)
    let ownerLease = try governor.reserveModelMemory(NativeMemoryEstimate(weightsBytes: 1 << 20), job: "owner")
    let before = governor.reservedBytes
    let a = MLXRandom.normal([16, 16]), b = MLXRandom.normal([16, 16])
    let owner = EngineAppleTensorBridge.Owner(label: "model")
    owner.expire()
    #expect(code { try EngineAppleTensorBridge.matmul(a, b, context: context(governor: governor, owner: owner)) } == "stale_owner")
    #expect(code { try EngineAppleTensorBridge.matmul(a, b, context: context(governor: governor, cancelled: true)) } == "cancelled")
    let full = EngineGovernor(budget: NativeMemoryBudget(physical: 8 << 30, recommended: 1 << 20), observeSystem: false,
      systemAvailable: { 0 })
    #expect(code { try EngineAppleTensorBridge.matmul(a, b, context: context(governor: full)) } == "resource_pressure")
    // A successful call's staging lease ends with the call.
    _ = try EngineAppleTensorBridge.matmul(a, b, context: context(governor: governor))
    #expect(governor.reservedBytes == before)
    withExtendedLifetime(ownerLease) {}
  }

  @Test func cancellationDuringDispatchDiscardsTheResult() throws {
    final class Flag: @unchecked Sendable { var calls = 0 }
    let flag = Flag()
    // Not cancelled at entry and before dispatch; cancelled when checked after dispatch.
    let context = EngineAppleTensorBridge.Context(owner: .init(label: "t"), governor: nil, isCancelled: {
      flag.calls += 1
      return flag.calls >= 3
    })
    #expect(code { try EngineAppleTensorBridge.matmul(MLXRandom.normal([8, 8]), MLXRandom.normal([8, 8]), context: context) } == "cancelled")
    #expect(flag.calls == 3)
  }

  @Test func decoderConvolutionsFallBackToMLXAndCountRefusals() throws {
    let block = DiffusionResnetBlock(inputs: 32, outputs: 32, timeEmbeddingChannels: nil, eps: 1e-6)
    let x = MLXRandom.normal([1, 8, 8, 32])
    let expected = block(x)
    let statistics = EngineAppleTensorBridge.Statistics()
    let bridged = EngineAppleTensorBridge.$requested.withValue(
      .init(owner: .init(label: "vae"), governor: nil, statistics: statistics, isCancelled: { false })) {
      EngineAppleTensorBridge.whileDecoding { block(x) }
    }
    #expect(statistics.snapshot.bridged == 2)
    let (error, magnitude) = EngineAppleTensorBridge.difference(bridged, expected)
    #expect(error <= 1e-4 * max(1, magnitude))
    // Without whileDecoding (a denoiser sharing the layer) nothing is bridged.
    let untouched = EngineAppleTensorBridge.Statistics()
    _ = EngineAppleTensorBridge.$requested.withValue(
      .init(owner: .init(label: "unet"), governor: nil, statistics: untouched, isCancelled: { false })) { block(x) }
    #expect(untouched.snapshot.bridged == 0)
    // A bfloat16 decoder (FLUX) is refused per call and decodes on MLX.
    let half = DiffusionResnetBlock(inputs: 32, outputs: 32, timeEmbeddingChannels: nil, eps: 1e-6)
    half.update(parameters: half.parameters().mapValues { $0.asType(.bfloat16) })
    let fallback = EngineAppleTensorBridge.Statistics()
    _ = EngineAppleTensorBridge.$requested.withValue(
      .init(owner: .init(label: "flux"), governor: nil, statistics: fallback, isCancelled: { false })) {
      EngineAppleTensorBridge.whileDecoding { half(x.asType(.bfloat16)) }
    }
    #expect(fallback.snapshot.bridged == 0)
    #expect(fallback.snapshot.fallbacks["unsupported_tensor"] == 2)
  }
}
