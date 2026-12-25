// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct W4A8PrefillRow2152Tests {
  init() { MetalLibraryAnchor.register }

  private static let benchEnabled = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW2152_BENCH"] == "1"

  private func makeQuantizedWeights(
    n: Int,
    k: Int,
    groupSize: Int,
    dtype: DType,
    seed: UInt64 = 2152
  ) -> (weight: MLXArray, scales: MLXArray, biases: MLXArray) {
    MLXRandom.seed(seed)
    let fp = (MLXRandom.normal([n, k], key: MLXRandom.key(seed)) * 0.08).asType(dtype)
    let (w, s, b) = MLX.quantized(fp, groupSize: groupSize, bits: 4, mode: .affine)
    eval(w, s, b!)
    return (w, s, b!)
  }

  private func checkAccuracy(
    m: Int,
    k: Int,
    n: Int,
    groupSize: Int,
    dtype: DType,
    backend: NativeW4A8Prefill.GemmBackend? = nil
  ) {
    let (w, s, b) = makeQuantizedWeights(n: n, k: k, groupSize: groupSize, dtype: dtype, seed: UInt64(m ^ k ^ n ^ groupSize))
    let x = (MLXRandom.normal([m, k], key: MLXRandom.key(99)) * 0.25).asType(dtype)
    eval(x)

    let ref = quantizedMM(x, w, scales: s, biases: b, transpose: true, groupSize: groupSize, bits: 4, mode: .affine)
    let out = NativeW4A8Prefill.matmul(x, weight: w, scales: s, biases: b, groupSize: groupSize, backend: backend)
    eval(ref, out)

    #expect(out.shape == [m, n])
    #expect(out.dtype == dtype)
    let maxTol: Float = dtype == .bfloat16 ? 0.25 : 0.16
    let meanTol: Float = dtype == .bfloat16 ? 0.03 : 0.02
    let gate = NativeW4A8Prefill.evaluateLogitDifferenceGate(
      w4a8: out, reference: ref, maxLogitDifference: maxTol, meanLogitDifference: meanTol, requireTop1Match: false)
    #expect(gate.passed, "M=\(m) K=\(k) N=\(n) gs=\(groupSize) \(dtype): \(gate.reason ?? "") max=\(gate.maxDiff) mean=\(gate.meanDiff)")

    // Also verify top-1 argmax agreement on rows with realistic logit margin (> 0.25).
    let rF = ref.asType(.float32)
    let wF = out.asType(.float32)
    let top2 = sorted(rF, axis: -1)[0..., (n - 2)...]
    let clearMask = (top2[0..., 1] - top2[0..., 0]) .> Float(0.25)
    if any(clearMask).item(Bool.self) {
      let matches = argMax(wF, axis: -1) .== argMax(rF, axis: -1)
      #expect(all(which(clearMask, matches, MLXArray(true))).item(Bool.self),
        "M=\(m) K=\(k) N=\(n) gs=\(groupSize) \(dtype): top-1 argmax flip on clear-margin row")
    }
  }

  @Test func accuracyAcrossPrefillShapesFP16AndBF16() throws {
    guard NativeW4A8Prefill.isChipEligible() else { return }
    for dtype: DType in [.float16, .bfloat16] {
      for groupSize in [32, 64] {
        checkAccuracy(m: 128, k: 2048, n: 2048, groupSize: groupSize, dtype: dtype)
        checkAccuracy(m: 512, k: 2048, n: 4096, groupSize: groupSize, dtype: dtype)
      }
      checkAccuracy(m: 4096, k: 4096, n: 4096, groupSize: 64, dtype: dtype)
    }
  }

  @Test func bf16HighMagnitudeActivationsDoNotOverflowHalf() throws {
    guard NativeW4A8Prefill.isChipEligible() else { return }
    let (w, s, b) = makeQuantizedWeights(n: 512, k: 2048, groupSize: 64, dtype: .bfloat16, seed: 2235)
    // Mimic Flint Layer 46 activations (~1e5..3e6, well above FP16 max 65,504) in BF16.
    let x = (MLXRandom.normal([128, 2048], key: MLXRandom.key(2235)) * Float(250_000.0)).asType(.bfloat16)
    let ref = quantizedMM(x, w, scales: s, biases: b, transpose: true, groupSize: 64, bits: 4, mode: .affine)
    let out = NativeW4A8Prefill.matmul(x, weight: w, scales: s, biases: b, groupSize: 64)
    eval(ref, out)
    #expect(all(isFinite(out)).item(Bool.self), "BF16 high-magnitude activations must never produce NaN/Inf")
    let relErr = (abs(out.asType(.float32) - ref.asType(.float32)).mean() / (abs(ref.asType(.float32)).mean() + Float(1e-6))).item(Float.self)
    #expect(relErr < 0.05, "BF16 high-magnitude W4A8 relative mean error too high: \(relErr)")
  }

  @Test func perGroupActivationQuantizationSurvivesLayer46OutlierChannelAndClearsLogitGate() throws {
    guard NativeW4A8Prefill.isChipEligible() else { return }
    let m = 128, k = 2048, n = 512, gs = 64
    // Build weights with realistic normal scale everywhere except tiny weight on the outlier group
    // (channels 1024..<1088) so output logits stay O(1) while channel 1024 carries a synthetic 3e6
    // Layer-46 activation spike (isolating per-group scaling vs per-token scale collapse).
    let baseW = (MLXRandom.normal([n, k], key: MLXRandom.key(4646)) * 0.04).asType(.float32)
    let colMask = MLXArray((0..<k).map { (1024..<(1024 + gs)).contains($0) ? Float(1e-7) : Float(1.0) }).reshaped(1, k)
    let wFP = (baseW * colMask).asType(.bfloat16)
    let (w, s, b) = MLX.quantized(wFP, groupSize: gs, bits: 4, mode: .affine)

    let normalX = (MLXRandom.normal([m, k], key: MLXRandom.key(4647)) * 0.25).asType(.float32)
    let spike = MLXArray((0..<k).map { $0 == 1024 ? Float(3_000_000.0) : Float(0.0) }).reshaped(1, k)
    let x = (normalX + spike).asType(.bfloat16)
    eval(x, w, s, b!)

    // Compare per-group vs per-token activation quantization error on non-outlier channels (0..<1024).
    let (qxGrp, scGrp, _) = NativeW4A8Prefill.quantizeActivations(x, groupSize: gs, perToken: false)
    let (qxTok, scTok, _) = NativeW4A8Prefill.quantizeActivations(x, groupSize: gs, perToken: true)
    let reconGrp = (qxGrp.asType(.float32).reshaped(m, k / gs, gs) * scGrp.expandedDimensions(axis: -1)).reshaped(m, k)
    let reconTok = qxTok.asType(.float32) * scTok.expandedDimensions(axis: -1)
    let xF = x.asType(.float32)
    let grpNonOutlierErr = abs(reconGrp[0..., 0..<1024] - xF[0..., 0..<1024]).mean().item(Float.self)
    let tokNonOutlierErr = abs(reconTok[0..., 0..<1024] - xF[0..., 0..<1024]).mean().item(Float.self)
    #expect(grpNonOutlierErr * 100.0 < tokNonOutlierErr,
      "Per-group quantization must isolate 3e6 outlier channel (grpErr=\(grpNonOutlierErr) vs tokErr=\(tokNonOutlierErr))")

    // Both MPP and simdgroup8x8 per-group GEMMs stay finite and pass the strict logit gate.
    let ref = quantizedMM(x, w, scales: s, biases: b!, transpose: true, groupSize: gs, bits: 4, mode: .affine)
    for backend: NativeW4A8Prefill.GemmBackend in [.naxPerGroup, .simdgroup8x8] {
      let out = NativeW4A8Prefill.matmul(x, weight: w, scales: s, biases: b!, groupSize: gs, backend: backend)
      eval(ref, out)
      #expect(all(isFinite(out)).item(Bool.self), "\(backend): 3e6 outlier must never produce NaN/Inf")
      let gate = NativeW4A8Prefill.evaluateLogitDifferenceGate(
        w4a8: out, reference: ref,
        maxLogitDifference: NativeW4A8Prefill.defaultMaxLogitDifference,
        meanLogitDifference: NativeW4A8Prefill.defaultMeanLogitDifference,
        requireTop1Match: false)
      #expect(gate.passed, "\(backend) failed outlier logit gate: \(gate.reason ?? "") max=\(gate.maxDiff) mean=\(gate.meanDiff)")
    }
  }

  private final class TinyMoEModel: Module, LanguageModel {
    @ModuleInfo(key: "embed") var embed: Embedding
    @ModuleInfo(key: "in_proj") var inProj: Linear
    @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
    @ModuleInfo(key: "lm_head") var lmHead: Linear
    let numExperts: Int
    let topK: Int

    init(vocab: Int = 256, dim: Int = 256, hidden: Int = 128, experts: Int = 8, topK: Int = 2, dtype: DType = .bfloat16) {
      self.numExperts = experts
      self.topK = topK
      MLXRandom.seed(2152_99)
      _embed.wrappedValue = Embedding(embeddingCount: vocab, dimensions: dim)
      _inProj.wrappedValue = Linear(dim, dim, bias: false)
      _switchMLP.wrappedValue = SwitchGLU(inputDims: dim, hiddenDims: hidden, numExperts: experts, bias: false)
      _lmHead.wrappedValue = Linear(dim, vocab, bias: false)
      super.init()
      update(parameters: parameters().mapValues { ($0 * Float(0.25)).asType(dtype) })
      eval(parameters())
      quantize(model: self, groupSize: 64, bits: 4)
      eval(parameters())
    }

    func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult {
      .logits(LMOutput(logits: MLXArray.zeros([1, 1, 1])))
    }

    func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
      let h = inProj(embed(inputs))
      let t = inputs.dim(1)
      let route = MLXArray((0..<(t * topK)).map { UInt32(($0 * 5 + 1) % numExperts) }).reshaped(1, t, topK)
      let routed = switchMLP(h, route).mean(axis: -2)
      return lmHead(h + routed)
    }

    func newCache(parameters: GenerateParameters?) throws -> [any KVCache] { [] }
  }

  @Test func switchGLUW4A8PrefillParityDecodeExactnessAndGateRollback() throws {
    guard NativeW4A8Prefill.isChipEligible() else { return }

    // 1. Direct SwitchGLU W4A8 kernel accuracy on both FP16 and BF16 across both backends.
    for dtype: DType in [.float16, .bfloat16] {
      let experts = 8, n = 256, k = 256, gs = 64, totalRows = 256
      let wFP = (MLXRandom.normal([experts, n, k], key: MLXRandom.key(21520)) * 0.08).asType(dtype)
      let (w, s, b) = MLX.quantized(wFP, groupSize: gs, bits: 4, mode: .affine)
      let x = (MLXRandom.normal([totalRows, 1, k], key: MLXRandom.key(21521)) * 0.25).asType(dtype)
      let sortedIdx = MLXArray((0..<totalRows).map { UInt32(($0 * 3 + 1) % experts) }.sorted())
      eval(w, s, b!, x, sortedIdx)

      let ref = MLX.gatherQuantizedMM(x, w, scales: s, biases: b!, rhsIndices: sortedIdx,
        transpose: true, groupSize: gs, bits: 4, mode: .affine, sortedIndices: true)
      for backend: NativeW4A8Prefill.GemmBackend in [.naxPerGroup, .simdgroup8x8] {
        let out = NativeW4A8Prefill.switchMatmul(x, indices: sortedIdx, weight: w, scales: s, biases: b!,
          groupSize: gs, numExperts: experts, backend: backend)
        eval(ref, out)
        #expect(out.shape == ref.shape && out.dtype == dtype)
        let gate = NativeW4A8Prefill.evaluateLogitDifferenceGate(
          w4a8: out, reference: ref,
          maxLogitDifference: dtype == .bfloat16 ? 0.25 : 0.16,
          meanLogitDifference: dtype == .bfloat16 ? 0.03 : 0.02,
          requireTop1Match: false)
        #expect(gate.passed, "SwitchGLU \(dtype) \(backend): \(gate.reason ?? "") max=\(gate.maxDiff) mean=\(gate.meanDiff)")
      }
    }

    // 2. End-to-end MoE model install: wraps QuantizedLinear + QuantizedSwitchLinear, passes 128-token
    // full-model logit gate, preserves bit-exact decode (T < 128), and reverts cleanly on fault injection.
    let tokens = (0..<128).map { ($0 * 13 + 5) % 250 + 1 }

    let modelFail = TinyMoEModel(dtype: .bfloat16)
    let failStatus = NativeW4A8Prefill.installIfEnabled(
      on: modelFail, runtimeOptIn: true, injectFault: true, verificationTokens: tokens)
    #expect(!failStatus.active && !failStatus.gatePassed && failStatus.wrappedLayers == 0)
    #expect(modelFail.switchMLP.leafModules().flattened().allSatisfy { type(of: $0.1) == QuantizedSwitchLinear.self })

    let modelPass = TinyMoEModel(dtype: .bfloat16)
    let decodeInput = MLXArray([Int32(42)]).reshaped(1, 1)
    let refDecode = modelPass(decodeInput, cache: nil)
    eval(refDecode)

    let passStatus = NativeW4A8Prefill.installIfEnabled(
      on: modelPass, runtimeOptIn: true, verificationTokens: tokens)
    #expect(passStatus.active && passStatus.gatePassed && passStatus.top1Match == true,
      "MoE model must pass full-model 128-token logit gate: \(passStatus.fallbackReason ?? "ok")")
    // 2 dense QuantizedLinear (in_proj, lm_head) + 3 SwitchGLU QuantizedSwitchLinear (gate, up, down) = 5 layers.
    #expect(passStatus.wrappedLayers == 5, "Expected 2 dense + 3 SwitchGLU layers wrapped, got \(passStatus.wrappedLayers)")
    let switchLeaves = modelPass.switchMLP.leafModules().flattened()
    #expect(switchLeaves.count == 3 && switchLeaves.allSatisfy { $0.1 is NativeW4A8QuantizedSwitchLinear })

    // Decode (T = 1, totalRows = 2 < 128) must be bit-identical to pre-wrap FP16/BF16 reference.
    let w4a8Decode = modelPass(decodeInput, cache: nil)
    eval(w4a8Decode)
    #expect(arrayEqual(w4a8Decode, refDecode).item(Bool.self), "MoE decode must remain bit-identical after W4A8 install")
  }

  @Test func simdgroupFallbackAccuracy() throws {
    checkAccuracy(m: 128, k: 2048, n: 2048, groupSize: 64, dtype: .float16, backend: .simdgroup8x8)
  }

  @Test func defaultOffAndChipEligibilityPolicy() throws {
    // Default-off with no env and no option.
    let noEnv = [String: String]()
    #expect(!NativeW4A8Prefill.isOptedIn(environment: noEnv, optionFlag: false, explicitOverride: nil))
    #expect(!NativeW4A8Prefill.isEnabled)

    // Env opt-in works only with exact "1".
    #expect(NativeW4A8Prefill.isOptedIn(environment: ["ORVLET_ENGINE_W4A8_PREFILL": "1"], optionFlag: false, explicitOverride: nil))
    #expect(!NativeW4A8Prefill.isOptedIn(environment: ["ORVLET_ENGINE_W4A8_PREFILL": "0"], optionFlag: false, explicitOverride: nil))

    // M1-M4 and MacBook Neo (A18 Pro) must refuse even when opted in.
    for brand in ["Apple M1 Max", "Apple M2 Pro", "Apple M3 Ultra", "Apple M4 Max", "Apple A18 Pro", "Unknown CPU"] {
      let profile = ChipProfile.make(brand: brand, osMajor: 27, simulated: true)
      #expect(!NativeW4A8Prefill.isChipEligible(profile), "\(brand) must not be eligible for W4A8")
    }
    let m5 = ChipProfile.make(brand: "Apple M5 Max", osMajor: 27, simulated: true)
    let m6 = ChipProfile.make(brand: "Apple M6", osMajor: 27, simulated: true)
    #expect(NativeW4A8Prefill.isChipEligible(m5))
    #expect(NativeW4A8Prefill.isChipEligible(m6))
    #expect(!NativeW4A8Prefill.isChipEligible(ChipProfile.make(brand: "Apple M5 Max", osMajor: 25, simulated: true)))
  }

  @Test func engineOptionsAndRuntimeWiringDefaults() throws {
    let defaultOptions = try JSONDecoder().decode(EngineOptions.self, from: Data(#"{"idleUnloadSeconds":300,"promptReuse":true}"#.utf8))
    #expect(defaultOptions.w4a8Prefill == false)
    #expect(EngineOptions().w4a8Prefill == false)

    let optedInOptions = try JSONDecoder().decode(EngineOptions.self, from: Data(#"{"idleUnloadSeconds":300,"promptReuse":true,"w4a8Prefill":true}"#.utf8))
    #expect(optedInOptions.w4a8Prefill == true)

    #expect(EngineEffectiveFlags.known.contains("ORVLET_ENGINE_W4A8_PREFILL"))
    #expect(NativeFlintRuntimeOptions().w4a8Prefill == false)
  }

  private final class TinyTwoLayerModel: Module, LanguageModel {
    @ModuleInfo(key: "proj1") var proj1: Linear
    @ModuleInfo(key: "proj2") var proj2: Linear

    init(dim: Int, vocab: Int, groupSize: Int) {
      let fp1 = (MLXRandom.normal([dim, dim], key: MLXRandom.key(21521)) * 0.08).asType(.float16)
      let fp2 = (MLXRandom.normal([vocab, dim], key: MLXRandom.key(21522)) * 0.08).asType(.float16)
      let (w1, s1, b1) = MLX.quantized(fp1, groupSize: groupSize, bits: 4, mode: .affine)
      let (w2, s2, b2) = MLX.quantized(fp2, groupSize: groupSize, bits: 4, mode: .affine)
      eval(w1, s1, b1!, w2, s2, b2!)
      _proj1.wrappedValue = QuantizedLinear(weight: w1, bias: nil, scales: s1, biases: b1, groupSize: groupSize, bits: 4, mode: .affine)
      _proj2.wrappedValue = QuantizedLinear(weight: w2, bias: nil, scales: s2, biases: b2, groupSize: groupSize, bits: 4, mode: .affine)
      super.init()
    }

    func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult {
      .logits(LMOutput(logits: MLXArray.zeros([1, 1, 1])))
    }

    func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
      proj2(proj1(inputs))
    }

    func newCache(parameters: GenerateParameters?) throws -> [any KVCache] { [] }
  }

  @Test func loadTimeLogitDifferenceGatePassAndFailClosedFallback() throws {
    let modelOff = TinyTwoLayerModel(dim: 256, vocab: 512, groupSize: 64)
    let offStatus = NativeW4A8Prefill.installIfEnabled(on: modelOff, runtimeOptIn: false)
    #expect(!offStatus.optedIn && !offStatus.active && offStatus.wrappedLayers == 0)
    #expect(type(of: modelOff.proj1) == QuantizedLinear.self)

    // M4 profile refuses even with opt-in.
    let m4 = ChipProfile.make(brand: "Apple M4 Max", osMajor: 27, simulated: true)
    let m4Status = NativeW4A8Prefill.installIfEnabled(on: modelOff, runtimeOptIn: true, profile: m4)
    #expect(m4Status.optedIn && !m4Status.eligibleChip && !m4Status.active && m4Status.fallbackReason != nil)
    #expect(type(of: modelOff.proj1) == QuantizedLinear.self)

    guard NativeW4A8Prefill.isChipEligible() else { return }

    // Fault injection triggers fail-closed fallback and telemetry recording.
    let modelFail = TinyTwoLayerModel(dim: 256, vocab: 512, groupSize: 64)
    let failStatus = NativeW4A8Prefill.installIfEnabled(on: modelFail, runtimeOptIn: true, injectFault: true)
    #expect(failStatus.optedIn && failStatus.eligibleChip && !failStatus.gatePassed && !failStatus.active)
    #expect((failStatus.maxLogitDiff ?? 0) > NativeW4A8Prefill.defaultMaxLogitDifference)
    #expect(failStatus.fallbackReason != nil)
    #expect(type(of: modelFail.proj1) == QuantizedLinear.self)

    // Healthy opt-in on M5+ passes gate and wraps layers; decode M < 128 stays on FP16.
    let modelPass = TinyTwoLayerModel(dim: 256, vocab: 512, groupSize: 64)
    let passStatus = NativeW4A8Prefill.installIfEnabled(on: modelPass, runtimeOptIn: true)
    #expect(passStatus.optedIn && passStatus.eligibleChip && passStatus.gatePassed && passStatus.active)
    #expect(passStatus.wrappedLayers == 2)
    #expect(passStatus.top1Match == true)
    #expect(modelPass.proj1 is NativeW4A8QuantizedLinear)

    // Decode M = 1 stays untouched on FP16/BF16 reference.
    let decodeX = (MLXRandom.normal([1, 256], key: MLXRandom.key(7)) * 0.25).asType(.float16)
    let w4a8Decode = modelPass.proj1(decodeX)
    let refLayer = QuantizedLinear(
      weight: (modelPass.proj1 as! QuantizedLinear).weight,
      bias: nil,
      scales: (modelPass.proj1 as! QuantizedLinear).scales,
      biases: (modelPass.proj1 as! QuantizedLinear).biases,
      groupSize: 64, bits: 4, mode: .affine)
    let refDecode = refLayer(decodeX)
    eval(w4a8Decode, refDecode)
    #expect(arrayEqual(w4a8Decode, refDecode).item(Bool.self))
  }

  @Test func inlineUnpackDenseNAXMatchesReferenceAtSmallAndMediumM() throws {
    guard NativeW4A8Prefill.isChipEligible() else { return }
    #expect(NativeW4A8Prefill.prefillMinTokens == 64)
    for dtype: DType in [.float16, .bfloat16] {
      for gs in [32, 64] {
        checkAccuracy(m: 64, k: 2048, n: 2048, groupSize: gs, dtype: dtype, backend: .naxInlinePerGroup)
        checkAccuracy(m: 128, k: 2048, n: 1024, groupSize: gs, dtype: dtype, backend: .naxInlinePerGroup)
        checkAccuracy(m: 256, k: 1024, n: 2048, groupSize: gs, dtype: dtype)
      }
    }
  }

  @Test func exactMXFP4ToInt8ConversionHasZeroErrorAndMatmulClearsGate() throws {
    // 1. Exact conversion check (arXiv:2611.00486): maxDiff == 0.0 vs MLX.dequantized(.mxfp4).
    let n = 512, k = 1024
    let fpW = (MLXRandom.normal([n, k], key: MLXRandom.key(2611_00486)) * 0.35).asType(.bfloat16)
    let (w, s, b) = MLX.quantized(fpW, groupSize: 32, bits: 4, mode: .mxfp4)
    #expect(b == nil)
    #expect(s.dtype == .uint8)
    #expect(NativeW4A8Prefill.supports(inputWidth: k, outputWidth: n, groupSize: 32, bits: 4, mode: .mxfp4, hasBiases: false))
    #expect(!NativeW4A8Prefill.supports(inputWidth: k, outputWidth: n, groupSize: 64, bits: 4, mode: .mxfp4, hasBiases: false))

    let (qw, ws) = NativeW4A8Prefill.unpackMXFP4ToInt8(weight: w, scales: s)
    let recon = (qw.asType(.float32).reshaped(n, k / 32, 32) * ws.expandedDimensions(axis: -1)).reshaped(n, k)
    let refDequant = MLX.dequantized(w, scales: s, biases: nil, groupSize: 32, bits: 4, mode: .mxfp4).asType(.float32)
    eval(recon, refDequant)
    let maxConvDiff = MLX.max(MLX.abs(recon - refDequant)).item(Float.self)
    #expect(maxConvDiff == 0.0, "Exact MXFP4 -> INT8 conversion must have 0.0 error (got \(maxConvDiff))")

    // 2. MXFP4 W4A8 matmul accuracy across both backends and dtypes.
    let backends: [NativeW4A8Prefill.GemmBackend] = NativeW4A8Prefill.isChipEligible()
      ? [.naxInlinePerGroup, .simdgroup8x8]
      : [.simdgroup8x8]
    for dtype: DType in [.bfloat16, .float16] {
      for m in [64, 128] {
        let x = (MLXRandom.normal([m, k], key: MLXRandom.key(UInt64(2611 + m))) * 0.25).asType(dtype)
        let ref = quantizedMM(x, w, scales: s, biases: nil, transpose: true, groupSize: 32, bits: 4, mode: .mxfp4)
        for backend in backends {
          let out = NativeW4A8Prefill.mxfp4Matmul(x, weight: w, scales: s, backend: backend)
          eval(ref, out)
          #expect(out.shape == [m, n] && out.dtype == dtype)
          let gate = NativeW4A8Prefill.evaluateLogitDifferenceGate(
            w4a8: out, reference: ref,
            maxLogitDifference: dtype == .bfloat16 ? 0.30 : 0.20,
            meanLogitDifference: dtype == .bfloat16 ? 0.04 : 0.03,
            requireTop1Match: false)
          #expect(gate.passed, "MXFP4 \(backend) M=\(m) \(dtype): \(gate.reason ?? "") max=\(gate.maxDiff) mean=\(gate.meanDiff)")
        }
      }
    }

    // 3. NativeW4A8QuantizedLinear wraps MXFP4 QuantizedLinear cleanly and preserves exact M=1 decode.
    guard NativeW4A8Prefill.isChipEligible() else { return }
    let baseMX = QuantizedLinear(weight: w, bias: nil, scales: s, biases: nil, groupSize: 32, bits: 4, mode: .mxfp4)
    let probe = NativeW4A8Prefill.probeLayer(baseMX)
    #expect(probe.passed, "MXFP4 probeLayer failed: \(probe.reason ?? "")")
    let wrappedMX = NativeW4A8QuantizedLinear(baseMX)
    let xDecode = (MLXRandom.normal([1, k], key: MLXRandom.key(909)) * 0.25).asType(.bfloat16)
    let refDec = baseMX(xDecode)
    let wrapDec = wrappedMX(xDecode)
    eval(refDec, wrapDec)
    #expect(arrayEqual(refDec, wrapDec).item(Bool.self), "MXFP4 decode M=1 must remain bit-identical")
  }

  @Test(.enabled(if: W4A8PrefillRow2152Tests.benchEnabled))
  func microbenchmark4KPrefillW4A8VersusFP16() throws {
    guard NativeW4A8Prefill.isChipEligible() else { return }
    let shapes: [(m: Int, k: Int, n: Int, gs: Int)] = [
      (4096, 4096, 4096, 64),
      (4096, 4096, 4096, 32),
      (4096, 2048, 4096, 64),
      (4096, 4096, 2048, 64),
    ]
    func medianMs(_ runs: Int = 9, _ body: () -> MLXArray) -> Double {
      for _ in 0..<2 {
        let w = body(); eval(w); Stream.gpu.synchronize()
      }
      var times: [Double] = []
      for _ in 0..<runs {
        let t0 = DispatchTime.now().uptimeNanoseconds
        let out = body()
        eval(out)
        Stream.gpu.synchronize()
        times.append(Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6)
      }
      times.sort()
      return times[runs / 2]
    }
    for s in shapes {
      let (w, sc, bi) = makeQuantizedWeights(n: s.n, k: s.k, groupSize: s.gs, dtype: .float16)
      let x = (MLXRandom.normal([s.m, s.k], key: MLXRandom.key(42)) * 0.25).asType(.float16)
      let baseLayer = QuantizedLinear(weight: w, bias: nil, scales: sc, biases: bi, groupSize: s.gs, bits: 4, mode: .affine)
      let w4a8Layer = NativeW4A8QuantizedLinear(baseLayer)
      eval(x)

      let fp16Ms = medianMs {
        quantizedMM(x, w, scales: sc, biases: bi, transpose: true, groupSize: s.gs, bits: 4, mode: .affine)
      }
      let w4a8LayerMs = medianMs {
        w4a8Layer(x)
      }
      let w4a8MatmulMs = medianMs {
        NativeW4A8Prefill.matmul(x, weight: w, scales: sc, biases: bi, groupSize: s.gs)
      }
      let outLayer = w4a8Layer(x)
      let ref = quantizedMM(x, w, scales: sc, biases: bi, transpose: true, groupSize: s.gs, bits: 4, mode: .affine)
      eval(outLayer, ref)
      let gate = NativeW4A8Prefill.evaluateLogitDifferenceGate(
        w4a8: outLayer, reference: ref, maxLogitDifference: 0.25, meanLogitDifference: 0.05, requireTop1Match: false)
      #expect(gate.passed, "\(s): \(gate.reason ?? "")")
      let speedup = fp16Ms / w4a8LayerMs
      if s.k == 4096 && s.n == 4096 {
        #expect(speedup >= 1.30, "4096x4096x4096 gs=\(s.gs) speedup \(speedup) < 1.30x")
      }
      print(String(
        format: "[row2152-bench] %dx%dx%d gs=%d | FP16: %.3f ms | W4A8 Layer: %.3f ms (%.2fx) | W4A8 Matmul: %.3f ms (%.2fx) | max=%.4f mean=%.4f",
        s.m, s.k, s.n, s.gs, fp16Ms, w4a8LayerMs, speedup, w4a8MatmulMs, fp16Ms / w4a8MatmulMs, gate.maxDiff, gate.meanDiff))
    }
  }
}
