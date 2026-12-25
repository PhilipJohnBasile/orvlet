// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Verification suite for all 6 OrvletEngine items adopted from an earlier project by the same author:
// - Item #1: Sub-1B hybrid FP32 quantization scales + FP32 linear-recurrence decay + dispatch-bound guard
// - Item #5: Atomic RENAME_EXCL directory publication, __metadata__ validation, sidecar config stripping,
//            hardlink/symlink metadata mutation guards
// - Item #6: Teacher-forced continuation scoring, frozen Gold∩Slim reference panel & non-monotonic
//            identity diffing, no-repeat termination microgate, disjoint-row batched top-k axis guard
// - Item #7: Precedence-constrained (projection x bit x groupSize) physical-byte knapsack, target-shrink
//            stop rule, separate zero-swap/pageout appliance gate
// - Item #8: Pre-offload routing-trace simulator, 4096-byte page-aligned contiguous cold-expert triplet
//            store with buffer reuse, burst admission-controlled hybrid cache, bit-identical MLX
//            NativePagedMoEForward + corrupted-byte negative control
// - Item #12: Context-depth & MoE u(M) speculative break-even policy curve wired into DSpark/Inkling
//             adaptive controllers, degenerate-lane semantic witness (KV + conv tensor contents),
//             target-drafter revision/tokenizer co-calibration gate

import CryptoKit
import Darwin
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite("Blueprint Learnings — Engine Precision, Hygiene, Gates, Paging & Speculation", .serialized)
struct BlueprintTwelveLearningsSwiftTests {
  init() { MetalLibraryAnchor.register }

  private static func tempDir(_ prefix: String) throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  // MARK: - Item #1: Sub-1B Hybrid FP32 Scales & Linear-Recurrence Precision

  private final class SyntheticSub1BHybridModule: Module {
    @ModuleInfo(key: "proj") var proj: QuantizedLinear
    @ModuleInfo(key: "A_log") var aLog: MLXArray
    @ModuleInfo(key: "dt_bias") var dtBias: MLXArray

    init(inDim: Int, outDim: Int) {
      let baseW = MLXArray((0 ..< (outDim * inDim)).map { Float(sin(Double($0) * 0.17)) * 0.25 }, [outDim, inDim])
        .asType(.float16)
      let (wq, scales, biases) = MLX.quantized(baseW, groupSize: 64, bits: 8, mode: .affine)
      self._proj.wrappedValue = QuantizedLinear(
        weight: wq, bias: nil, scales: scales.asType(.float16), biases: biases?.asType(.float16),
        groupSize: 64, bits: 8, mode: .affine)
      self._aLog.wrappedValue = MLXArray([Float(-1.2), -0.8, -0.5, -0.3]).asType(.bfloat16)
      self._dtBias.wrappedValue = MLXArray([Float(0.1), 0.2, 0.3, 0.4]).asType(.float16)
      super.init()
    }
  }

  @Test func item1Sub1BHybridPolicyFP32ScalesEliminateFP16TieFlipsAndGuard4Bit() throws {
    // Dispatch-bound guard below 1.2B rejects 4-bit recommendation and recommends 8-bit + FP32 scales.
    let sub1B4Bit = NativeHybridPrecisionPolicy.evaluateQuantizationRecommendation(
      parameterCount: 800_000_000, proposedBits: 4, isHybrid: true)
    #expect(sub1B4Bit.verdict == .recommendUniform8BitFP32Scales)
    #expect(sub1B4Bit.recommendedBits == 8)
    #expect(sub1B4Bit.recommendFP32Scales)

    let sub1B8Bit = NativeHybridPrecisionPolicy.evaluateQuantizationRecommendation(
      parameterCount: 800_000_000, proposedBits: 8, isHybrid: true)
    #expect(sub1B8Bit.verdict == .accepted)
    #expect(sub1B8Bit.recommendFP32Scales)

    let large4Bit = NativeHybridPrecisionPolicy.evaluateQuantizationRecommendation(
      parameterCount: 7_000_000_000, proposedBits: 4, isHybrid: true)
    #expect(large4Bit.verdict == .accepted)
    #expect(!large4Bit.recommendFP32Scales)

    // Promote affine 8-bit scales/biases and GDN A_log/dt_bias to FP32 in-place.
    let module = SyntheticSub1BHybridModule(inDim: 128, outDim: 64)
    #expect(module.proj.scales.dtype == .float16)
    #expect(module.aLog.dtype == .bfloat16)
    #expect(module.dtBias.dtype == .float16)

    let summary = try NativeHybridPrecisionPolicy.promoteQuantizedScalesAndRecurrenceToFP32(in: module)
    #expect(summary.promotedScaleModules == 1)
    #expect(summary.promotedRecurrenceParams == 2)
    #expect(module.proj.scales.dtype == .float32)
    #expect(module.proj.biases?.dtype == .float32)
    #expect(module.aLog.dtype == .float32)
    #expect(module.dtBias.dtype == .float32)

    // Verify affine quantized matmul promotes output to FP32, eliminating 0.015625 FP16 grid ties.
    let x = MLXArray((0 ..< 128).map { Float($0 % 7) * 0.1 }, [1, 128]).asType(.float16)
    let out = module.proj(x)
    eval(out)
    #expect(out.dtype == .float32)

    // Recipe scales_dtype="float32" parses and doubles scale+bias byte accounting relative to FP16.
    let f16Recipe = try EngineQuantizationRecipe.parse(
      Data(#"{"default":{"bits":8,"group_size":64},"scales_dtype":"float16","rules":[]}"#.utf8))
    let f32Recipe = try EngineQuantizationRecipe.parse(
      Data(#"{"default":{"bits":8,"group_size":64},"scales_dtype":"float32","rules":[]}"#.utf8))
    let header = SafetensorsHeaderInfo(
      tensors: ["layers.0.mlp.w.weight": .init(dtype: "F16", shape: [64, 128])],
      metadata: ["format": "mlx"],
      hasMetadataSection: true,
      metadataMalformed: false)
    let f16Bytes = try f16Recipe.outputTensorBytes(header)
    let f32Bytes = try f32Recipe.outputTensorBytes(header)
    // 64*128 / 64 = 128 groups * 2 (scales+biases) * (4 - 2) extra bytes = +512 bytes.
    #expect(f32Bytes - f16Bytes == 512)
  }

  // MARK: - Item #5: Atomic RENAME_EXCL, __metadata__ Validation, Sidecar Stripping & Hardlink Guards

  @Test func item5AtomicPublishHardlinkSymlinkGuardsMetadataAndSidecarStripping() async throws {
    let root = try Self.tempDir("item5-atomic")
    defer { try? FileManager.default.removeItem(at: root) }

    // 1. Atomic RENAME_EXCL publishes to fresh path and refuses existing destination without overwrite.
    let staging = root.appendingPathComponent("stage", isDirectory: true)
    let dest = root.appendingPathComponent("final", isDirectory: true)
    try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
    try Data("v1".utf8).write(to: staging.appendingPathComponent("marker.txt"))
    try EngineAtomicCheckpointPublisher.publishDirectoryExclusively(from: staging, to: dest)
    #expect(try String(contentsOf: dest.appendingPathComponent("marker.txt"), encoding: .utf8) == "v1")

    let staging2 = root.appendingPathComponent("stage2", isDirectory: true)
    try FileManager.default.createDirectory(at: staging2, withIntermediateDirectories: true)
    try Data("v2".utf8).write(to: staging2.appendingPathComponent("marker.txt"))
    #expect(throws: CoreFailure.self) {
      try EngineAtomicCheckpointPublisher.publishDirectoryExclusively(from: staging2, to: dest)
    }
    #expect(try String(contentsOf: dest.appendingPathComponent("marker.txt"), encoding: .utf8) == "v1")

    // 2. Hardlink and symlink mutation guards protect parent checkpoint metadata from silent writes.
    let parentMeta = root.appendingPathComponent("parent-config.json")
    let originalData = Data(#"{"model_type":"qwen3"}"#.utf8)
    try originalData.write(to: parentMeta)
    let parentHashBefore = try EngineMLXRecipeQuantizer.sha256(parentMeta)

    let hardlinkMeta = root.appendingPathComponent("hardlink-config.json")
    try FileManager.default.linkItem(at: parentMeta, to: hardlinkMeta)
    #expect(throws: CoreFailure.self) {
      try EngineAtomicCheckpointPublisher.writeSafeMetadata(Data(#"{"mutated":true}"#.utf8), to: hardlinkMeta)
    }

    let symlinkMeta = root.appendingPathComponent("symlink-config.json")
    try FileManager.default.createSymbolicLink(at: symlinkMeta, withDestinationURL: parentMeta)
    #expect(throws: CoreFailure.self) {
      try EngineAtomicCheckpointPublisher.writeSafeMetadata(Data(#"{"mutated":true}"#.utf8), to: symlinkMeta)
    }
    #expect(try EngineMLXRecipeQuantizer.sha256(parentMeta) == parentHashBefore)

    // 3. Recipe strip_prefixes strips sidecar weights AND contradictory config fields; verifier enforces both.
    let src = root.appendingPathComponent("src", isDirectory: true)
    try FileManager.default.createDirectory(at: src, withIntermediateDirectories: true)
    let srcConfig: [String: Any] = [
      "model_type": "qwen3",
      "num_nextn_predict_layers": 2,
      "dspark_block_size": 8,
      "text_config": [
        "hidden_size": 64,
        "num_nextn_predict_layers": 2,
        "dspark_block_size": 8,
      ],
    ]
    try JSONSerialization.data(withJSONObject: srcConfig).write(to: src.appendingPathComponent("config.json"))
    let tensors: [String: MLXArray] = [
      "model.layers.0.mlp.down_proj.weight": MLXArray.ones([64, 64], dtype: .float16),
      "mtp.fc.weight": MLXArray.ones([64, 64], dtype: .float16),
      "dspark.markov.weight": MLXArray.ones([64, 64], dtype: .float16),
    ]
    try MLX.save(arrays: tensors, metadata: ["format": "mlx"], url: src.appendingPathComponent("model.safetensors"))

    let recipeURL = root.appendingPathComponent("recipe.json")
    try Data(#"{"default":{"bits":8,"group_size":64},"scales_dtype":"float32","strip_prefixes":["mtp.","dspark."],"rules":[]}"#.utf8)
      .write(to: recipeURL)
    let outDir = root.appendingPathComponent("quant-out", isDirectory: true)
    let opts = EngineMLXRecipeQuantizer.Options(recipe: recipeURL, output: outDir, input: src, floorBytes: 0)
    let receipt = try await EngineMLXRecipeQuantizer.convert(
      opts, source: LocalRecipeShardSource(folder: src), freeBytes: { _ in 1_000_000_000 })
    #expect(receipt.verifier.passed)

    let outConfigData = try Data(contentsOf: outDir.appendingPathComponent("config.json"))
    let outConfig = try #require(JSONSerialization.jsonObject(with: outConfigData) as? [String: Any])
    #expect(outConfig["num_nextn_predict_layers"] == nil)
    #expect(outConfig["dspark_block_size"] == nil)
    let outText = try #require(outConfig["text_config"] as? [String: Any])
    #expect(outText["num_nextn_predict_layers"] == nil)
    #expect(outText["dspark_block_size"] == nil)

    // Verify F32 scales were written on disk.
    let outHeader = try SafetensorsHeaderInfo.read(outDir.appendingPathComponent("model.safetensors"))
    #expect(outHeader.tensors["model.layers.0.mlp.down_proj.scales"]?.dtype == "F32")
    #expect(outHeader.tensors["mtp.fc.weight"] == nil)

    // Negative control A: re-injecting num_nextn_predict_layers without sidecar weights fails verifier.
    var brokenConfig = outConfig
    brokenConfig["num_nextn_predict_layers"] = 1
    try JSONSerialization.data(withJSONObject: brokenConfig).write(to: outDir.appendingPathComponent("config.json"))
    let brokenReport = try EngineQuantizationVerifier.verify(folder: outDir)
    #expect(!brokenReport.passed)
    #expect(brokenReport.mismatches.contains { $0.contains("MTP/DSpark") })

    // Negative control B: malformed __metadata__ in safetensors header fails verifier.
    let badMetaDir = root.appendingPathComponent("bad-meta", isDirectory: true)
    try FileManager.default.createDirectory(at: badMetaDir, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: ["model_type": "qwen3"]).write(to: badMetaDir.appendingPathComponent("config.json"))
    let badHeaderJSON = Data(#"{"__metadata__":{"format":123},"w":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}"#.utf8)
    var badBlob = Data()
    var hdrLen = UInt64(badHeaderJSON.count).littleEndian
    badBlob.append(Data(bytes: &hdrLen, count: 8))
    badBlob.append(badHeaderJSON)
    badBlob.append(Data(repeating: 0, count: 4))
    try badBlob.write(to: badMetaDir.appendingPathComponent("model.safetensors"))
    let badMetaReport = try EngineQuantizationVerifier.verify(folder: badMetaDir)
    #expect(!badMetaReport.passed)
    #expect(badMetaReport.mismatches.contains { $0.contains("__metadata__") })
  }

  // MARK: - Item #6: Teacher-Forced Continuation, Frozen Reference Panel, No-Repeat Microgate & Batched Top-K Axis Guard

  @Test func item6TeacherForcedFrozenIntersectionChurnMicrogateAndTopKAxisGuard() throws {
    // 1. Teacher-forced continuation scoring preserves referenceKind and catches top-1 + critical flips.
    let refLogits = MLXArray([Float](arrayLiteral:
      5.0, 1.0, 0.0, 0.0,
      0.0, 5.0, 0.0, 0.0,
      0.0, 0.0, 5.0, 0.0
    ), [1, 3, 4])
    let refLogProbs = refLogits - logSumExp(refLogits, axis: -1, keepDims: true)
    let candLogits = MLXArray([Float](arrayLiteral:
      5.0, 1.0, 0.0, 0.0,
      0.0, 1.0, 5.0, 0.0, // high-confidence critical flip at position 1!
      0.0, 0.0, 5.0, 0.0
    ), [1, 3, 4])
    let candLogProbs = candLogits - logSumExp(candLogits, axis: -1, keepDims: true)
    let tokens = MLXArray([Int32(0), 1, 2], [1, 3])

    let identical = try EngineTeacherForcedContinuation.score(
      referenceLogProbs: refLogProbs, candidateLogProbs: refLogProbs, tokens: tokens, referenceKind: .source)
    #expect(identical.referenceKind == .source)
    #expect(identical.meanKL < 1e-6)
    #expect(identical.top1Flips == 0)
    #expect(identical.top1Agreement == 1.0)

    let shifted = try EngineTeacherForcedContinuation.score(
      referenceLogProbs: refLogProbs, candidateLogProbs: candLogProbs, tokens: tokens, referenceKind: .gold)
    #expect(shifted.referenceKind == .gold)
    #expect(shifted.top1Flips == 1)
    #expect(shifted.criticalFlips == 1)
    #expect(shifted.worstKL > shifted.meanKL)
    #expect(shifted.candidateNLL > shifted.referenceNLL)

    // 2. Frozen Gold∩Slim panel locks intersection, excludes slim-only items, and detects non-monotonic churn.
    let panel = try EngineFrozenReferencePanel.freeze(referenceRuns: [
      "gold": [
        ["c1": true, "c2": true, "c3": true, "slim_only": false],
        ["c1": true, "c2": true, "c3": true, "slim_only": false],
      ],
      "prior_slim": [
        ["c1": true, "c2": true, "c3": true, "slim_only": true],
        ["c1": true, "c2": true, "c3": true, "slim_only": true],
      ],
    ])
    #expect(panel.referenceIntersection == ["c1", "c2", "c3"])
    #expect(panel.excludedNonIntersection == ["slim_only"])
    #expect(panel.panelDigest.count == 64)

    // R1 fails c2 on boot 2 (flaky!); R2 recovers c2 but breaks c3 -> same count (1) yet non-monotonic churn!
    let r1 = try panel.adjudicate(candidateBoots: [
      ["c1": true, "c2": true, "c3": true],
      ["c1": true, "c2": false, "c3": true],
    ])
    #expect(!r1.stabilityGatePassed)
    #expect(r1.candidateOnlyFailures == ["c2"])
    #expect(r1.flakyAcrossBoots == ["c2"])

    let r2 = try panel.adjudicate(
      candidateBoots: [
        ["c1": true, "c2": true, "c3": false],
        ["c1": true, "c2": true, "c3": false],
      ],
      priorCandidateFailures: Set(r1.candidateOnlyFailures))
    #expect(!r2.stabilityGatePassed)
    #expect(r2.candidateOnlyFailures == ["c3"])
    #expect(r2.newFailures == ["c3"])
    #expect(r2.recoveredFailures == ["c2"])
    #expect(r2.nonMonotonicChurnDetected)

    // Clean pass requires >= 2 fresh boots with 0 failures.
    let singleBootPass = try panel.adjudicate(candidateBoots: [["c1": true, "c2": true, "c3": true]], minimumBoots: 2)
    #expect(!singleBootPass.stabilityGatePassed)
    let multiBootPass = try panel.adjudicate(
      candidateBoots: [
        ["c1": true, "c2": true, "c3": true],
        ["c1": true, "c2": true, "c3": true],
      ],
      minimumBoots: 2)
    #expect(multiBootPass.stabilityGatePassed)

    // 3. No-repeat termination microgate catches runaway loops and finishReason == "length".
    let clean = EngineNoRepeatTerminationMicrogate.evaluate(
      text: "ORBIT-ACK-42", finishReason: "stop", expectedExact: "ORBIT-ACK-42")
    #expect(clean.passed)

    let looped = EngineNoRepeatTerminationMicrogate.evaluate(
      text: "the cat sat down the cat sat down the cat sat down the cat sat down",
      finishReason: "length")
    #expect(!looped.passed)
    #expect(!looped.terminatedCleanly)
    #expect(looped.maxNGramRepeats >= 3)

    // 4. Batched [positions, V] disjoint-row top-k axis negative control.
    let (logits, expected) = try EngineBatchedTopKAxisGuard.makeDisjointRowFixture(rows: 4, vocab: 32, k: 3)
    let perRow = try EngineBatchedTopKAxisGuard.perRowTopKIndices(logits: logits, k: 3)
    #expect(perRow == expected)
    // Negative control: flattened top-k drops row 0's columns [0, 1, 2] entirely.
    let flatTop = argSort(-logits.reshaped([-1]))[..<3].asArray(Int32.self).map { Int($0) % 32 }
    #expect(flatTop != expected[0])
  }

  // MARK: - Item #7: Precedence-Constrained Physical-Byte Knapsack, Stop Rule & Zero-Swap Appliance Gate

  @Test func item7PrecedenceKnapsackStopRuleAndZeroSwapGate() throws {
    // Architectural protections exclude routers, norms, embeddings, lm_head, sinks, shared experts, tail layers.
    #expect(EngineLearnedPrecision.isArchitecturallyProtected("model.embed_tokens"))
    #expect(EngineLearnedPrecision.isArchitecturallyProtected("lm_head"))
    #expect(EngineLearnedPrecision.isArchitecturallyProtected("model.layers.4.mlp.gate"))
    #expect(EngineLearnedPrecision.isArchitecturallyProtected("model.layers.23.mlp.down_proj", protectedTailLayers: [22, 23]))
    #expect(!EngineLearnedPrecision.isArchitecturallyProtected("model.layers.4.mlp.down_proj", protectedTailLayers: [22, 23]))
    #expect(EngineLearnedPrecision.projectionID("model.layers.12.mlp.down_proj") == "layers.12.mlp.down_proj")

    // Build two projections with physical safetensors bytes:
    // - `w3`: non-convex `2b/g64` offers poor gain, while `3b/g128` offers massive error reduction per byte!
    // - `q_proj`: already near error floor at `2b/g128`.
    let shape = [512, 512]
    let ladder = EnginePrecisionState.defaultLadder
    let bytesByState = ladder.map { $0.physicalSafetensorsBytes(shape: shape) }
    #expect(bytesByState[0] < bytesByState[1] && bytesByState[1] < bytesByState[2] && bytesByState[2] < bytesByState[3])

    let w3Curve = EngineLearnedPrecision.ProjectionCurve(
      projection: "layers.10.mlp.w3",
      states: [
        .init(state: ladder[0], physicalBytes: bytesByState[0], error: 0.40),
        .init(state: ladder[1], physicalBytes: bytesByState[1], error: 0.39), // weak 2b/g64 rung
        .init(state: ladder[2], physicalBytes: bytesByState[2], error: 0.05), // strong 3b/g128 jump
        .init(state: ladder[3], physicalBytes: bytesByState[3], error: 0.04),
      ])
    let qCurve = EngineLearnedPrecision.ProjectionCurve(
      projection: "layers.10.self_attn.q_proj",
      states: [
        .init(state: ladder[0], physicalBytes: bytesByState[0], error: 0.010),
        .init(state: ladder[1], physicalBytes: bytesByState[1], error: 0.009),
        .init(state: ladder[2], physicalBytes: bytesByState[2], error: 0.008),
        .init(state: ladder[3], physicalBytes: bytesByState[3], error: 0.007),
      ])

    // Budget enough for q_proj at 2b/g128 + w3 upgraded directly to 3b/g128 (skipping inferior 2b/g64).
    let budget = bytesByState[0] + bytesByState[2] + 64
    let plan = try EngineLearnedPrecision.allocatePrecedenceConstrained(
      curves: [w3Curve, qCurve],
      budgetBytes: budget,
      fixedBytes: 0,
      fixedProtections: ["embed_tokens", "lm_head"])
    #expect(plan.predictedPhysicalBytes <= budget)
    #expect(plan.chosenStateByProjection["layers.10.mlp.w3"] == ladder[2])
    #expect(plan.chosenStateByProjection["layers.10.self_attn.q_proj"] == ladder[0])
    #expect(plan.upgradeLedger.count == 1)
    #expect(plan.upgradeLedger[0].fromState == "2b/g128")
    #expect(plan.upgradeLedger[0].toState == "3b/g128")
    #expect(plan.recipeDigest.count == 64)

    // Stop rule halts target shrink when rescue approaches prior slim size without clearing failures.
    let failedAdj = EngineFrozenReferencePanel.Adjudication(
      panelDigest: String(repeating: "a", count: 64),
      requiredReferences: ["gold", "slim"],
      referenceIntersectionCount: 25,
      candidateBootCount: 2,
      candidateOnlyFailures: ["c1", "c2"],
      flakyAcrossBoots: [],
      newFailures: ["c2"],
      recoveredFailures: ["c0"],
      unchangedFailures: ["c1"],
      nonMonotonicChurnDetected: true,
      stabilityGatePassed: false)
    let stopVerdict = EngineShrinkStopDecision.evaluate(
      candidateBytes: 102_373_000_000,
      priorAcceptedSlimBytes: 102_500_000_000,
      adjudication: failedAdj)
    if case .stopAndSwitchToWorkingSetReduction(let reasons) = stopVerdict {
      #expect(reasons.count == 2)
    } else {
      Issue.record("Expected stopAndSwitchToWorkingSetReduction verdict.")
    }

    // Separate zero-swap appliance gate: live capture runs cleanly, synthetic swap growth fails closed.
    let liveSnap = EngineZeroSwapApplianceGate.capture(stage: "probe")
    #expect(liveSnap.stage == "probe")

    let cleanSwap = EngineZeroSwapApplianceGate.evaluate(
      preLaunch: .init(stage: "preLaunch", swapUsedBytes: 100, pageouts: 10),
      ready: .init(stage: "ready", swapUsedBytes: 100, pageouts: 10),
      postRequest: .init(stage: "postRequest", swapUsedBytes: 100, pageouts: 10),
      teardown: .init(stage: "teardown", swapUsedBytes: 100, pageouts: 10))
    #expect(cleanSwap.passed)
    #expect(cleanSwap.peakSwapGrowthBytes == 0)

    let pagedOut = EngineZeroSwapApplianceGate.evaluate(
      preLaunch: .init(stage: "preLaunch", swapUsedBytes: 100, pageouts: 10),
      ready: .init(stage: "ready", swapUsedBytes: 100, pageouts: 10),
      postRequest: .init(stage: "postRequest", swapUsedBytes: 100 + 64 * 1024 * 1024, pageouts: 42),
      teardown: .init(stage: "teardown", swapUsedBytes: 100, pageouts: 42))
    #expect(!pagedOut.passed)
    #expect(pagedOut.peakSwapGrowthBytes == 64 * 1024 * 1024)
    #expect(pagedOut.totalPageoutDelta == 32)
  }

  // MARK: - Item #8: Routing-Trace Simulator, 4096-Aligned Cold Triplets & Bit-Identical MLX Paged MoE

  @Test func item8RoutingTraceSimulatorHybridAdmissionAndBitIdenticalPagedMoEForward() throws {
    // 1. Pre-offload routing-trace simulator on skewed correlated multi-layer workload with regime shift.
    //    6 steady hot experts (0..5) + regime A (8..13 in steps 0..<60) + regime B (16..21 in steps 60..<120)
    //    = 18 distinct experts > residentPerLayer (10), with deterministic layer 0 -> layer 1 correlation.
    var traces: [NativeMoERoutingTraceSimulator.TokenTrace] = []
    for step in 0 ..< 120 {
      let regimeBase = step < 60 ? 8 : 16
      let cold0 = regimeBase + (step % 6)
      let cold1 = regimeBase + ((step + 1) % 6)
      let hot0 = step % 6
      let hot1 = (step + 1) % 6
      traces.append(.init(expertsByLayer: [0: [hot0, cold0], 1: [hot1, cold1]]))
    }
    let staticOnly = NativeMoERoutingTraceSimulator.simulate(
      traces: traces, totalExpertsPerLayer: 32, residentPerLayer: 10,
      expertBytes: 1_048_576, policy: .staticHotOnly)
    let dynamicPrefetch = NativeMoERoutingTraceSimulator.simulate(
      traces: traces, totalExpertsPerLayer: 32, residentPerLayer: 10,
      staticHotFraction: 0.6,
      expertBytes: 1_048_576, policy: .staticHotPlusFrequencyDecayAndPrefetch)
    #expect(staticOnly.residentBytesSaved == 2 * 22 * 1_048_576)
    #expect(dynamicPrefetch.hitRate > staticOnly.hitRate)
    #expect(dynamicPrefetch.ssdBytesPerToken < staticOnly.ssdBytesPerToken)
    #expect(dynamicPrefetch.prefetchHits > 0)
    #expect(dynamicPrefetch.reuseDistanceP50 > 0)

    // 2. Burst admission control prevents a one-off cold miss from evicting an established dynamic entry.
    var hybridCache = NativeMoECoreHybridCache(
      staticHot: [.init(layer: 0, expert: 0)],
      dynamicCapacity: 1,
      admissionMinHits: 2)
    #expect(hybridCache.access(.init(layer: 0, expert: 1)).admittedToDynamic) // fills free dynamic slot
    #expect(hybridCache.isResident(.init(layer: 0, expert: 1)))
    let burstOnce = hybridCache.access(.init(layer: 0, expert: 9))
    #expect(!burstOnce.hit && !burstOnce.admittedToDynamic && burstOnce.evicted == nil)
    #expect(hybridCache.isResident(.init(layer: 0, expert: 1)))
    let burstTwice = hybridCache.access(.init(layer: 0, expert: 9))
    #expect(burstTwice.admittedToDynamic && burstTwice.evicted == .init(layer: 0, expert: 1))
    #expect(hybridCache.isResident(.init(layer: 0, expert: 0))) // static hot untouched

    // 3. 4096-byte page-aligned cold-expert triplet pack + real MLX NativePagedMoEForward bit-exact parity.
    let dir = try Self.tempDir("item8-cold-triplets")
    defer { try? FileManager.default.removeItem(at: dir) }
    let hidden = 16, inter = 8
    func floatBytes(_ values: [Float]) -> Data {
      values.withUnsafeBytes { Data($0) }
    }
    func makeTriplet(seed: Int) -> (gate: [Float], up: [Float], down: [Float]) {
      let g = (0 ..< (inter * hidden)).map { Float(sin(Double(seed * 31 + $0) * 0.19)) * 0.3 }
      let u = (0 ..< (inter * hidden)).map { Float(cos(Double(seed * 37 + $0) * 0.13)) * 0.3 }
      let d = (0 ..< (hidden * inter)).map { Float(sin(Double(seed * 41 + $0) * 0.23)) * 0.3 }
      return (g, u, d)
    }

    var allResident: [Int: NativePagedMoEForward.ResidentTriplet] = [:]
    var coldInputs: [NativeColdExpertTripletStore.TripletInput] = []
    for e in 0 ..< 4 {
      let t = makeTriplet(seed: e + 1)
      allResident[e] = .init(
        gate: MLXArray(t.gate, [inter, hidden]),
        up: MLXArray(t.up, [inter, hidden]),
        down: MLXArray(t.down, [hidden, inter]))
      if e >= 2 {
        coldInputs.append(.init(
          layer: 0, expert: e,
          gate: floatBytes(t.gate), up: floatBytes(t.up), down: floatBytes(t.down)))
      }
    }
    let manifest = try NativeColdExpertTripletStore.writePack(triplets: coldInputs, to: dir)
    #expect(manifest.entries.count == 2)
    for entry in manifest.entries {
      #expect(entry.offset % Int64(NativeColdExpertTripletStore.pageAlignment) == 0)
    }

    let coldStore = try NativeColdExpertTripletStore(directory: dir, stagingPoolSlots: 2)
    let pagedMoE = NativePagedMoEForward(
      hiddenSize: hidden,
      intermediateSize: inter,
      residentStatic: [
        .init(layer: 0, expert: 0): allResident[0]!,
        .init(layer: 0, expert: 1): allResident[1]!,
      ],
      coldStore: coldStore,
      dynamicCapacityPerLayer: 1,
      admissionMinHits: 2)

    let x = MLXArray((0 ..< hidden).map { Float($0 + 1) * 0.125 }, [1, hidden])
    let routing = [0, 2, 3]
    let weights: [Float] = [0.5, 0.3, 0.2]

    // Reference fully resident MLX SwiGLU forward.
    var refAcc = MLXArray.zeros([1, hidden], dtype: .float32)
    for (e, w) in zip(routing, weights) {
      let t = allResident[e]!
      let g = matmul(x, t.gate.transposed())
      let u = matmul(x, t.up.transposed())
      refAcc = refAcc + matmul(silu(g) * u, t.down.transposed()) * MLXArray(w)
    }
    let pagedOut = try pagedMoE.forward(layer: 0, x: x, indices: routing, weights: weights)
    eval(refAcc, pagedOut)
    let maxDiff = MLX.abs(refAcc - pagedOut).max().item(Float.self)
    #expect(maxDiff == 0.0, "Hybrid hot-resident + cold-triplet paged MLX MoE must be bit-identical to resident execution")
    #expect(pagedMoE.telemetry.hotHits == 1)
    #expect(pagedMoE.telemetry.coldFetches == 2)
    #expect(coldStore.bufferReuses >= 2)

    // Negative control: flipping one byte in cold_experts.triplets.bin fails closed with digestMismatch.
    let packURL = dir.appendingPathComponent(NativeColdExpertTripletStore.packFileName)
    var corrupted = try Data(contentsOf: packURL)
    let targetByte = Int(manifest.entries[0].offset) + 8
    corrupted[targetByte] ^= 0xFF
    try corrupted.write(to: packURL)
    let corruptedStore = try NativeColdExpertTripletStore(directory: dir, stagingPoolSlots: 1)
    #expect(throws: NativeColdExpertTripletStore.StoreError.digestMismatch(layer: 0, expert: 2)) {
      _ = try corruptedStore.loadTriplet(layer: 0, expert: 2)
    }
  }

  // MARK: - Item #12: Context-Depth & MoE u(M) Break-Even Policy, Semantic Witnesses & Co-Calibration

  @Test func item12BreakEvenPolicyCurveSemanticWitnessAndCoCalibration() throws {
    // 1. Exact MoE u(M) unique-expert fanout formula.
    let u1 = NativeSpeculativeBreakEvenPolicy.expectedUniqueExperts(totalExperts: 128, activeExperts: 8, blockWidth: 1)
    let u8 = NativeSpeculativeBreakEvenPolicy.expectedUniqueExperts(totalExperts: 128, activeExperts: 8, blockWidth: 8)
    #expect(abs(u1 - 8.0) < 1e-9)
    #expect(u8 > 50.0 && u8 < 53.0) // 128 * (1 - (120/128)^8) ~= 51.63

    // 2. Policy drafts at short context, then crosses break-even and falls back to serial (0) at deep context.
    let policy = NativeSpeculativeBreakEvenPolicy(
      totalExperts: 128,
      activeExpertsPerToken: 8,
      sharedWeightBytes: 1_500_000_000,
      bytesPerActiveExpert: 12_000_000,
      kvBytesPerContextToken: 262_144,
      effectiveBandwidthGBPerSec: 450.0,
      targetDispatchFloorMs: 2.0,
      draftOverheadMs: 1.5,
      minSpeedupMargin: 1.05)
    let shortDraft = policy.recommendedDraftCount(atContextDepth: 256, expectedAcceptance: 0.72, maxDraftCount: 7)
    let deepDraft = policy.recommendedDraftCount(atContextDepth: 65_536, expectedAcceptance: 0.72, maxDraftCount: 7)
    #expect(shortDraft > 0)
    #expect(deepDraft == 0)
    let crossover = policy.breakEvenContextDepth(draftCount: 4, expectedAcceptance: 0.72, maxSearchDepth: 65_536, step: 512)
    #expect(crossover != nil && crossover! > 0)

    // Verify both NativeDSparkAdaptiveDepth and Inkling2AdaptiveWidthController honor break-even serial fallback.
    let profile = try NativeDSparkThroughputProfile(points: [.init(batch: 1, stepsPerSecond: 40), .init(batch: 8, stepsPerSecond: 30)])
    var dsparkPolicy = NativeDSparkAdaptiveDepth(maximum: 7)
    let deepDepth = dsparkPolicy.nextDepth(
      limit: 7, predicted: [0.9, 0.8, 0.7, 0.6], profile: profile,
      contextDepth: 65_536, breakEvenPolicy: policy)
    #expect(deepDepth == 0)

    var inklingAdaptive = Inkling2AdaptiveWidthController()
    let deepWidth = inklingAdaptive.nextWidth(
      maxDraftTokens: 7, contextDepth: 65_536, expectedAcceptance: 0.72, breakEvenPolicy: policy)
    #expect(deepWidth == .w1)

    // 3. Degenerate-lane semantic witness compares BOTH tokens AND internal KV + conv state tensors.
    let json = Data("""
    {
      "model_type": "inkling2_loop_text",
      "vocab_size": 48, "unpadded_vocab_size": 40, "hidden_size": 32,
      "num_hidden_layers": 2, "num_attention_heads": 2, "num_key_value_heads": 1,
      "swa_num_attention_heads": 2, "swa_num_key_value_heads": 1,
      "head_dim": 16, "swa_head_dim": 16, "d_rel": 8, "rel_extent": 16,
      "sliding_window_size": 8, "local_layer_ids": [0],
      "n_layers_per_attn_res_block": 2, "sconv_kernel_size": 4,
      "n_routed_experts": 4, "num_experts_per_tok": 2, "intermediate_size": 16,
      "dense_mlp_idx": 0, "final_logit_softcapping": 30.0
    }
    """.utf8)
    let cfg = try InklingConfiguration.decode(from: json)
    let target = InklingModel(cfg)
    let detParams = target.parameters().flattened().sorted { $0.0 < $1.0 }.enumerated().map { idx, pair in
      let (k, t) = pair
      if k.hasSuffix("norm.weight") || k.hasSuffix(".scale") {
        return (k, MLXArray.ones(t.shape, dtype: t.dtype))
      }
      let vals = (0 ..< t.size).map { Float(sin(Double(idx * 11 + $0) * 0.17)) * 0.08 }
      return (k, MLXArray(vals, t.shape).asType(t.dtype))
    }
    _ = try target.update(parameters: ModuleParameters.unflattened(Dictionary(uniqueKeysWithValues: detParams)), verify: .all)
    target.prepareFusedProjections()
    eval(target)

    let prompt = [3, 7, 11, 5, 9, 13, 2, 6, 10, 4]
    // Serial run (past SWA window=8 wrap!).
    let serialCaches = target.newCache(overridePasses: nil, rollbackSlack: 8)
    let (_, firstTok, _) = target.prefillLastTokenLogits(MLXArray(prompt.map(Int32.init)).reshaped([1, prompt.count]), cache: serialCaches)
    var serialToks = [firstTok]
    var cur = firstTok
    for _ in 0 ..< 5 {
      let logits = target(MLXArray([Int32(cur)]).reshaped([1, 1]), cache: serialCaches)
      let nxt = Int(argMax(logits[0, -1], axis: -1).item(UInt32.self))
      serialToks.append(nxt)
      cur = nxt
    }

    // Speculative zero-accept degenerate lane: propose wrong drafts every step, force full rollback!
    let specCarrier = Inkling2RollbackCarrier(configuration: cfg, rollbackSlack: 8)
    let (_, specFirst, _) = target.prefillLastTokenLogits(MLXArray(prompt.map(Int32.init)).reshaped([1, prompt.count]), cache: specCarrier.caches)
    var specToks = [specFirst]
    var anchor = specFirst
    for _ in 0 ..< 5 {
      let badDrafts = [(anchor + 1) % 40, (anchor + 2) % 40, (anchor + 3) % 40]
      let block = [anchor] + badDrafts
      try specCarrier.beginVerify(blockLength: block.count)
      let (argm, _) = target.forwardForVerifyArgmaxOnly(MLXArray(block.map(Int32.init)).reshaped([1, block.count]), cache: specCarrier.caches)
      eval(argm)
      let preds = argm.reshaped([-1]).asArray(UInt32.self).map(Int.init)
      var accepted = 0
      while accepted < badDrafts.count && badDrafts[accepted] == preds[accepted] { accepted += 1 }
      try specCarrier.commitVerify(acceptedDrafts: accepted, blockLength: block.count)
      let emitted = Array(badDrafts.prefix(accepted)) + [preds[accepted]]
      for t in emitted where specToks.count < serialToks.count { specToks.append(t) }
      anchor = preds[accepted]
      if specToks.count >= serialToks.count { break }
    }

    let witness = NativeSpeculativeSemanticWitness.verifyInklingCaches(
      serialTokens: serialToks,
      speculativeTokens: specToks,
      serialCaches: serialCaches,
      speculativeCaches: specCarrier.caches,
      tolerance: 5e-4)
    #expect(witness.passed, "Witness failures: \(witness.failureReasons)")
    #expect(witness.tokensMatched)
    #expect(witness.offsetsMatched)
    #expect(witness.checkedKVLayers == 2)
    #expect(witness.checkedConvStreams == 8)

    // Negative control: corrupt one internal conv state float even though tokens & offsets match!
    if let list = specCarrier.caches[0] as? CacheList, let conv = list[1] as? Inkling2ConvStreamCache, let orig = conv[0] {
      conv[0] = orig + MLXArray(Float(0.25))
    }
    let tamperedWitness = NativeSpeculativeSemanticWitness.verifyInklingCaches(
      serialTokens: serialToks,
      speculativeTokens: specToks,
      serialCaches: serialCaches,
      speculativeCaches: specCarrier.caches,
      tolerance: 5e-4)
    #expect(!tamperedWitness.passed)
    #expect(tamperedWitness.tokensMatched)
    #expect(tamperedWitness.offsetsMatched)
    #expect(tamperedWitness.maxConvStateDiff >= 0.2)

    // 4. Target-drafter revision + tokenizer binding & quantized co-calibration check.
    let goodCoCal = NativeDrafterCoCalibrationCheck.evaluate(
      binding: .init(
        targetRevision: "abc123", targetTokenizerSHA256: "deadbeef",
        drafterTargetRevision: "abc123", drafterTokenizerSHA256: "DEADBEEF"),
      metrics: .init(
        referenceAcceptanceRate: 0.70, quantizedAcceptanceRate: 0.66,
        meanPredictedSurvival: 0.64, meanRealizedAcceptance: 0.66))
    #expect(goodCoCal.passed)

    let badTokenizer = NativeDrafterCoCalibrationCheck.evaluate(
      binding: .init(
        targetRevision: "abc123", targetTokenizerSHA256: "deadbeef",
        drafterTargetRevision: "abc123", drafterTokenizerSHA256: "cafebabe"),
      metrics: .init(
        referenceAcceptanceRate: 0.70, quantizedAcceptanceRate: 0.70,
        meanPredictedSurvival: 0.70, meanRealizedAcceptance: 0.70))
    #expect(!badTokenizer.passed)
    #expect(!badTokenizer.bindingMatched)
  }
}
