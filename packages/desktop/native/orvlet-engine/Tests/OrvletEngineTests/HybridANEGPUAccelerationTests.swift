// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreML
import Foundation
import Metal
import MLX
import Testing

@testable import OrvletEngine

/// Comprehensive tests for the public-API Hybrid ANE + GPU Accelerator Pipeline
/// (`specs/hybrid-ane-gpu-acceleration.md`).
@Suite(.serialized) struct HybridANEGPUAccelerationTests {

  // MARK: - 1. ChipProfile M6 Recognition & A18 Pro Isolation

  @Test func chipProfileRecognizesM6AndIsolatesA18Pro() {
    let m6Cases: [(String, ChipProfile.Tier)] = [
      ("Apple M6", .base), ("Apple M6 Pro", .pro), ("Apple M6 Max", .max), ("Apple M6 Ultra", .ultra),
    ]
    for (brand, expectedTier) in m6Cases {
      let parsed = ChipProfile.parse(brand: brand)
      #expect(parsed.family == .m6 && parsed.tier == expectedTier, "\(brand)")
      let profile = ChipProfile.make(brand: brand, gpuCores: 48, memoryBytes: 128 << 30, performanceCores: 8, osMajor: 26)
      #expect(profile.familyCode == "m6")
      #expect(profile.hasGPUTensorOps)
      #expect(profile.hasNativeFP8TensorOps)
      #expect(profile.hasSME && !profile.hasAMX)
      #expect(profile.hasNeuralEngine && profile.supportsHybridANEGPU)
      #expect(!profile.isMacBookNeo)

      let oldOS = ChipProfile.make(brand: brand, osMajor: 15)
      #expect(!oldOS.hasGPUTensorOps && !oldOS.hasNativeFP8TensorOps)

      let tuning = ChipTuning.resolve(profile)
      #expect(tuning.id == "m6.\(expectedTier.rawValue)")
      #expect(tuning.source == .projected && tuning.sample == nil)
      let report = ChipTuning.report(profile)
      #expect(report["family"] as? String == "m6")
      #expect(report["hasNativeFP8TensorOps"] as? Bool == true)
      #expect(report["supportsHybridANEGPU"] as? Bool == true)
    }

    // Ordering invariant for M1..M6
    let ordered: [ChipProfile.Family] = [.m1, .m2, .m3, .m4, .m5, .m6]
    for idx in 1..<ordered.count {
      #expect(ordered[idx - 1] < ordered[idx])
    }

    // M5 does not claim native M6 FP8 tensor ops, but supports hybrid ANE+GPU
    let m5 = ChipProfile.make(brand: "Apple M5 Max", osMajor: 26)
    #expect(m5.hasGPUTensorOps && !m5.hasNativeFP8TensorOps && m5.hasSME && m5.supportsHybridANEGPU)

    // Apple A18 Pro stays completely isolated from M5/M6 and hybrid ANE+GPU
    let neo = ChipProfile.make(brand: "Apple A18 Pro", osMajor: 27)
    #expect(neo.isMacBookNeo)
    #expect(!neo.hasGPUTensorOps && !neo.hasNativeFP8TensorOps && !neo.hasSME && !neo.hasAMX)
    #expect(neo.hasNeuralEngine && !neo.supportsHybridANEGPU)

    // Unknown future chips are never guessed
    #expect(ChipProfile.parse(brand: "Apple M7 Max").family == .unknown)
    #expect(!ChipProfile.make(brand: "Apple M7 Max", osMajor: 27).supportsHybridANEGPU)
  }

  // MARK: - 2. OCP FP8 e4m3fn Codec, Fused Prep, Cache-Resume Rebuild & Multi-Head GQA Attention

  @Test func fp8E4M3FNRoundTripClampingAndEdgeCases() {
    // Exact representable values
    let exacts: [Float] = [0.0, 1.0, -1.0, 1.5, -1.5, 2.0, 0.5, 0.25, 0.015625, -0.015625, 448.0, -448.0]
    for value in exacts {
      let code = NativeHybridFP8Attention.encodeFP8E4M3FN(value)
      let decoded = NativeHybridFP8Attention.decodeFP8E4M3FN(code)
      #expect(decoded == value, "exact round-trip failed for \(value): got \(decoded) (code \(code))")
    }

    // Subnormals (multiples of 2^-9)
    for m in 1...7 {
      let sub = Float(m) * 0.001953125
      let code = NativeHybridFP8Attention.encodeFP8E4M3FN(sub)
      #expect(code == UInt8(m))
      #expect(NativeHybridFP8Attention.decodeFP8E4M3FN(code) == sub)
    }

    // Round-to-nearest-even ties: halfway between 1.0 (0x38, even) and 1.125 (0x39, odd) -> 1.0
    #expect(NativeHybridFP8Attention.decodeFP8E4M3FN(NativeHybridFP8Attention.encodeFP8E4M3FN(1.0625)) == 1.0)
    // Halfway between 1.125 (0x39, odd) and 1.25 (0x3A, even) -> 1.25
    #expect(NativeHybridFP8Attention.decodeFP8E4M3FN(NativeHybridFP8Attention.encodeFP8E4M3FN(1.1875)) == 1.25)

    // Saturation clamping to ±448.0 with zero NaN/Inf explosions
    #expect(NativeHybridFP8Attention.decodeFP8E4M3FN(NativeHybridFP8Attention.encodeFP8E4M3FN(1000.0)) == 448.0)
    #expect(NativeHybridFP8Attention.decodeFP8E4M3FN(NativeHybridFP8Attention.encodeFP8E4M3FN(-9999.0)) == -448.0)
    #expect(NativeHybridFP8Attention.decodeFP8E4M3FN(NativeHybridFP8Attention.encodeFP8E4M3FN(.infinity)) == 448.0)
    #expect(NativeHybridFP8Attention.decodeFP8E4M3FN(NativeHybridFP8Attention.encodeFP8E4M3FN(-.infinity)) == -448.0)
    let nanDecoded = NativeHybridFP8Attention.decodeFP8E4M3FN(NativeHybridFP8Attention.encodeFP8E4M3FN(.nan))
    #expect(nanDecoded.isFinite && nanDecoded == 0.0)
    #expect(NativeHybridFP8Attention.decodeFP8E4M3FN(0x7F) == 0.0)
    #expect(NativeHybridFP8Attention.decodeFP8E4M3FN(0xFF) == 0.0)
  }

  @Test func prepInt8KVAndFP8VSavesHalfVBytesAndRebuildMatchesOnCacheResume() throws {
    let b = 1, kvHeads = 2, seq = 96, headDim = 128
    MLXRandom.seed(42)
    let k = MLXRandom.normal([b, kvHeads, seq, headDim], dtype: .float16) * 0.5
    let v = MLXRandom.normal([b, kvHeads, seq, headDim], dtype: .float16) * 0.5
    eval(k, v)

    let prepared = try #require(NativeHybridFP8Attention.prepInt8KVAndFP8V(keys: k, values: v, groupSize: 32))
    let expectedElements = b * kvHeads * seq * headDim
    #expect(prepared.vFP8.dtype == .uint8)
    #expect(prepared.vFP8.shape == [b, kvHeads, seq, headDim])
    #expect(prepared.vFP8Bytes == expectedElements)
    #expect(prepared.vFP16ReferenceBytes == expectedElements * 2)
    #expect(prepared.vBytesSaved == expectedElements, "FP8 V must save exactly 50% vs FP16 GPU V")

    // Verify Metal FP8 encoder matches Swift reference bit-for-bit on v
    eval(prepared.vFP8)
    let vHost = v.asType(.float32).asArray(Float.self)
    let vFP8Host = prepared.vFP8.asArray(UInt8.self)
    #expect(vHost.count == vFP8Host.count)
    for i in 0..<vHost.count {
      let expectedByte = NativeHybridFP8Attention.encodeFP8E4M3FN(vHost[i])
      #expect(vFP8Host[i] == expectedByte, "Metal FP8 mismatch at \(i) for \(vHost[i])")
    }

    // Cache-resume rebuild from persisted INT8 V codes + scales/biases
    let rebuilt = try #require(NativeHybridFP8Attention.rebuildFP8VFromInt8(
      vCodes: prepared.vCodes, vScales: prepared.vScales, vBiases: prepared.vBiases, groupSize: 32))
    eval(rebuilt)
    #expect(rebuilt.dtype == .uint8 && rebuilt.shape == [b, kvHeads, seq, headDim])
    let rebuiltBytes = rebuilt.asArray(UInt8.self)
    var maxAbsErr: Float = 0
    for i in 0..<vHost.count {
      let a = NativeHybridFP8Attention.decodeFP8E4M3FN(vFP8Host[i])
      let r = NativeHybridFP8Attention.decodeFP8E4M3FN(rebuiltBytes[i])
      maxAbsErr = max(maxAbsErr, abs(a - r))
    }
    #expect(maxAbsErr < 0.25, "rebuilt FP8 V should closely track direct FP8 V (maxAbsErr=\(maxAbsErr))")
  }

  @Test func gqaHybridAttentionAchievesHighAccuracyAcrossRepeats6And8() throws {
    for repeats in [6, 8] {
      MLXRandom.seed(UInt64(100 + repeats))
      let b = 2, kvHeads = 2, queryHeads = kvHeads * repeats, qLen = 64, kLen = 192, headDim = 128
      let scale = 1.0 / sqrt(Float(headDim))

      // Unit-variance Q, K, V matching the 1/sqrt(headDim) scaled dot-product attention regime.
      let q = MLXRandom.normal([b, queryHeads, qLen, headDim], dtype: .float16)
      let k = MLXRandom.normal([b, kvHeads, kLen, headDim], dtype: .float16)
      let v = MLXRandom.normal([b, kvHeads, kLen, headDim], dtype: .float16)
      // Multi-head output projection W_o * W_lm mapping concatenated heads [queryHeads * headDim] -> 64 vocab logits.
      let modelDim = queryHeads * headDim
      let proj = MLXRandom.normal([modelDim, 64], dtype: .float32) * (1.0 / sqrt(Float(modelDim)))
      eval(q, k, v, proj)

      let prepared = try #require(NativeHybridFP8Attention.prepInt8KVAndFP8V(keys: k, values: v, groupSize: 32))
      let result = try #require(NativeHybridFP8Attention.gqaHybridAttention(
        queries: q,
        kCodes: prepared.kCodes, kScales: prepared.kScales, kBiases: prepared.kBiases,
        vFP8: prepared.vFP8,
        scale: scale,
        groupSize: 32,
        causal: true,
        recordTelemetry: false))
      let ref = NativeHybridFP8Attention.fp32ReferenceAttention(
        queries: q, keys: k, values: v, scale: scale, causal: true)
      eval(result.output, ref)

      #expect(result.output.shape == [b, queryHeads, qLen, headDim])
      #expect(result.output.dtype == .float16)
      #expect(result.usedFP8ValueIsland)
      #expect(result.gqaReadReductionFactor == Double(repeats))
      #expect(result.vBytesSaved == b * kvHeads * kLen * headDim)

      // Direct unprojected attention-tensor cosine similarity on pure i.i.d. Gaussian Q, K, V
      let refFlat = ref.reshaped([-1])
      let hybFlat = result.output.asType(.float32).reshaped([-1])
      let cosine = (MLX.sum(refFlat * hybFlat)
        / (MLX.sqrt(MLX.sum(refFlat * refFlat)) * MLX.sqrt(MLX.sum(hybFlat * hybFlat)) + 1e-8)).item(Float.self)
      #expect(cosine > 0.995, "repeats=\(repeats) cosine=\(cosine) below 0.995")

      // Transformer block residual + multi-head output projection -> vocab logits: KL(ref || hybrid) and top-1 agreement
      let residual = MLXRandom.normal([b * qLen, modelDim], dtype: .float32) * 0.5
      let refConcat = residual + ref.transposed(0, 2, 1, 3).reshaped([b * qLen, modelDim])
      let hybConcat = residual + result.output.asType(.float32).transposed(0, 2, 1, 3).reshaped([b * qLen, modelDim])
      let refLogits = MLX.matmul(refConcat, proj) * 2.0
      let hybLogits = MLX.matmul(hybConcat, proj) * 2.0
      let refProbs = MLX.softmax(refLogits, axis: -1)
      let hybProbs = MLX.softmax(hybLogits, axis: -1)
      let eps = MLXArray(Float(1e-7))
      let klPerRow = MLX.sum(refProbs * (MLX.log(refProbs + eps) - MLX.log(hybProbs + eps)), axis: -1)
      let meanKL = MLX.mean(klPerRow).item(Float.self)

      let refTop1 = MLX.argMax(refLogits, axis: -1)
      let hybTop1 = MLX.argMax(hybLogits, axis: -1)
      let agreement = MLX.mean((refTop1 .== hybTop1).asType(.float32)).item(Float.self)

      #expect(meanKL.isFinite && meanKL < 2e-3, "repeats=\(repeats) meanKL=\(meanKL) exceeded 2e-3")
      #expect(agreement >= 0.98, "repeats=\(repeats) top1 agreement=\(agreement) below 98%")
    }

    // Unsupported headDim cleanly returns nil for fallback
    let badQ = MLXArray.zeros([1, 4, 1, 96], dtype: .float16)
    let badK = MLXArray.zeros([1, 2, 16, 24], dtype: .uint32)
    let badS = MLXArray.zeros([1, 2, 16, 3], dtype: .float16)
    let badV = MLXArray.zeros([1, 2, 16, 96], dtype: .uint8)
    #expect(NativeHybridFP8Attention.gqaHybridAttention(
      queries: badQ, kCodes: badK, kScales: badS, kBiases: badS, vFP8: badV, scale: 0.1,
      recordTelemetry: false) == nil)
  }

  // MARK: - 3. 16 KB Threadgroup Scratchpad Coalesced Q·K Bit-Exactness

  @Test func qkInt8ThreadgroupCoalescedIsStrictlyBitExactVsDirectReference() throws {
    #expect(NativeHybridFP8Attention.qkScratchpadBytes == 16_384)

    let shapes: [(b: Int, qh: Int, kvh: Int, qLen: Int, kLen: Int, d: Int, g: Int)] = [
      (1, 8, 2, 17, 95, 64, 32),
      (1, 16, 2, 64, 128, 128, 32),
      (2, 12, 2, 70, 140, 128, 64),
      (1, 4, 1, 33, 65, 256, 128),
    ]

    for (idx, s) in shapes.enumerated() {
      MLXRandom.seed(UInt64(500 + idx))
      let q = MLXRandom.normal([s.b, s.qh, s.qLen, s.d], dtype: .float16) * 0.5
      let k = MLXRandom.normal([s.b, s.kvh, s.kLen, s.d], dtype: .float16) * 0.5
      eval(q, k)

      let qQuant = try #require(NativeHybridFP8Attention.quantizeInt8(q, groupSize: s.g))
      let kQuant = try #require(NativeHybridFP8Attention.quantizeInt8(k, groupSize: s.g))
      let scale = 1.0 / sqrt(Float(s.d))

      let coalesced = try #require(NativeHybridFP8Attention.qkInt8ThreadgroupCoalesced(
        queries: qQuant, keys: kQuant, scale: scale))
      let direct = try #require(NativeHybridFP8Attention.qkInt8DirectReference(
        queries: qQuant, keys: kQuant, scale: scale))
      eval(coalesced, direct)

      #expect(coalesced.shape == [s.b, s.qh, s.qLen, s.kLen])
      #expect(direct.shape == [s.b, s.qh, s.qLen, s.kLen])

      let maxAbsDiff = MLX.max(MLX.abs(coalesced - direct)).item(Float.self)
      #expect(maxAbsDiff == 0.0, "shape \(s) maxAbsDiff must be 0.0, got \(maxAbsDiff)")

      // Verify exact KL == 0.0 over softmax distributions
      let pCoalesced = MLX.softmax(coalesced, axis: -1)
      let pDirect = MLX.softmax(direct, axis: -1)
      let eps = MLXArray(Float(1e-12))
      let kl = MLX.max(MLX.abs(MLX.sum(pDirect * (MLX.log(pDirect + eps) - MLX.log(pCoalesced + eps)), axis: -1))).item(Float.self)
      #expect(kl == 0.0, "shape \(s) KL must be 0.0, got \(kl)")
    }
  }

  // MARK: - 4. Power-Aware GPU Clock Keep-Alive Policy Matrix + Real Metal 2nd-Queue Dispatch

  @Test func gpuClockKeepAlivePolicyMatrixCoversAllSevenConditions() {
    let nominalAC = EnginePowerConditions(thermalState: 0, lowPowerMode: false, powerSource: .ac)
    let batteryNominal = EnginePowerConditions(thermalState: 0, lowPowerMode: false, powerSource: .battery)
    let thermalFairAC = EnginePowerConditions(thermalState: 1, lowPowerMode: false, powerSource: .ac)
    let thermalSeriousAC = EnginePowerConditions(thermalState: 2, lowPowerMode: false, powerSource: .ac)
    let lowPowerAC = EnginePowerConditions(thermalState: 0, lowPowerMode: true, powerSource: .ac)

    // 1. Performance + AC -> allowed
    #expect(NativeGPUClockKeepAlive.evaluatePolicy(
      enabled: true, contextTokens: 65_200, mode: .performance, conditions: nominalAC)
      == .init(allowed: true, suppressedReason: nil))

    // 2. Balanced + AC + nominal + LPM off -> allowed
    #expect(NativeGPUClockKeepAlive.evaluatePolicy(
      enabled: true, contextTokens: 131_072, mode: .balanced, conditions: nominalAC)
      == .init(allowed: true, suppressedReason: nil))

    // 3. Balanced + battery -> suppressed ("on-battery")
    #expect(NativeGPUClockKeepAlive.evaluatePolicy(
      enabled: true, contextTokens: 70_000, mode: .balanced, conditions: batteryNominal)
      == .init(allowed: false, suppressedReason: "on-battery"))

    // 4. Balanced + thermal fair / serious -> suppressed ("thermal-pressure")
    #expect(NativeGPUClockKeepAlive.evaluatePolicy(
      enabled: true, contextTokens: 70_000, mode: .balanced, conditions: thermalFairAC)
      == .init(allowed: false, suppressedReason: "thermal-pressure"))
    #expect(NativeGPUClockKeepAlive.evaluatePolicy(
      enabled: true, contextTokens: 70_000, mode: .balanced, conditions: thermalSeriousAC)
      == .init(allowed: false, suppressedReason: "thermal-pressure"))

    // 5. Low Power Mode -> suppressed ("low-power-mode") in both Balanced and Performance
    #expect(NativeGPUClockKeepAlive.evaluatePolicy(
      enabled: true, contextTokens: 70_000, mode: .balanced, conditions: lowPowerAC)
      == .init(allowed: false, suppressedReason: "low-power-mode"))
    #expect(NativeGPUClockKeepAlive.evaluatePolicy(
      enabled: true, contextTokens: 70_000, mode: .performance, conditions: lowPowerAC)
      == .init(allowed: false, suppressedReason: "low-power-mode"))

    // 6. Quiet mode -> suppressed ("power-mode-quiet")
    #expect(NativeGPUClockKeepAlive.evaluatePolicy(
      enabled: true, contextTokens: 70_000, mode: .quiet, conditions: nominalAC)
      == .init(allowed: false, suppressedReason: "power-mode-quiet"))

    // 7. Below 65.2K threshold & disabled
    #expect(NativeGPUClockKeepAlive.evaluatePolicy(
      enabled: true, contextTokens: 65_199, mode: .performance, conditions: nominalAC)
      == .init(allowed: false, suppressedReason: "below-split-threshold"))
    #expect(NativeGPUClockKeepAlive.evaluatePolicy(
      enabled: false, contextTokens: 100_000, mode: .performance, conditions: nominalAC)
      == .init(allowed: false, suppressedReason: "disabled"))

    // Env holdMs parsing & clamping
    #expect(NativeGPUClockKeepAlive.resolvedHoldMs(explicit: nil, environment: [:]) == 60)
    #expect(NativeGPUClockKeepAlive.resolvedHoldMs(explicit: nil, environment: ["ORVLET_ENGINE_GPU_KEEPALIVE_HOLD_MS": "90"]) == 90)
    #expect(NativeGPUClockKeepAlive.resolvedHoldMs(explicit: nil, environment: ["ORVLET_ENGINE_GPU_KEEPALIVE_HOLD_MS": "1"]) == 5)
  }

  @Test func gpuClockKeepAliveDispatchesOnSecondaryQueueAndAutoSleeps() async throws {
    let keepAlive = NativeGPUClockKeepAlive(
      enabled: true,
      holdMs: 60,
      splitThresholdTokens: 65_200,
      powerModeProvider: { .performance },
      powerConditionsProvider: { .nominal })
    if MTLCreateSystemDefaultDevice() != nil {
      #expect(keepAlive.isMetalReady)
    }

    // Pulse above threshold -> active and dispatches on isolated 2nd MTLCommandQueue
    let decision = keepAlive.pulse(contextTokens: 70_000, mode: .performance, conditions: .nominal)
    #expect(decision.allowed && decision.suppressedReason == nil)
    let activeSnap = keepAlive.telemetry(mode: .performance, conditions: .nominal)
    #expect(activeSnap.active && activeSnap.enabled && activeSnap.holdMs == 60)
    if keepAlive.isMetalReady {
      #expect(activeSnap.dispatchCount >= 1)
    }

    // Wait past holdMs (60ms -> sleep 140ms) -> auto-disarms to 0 W idle
    try await Task.sleep(for: .milliseconds(140))
    let sleptSnap = keepAlive.telemetry(mode: .performance, conditions: .nominal)
    #expect(!sleptSnap.active, "keep-alive must auto-sleep after holdMs")
    let countAfterSleep = sleptSnap.dispatchCount

    // Verify zero background spin while idle
    try await Task.sleep(for: .milliseconds(80))
    #expect(keepAlive.telemetry(mode: .performance, conditions: .nominal).dispatchCount == countAfterSleep)

    // Live runtime toggle without restart
    _ = keepAlive.pulse(contextTokens: 70_000, mode: .performance, conditions: .nominal)
    #expect(keepAlive.telemetry(mode: .performance, conditions: .nominal).active)
    keepAlive.setEnabled(false)
    let disabledSnap = keepAlive.telemetry(mode: .performance, conditions: .nominal)
    #expect(!disabledSnap.active && !disabledSnap.enabled && disabledSnap.suppressedReason == "disabled")
  }

  // MARK: - 5. Wavefront Executor, Zero-Copy IOSurface Bridge, Contention Gate & Control/CLI

  @Test func ioSurfaceActivationBufferSharesPhysicalPagesZeroCopyBetweenMetalAndMLMultiArray() throws {
    let device = try #require(MTLCreateSystemDefaultDevice())
    let rows = 8, cols = 64
    let shared = try IOSurfaceActivationBuffer(rows: rows, columns: cols)
    let mtlBuffer = try shared.makeMetalBuffer(device: device)
    let mlArray = shared.makeMLMultiArray()

    // Physical zero-copy pointer identity
    #expect(mtlBuffer.contents() == shared.baseAddress)
    #expect(mlArray.shape.map(\.intValue) == [1, rows, cols])
    #expect(mlArray.dataType == .float16)

    // Write via real Metal GPU compute shader into mtlBuffer -> read directly via MLMultiArray
    let shader = """
      #include <metal_stdlib>
      using namespace metal;
      kernel void fill_fp16(device half* buf [[buffer(0)]], constant uint& stride [[buffer(1)]],
        uint2 gid [[thread_position_in_grid]]) {
        buf[gid.y * stride + gid.x] = half(float(gid.y * 100 + gid.x) * 0.25f);
      }
      """
    let library = try device.makeLibrary(source: shader, options: nil)
    let fn = try #require(library.makeFunction(name: "fill_fp16"))
    let pipeline = try device.makeComputePipelineState(function: fn)
    let queue = try #require(device.makeCommandQueue())
    let cb = try #require(queue.makeCommandBuffer())
    let enc = try #require(cb.makeComputeCommandEncoder())
    var strideElems = UInt32(shared.bytesPerRow / MemoryLayout<Float16>.size)
    enc.setComputePipelineState(pipeline)
    enc.setBuffer(mtlBuffer, offset: 0, index: 0)
    enc.setBytes(&strideElems, length: MemoryLayout<UInt32>.size, index: 1)
    enc.dispatchThreads(MTLSize(width: cols, height: rows, depth: 1),
      threadsPerThreadgroup: MTLSize(width: 16, height: 4, depth: 1))
    enc.endEncoding()
    cb.commit()
    cb.waitUntilCompleted()

    for r in 0..<rows {
      for c in 0..<cols {
        let observed = mlArray[[0, NSNumber(value: r), NSNumber(value: c)]].floatValue
        let expected = Float(Float16(Float(r * 100 + c) * 0.25))
        #expect(observed == expected, "zero-copy Metal->MLMultiArray mismatch at (\(r),\(c))")
      }
    }

    // Write via MLMultiArray -> read directly from Metal buffer contents
    mlArray[[0, 3, 17]] = NSNumber(value: Float(42.5))
    let readBack = shared.withLockedFloat16 { ptr, stride in
      Float(ptr[3 * stride + 17])
    }
    #expect(readBack == 42.5)
  }

  @Test func wavefrontExecutorEnforcesDAGOrderingSerialANEAndGPUOverlap() throws {
    let config = HybridWavefrontConfig(layers: 3, promptTokens: 256, blockSize: 64, coalesceBlocks: 1)
    let schedule = HybridWavefrontSchedule.build(config)
    #expect(schedule.blockRanges.count == 4)

    // Verify 2-block coalescing
    let coalesced = HybridWavefrontSchedule.build(
      HybridWavefrontConfig(layers: 2, promptTokens: 256, blockSize: 64, coalesceBlocks: 2))
    #expect(coalesced.effectiveBlockTokens == 128 && coalesced.blockRanges.count == 2)

    let executor = HybridANEGPUWavefrontExecutor()
    let result = try executor.execute(
      schedule: schedule,
      gpuMixer: { _, _, _ in usleep(3_000) },
      aneFFN: { _, _, _ in usleep(3_000) })

    #expect(result.dependencyOrderValid, "DAG causal ordering (GPU(L,k-1) & ANE(L-1,k) -> GPU(L,k) -> ANE(L,k)) must hold")
    #expect(result.maxObservedANEConcurrency == 1, "ANE queue must be strictly serialized (max concurrency = 1)")
    #expect(result.overlappedSteps > 0, "GPU mixer (L,k+1) must overlap ANE FFN (L,k)")
    #expect(result.events.count == 3 * 4 * 2)
  }

  @Test func contentionGateAdmitsRealSpeedupAndRejectsContendedOrUnsupportedChips() {
    let m5 = ChipProfile.make(brand: "Apple M5 Max", osMajor: 26)
    let admitted = HybridANEGPUContentionGate.evaluate(
      chip: m5, promptTokens: 2048, layers: 32, blockSize: 64,
      gpuOnlyTokensPerSecond: 1000.0, pairedTokensPerSecond: 1180.0)
    #expect(admitted.admitted && admitted.speedupRatio > 1.17)

    let contended = HybridANEGPUContentionGate.evaluate(
      chip: m5, promptTokens: 2048, layers: 32, blockSize: 64,
      gpuOnlyTokensPerSecond: 1000.0, pairedTokensPerSecond: 920.0)
    #expect(!contended.admitted && contended.reason.contains("DRAM contention"))

    let marginal = HybridANEGPUContentionGate.evaluate(
      chip: m5, promptTokens: 2048, layers: 32, blockSize: 64,
      gpuOnlyTokensPerSecond: 1000.0, pairedTokensPerSecond: 1020.0)
    #expect(!marginal.admitted, "below +10% threshold must reject")

    let synthetic = HybridANEGPUContentionGate.evaluate(
      chip: m5, promptTokens: 2048, layers: 32, blockSize: 64,
      gpuOnlyTokensPerSecond: 1000.0, pairedTokensPerSecond: 2000.0, synthetic: true)
    #expect(!synthetic.admitted && synthetic.synthetic && synthetic.reason.contains("synthetic"))

    let neo = ChipProfile.make(brand: "Apple A18 Pro", osMajor: 27)
    let neoResult = HybridANEGPUContentionGate.evaluate(
      chip: neo, promptTokens: 2048, layers: 32, blockSize: 64,
      gpuOnlyTokensPerSecond: 500.0, pairedTokensPerSecond: 700.0)
    #expect(!neoResult.admitted)
  }

  @Test func controlRequestAndHybridBenchCommandProduceValidTelemetry() throws {
    let accelerator = NativeHybridANEGPUAccelerator.shared
    accelerator.resetTelemetryForTesting()
    defer { accelerator.resetTelemetryForTesting() }

    let requestJSON = Data("""
      {"type":"request","id":"req-hybrid-1","method":"setHybridAcceleration","params":{"hybridAcceleration":{"mode":"off","fp8ValueIsland":false,"qkScratchpadCoalescing":true,"splitDecodeGpuKeepAlive":false}}}
      """.utf8)
    let request = try EngineControl.parseRequest(requestJSON)
    let reply = try #require(try EngineControlExtras.handle(request) as? NativeHybridANEGPUAccelerator.Status)
    #expect(reply.mode == "off")
    #expect(!reply.fp8ValueIsland)
    #expect(reply.qkScratchpadCoalescing)
    #expect(!reply.splitDecodeGpuKeepAlive)
    #expect(!reply.active)
    #expect(reply.keepAliveSuppressedReason == "disabled")

    var benchOutput = ""
    let exitCode = EngineHybridANEBenchCommand.run(["--layers", "2", "--blocks", "2", "--block-size", "64", "--head-dim", "128", "--repeats", "6"]) {
      benchOutput = $0
    }
    #expect(exitCode == 0)
    let receipt = try JSONDecoder().decode(EngineHybridANEBenchCommand.Receipt.self, from: Data(benchOutput.utf8))
    #expect(receipt.object == "orvlet.hybrid-ane-bench.receipt")
    #expect(receipt.qkScratchpadMaxAbsDiff == 0.0)
    #expect(receipt.gqaReadReductionFactor == 6.0)
    #expect(receipt.fp8VBytesSaved > 0)
    #expect(receipt.wavefrontDependencyOrderValid)
    #expect(receipt.wavefrontMaxANEConcurrency == 1)
  }
}
