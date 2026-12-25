// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation
import Metal
import MLX
import Testing
@testable import OrvletEngine

/// Empirical verification and M5 Max silicon benchmark suite for the MLX v0.32.4 patches
/// and live hardware capability probes (specs/m5-neural-accelerators.md,
/// specs/orvlet-engine-chip-profile-row-2843.md).
@Suite(.serialized) struct M5MaxSiliconUnlocksTests {
  init() { MetalLibraryAnchor.register }

  private static func median(_ values: [Double]) -> Double {
    let sorted = values.sorted()
    return sorted[sorted.count / 2]
  }

  /// PR #3922 (sgp_sn int clamp): sorted gather_qmm_rhs_nax with unaligned N > 32,767.
  /// Unpatched MLX 0.32.4 narrows `N - (y_col + tn)` to signed 16-bit `short` before `min`,
  /// causing signed-16-bit UB on early column tiles when N > 32,767.
  @Test func sortedGatherQMMUnalignedNAbove32KMatchesFloat32() {
    let experts = 2, rows = 64, outputs = 32_800, reduction = 64, groupSize = 32
    let weight = (MLXRandom.normal([experts, outputs, reduction], key: MLXRandom.key(39221)) * 0.1).asType(.float16)
    let (packed, scales, biases) = quantized(weight, groupSize: groupSize, bits: 4)
    let dequantizedWeight = dequantized(packed, scales: scales, biases: biases, groupSize: groupSize, bits: 4)
    let x = (MLXRandom.normal([rows, 1, reduction], key: MLXRandom.key(39222)) * 0.1).asType(.float16)
    let indices = (MLXArray(0 ..< Int32(rows)) * Int32(experts) / Int32(rows)).asType(.uint32)
    let reference = gatherMM(
      x.asType(.float32),
      dequantizedWeight.swappedAxes(-1, -2).asType(.float32),
      rhsIndices: indices,
      sortedIndices: true)
    eval(reference)
    Stream.gpu.synchronize()
    var worst: Float = 0
    for poison in [Float(-31), 47] {
      do {
        let fill = full(reference.shape, values: poison, type: Float16.self)
        eval(fill)
        Stream.gpu.synchronize()
      }
      let y = gatherQuantizedMM(
        x, packed, scales: scales, biases: biases,
        rhsIndices: indices, transpose: true,
        groupSize: groupSize, bits: 4, sortedIndices: true)
      let err = abs(y.asType(.float32) - reference).max().item(Float.self)
      worst = max(worst, err.isFinite ? err : .infinity)
    }
    print("[M5 PR3922 sgp_sn] N=\(outputs) max|err|=\(worst) arch=\(GPU.deviceInfo().architecture)")
    #expect(worst < 0.05, "sorted gather_qmm at unaligned N=\(outputs) max error \(worst)")
  }

  /// PR #3922 (load_safe column guard + FP group-32 tail fallback):
  /// unaligned K tails (32, 96, 160) and unaligned N tails (96) with group_size = 32 for affine, mxfp4, and mxfp8.
  @Test func sortedGatherQMMUnalignedKAndFPTailsMatchFloat32() {
    let experts = 4, rows = 64, outputs = 96, groupSize = 32
    let indices = (MLXArray(0 ..< Int32(rows)) * Int32(experts) / Int32(rows)).asType(.uint32)
    for reduction in [32, 96, 160] {
      let weight = (MLXRandom.normal([experts, outputs, reduction], key: MLXRandom.key(UInt64(39223 + reduction))) * 0.1).asType(.bfloat16)
      let x = (MLXRandom.normal([rows, 1, reduction], key: MLXRandom.key(UInt64(39224 + reduction))) * 0.1).asType(.bfloat16)

      // Affine 4-bit group 32
      let (ap, asc, ab) = quantized(weight, groupSize: groupSize, bits: 4, mode: .affine)
      let adq = dequantized(ap, scales: asc, biases: ab, groupSize: groupSize, bits: 4, mode: .affine)
      let aref = gatherMM(x.asType(.float32), adq.swappedAxes(-1, -2).asType(.float32), rhsIndices: indices, sortedIndices: true)
      let ay = gatherQuantizedMM(x, ap, scales: asc, biases: ab, rhsIndices: indices, transpose: true, groupSize: groupSize, bits: 4, mode: .affine, sortedIndices: true)
      let aerr = abs(ay.asType(.float32) - aref).max().item(Float.self)

      // MXFP4 group 32 unaligned N/K
      let (fp4, f4sc, _) = quantized(weight, groupSize: groupSize, bits: 4, mode: .mxfp4)
      let f4dq = dequantized(fp4, scales: f4sc, biases: nil, groupSize: groupSize, bits: 4, mode: .mxfp4)
      let f4ref = gatherMM(x.asType(.float32), f4dq.swappedAxes(-1, -2).asType(.float32), rhsIndices: indices, sortedIndices: true)
      let f4y = gatherQuantizedMM(x, fp4, scales: f4sc, biases: nil, rhsIndices: indices, transpose: true, groupSize: groupSize, bits: 4, mode: .mxfp4, sortedIndices: true)
      let f4err = abs(f4y.asType(.float32) - f4ref).max().item(Float.self)

      // MXFP8 group 32 unaligned N/K
      let (fp8, f8sc, _) = quantized(weight, groupSize: groupSize, bits: 8, mode: .mxfp8)
      let f8dq = dequantized(fp8, scales: f8sc, biases: nil, groupSize: groupSize, bits: 8, mode: .mxfp8)
      let f8ref = gatherMM(x.asType(.float32), f8dq.swappedAxes(-1, -2).asType(.float32), rhsIndices: indices, sortedIndices: true)
      let f8y = gatherQuantizedMM(x, fp8, scales: f8sc, biases: nil, rhsIndices: indices, transpose: true, groupSize: groupSize, bits: 8, mode: .mxfp8, sortedIndices: true)
      let f8err = abs(f8y.asType(.float32) - f8ref).max().item(Float.self)

      print("[M5 PR3922 unaligned K=\(reduction) N=\(outputs)] affine=\(aerr) mxfp4=\(f4err) mxfp8=\(f8err)")
      #expect(aerr.isFinite && aerr < 0.05, "affine unaligned K=\(reduction) err \(aerr)")
      #expect(f4err.isFinite && f4err < 0.05, "mxfp4 unaligned K=\(reduction) err \(f4err)")
      #expect(f8err.isFinite && f8err < 0.05, "mxfp8 unaligned K=\(reduction) err \(f8err)")
    }
  }

  /// PR #3932: compiled function containing a fused producer feeding a multi-output primitive (`split`)
  /// with an unused sibling and a large captured constant. Re-tracing across fresh shapes must detach
  /// replaced orphan sibling nodes and release the captured constant buffer.
  @Test func compiledMultiOutputRetraceReleasesCapturedConstants() {
    Memory.clearCache()
    let baseline = Memory.activeMemory
    let chunkBytes = 16 << 20 // 16 MiB per round -> 128 MiB across 8 rounds if leaked
    let cols = chunkBytes / 8 // [2, cols] float32 = 16 MiB
    for round in 0 ..< 8 {
      do {
        nonisolated(unsafe) let w = MLXRandom.normal([2, cols], key: MLXRandom.key(UInt64(39320 + round)))
        eval(w)
        let fn = compile { (x: MLXArray) -> MLXArray in
          // Combine x with w so split stays inside the traced graph (never constant-folded),
          // and drop parts[1] so compile_dfs replaces/prunes the multi-output sibling node.
          let h = (w * x) + Float(1.0)
          let parts = split(h, parts: 2, axis: 0)
          return parts[0].sum()
        }
        let inp = MLXArray.ones([1, 1], dtype: .float32)
        let out = fn(inp)
        eval(out)
        #expect(out.item(Float.self).isFinite)
      }
      Memory.clearCache()
    }
    Stream.gpu.synchronize()
    Memory.clearCache()
    let after = Memory.activeMemory
    let leaked = after - baseline
    print("[M5 PR3932 compile orphan] before=\(baseline) after=\(after) delta=\(leaked) bytes")
    #expect(leaked < chunkBytes, "compiled multi-output re-trace leaked \(leaked) bytes")
  }

  /// PR #3955: randint must sample directly in 64-bit integer space without float32 rounding.
  @Test func randintExactIntegerDomainAbove2Pow24AndSignedRanges() {
    // 1) Above float32 exact integer range (2^24): ULP at 2^25 is 4.0, so float32 skips 5/8 values.
    let base: Int32 = 1 << 25
    let width: Int32 = 8
    let samples = MLXRandom.randInt(low: base, high: base + width, [4096], key: MLXRandom.key(3955))
    eval(samples)
    let values = samples.asArray(Int32.self)
    let unique = Set(values)
    let expected = Set(base ..< (base + width))
    let outOfRange = values.filter { $0 < base || $0 >= base + width }.count
    print("[M5 PR3955 randint] base=\(base) unique=\(unique.count)/\(width) outOfRange=\(outOfRange)")
    #expect(outOfRange == 0)
    #expect(unique == expected, "randint above 2^24 missed values: got \(unique.sorted())")

    // 2) Signed cross-zero interval [-4, 4).
    let signedSamples = MLXRandom.randInt(low: Int32(-4), high: Int32(4), [4096], key: MLXRandom.key(3956))
    eval(signedSamples)
    let signedUnique = Set(signedSamples.asArray(Int32.self))
    #expect(signedUnique == Set(Int32(-4) ..< Int32(4)))

    // 3) Wide 64-bit interval [0, 1<<40).
    let hi64: Int64 = 1 << 40
    let wide = MLXRandom.randInt(low: Int64(0), high: hi64, [2048], key: MLXRandom.key(3957))
    eval(wide)
    let wideVals = wide.asArray(Int64.self)
    #expect(wideVals.allSatisfy { $0 >= 0 && $0 < hi64 })
    #expect(wideVals.contains { $0 > Int64(UInt32.max) }, "64-bit randint must span beyond 32-bit range")
  }

  /// D=512 causal NAX head-dim-split attention threshold unlock (`MLX_SDPA_D512_MIN_QBLOCKS=256`):
  /// verifies exactness against float32 reference (including unequal `qL < kL` causal diagonal and
  /// ragged tails) across shapes that now enter `attention_nax_dsplit` (`qBlocks = 256..1040`), and
  /// verifies `H=16, qL=2000` (`qBlocks=1008`) eliminates stock MLX 0.32.4's ~2x fallback cliff.
  @Test func d512CausalNAXAttentionThresholdUnlockMatchesFloat32AndEliminatesFallbackCliff() {
    // 1) Exactness on D=512 shapes entering `attention_nax_dsplit` (qBlocks = 256, 528, 1056; ragged % 32 != 0).
    for (heads, kvHeads, qL, kL) in [(8, 2, 1024, 1024), (16, 2, 1040, 1040), (16, 2, 1040, 1070)] {
      let headDim = 512
      let scale = Float(1.0 / sqrt(Double(headDim)))
      let q = (MLXRandom.normal([1, heads, qL, headDim], key: MLXRandom.key(UInt64(38450 + heads + kL))) * 0.1).asType(.bfloat16)
      let k = (MLXRandom.normal([1, kvHeads, kL, headDim], key: MLXRandom.key(UInt64(38451 + heads + kL))) * 0.1).asType(.bfloat16)
      let v = (MLXRandom.normal([1, kvHeads, kL, headDim], key: MLXRandom.key(UInt64(38452 + heads + kL))) * 0.1).asType(.bfloat16)
      eval(q, k, v)
      let out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .causal)
      eval(out)
      let gqa = heads / kvHeads
      for headIdx in [0, heads - 1] {
        let kvHead = headIdx / gqa
        let qf = q[0, headIdx, 0..., 0...].asType(.float32)
        let kf = k[0, kvHead, 0..., 0...].asType(.float32)
        let vf = v[0, kvHead, 0..., 0...].asType(.float32)
        let scores = matmul(qf, kf.swappedAxes(-1, -2)) * scale
        let rowsIdx = MLXArray(0 ..< Int32(qL)).expandedDimensions(axis: 1)
        let colsIdx = MLXArray(0 ..< Int32(kL)).expandedDimensions(axis: 0)
        let allowed = colsIdx .<= (rowsIdx + Int32(kL - qL))
        let masked = which(allowed, scores, MLXArray(-Float.infinity))
        let ref = matmul(softmax(masked, axis: -1), vf)
        let diff = abs(out[0, headIdx, 0..., 0...].asType(.float32) - ref).max().item(Float.self)
        let nonFinite = out[0, headIdx, 0..., 0...].asType(.float32).asArray(Float.self).filter { !$0.isFinite }.count
        print("[M5 D512 NAX exact] H=\(heads) qL=\(qL) kL=\(kL) head=\(headIdx) max|err|=\(diff) nonFinite=\(nonFinite)")
        #expect(nonFinite == 0)
        #expect(diff < 0.02, "D=512 H=\(heads) qL=\(qL) kL=\(kL) head=\(headIdx) max|err|=\(diff)")
      }
    }

    // 2) Throughput sweep across D=512 H=8/H=16 (qL=1024..2060) + D=256 ragged parity check:
    let qblocksEnv = ProcessInfo.processInfo.environment["MLX_SDPA_D512_MIN_QBLOCKS"] ?? "256"
    var q2000Ms = 0.0
    var q2048Ms = 0.0
    for (heads, kvHeads, qL) in [(8, 2, 1024), (16, 2, 1024), (16, 2, 1500), (16, 2, 2000), (16, 2, 2048), (16, 2, 2060)] {
      let headDim = 512
      let scale = Float(1.0 / sqrt(Double(headDim)))
      let q = (MLXRandom.normal([1, heads, qL, headDim], key: MLXRandom.key(UInt64(38470 + heads * 100 + qL))) * 0.1).asType(.bfloat16)
      let k = (MLXRandom.normal([1, kvHeads, qL, headDim], key: MLXRandom.key(UInt64(38471 + heads * 100 + qL))) * 0.1).asType(.bfloat16)
      let v = (MLXRandom.normal([1, kvHeads, qL, headDim], key: MLXRandom.key(UInt64(38472 + heads * 100 + qL))) * 0.1).asType(.bfloat16)
      eval(q, k, v)
      let w = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .causal)
      eval(w)
      Stream.gpu.synchronize()
      var ms: [Double] = []
      for _ in 0 ..< 7 {
        let t0 = DispatchTime.now().uptimeNanoseconds
        let r = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .causal)
        eval(r)
        Stream.gpu.synchronize()
        ms.append(Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6)
      }
      let med = Self.median(ms)
      let qBlocks = heads * ((qL + 31) / 32)
      print(String(format: "[M5 D512 sweep min_qb=%@] H=%d qL=%d qBlocks=%d med=%.3f ms", qblocksEnv, heads, qL, qBlocks, med))
      if heads == 16 && qL == 2000 { q2000Ms = med }
      if heads == 16 && qL == 2048 { q2048Ms = med }
    }
    if ChipProfile.current.hasGPUTensorOps && !ChipProfile.current.simulated && qblocksEnv != "1024" {
      let ratio = q2000Ms / max(0.001, q2048Ms)
      print(String(format: "[M5 D512 cliff check] qL=2000(%.3f ms)/qL=2048(%.3f ms)=%.2fx", q2000Ms, q2048Ms, ratio))
      // Stock MLX 0.32.4 hit ~1.93x-2.05x here because qBlocks=1008 < 1024 forced unfused fallback.
      #expect(ratio < 1.5, "D=512 qL=2000/qL=2048 ratio \(ratio)x regressed toward the unfused fallback cliff")
    }
  }

  /// PR #4048: measure host Metal dispatch overhead on 400-op and 2000-op chains + verify numerical identity.
  @Test func metalPerOpCompletionHandlerDispatchBenchmarkAndCorrectness() {
    let x0 = MLXArray.ones([64, 64], dtype: .float32)
    let step = MLXArray(Float(0.01))
    eval(x0, step)
    func runChain(_ pairs: Int) -> MLXArray {
      var acc = x0
      for _ in 0 ..< pairs {
        acc = (acc + step) * Float(0.999)
      }
      return acc
    }
    let warm = runChain(120)
    eval(warm)
    Stream.gpu.synchronize()
    for pairs in [200, 1000] {
      var times: [Double] = []
      var lastVal: Float = 0
      for _ in 0 ..< 11 {
        let t0 = DispatchTime.now().uptimeNanoseconds
        let y = runChain(pairs)
        eval(y)
        Stream.gpu.synchronize()
        times.append(Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6)
        lastVal = y[0, 0].item(Float.self)
      }
      var expected: Float = 1.0
      for _ in 0 ..< pairs { expected = (expected + 0.01) * 0.999 }
      let med = Self.median(times)
      print(String(format: "[M5 PR4048 bench] %d-op chain med=%.3f ms val=%.6f ref=%.6f",
        pairs * 2, med, lastVal, expected))
      #expect(abs(lastVal - expected) < 1e-4)
    }
  }

  /// Live hardware capability probe verification: CPU topology (Super / Performance on M5 Max),
  /// CPU ISA flags, Metal 4 / 4.1 GPU capabilities, MLX NAX, llama.cpp Metal 4 tensor ops,
  /// and `orvlet-engine chip-profile` consistency.
  @Test func liveHardwareCapabilitiesAndChipProfileConsistency() throws {
    let current = ChipProfile.current
    #expect(!current.simulated)
    let caps = try #require(current.hardwareCapabilities)
    print("[M5 Caps] chip=\(current.name) perf0=\(caps.perfLevel0Name ?? "nil")(\(caps.superCores)/\(caps.performanceClusterCores)) perf1=\(caps.perfLevel1Name ?? "nil")(\(caps.efficiencyClusterCores)) arch=\(caps.gpuArchitecture) sme2=\(caps.sme2) svl=\(caps.smeMaxSVLBytes) metal4=\(caps.supportsMetal4) nax=\(caps.mlxNAXActive) llamaTensor=\(caps.llamaMetalTensorOps) formats=\(caps.metal41TensorFormats)")

    // On this Apple M5 Max reference host, verify every active vs absent silicon capability.
    if current.family == .m5 && current.tier == .max {
      #expect(current.perfLevel0Name == "Super")
      #expect(current.perfLevel1Name == "Performance")
      #expect(caps.superCores == 6)
      #expect(caps.performanceClusterCores == 12)
      #expect(caps.efficiencyClusterCores == 0)
      #expect(caps.sme && caps.sme2 && caps.sme2p1)
      #expect(caps.smeB16B16 && caps.smeF16F16 && caps.smeF64F64 && caps.smeI16I64)
      #expect(caps.smeMaxSVLBytes == 64)
      #expect(caps.bf16 && caps.fp16 && caps.i8mm && caps.dotProd && caps.fhm && caps.lse2 && caps.wfxt && caps.mte4)
      // Hardware-absent CPU FP8 extensions on M5 Max must be reported truthfully as false.
      #expect(!caps.cpuFP8 && !caps.smeF8F16 && !caps.smeF8F32 && !caps.smeLUTv2)
      #expect(!current.hasNativeFP8TensorOps)
      // GPU / Metal 4 / 4.1 / MLX NAX / llama.cpp Metal 4 tensor ops
      #expect(caps.supportsApple10 && caps.supportsMetal4 && caps.mlxNAXActive)
      #expect(caps.llamaMetalAvailable && caps.llamaMetalTensorOps)
      #expect(caps.metal41TensorFormats.contains("fp8_e4m3"))
      #expect(caps.metal41TensorFormats.contains("fp4_e2m1"))
      #expect(caps.metal41TensorFormats.contains("int4"))
      #expect(caps.metal41TensorFormats.contains("int2"))

      // Verify `orvlet-engine chip-profile` (EngineChipProfileCommand) reports densePrefill == "tensorOps"
      // consistently with ChipTuning.report() and includes hardwareCapabilities.
      var cliOutput = ""
      let exitCode = EngineChipProfileCommand.run([]) { cliOutput = $0 }
      #expect(exitCode == 0)
      let parsed = try #require(try JSONSerialization.jsonObject(with: Data(cliOutput.utf8)) as? [String: Any])
      let policy = try #require(parsed["policy"] as? [String: Any])
      #expect(policy["densePrefill"] as? String == "tensorOps")
      let profileObj = try #require(parsed["profile"] as? [String: Any])
      #expect(profileObj["perfLevel0Name"] as? String == "Super")
      #expect(profileObj["hardwareCapabilities"] != nil)

      // Verify ChipTuning.report() matches.
      let report = ChipTuning.report(current)
      #expect(report["densePrefill"] as? String == "tensorOps")
      #expect(report["hardwareCapabilities"] != nil)
    }

    // Simulated profiles must never leak host hardwareCapabilities.
    var simOutput = ""
    #expect(EngineChipProfileCommand.run(["--brand", "Apple A18 Pro"]) { simOutput = $0 } == 0)
    let simParsed = try #require(try JSONSerialization.jsonObject(with: Data(simOutput.utf8)) as? [String: Any])
    let simProfile = try #require(simParsed["profile"] as? [String: Any])
    #expect(simProfile["hardwareCapabilities"] == nil)
  }

  /// Metal 4.1 live feature-macro probe on Apple10 GPU (`MTLLanguageVersion 4.1`):
  /// compiles and executes a tiny `mpp::tensor_ops::matmul2d` shader reporting every
  /// Metal 4.1 tensor-format compiler feature macro on the live GPU.
  @Test func metal41TensorFormatMacrosCompileAndRunOnApple10() throws {
    guard let caps = ChipProfile.current.hardwareCapabilities,
      caps.supportsApple10, caps.supportsMetal4, ChipProfile.current.osMajor >= 27,
      let device = MTLCopyAllDevices().first ?? MTLCreateSystemDefaultDevice(),
      let queue = device.makeCommandQueue()
    else { return }

    let source = """
    #include <metal_stdlib>
    #include <metal_tensor>
    #include <MetalPerformancePrimitives/MetalPerformancePrimitives.h>
    using namespace metal;
    kernel void probe_metal41_formats(device uint *out [[buffer(0)]], uint gid [[thread_position_in_grid]]) {
      if (gid != 0) return;
      uint mask = 0;
    #ifdef __HAVE_TENSOR__
      mask |= 1u << 0;
    #endif
    #ifdef __HAVE_BFLOAT__
      mask |= 1u << 1;
    #endif
    #ifdef __HAVE_INT4B_FORMAT_TYPE__
      mask |= 1u << 2;
    #endif
    #ifdef __HAVE_INT2B_FORMAT_TYPE__
      mask |= 1u << 3;
    #endif
    #ifdef __HAVE_METAL_FP4_E2M1_FORMAT_TYPE__
      mask |= 1u << 4;
    #endif
    #ifdef __HAVE_METAL_FP8_E4M3_FORMAT_TYPE__
      mask |= 1u << 5;
    #endif
    #ifdef __HAVE_METAL_FP8_E5M2_FORMAT_TYPE__
      mask |= 1u << 6;
    #endif
    #ifdef __HAVE_METAL_FP8_UE8M0_FORMAT_TYPE__
      mask |= 1u << 7;
    #endif
      out[0] = mask;
    }
    """
    let options = MTLCompileOptions()
    options.languageVersion = try #require(MTLLanguageVersion(rawValue: (4 << 16) | 1))
    let library = try device.makeLibrary(source: source, options: options)
    let fn = try #require(library.makeFunction(name: "probe_metal41_formats"))
    let pipeline = try device.makeComputePipelineState(function: fn)
    let buf = try #require(device.makeBuffer(length: 4, options: .storageModeShared))
    let cmd = try #require(queue.makeCommandBuffer())
    let enc = try #require(cmd.makeComputeCommandEncoder())
    enc.setComputePipelineState(pipeline)
    enc.setBuffer(buf, offset: 0, index: 0)
    enc.dispatchThreads(MTLSize(width: 1, height: 1, depth: 1), threadsPerThreadgroup: MTLSize(width: 1, height: 1, depth: 1))
    enc.endEncoding()
    cmd.commit()
    cmd.waitUntilCompleted()
    let mask = buf.contents().assumingMemoryBound(to: UInt32.self).pointee
    print(String(format: "[M5 Metal 4.1 macros] mask=0x%02x", mask))
    #expect(mask == 0xff, "Expected all 8 Metal 4.1 tensor format macros on M5 Max, got 0x\(String(mask, radix: 16))")
  }
}
