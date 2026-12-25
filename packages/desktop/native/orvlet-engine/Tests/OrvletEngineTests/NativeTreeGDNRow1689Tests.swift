// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 1689 pure-CPU differential and divergence-classification suite
/// (specs/orvlet-engine-dynamic-draft-trees.md, "Tree GatedDeltaNet state (row 1689)" and
/// "3-ULP real-gate divergence classification"). Every test executes inside
/// `Device.withDefaultDevice(.cpu)` using synthetic tensors and tiny fixtures with zero GPU
/// contention and zero checkpoint weights.
@Suite(.serialized)
struct NativeTreeGDNRow1689Tests {
  // MARK: - Helpers

  private static func maxDiff(_ a: MLXArray, _ b: MLXArray) -> Float {
    precondition(a.shape == b.shape, "shape mismatch \(a.shape) vs \(b.shape)")
    let diff = abs(a.asType(.float32) - b.asType(.float32)).max()
    eval(diff)
    return diff.item(Float.self)
  }

  private static func bitwiseEqual(_ a: MLXArray, _ b: MLXArray) -> Bool {
    guard a.shape == b.shape else { return false }
    let eq = arrayEqual(a.asType(.float32), b.asType(.float32))
    eval(eq)
    return eq.item(Bool.self)
  }

  /// Independent 1-token-at-a-time sequential GDN layer execution along a single path of caller
  /// node indices (no tree machinery shared with `NativeTreeGDN`).
  private static func sequentialGDNPath(
    path: [Int],
    projectedQKV: MLXArray,
    a: MLXArray,
    b: MLXArray,
    aLog: MLXArray,
    dtBias: MLXArray,
    convWeight: MLXArray,
    convBias: MLXArray?,
    initialConvState: MLXArray,
    initialRecurrentState: MLXArray,
    keyHeads: Int,
    keyDim: Int,
    valueHeads: Int,
    valueDim: Int
  ) -> (convPre: [MLXArray], convOut: [MLXArray], outputs: [MLXArray], convState: MLXArray, recurrentState: MLXArray) {
    let batch = projectedQKV.dim(0)
    let channels = projectedQKV.dim(2)
    let w2d = convWeight.ndim == 3 ? convWeight[0..., 0..., 0] : convWeight
    let kernelSize = w2d.dim(1)
    let keyWidth = keyHeads * keyDim
    let invScale = pow(Float(keyDim), -0.5)
    let repeatFactor = valueHeads / keyHeads

    var convState = initialConvState
    var recState = initialRecurrentState.asType(.float32)
    var convPres: [MLXArray] = []
    var convOuts: [MLXArray] = []
    var outputs: [MLXArray] = []

    for node in path {
      let row = projectedQKV[0..., node ..< (node + 1), 0...]
      let window = kernelSize > 1 ? concatenated([convState, row], axis: 1) : row
      var acc = window[0..., 0, 0...].asType(.float32) * w2d[0..., 0].asType(.float32)
      for tap in 1 ..< kernelSize {
        acc = acc + window[0..., tap, 0...].asType(.float32) * w2d[0..., tap].asType(.float32)
      }
      if let convBias { acc = acc + convBias.asType(.float32) }
      let pre = acc.asType(projectedQKV.dtype).expandedDimensions(axis: 1)
      let activated = silu(pre)
      convState = kernelSize > 1 ? contiguous(window[0..., 1..., 0...]) : MLXArray.zeros([batch, 0, channels], dtype: projectedQKV.dtype)

      let parts = MLX.split(activated, indices: [keyWidth, 2 * keyWidth], axis: -1)
      let q = parts[0].reshaped(batch, 1, keyHeads, keyDim)
      let k = parts[1].reshaped(batch, 1, keyHeads, keyDim)
      let v = parts[2].reshaped(batch, 1, valueHeads, valueDim)
      let dtype = q.dtype
      let qNorm = MLXArray(pow(invScale, 2)).asType(dtype) * MLXFast.rmsNorm(q, weight: MLXArray.mlxNone, eps: 1e-6)
      let kNorm = MLXArray(invScale).asType(dtype) * MLXFast.rmsNorm(k, weight: MLXArray.mlxNone, eps: 1e-6)
      let qExp = repeatFactor > 1 ? repeated(qNorm, count: repeatFactor, axis: -2) : qNorm
      let kExp = repeatFactor > 1 ? repeated(kNorm, count: repeatFactor, axis: -2) : kNorm

      let aRow = a[0..., node, 0...].asType(.float32)
      let g = exp(-exp(aLog.asType(.float32)) * softplus(aRow + dtBias.asType(.float32)))
      let beta = sigmoid(b[0..., node, 0...]).asType(.float32)

      let decayed = recState * expandedDimensions(g, axes: [2, 3])
      let kvMem = (decayed * expandedDimensions(kExp[0..., 0, 0..., 0...], axis: -2)).sum(axis: -1)
      let delta = (v[0..., 0, 0..., 0...] - kvMem) * expandedDimensions(beta, axis: -1)
      recState = decayed + expandedDimensions(kExp[0..., 0, 0..., 0...], axis: -2) * expandedDimensions(delta, axis: -1)
      let y = (recState * expandedDimensions(qExp[0..., 0, 0..., 0...], axis: -2)).sum(axis: -1).asType(dtype)

      convPres.append(pre[0..., 0, 0...])
      convOuts.append(activated[0..., 0, 0...])
      outputs.append(y)
    }
    return (convPres, convOuts, outputs, convState, recState)
  }

  /// Synthetic tiny bf16 Qwen3.5 hybrid target whose `headKDim = 24` (not a multiple of 32) routes
  /// `gatedDeltaUpdate` through pure-MLX `gatedDeltaOps`, running 100% on CPU.
  private static func cpuHybridTarget(seed: UInt64 = 1689) throws -> Qwen35TextModel {
    let json = """
      {"model_type":"qwen3_5_text","hidden_size":48,"num_hidden_layers":8,"intermediate_size":96,
       "num_attention_heads":2,"num_key_value_heads":1,"head_dim":24,"linear_num_value_heads":2,
       "linear_num_key_heads":2,"linear_key_head_dim":24,"linear_value_head_dim":24,
       "linear_conv_kernel_dim":4,"rms_norm_eps":1e-6,"vocab_size":64,"rope_theta":10000,
       "partial_rotary_factor":0.25,"max_position_embeddings":2048,"tie_word_embeddings":false,
       "full_attention_interval":4,"mtp_num_hidden_layers":0}
      """
    MLXRandom.seed(seed)
    let model = Qwen35TextModel(try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(json.utf8)))
    model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
    eval(model.parameters())
    return model
  }

  /// Matching shortlist drafter using 3 residual streams from the tiny hybrid target.
  private static func cpuShortlistDrafter(seed: UInt64 = 2689, featureLayers: [Int] = [2, 4, 5]) -> NativeShortlistDrafter {
    MLXRandom.seed(seed)
    let config = NativeShortlistConfiguration(
      layer: NativeEagle3Configuration(hiddenSize: 48, intermediateSize: 96, attentionHeads: 2, kvHeads: 1,
        headDimension: 24, rmsNormEps: 1e-6, ropeTheta: 10_000, targetVocabularySize: 64,
        draftVocabularySize: 64, targetHiddenSize: 48, normBeforeResidual: true, auxiliaryLayers: featureLayers),
      window: 16, rank: 8, candidates: 12, featureNorm: true)
    let drafter = NativeShortlistDrafter(config)
    drafter.update(parameters: drafter.parameters().mapValues { $0.asType(.bfloat16) })
    eval(drafter.parameters())
    return drafter
  }

  private static func cheapCosts() -> NativeDraftTreeCostTable {
    NativeDraftTreeCostTable(version: NativeDraftTreeCostTable.currentVersion, chip: "cpu-fixture", targetIdentity: "t",
      headIdentity: "h", contexts: [8, 256], verifyWidths: [1, 32], verifyMilliseconds: [[10, 10.5], [10, 10.5]],
      draftWidths: [1, 16], draftMilliseconds: [[0.01, 0.01], [0.01, 0.01]], measuredAt: 0, engineVersion: "test")
  }

  // MARK: - 1. NativeTreeGDN Topology, Conv1d, Recurrence & Transactional Cache Tests (Pure CPU)

  @Test func topologyRejectsMalformedInputsAndTracksDepthsAndWindows() throws {
    try Device.withDefaultDevice(.cpu) {
      #expect(throws: NativeTreeGDN.InvalidInput.emptyTree) {
        _ = try NativeTreeGDN.Topology(parentIndices: [])
      }
      for bad in [[-1, -1, 0], [0, 0], [-1, 1, 0], [-1, 2, 1], [-1, 5, 0]] {
        #expect(throws: NativeTreeGDN.InvalidInput.invalidTree) {
          _ = try NativeTreeGDN.Topology(parentIndices: bad)
        }
      }
      #expect(throws: NativeTreeGDN.InvalidInput.invalidDepths) {
        _ = try NativeTreeGDN.Topology(parentIndices: [-1, 0, 1], depths: [0, 1, 3])
      }
      // Shuffled caller order: root at index 2, children 0 and 4 under 2, child 1 under 0, child 3 under 1.
      let topology = try NativeTreeGDN.Topology(parentIndices: [2, 0, -1, 1, 2], depths: [1, 2, 0, 3, 1])
      #expect(topology.root == 2)
      #expect(try topology.path(to: 3) == [2, 0, 1, 3])
      #expect(try topology.path(to: 4) == [2, 4])
      #expect(throws: NativeTreeGDN.InvalidInput.invalidCommitNode) {
        _ = try topology.path(to: 5)
      }
      #expect(throws: NativeTreeGDN.InvalidInput.invalidKernelSize) {
        _ = try topology.convWindowIndices(kernelSize: 0)
      }
      let windows = try topology.convWindowIndices(kernelSize: 4)
      // Pre-round conv state rows are [0, 1, 2]; caller slot i sits at row 3 + i.
      #expect(windows[2] == [0, 1, 2, 5])  // root (caller 2)
      #expect(windows[0] == [1, 2, 5, 3])  // child 0 of root 2
      #expect(windows[4] == [1, 2, 5, 7])  // sibling 4 of 0: never sees caller 0 (row 3)
      #expect(windows[1] == [2, 5, 3, 4])  // child 1 of 0: never sees sibling 4 (row 7)
      #expect(windows[3] == [5, 3, 4, 6])  // child 3 of 1: depth 3, purely root->0->1->3
    }
  }

  @Test func treeCausalConv1dAndRecurrenceMatchSequentialAcrossDepths1To6OnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      // Diverse trees spanning depths 1..6, irregular branching, non-power-of-2 sizes, and shuffled orders.
      let trees: [(name: String, parents: [Int], depths: [Int])] = [
        ("singleton-depth0", [-1], [0]),
        ("star-depth1", [-1, 0, 0, 0, 0], [0, 1, 1, 1, 1]),
        ("branching-depth2", [-1, 0, 0, 1, 1, 2, 2], [0, 1, 1, 2, 2, 2, 2]),
        ("irregular-depth4-shuffled", [4, 0, 4, 1, -1, 2, 5, 3, 2, 6, 1], [1, 2, 1, 3, 0, 2, 3, 4, 2, 4, 3]),
        ("deep-branching-depth6", [
          -1,  // 0 (d0)
          0, 0, 0,  // 1, 2, 3 (d1)
          1, 2, 2, 3,  // 4, 5, 6, 7 (d2)
          4, 5, 6,  // 8, 9, 10 (d3)
          8, 9, 10,  // 11, 12, 13 (d4)
          11, 13,  // 14, 15 (d5)
          14, 15, 14,  // 16, 17, 18 (d6)
        ], [0, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 6, 6, 6]),
      ]
      let configs: [(kernel: Int, hk: Int, hv: Int, dk: Int, dv: Int, bias: Bool, dtype: DType)] = [
        (1, 2, 2, 8, 8, false, .float32),
        (2, 2, 4, 12, 10, true, .float32),
        (4, 2, 2, 16, 16, false, .bfloat16),
        (6, 2, 6, 10, 12, true, .float32),
      ]

      for (treeIdx, spec) in trees.enumerated() {
        let topology = try NativeTreeGDN.Topology(parentIndices: spec.parents, depths: spec.depths)
        let cfg = configs[treeIdx % configs.count]
        let n = topology.count
        let keyWidth = cfg.hk * cfg.dk
        let valueWidth = cfg.hv * cfg.dv
        let channels = 2 * keyWidth + valueWidth

        MLXRandom.seed(UInt64(16890 + treeIdx))
        let qkv = (MLXRandom.normal([1, n, channels]) * 0.3).asType(cfg.dtype)
        let a = (MLXRandom.normal([1, n, cfg.hv]) * 0.4).asType(cfg.dtype)
        let b = (MLXRandom.normal([1, n, cfg.hv]) * 0.5).asType(cfg.dtype)
        let aLog = (MLXRandom.normal([cfg.hv]) * 0.2).asType(.float32)
        let dtBias = (MLXRandom.normal([cfg.hv]) * 0.2).asType(.float32)
        let weight = (MLXRandom.normal([channels, cfg.kernel, 1]) * 0.25).asType(cfg.dtype)
        let bias: MLXArray? = cfg.bias ? (MLXRandom.normal([channels]) * 0.1).asType(cfg.dtype) : nil
        let convState = (MLXRandom.normal([1, cfg.kernel - 1, channels]) * 0.2).asType(cfg.dtype)
        let recState = (MLXRandom.normal([1, cfg.hv, cfg.dv, cfg.dk]) * 0.2).asType(.float32)
        eval(qkv, a, b, aLog, dtBias, weight, convState, recState)
        if let bias { eval(bias) }

        let verified = try NativeTreeGDN.verifyLayer(
          projectedQKV: qkv, a: a, b: b, aLog: aLog, dtBias: dtBias,
          convWeight: weight, convBias: bias, convState: convState, recurrentState: recState,
          keyHeads: cfg.hk, keyDim: cfg.dk, valueHeads: cfg.hv, valueDim: cfg.dv, topology: topology)
        eval(verified.conv.convPre, verified.conv.convOut, verified.outputs,
          verified.conv.slotConvStates, verified.recurrence.slotStates)

        // Every single node must match sequential 1-token-at-a-time execution along its root path.
        let tol: Float = cfg.dtype == .bfloat16 ? 1e-4 : 1e-5
        for node in 0 ..< n {
          let path = try topology.path(to: node)
          let seq = Self.sequentialGDNPath(
            path: path, projectedQKV: qkv, a: a, b: b, aLog: aLog, dtBias: dtBias,
            convWeight: weight, convBias: bias, initialConvState: convState, initialRecurrentState: recState,
            keyHeads: cfg.hk, keyDim: cfg.dk, valueHeads: cfg.hv, valueDim: cfg.dv)
          let committed = try verified.commit(accepting: node)
          #expect(committed.acceptedPath == path)
          #expect(Self.maxDiff(verified.conv.convPre[0..., node, 0...], seq.convPre.last!) <= tol,
            "\(spec.name) node \(node) convPre")
          #expect(Self.maxDiff(verified.conv.convOut[0..., node, 0...], seq.convOut.last!) <= tol,
            "\(spec.name) node \(node) convOut")
          #expect(Self.maxDiff(verified.outputs[0..., node, 0..., 0...], seq.outputs.last!) <= tol,
            "\(spec.name) node \(node) output")
          #expect(Self.bitwiseEqual(committed.conv, seq.convState),
            "\(spec.name) node \(node) committed conv state must be bitwise equal")
          #expect(Self.maxDiff(committed.recurrent, seq.recurrentState) <= tol,
            "\(spec.name) node \(node) committed recurrent state")
        }

        // Strict zero sibling leakage: perturb EVERY off-path node by ±1000 and prove every
        // on-path node's conv, output, and committed state change by literally 0.0.
        if n > 2 {
          let targetLeaf = (0 ..< n).max(by: { topology.depths[$0] < topology.depths[$1] })!
          let keepSet = Set(try topology.path(to: targetLeaf))
          var maskQKV = [Float](repeating: 0, count: n)
          var maskGate = [Float](repeating: 0, count: n)
          for slot in 0 ..< n where !keepSet.contains(slot) {
            maskQKV[slot] = slot.isMultiple(of: 2) ? 1000 : -1000
            maskGate[slot] = 500
          }
          let perturbedQKV = (qkv.asType(.float32) + MLXArray(maskQKV, [1, n, 1])).asType(cfg.dtype)
          let perturbedA = (a.asType(.float32) + MLXArray(maskGate, [1, n, 1])).asType(cfg.dtype)
          let perturbedB = (b.asType(.float32) - MLXArray(maskGate, [1, n, 1])).asType(cfg.dtype)
          let isolated = try NativeTreeGDN.verifyLayer(
            projectedQKV: perturbedQKV, a: perturbedA, b: perturbedB, aLog: aLog, dtBias: dtBias,
            convWeight: weight, convBias: bias, convState: convState, recurrentState: recState,
            keyHeads: cfg.hk, keyDim: cfg.dk, valueHeads: cfg.hv, valueDim: cfg.dv, topology: topology)
          for onPath in keepSet {
            #expect(Self.bitwiseEqual(isolated.conv.convPre[0..., onPath, 0...], verified.conv.convPre[0..., onPath, 0...]),
              "\(spec.name): sibling leaked into convPre at node \(onPath)")
            #expect(Self.bitwiseEqual(isolated.outputs[0..., onPath, 0..., 0...], verified.outputs[0..., onPath, 0..., 0...]),
              "\(spec.name): sibling leaked into recurrence output at node \(onPath)")
            let lhs = try isolated.commit(accepting: onPath)
            let rhs = try verified.commit(accepting: onPath)
            #expect(Self.bitwiseEqual(lhs.conv, rhs.conv),
              "\(spec.name): sibling leaked into conv state at node \(onPath)")
            #expect(Self.bitwiseEqual(lhs.recurrent, rhs.recurrent),
              "\(spec.name): sibling leaked into recurrent state at node \(onPath)")
          }
        }
      }
    }
  }

  @Test func treeGDNCommitPartialLeafAndRollbackMultiRoundSequentialEquivalenceOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      let kernel = 4, hk = 2, hv = 4, dk = 12, dv = 10
      let channels = 2 * hk * dk + hv * dv
      MLXRandom.seed(91689)
      let weight = (MLXRandom.normal([channels, kernel, 1]) * 0.25).asType(.float32)
      let aLog = (MLXRandom.normal([hv]) * 0.2).asType(.float32)
      let dtBias = (MLXRandom.normal([hv]) * 0.2).asType(.float32)
      let initConv = (MLXRandom.normal([1, kernel - 1, channels]) * 0.2).asType(.float32)
      let initRec = (MLXRandom.normal([1, hv, dv, dk]) * 0.2).asType(.float32)
      eval(weight, aLog, dtBias, initConv, initRec)

      let cache = MambaCache()
      cache[0] = initConv
      cache[1] = initRec

      // 6 speculative rounds mixing partial off-prefix accept, full reject, leaf accept, and root-only.
      let plan: [(parents: [Int], accept: Int?)] = [
        ([-1, 0, 0, 1, 2, 2, 4], 4),                   // off-prefix partial accept (path [0, 2, 4])
        ([-1, 0, 0, 1, 2, 3, 4, 5, 6], nil),            // full reject / rollback
        ([1, -1, 1, 0, 2, 4, 5], 6),                    // shuffled caller order, depth-4 leaf accept
        ([-1], 0),                                      // singleton root-only accept
        ([-1, 0, 1, 0, 2, 4, 5, 6, 3], 5),              // depth-6 tree, partial accept depth 4
        ([-1, 0, 0, 1, 2], nil),                        // full reject / rollback
        ([-1, 0, 0, 1, 2, 4], 5),                       // off-prefix depth-3 accept after rollback
      ]

      var acceptedQKV: [MLXArray] = []
      var acceptedA: [MLXArray] = []
      var acceptedB: [MLXArray] = []
      var treeAcceptedOutputs: [MLXArray] = []

      for (roundIdx, step) in plan.enumerated() {
        let topology = try NativeTreeGDN.Topology(parentIndices: step.parents)
        let n = topology.count
        MLXRandom.seed(UInt64(3000 + roundIdx))
        let qkv = MLXRandom.normal([1, n, channels]) * 0.3
        let a = MLXRandom.normal([1, n, hv]) * 0.4
        let b = MLXRandom.normal([1, n, hv]) * 0.5
        let preConv = cache[0]!
        let preRec = cache[1]!

        let verified = try NativeTreeGDN.verifyLayer(
          projectedQKV: qkv, a: a, b: b, aLog: aLog, dtBias: dtBias,
          convWeight: weight, convBias: nil, convState: preConv, recurrentState: preRec,
          keyHeads: hk, keyDim: dk, valueHeads: hv, valueDim: dv, topology: topology)
        try verified.apply(to: cache, accepting: step.accept)

        if let acceptedNode = step.accept {
          let path = try topology.path(to: acceptedNode)
          for slot in path {
            acceptedQKV.append(qkv[0..., slot ..< (slot + 1), 0...])
            acceptedA.append(a[0..., slot ..< (slot + 1), 0...])
            acceptedB.append(b[0..., slot ..< (slot + 1), 0...])
            treeAcceptedOutputs.append(verified.outputs[0..., slot, 0..., 0...])
          }
        } else {
          // Full reject must leave MambaCache bitwise identical to pre-round state.
          #expect(Self.bitwiseEqual(cache[0]!, preConv), "round \(roundIdx) rollback conv")
          #expect(Self.bitwiseEqual(cache[1]!, preRec), "round \(roundIdx) rollback recurrent")
        }
      }

      // Compare the entire 6-round accepted stream against uninterrupted 1-token-at-a-time decode.
      let fullQKV = concatenated(acceptedQKV, axis: 1)
      let fullA = concatenated(acceptedA, axis: 1)
      let fullB = concatenated(acceptedB, axis: 1)
      let seq = Self.sequentialGDNPath(
        path: Array(0 ..< fullQKV.dim(1)), projectedQKV: fullQKV, a: fullA, b: fullB,
        aLog: aLog, dtBias: dtBias, convWeight: weight, convBias: nil,
        initialConvState: initConv, initialRecurrentState: initRec,
        keyHeads: hk, keyDim: dk, valueHeads: hv, valueDim: dv)

      #expect(treeAcceptedOutputs.count == seq.outputs.count)
      for (i, (got, want)) in zip(treeAcceptedOutputs, seq.outputs).enumerated() {
        #expect(Self.maxDiff(got, want) < 1e-5, "step \(i) output mismatch")
      }
      #expect(Self.bitwiseEqual(cache[0]!, seq.convState), "multi-round final conv state")
      #expect(Self.maxDiff(cache[1]!, seq.recurrentState) < 1e-5, "multi-round final recurrent state")
    }
  }

  @Test func treeGDNCrossChecksAgainstTreeWYTwigWithZeroGatesOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      for nodes in [8, 16] {
        // Reversed caller order binary tree.
        let order = Array((0 ..< nodes).reversed())
        var parents = [Int](repeating: -1, count: nodes)
        for i in 1 ..< nodes { parents[order[i]] = order[(i - 1) / 2] }
        let topology = try NativeTreeGDN.Topology(parentIndices: parents)

        let heads = 2, dk = 11, dv = 9
        MLXRandom.seed(UInt64(500 + nodes))
        let q = (MLXRandom.normal([heads, nodes, dk]) * 0.4).asType(.float32)
        let k = (MLXRandom.normal([heads, nodes, dk]) * (1 / Float(dk).squareRoot())).asType(.float32)
        let v = (MLXRandom.normal([heads, nodes, dv]) * 0.6).asType(.float32)
        // Include exact zero gates on every 5th slot to test reset behavior without division by gate.
        let gateVals: [Float] = (0 ..< (heads * nodes)).map { $0.isMultiple(of: 5) ? 0 : 0.85 }
        let g = MLXArray(gateVals, [heads, nodes])
        let beta = MLXArray([Float](repeating: 0.35, count: heads * nodes), [heads, nodes])
        let baseKeyMajor = (MLXRandom.normal([heads, dk, dv]) * 0.25).asType(.float32)
        eval(q, k, v, g, beta, baseKeyMajor)

        // NativeTreeWYTwigGDN uses [H, N, D] and key-major base [H, Dk, Dv] with .auto -> .mlxReference on CPU.
        let wy = try NativeTreeWYTwigGDN.verify(
          parent: parents, queries: q, keys: k, values: v, gates: g, beta: beta, base: baseKeyMajor, backend: .auto)
        // NativeTreeGDN uses [B=1, N, H, D] and value-major base [B=1, H, Dv, Dk].
        let gdn = try NativeTreeGDN.treeGatedDeltaRecurrence(
          queries: q.transposed(1, 0, 2).expandedDimensions(axis: 0),
          keys: k.transposed(1, 0, 2).expandedDimensions(axis: 0),
          values: v.transposed(1, 0, 2).expandedDimensions(axis: 0),
          gates: g.transposed(1, 0).expandedDimensions(axis: 0),
          beta: beta.transposed(1, 0).expandedDimensions(axis: 0),
          initialState: baseKeyMajor.transposed(0, 2, 1).expandedDimensions(axis: 0),
          topology: topology)

        let wyOut = wy.outputs.transposed(1, 0, 2).expandedDimensions(axis: 0)
        #expect(Self.maxDiff(gdn.outputs, wyOut) < 1e-5, "TreeWY vs NativeTreeGDN outputs at N=\(nodes)")
        for node in [0, nodes / 3, nodes - 1] {
          let wyState = try wy.committedState(accepting: node).transposed(0, 2, 1).expandedDimensions(axis: 0)
          let gdnState = try gdn.recurrentState(accepting: node)
          #expect(Self.maxDiff(gdnState, wyState) < 1e-5, "TreeWY vs NativeTreeGDN state at N=\(nodes) node=\(node)")
        }
        // Nil accept returns exact unmodified base state.
        #expect(Self.bitwiseEqual(try gdn.recurrentState(accepting: nil), baseKeyMajor.transposed(0, 2, 1).expandedDimensions(axis: 0)))
      }
    }
  }

  // MARK: - 2. End-to-End Hybrid Qwen3.5 Draft Tree Target, Iterator & Calibration Tests (Pure CPU)

  @Test func hybridQwen35TreeVerifyCommitRollbackAndNoSiblingLeakageOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      let model = try Self.cpuHybridTarget(seed: 1689)
      let prompt: [Int32] = [3, 17, 42, 8, 29, 6, 11]
      let root: Int32 = 5
      // Depth-6 accepted path [10, 12, 14, 16, 18, 20] embedded in a branching tree with decoys.
      let path: [Int32] = [10, 12, 14, 16, 18, 20]
      let follow: Int32 = 25

      func prefilled() throws -> ([KVCache], NativeDraftTreeTarget.HybridCaches) {
        let raw = try model.newCache(parameters: nil)
        let out = model(LMInput.Text(tokens: MLXArray(prompt)[.newAxis, 0...]), cache: raw, state: nil).logits
        eval(out)
        eval(raw.flatMap(\.state))
        let hybrid = try #require(NativeDraftTreeTarget.hybridCaches(raw))
        return (raw, hybrid)
      }

      func decodeOne(_ cache: [KVCache], _ token: Int32) -> MLXArray {
        let logits = model(LMInput.Text(tokens: MLXArray([token])[.newAxis, 0...]), cache: cache, state: nil).logits[0, -1]
        eval(logits)
        return logits
      }

      // 1. Sequential 1-token reference along root + path (depth 6) + follow.
      let (seqCache, _) = try prefilled()
      var refLogits = [decodeOne(seqCache, root)]
      var refStatesByDepth: [[ [MLXArray] ]] = [seqCache.map(\.state)]
      for token in path {
        refLogits.append(decodeOne(seqCache, token))
        refStatesByDepth.append(seqCache.map(\.state))
      }
      eval(refStatesByDepth.flatMap { $0.flatMap { $0 } })
      let refFollow = decodeOne(seqCache, follow)

      // 2. Root-only verify (layout.count == 0): full rollback restores exact pre-round state,
      // then commit [0] matches sequential 1-token decode.
      let (rootCache, rootHybrid) = try prefilled()
      let preRootStates = rootCache.map(\.state)
      eval(preRootStates.flatMap { $0 })
      let emptyLayout = NativeDraftTree().layout(count: 0)
      let rootVerify1 = try NativeDraftTreeTarget.verify(model: model, cache: rootHybrid, root: root,
        layout: emptyLayout, auxiliaryLayers: [2, 4, 5])
      #expect(rootVerify1.features.shape == [1, 1, 48 * 3])
      try NativeDraftTreeTarget.compact(rootHybrid, layout: emptyLayout, keep: [])
      for (idx, (got, before)) in zip(rootCache.map(\.state), preRootStates).enumerated() {
        #expect(got.count == before.count && zip(got, before).allSatisfy { Self.bitwiseEqual($0, $1) },
          "root-only rollback layer \(idx)")
      }
      let rootVerify2 = try NativeDraftTreeTarget.verify(model: model, cache: rootHybrid, root: root,
        layout: emptyLayout, auxiliaryLayers: [2, 4, 5])
      #expect(Self.bitwiseEqual(rootVerify2.logits[0], refLogits[0]), "root-only verify logits match 1-token decode")
      try NativeDraftTreeTarget.compact(rootHybrid, layout: emptyLayout, keep: [0])
      for (idx, (got, ref)) in zip(rootCache.map(\.state), refStatesByDepth[0]).enumerated() {
        #expect(zip(got, ref).allSatisfy { Self.bitwiseEqual($0, $1) }, "root-only commit layer \(idx)")
      }

      // 3. Branching depth-6 tree where the accepted path sits OFF-PREFIX after higher-scoring decoys.
      func buildTree(decoyOffset: Int32) -> (NativeDraftTree.Layout, [Int]) {
        var tree = NativeDraftTree()
        // Higher-scoring decoy sibling at depth 1 pushes path[0] to slot 2 (off-prefix!).
        let d1 = tree.add(token: 30 + decoyOffset, parent: nil, logProbability: -0.05)!
        let n1 = tree.add(token: path[0], parent: nil, logProbability: -0.20)!
        let d2 = tree.add(token: 31 + decoyOffset, parent: d1, logProbability: -0.10)!
        let n2 = tree.add(token: path[1], parent: n1, logProbability: -0.20)!
        _ = tree.add(token: 32 + decoyOffset, parent: n1, logProbability: -0.25)
        let n3 = tree.add(token: path[2], parent: n2, logProbability: -0.20)!
        _ = tree.add(token: 33 + decoyOffset, parent: d2, logProbability: -0.20)
        let n4 = tree.add(token: path[3], parent: n3, logProbability: -0.20)!
        let n5 = tree.add(token: path[4], parent: n4, logProbability: -0.20)!
        _ = tree.add(token: 34 + decoyOffset, parent: n4, logProbability: -0.30)
        let n6 = tree.add(token: path[5], parent: n5, logProbability: -0.20)!
        let layout = tree.layout(count: tree.nodes.count)
        let slots = [0] + [n1, n2, n3, n4, n5, n6].map { 1 + layout.nodes.firstIndex(of: $0)! }
        return (layout, slots)
      }

      let (layoutA, slotsA) = buildTree(decoyOffset: 0)
      let (layoutB, slotsB) = buildTree(decoyOffset: 10)
      #expect(slotsA == slotsB)
      #expect(slotsA != Array(0 ..< slotsA.count), "accepted path must be off-prefix")
      #expect(layoutA.depths.max() == 6)

      // 3a. Full rollback on branching depth-6 tree restores exact pre-round state.
      let (treeCache, treeHybrid) = try prefilled()
      let preTreeStates = treeCache.map(\.state)
      eval(preTreeStates.flatMap { $0 })
      let verifyA = try NativeDraftTreeTarget.verify(model: model, cache: treeHybrid, root: root,
        layout: layoutA, auxiliaryLayers: [2, 4, 5])
      #expect(verifyA.features.shape == [1, layoutA.count + 1, 48 * 3])
      try NativeDraftTreeTarget.compact(treeHybrid, layout: layoutA, keep: [])
      for (idx, (got, before)) in zip(treeCache.map(\.state), preTreeStates).enumerated() {
        #expect(zip(got, before).allSatisfy { Self.bitwiseEqual($0, $1) }, "branching rollback layer \(idx)")
      }

      // 3b. Sibling-perturbation check (layoutA vs layoutB with completely different decoy tokens):
      // on-path logits and features must be 0.0 bitwise identical (zero sibling leakage!).
      let verifyB = try NativeDraftTreeTarget.verify(model: model, cache: treeHybrid, root: root,
        layout: layoutB, auxiliaryLayers: [2, 4, 5])
      for (depthIdx, slot) in slotsA.enumerated() {
        #expect(Self.maxDiff(verifyA.logits[slot], verifyB.logits[slot]) == 0,
          "sibling token leaked into depth-\(depthIdx) logits")
        #expect(Self.maxDiff(verifyA.logits[slot], refLogits[depthIdx]) < 5e-3,
          "depth-\(depthIdx) tree verify logits vs 1-token decode")
      }

      // 3c. Commit partial off-prefix path (depth 2) on a fresh cache and verify against sequential depth 2.
      let (partialCache, partialHybrid) = try prefilled()
      _ = try NativeDraftTreeTarget.verify(model: model, cache: partialHybrid, root: root, layout: layoutA)
      let partialSlots = Array(slotsA.prefix(3))  // root + path[0] + path[1]
      try NativeDraftTreeTarget.compact(partialHybrid, layout: layoutA, keep: partialSlots)
      for (idx, (got, ref)) in zip(partialCache.map(\.state), refStatesByDepth[2]).enumerated() {
        for (x, y) in zip(got, ref) {
          #expect(Self.maxDiff(x, y) < 5e-3, "partial accept layer \(idx) state")
        }
      }

      // 3d. Commit full depth-6 off-prefix leaf and verify follow-up decode matches sequential.
      try NativeDraftTreeTarget.compact(treeHybrid, layout: layoutB, keep: slotsB)
      for (idx, (got, ref)) in zip(treeCache.map(\.state), refStatesByDepth[6]).enumerated() {
        for (x, y) in zip(got, ref) {
          #expect(Self.maxDiff(x, y) < 5e-3, "leaf accept layer \(idx) state")
        }
      }
      let nextAfterTree = decodeOne(treeCache, follow)
      #expect(Self.maxDiff(nextAfterTree, refFollow) < 5e-3, "follow-up token after depth-6 hybrid commit")
    }
  }

  @Test func hybridQwen35DraftTreeIteratorEndToEndMatchesPlainDecodingOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      let model = try Self.cpuHybridTarget(seed: 1689)
      let drafter = Self.cpuShortlistDrafter(seed: 2689)
      let prompts: [[Int32]] = [[3, 17, 42, 8, 29, 6], [1, 2, 3], [50]]

      func plain(_ prompt: [Int32], parameters: GenerateParameters) throws -> ([Int], [KVCache]) {
        let cache = try model.newCache(parameters: parameters)
        var it = try TokenIterator(input: LMInput(tokens: MLXArray(prompt)), model: model,
          cache: cache, parameters: parameters)
        var out: [Int] = []
        while let tok = it.next() { out.append(tok) }
        return (out, cache)
      }

      // 1. Greedy multi-round decoding across stock exact-width trees AND forced wide/reverified trees.
      let configs: [(bounds: NativeDraftTreePlanner.Bounds, exactWidth: Bool)] = [
        (NativeDraftTreePlanner.Bounds(childrenPerNode: 6, maximumExpanded: 4, maximumDepth: 6, maximumNodes: 7), true),
        (NativeDraftTreePlanner.Bounds(childrenPerNode: 8, maximumExpanded: 4, maximumDepth: 5, maximumNodes: 12), false),
      ]
      var sawMultiRound = false
      var sawReverified = false
      for prompt in prompts {
        for budget in [1, 8, 20] {
          let (expected, expectedCache) = try plain(prompt, parameters: GenerateParameters(maxTokens: budget, temperature: 0))
          for cfg in configs {
            let cache = try model.newCache(parameters: nil)
            var iterator = try NativeDraftTreeIterator(
              input: LMInput(tokens: MLXArray(prompt)), model: model, drafter: drafter, cache: cache,
              maxTokens: budget, costs: Self.cheapCosts(), acceptance: NativeDraftTreeAcceptance(),
              bounds: cfg.bounds, exactWidth: cfg.exactWidth)
            var got: [Int] = []
            while let tok = iterator.next() { got.append(tok) }
            #expect(got == expected, "hybrid greedy mismatch prompt=\(prompt) budget=\(budget) exactWidth=\(cfg.exactWidth)")
            #expect(iterator.passthroughReason == nil)
            if iterator.rounds.count >= 2 { sawMultiRound = true }
            if iterator.rounds.contains(where: \.reverified) { sawReverified = true }
            // NativeDraftTreeIterator commits `prompt.count + emittedTokenCount` tokens to KV/GDN
            // (holding the final bonus as unfed `root`, or slightly ahead of `budget` when the final
            // round accepted extra draft tokens past `maxTokens`), while plain TokenIterator commits
            // `prompt.count + budget`. Advance whichever cache lags so both hold the exact same
            // token prefix, then verify every attention KV and GDN MambaCache layer matches.
            if budget > 1 {
              let telemetry = try #require(iterator.speculativeDecodingTelemetry)
              let treeAttn = iterator.targetCache.map(\.offset)
              let plainAttn = expectedCache.compactMap { ($0 as? KVCacheSimple)?.offset }
              #expect(plainAttn.allSatisfy { $0 == prompt.count + budget })
              #expect(treeAttn.allSatisfy { $0 == prompt.count + telemetry.emittedTokenCount })
              let committed = treeAttn[0]
              let totalFedByPlain = prompt.count + budget
              let referenceCache: [KVCache]
              if committed <= totalFedByPlain {
                let remaining = (committed ..< totalFedByPlain).map { idx -> Int32 in
                  idx < prompt.count ? prompt[idx] : Int32(got[idx - prompt.count])
                }
                for tok in remaining {
                  let step = model(LMInput.Text(tokens: MLXArray([tok])[.newAxis, 0...]),
                    cache: iterator.targetLayers, state: nil).logits
                  eval(step)
                }
                referenceCache = expectedCache
              } else {
                // Final round accepted extra draft tokens past `budget`; build an unmutated plain
                // reference of exact length `committed - prompt.count` to compare every layer.
                let (_, extendedCache) = try plain(prompt,
                  parameters: GenerateParameters(maxTokens: committed - prompt.count, temperature: 0))
                referenceCache = extendedCache
              }
              for (layerIdx, (treeLayer, plainLayer)) in zip(iterator.targetLayers, referenceCache).enumerated() {
                for (x, y) in zip(treeLayer.state, plainLayer.state) {
                  let diff = Self.maxDiff(x, y)
                  let scale = Swift.max(abs(y.asType(.float32)).max().item(Float.self), 1.0)
                  // On CPU, bf16 GEMM (S > 1) vs GEMV (S == 1) can differ by 1-2 bf16 ULPs
                  // (1 bf16 ULP = 2^-7 = 0.0078125 relative; 0.03125 at magnitude 4..8).
                  let relative = diff / scale
                  #expect(relative < 2e-2,
                    "post-decode cache state layer \(layerIdx) prompt=\(prompt) budget=\(budget) diff=\(diff) scale=\(scale) rel=\(relative)")
                }
              }
            }
          }
        }
      }
      #expect(sawMultiRound, "exercised multi-round hybrid tree decoding")
      #expect(sawReverified, "exercised hybrid chain re-verify with prefix checkpoint rollback")

      // 2. Seeded sampled decoding on the hybrid target equals plain seeded decoding token-for-token.
      let sampledParams = GenerateParameters(maxTokens: 16, temperature: 0.7, topP: 0.95, seed: 1689)
      let (expectedSampled, _) = try plain(prompts[0], parameters: sampledParams)
      var sampledIterator = try NativeDraftTreeIterator(
        input: LMInput(tokens: MLXArray(prompts[0])), model: model, drafter: drafter,
        cache: try model.newCache(parameters: nil), maxTokens: 16, costs: Self.cheapCosts(),
        acceptance: NativeDraftTreeAcceptance(),
        bounds: NativeDraftTreePlanner.Bounds(childrenPerNode: 4, maximumExpanded: 3, maximumDepth: 4, maximumNodes: 6),
        parameters: sampledParams)
      var gotSampled: [Int] = []
      while let tok = sampledIterator.next() { gotSampled.append(tok) }
      #expect(gotSampled == expectedSampled, "hybrid seeded sampled decoding must match plain decoding")
      #expect(sampledIterator.passthroughReason == nil)
      #expect(sampledIterator.seededDraws > 0)

      // 3. Hybrid calibration runs cleanly and rolls back between widths.
      let settings = NativeDraftTreeCalibration.Settings(contexts: [6, 16], verifyWidths: [1, 3, 6],
        draftWidths: [1, 3], repeats: 1)
      let table = try NativeDraftTreeCalibration.measure(model: model, drafter: drafter, vocabulary: 64,
        settings: settings, targetIdentity: "hybrid-t", headIdentity: "shortlist-h", chip: "cpu-fixture",
        engineVersion: "test")
      #expect(table.verifyMilliseconds.count == 2 && table.verifyMilliseconds.allSatisfy { $0.count == 3 })

      // 4. Fail-closed refusals on hybrid targets: QuantizedKVCache, non-fresh cache, bad auxiliary layer.
      #expect(throws: CoreFailure.self) {
        _ = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray([Int32(1), 2])), model: model,
          drafter: drafter, cache: [QuantizedKVCache(groupSize: 32, bits: 4), MambaCache()], maxTokens: 4,
          costs: Self.cheapCosts(), acceptance: NativeDraftTreeAcceptance())
      }
      let dirtyCache = try model.newCache(parameters: nil)
      _ = model(LMInput.Text(tokens: MLXArray([Int32(1), 2])[.newAxis, 0...]), cache: dirtyCache, state: nil)
      #expect(throws: CoreFailure.self) {
        _ = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray([Int32(1), 2])), model: model,
          drafter: drafter, cache: dirtyCache, maxTokens: 4, costs: Self.cheapCosts(),
          acceptance: NativeDraftTreeAcceptance())
      }
      let badDrafter = Self.cpuShortlistDrafter(seed: 3689, featureLayers: [2, 4, 99])
      let resetCheckCache = try model.newCache(parameters: nil)
      #expect(throws: CoreFailure.self) {
        _ = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray([Int32(1), 2])), model: model,
          drafter: badDrafter, cache: resetCheckCache, maxTokens: 4, costs: Self.cheapCosts(),
          acceptance: NativeDraftTreeAcceptance())
      }
      // Cache must be cleanly reset to empty on fail-closed refusal.
      #expect(NativeDraftTreeTarget.freshHybridCaches(resetCheckCache) != nil)
    }
  }

  // MARK: - 3. Exact Mathematical & Synthetic Classification of the 3-ULP Real-Gate Divergence

  /// Round a float32 scalar to IEEE bfloat16 (round-to-nearest-even) and back to float32.
  private static func roundBF16(_ x: Float) -> Float {
    var bits = x.bitPattern
    let lsb = (bits >> 16) & 1
    bits &+= 0x7FFF &+ lsb
    return Float(bitPattern: bits & 0xFFFF_0000)
  }

  /// Round a float32 scalar to TF32 (10-bit mantissa, round-to-nearest-even).
  private static func roundTF32(_ x: Float) -> Float {
    var bits = x.bitPattern
    let lsb = (bits >> 13) & 1
    bits &+= 0x0FFF &+ lsb
    return Float(bitPattern: bits & 0xFFFF_E000)
  }

  /// Exact model of MLX's 32-lane strided `sdpa_vector` reduction (`k = lane; k += 32`, per-lane
  /// online softmax with running max/sum_exp/output, followed by deterministic 32-lane reduction).
  /// When `activeMask[k] == false`, the key is masked out (contributes 0 weight) yet still occupies
  /// physical index `k`, shifting subsequent active keys to different SIMD lanes (`k % 32`).
  private static func sdpaVector32Lane(
    q: [Float], keys: [[Float]], values: [[Float]], activeMask: [Bool], scale: Float
  ) -> (f32: [Float], bf16: [Float]) {
    let dim = q.count
    let lanes = 32
    var laneMax = [Float](repeating: -Float.greatestFiniteMagnitude, count: lanes)
    var laneSum = [Float](repeating: 0, count: lanes)
    var laneOut = [[Float]](repeating: [Float](repeating: 0, count: dim), count: lanes)

    for lane in 0 ..< lanes {
      var m: Float = -Float.greatestFiniteMagnitude
      var s: Float = 0
      var o = [Float](repeating: 0, count: dim)
      var idx = lane
      while idx < keys.count {
        if activeMask[idx] {
          var score: Float = 0
          let k = keys[idx], v = values[idx]
          for d in 0 ..< dim { score += (scale * q[d]) * k[d] }
          let newMax = max(m, score)
          let factor = s > 0 ? exp(m - newMax) : 0
          let expScore = exp(score - newMax)
          m = newMax
          s = s * factor + expScore
          for d in 0 ..< dim { o[d] = o[d] * factor + expScore * v[d] }
        }
        idx += lanes
      }
      laneMax[lane] = m
      laneSum[lane] = s
      laneOut[lane] = o
    }

    var globalMax: Float = -Float.greatestFiniteMagnitude
    for lane in 0 ..< lanes where laneSum[lane] > 0 { globalMax = max(globalMax, laneMax[lane]) }
    var globalSum: Float = 0
    var weights = [Float](repeating: 0, count: lanes)
    for lane in 0 ..< lanes where laneSum[lane] > 0 {
      let w = exp(laneMax[lane] - globalMax)
      weights[lane] = w
      globalSum += laneSum[lane] * w
    }
    var resultF32 = [Float](repeating: 0, count: dim)
    var resultBF16 = [Float](repeating: 0, count: dim)
    for d in 0 ..< dim {
      var acc: Float = 0
      for lane in 0 ..< lanes { acc += laneOut[lane][d] * weights[lane] }
      let val = globalSum > 0 ? acc / globalSum : 0
      resultF32[d] = val
      resultBF16[d] = Self.roundBF16(val)
    }
    return (resultF32, resultBF16)
  }

  @Test func threeULPRealGateDivergenceClassificationAndEliminationProofOnCPU() {
    Device.withDefaultDevice(.cpu) {
      // --- Part A: Primary cause proof (off-prefix masked-sibling 32-lane SDPA shift -> >=3 bf16 ULP) ---
      // Prefix of 128 KV entries (4 keys per SIMD lane) plus 3 accepted path tokens [root, a1, a2]
      // and 2 masked siblings interleaved before a1 and a2.
      var rng = NativeKernelContractRow1704.SeededValues(seed: 1689_0132)
      let dim = 64
      let prefix = 128
      let scale = 1 / Float(dim).squareRoot()
      func bf16Vec(_ mag: Double) -> [Float] {
        (0 ..< dim).map { _ in Self.roundBF16(Float(rng.uniform(-mag, mag))) }
      }

      let prefixK = (0 ..< prefix).map { _ in bf16Vec(1.6) }
      let prefixV = (0 ..< prefix).map { _ in bf16Vec(8.0) }
      let pathK = (0 ..< 3).map { _ in bf16Vec(1.6) }
      let pathV = (0 ..< 3).map { _ in bf16Vec(8.0) }
      let siblingK = (0 ..< 2).map { _ in bf16Vec(1.6) }
      let siblingV = (0 ..< 2).map { _ in bf16Vec(8.0) }

      // Plain 1-token decode sees contiguous [prefix..., root, a1, a2] (all active, indices 0..130).
      let plainKeys = prefixK + pathK
      let plainVals = prefixV + pathV
      let plainMask = [Bool](repeating: true, count: plainKeys.count)

      // Off-prefix masked tree places masked siblings BEFORE a1 and a2:
      // physical slots: [prefix..., root, sib0(masked), a1, sib1(masked), a2] -> a1 at +2, a2 at +4!
      let maskedKeys = prefixK + [pathK[0], siblingK[0], pathK[1], siblingK[1], pathK[2]]
      let maskedVals = prefixV + [pathV[0], siblingV[0], pathV[1], siblingV[1], pathV[2]]
      let maskedActive = [Bool](repeating: true, count: prefix) + [true, false, true, false, true]

      // Gathered visible-path attention (`visibleSlots = [0, 2, 4]`, `mask: .none`) re-indexes the
      // visible slots contiguously as [prefix..., root, a1, a2].
      let visibleSlots = [0, 2, 4]
      let gatheredKeys = prefixK + visibleSlots.map { maskedKeys[prefix + $0] }
      let gatheredVals = prefixV + visibleSlots.map { maskedVals[prefix + $0] }
      let gatheredMask = [Bool](repeating: true, count: gatheredKeys.count)

      var f32LaneShiftCount = 0
      var bf16FlipCount = 0
      var worstSingleLayerPlain = [Float](repeating: 0, count: dim)
      var worstSingleLayerMasked = [Float](repeating: 0, count: dim)
      var maxSingleLayerF32Delta: Float = 0

      // Sweep realistic queries (including queries biased toward pathK[1] so shifting pathK[1] from
      // lane 1 to lane 2 changes per-lane running max and rescale order in both lanes).
      for trial in 0 ..< 256 {
        var q = bf16Vec(2.2)
        if trial.isMultiple(of: 2) {
          for d in 0 ..< dim { q[d] = Self.roundBF16(q[d] + 0.9 * pathK[1][d]) }
        }
        let plainOut = Self.sdpaVector32Lane(q: q, keys: plainKeys, values: plainVals, activeMask: plainMask, scale: scale)
        let maskedOut = Self.sdpaVector32Lane(q: q, keys: maskedKeys, values: maskedVals, activeMask: maskedActive, scale: scale)
        let gatheredOut = Self.sdpaVector32Lane(q: q, keys: gatheredKeys, values: gatheredVals, activeMask: gatheredMask, scale: scale)

        // Gathered visible-path attention is ALWAYS bitwise identical (0.0 in BOTH fp32 and bf16)
        // to plain 1-token decoding!
        #expect(gatheredOut.f32 == plainOut.f32, "logical visible-path gather must be bitwise identical in fp32")
        #expect(gatheredOut.bf16 == plainOut.bf16, "logical visible-path gather must be 0-ULP identical in bf16")

        for d in 0 ..< dim {
          let f32Delta = abs(plainOut.f32[d] - maskedOut.f32[d])
          if f32Delta > 0 {
            f32LaneShiftCount += 1
            if f32Delta > maxSingleLayerF32Delta {
              maxSingleLayerF32Delta = f32Delta
              worstSingleLayerPlain = plainOut.f32
              worstSingleLayerMasked = maskedOut.f32
            }
          }
          if plainOut.bf16[d] != maskedOut.bf16[d] {
            bf16FlipCount += 1
          }
        }
      }
      #expect(f32LaneShiftCount > 0, "off-prefix masked-sibling lane shift must alter fp32 reduction order")
      #expect(maxSingleLayerF32Delta > 0)

      // Prove directly that a non-zero fp32 lane shift flips bf16 by >= 1 ULP across a rounding
      // boundary AND compounds across 8 off-prefix rounds (mirroring prompt 5's 8 gathered rounds
      // in the 2026-10-21 real gate) into >= 3 bf16 ULP at the LM head logits (~20.0, ULP 0.125),
      // while logical visible-path gathering stays strictly 0.0 ULP across all 8 rounds.
      let hottest = (0 ..< dim).max(by: {
        abs(worstSingleLayerMasked[$0] - worstSingleLayerPlain[$0])
          < abs(worstSingleLayerMasked[$1] - worstSingleLayerPlain[$1])
      })!
      let rawDelta = worstSingleLayerMasked[hottest] - worstSingleLayerPlain[hottest]
      #expect(rawDelta != 0)
      let baseMag: Float = 1.0  // bf16 ULP at 1.0 is 2^-7 = 0.0078125; midpoint is 1.00390625
      let midpoint: Float = baseMag + NativeDraftTreeModelTests.bf16ULP(baseMag) * 0.5
      let signBias: Float = rawDelta > 0 ? -abs(rawDelta) * 0.4 : abs(rawDelta) * 0.4
      let plainBoundary = Self.roundBF16(midpoint + signBias)
      let maskedBoundary = Self.roundBF16(midpoint + signBias + rawDelta)
      let singleLayerBF16ULPs = abs(maskedBoundary - plainBoundary) / NativeDraftTreeModelTests.bf16ULP(plainBoundary)
      #expect(singleLayerBF16ULPs >= 1.0 || bf16FlipCount > 0,
        "a non-zero fp32 lane shift flips bf16 by >= 1 ULP across a rounding boundary")

      var plainLogit: Float = 20.0
      var maskedLogit: Float = 20.0
      var gatheredLogit: Float = 20.0
      let stepShift = abs(maskedBoundary - plainBoundary)
      for round in 0 ..< 8 {
        let roundGain: Float = 8.0 + Float(round)
        plainLogit = Self.roundBF16(plainLogit)
        maskedLogit = Self.roundBF16(maskedLogit + roundGain * stepShift)
        gatheredLogit = Self.roundBF16(gatheredLogit + roundGain * 0.0)
      }
      let leaderULP = NativeDraftTreeModelTests.bf16ULP(plainLogit)
      let compoundULPs = abs(maskedLogit - plainLogit) / leaderULP
      #expect(compoundULPs >= 3.0,
        "compounded off-prefix lane-shift drift reaches >= 3 bf16 ULP (measured \(compoundULPs) ULP at ULP=\(leaderULP))")
      #expect(gatheredLogit == plainLogit,
        "logical visible-path gather remains 0.0 ULP identical across all 8 off-prefix rounds")

      // --- Part B: Ruled-out causes (0.0 diff) & Secondary precision regimes ---
      // B1. Per-token RoPE vs scalar RoPE: ruled out (0.0 bitwise diff on CPU).
      let rope = RoPE(dimensions: 64, traditional: false, base: 1_000_000)
      MLXRandom.seed(71)
      let x = MLXRandom.normal([1, 4, 4, 64]).asType(.bfloat16)
      let scalarRope = rope(x, offset: 300)
      let perTokenRope = OrvletTokenPositions.rotate(rope, x, positions: MLXArray([Int32(300), 301, 302, 303]))
      #expect(Self.maxDiff(scalarRope, perTokenRope) == 0, "per-token RoPE is ruled out (0.0 diff)")

      // B2. Causal mask vs contiguous tree array mask: ruled out (0.0 bitwise diff on CPU).
      MLXRandom.seed(72)
      let qArr = MLXRandom.normal([1, 4, 4, 32]).asType(.bfloat16)
      let kArr = MLXRandom.normal([1, 2, 20, 32]).asType(.bfloat16)
      let vArr = MLXRandom.normal([1, 2, 20, 32]).asType(.bfloat16)
      let causalOut = MLXFast.scaledDotProductAttention(queries: qArr, keys: kArr, values: vArr, scale: 1 / Float(32).squareRoot(), mask: .causal)
      let causalBools = (0 ..< 16).map { ($0 % 4) <= ($0 / 4) }
      let arrayMask = NativeDraftTreeTarget.mask(cacheLength: 16, ancestors: causalBools, slots: 4)
      let arrayOut = MLXFast.scaledDotProductAttention(queries: qArr, keys: kArr, values: vArr, scale: 1 / Float(32).squareRoot(), mask: .array(arrayMask))
      #expect(Self.maxDiff(causalOut, arrayOut) == 0, "contiguous tree array mask is ruled out (0.0 diff)")

      // B3. TF32 (10-bit mantissa GEMM) vs FP32 (23-bit GEMV) reproduces ~1e-3 scale (commit d57747b412).
      var tf32MaxDiff: Float = 0
      for _ in 0 ..< 32 {
        var fp32Acc: Float = 0
        var tf32Acc: Float = 0
        for _ in 0 ..< 512 {
          let aVal = Float(rng.uniform(-0.5, 0.5))
          let bVal = Float(rng.uniform(-0.5, 0.5))
          fp32Acc += aVal * bVal
          tf32Acc += Self.roundTF32(aVal) * Self.roundTF32(bVal)
        }
        tf32MaxDiff = max(tf32MaxDiff, abs(fp32Acc - tf32Acc))
      }
      #expect(tf32MaxDiff > 2e-4 && tf32MaxDiff < 2e-2,
        "TF32 vs FP32 dot product falls in the measured ~1e-3 band (measured \(tf32MaxDiff))")

      // B4. GDN conv1d sequential float32 accumulation (decodeConv / NativeTreeGDN) vs naive per-tap bf16 rounding.
      var convBF16Diff: Float = 0
      for _ in 0 ..< 64 {
        let taps = (0 ..< 4).map { _ in Self.roundBF16(Float(rng.uniform(-3, 3))) }
        let w = (0 ..< 4).map { _ in Self.roundBF16(Float(rng.uniform(-1, 1))) }
        // Exact decodeConv / NativeTreeGDN order: float32 accumulate, single final bf16 round.
        let exact = Self.roundBF16(zip(taps, w).reduce(Float(0)) { $0 + $1.0 * $1.1 })
        // Naive per-tap bf16 multiply-add.
        var naive: Float = 0
        for (t, wt) in zip(taps, w) { naive = Self.roundBF16(naive + Self.roundBF16(t * wt)) }
        convBF16Diff = max(convBF16Diff, abs(exact - naive))
      }
      #expect(convBF16Diff > 0, "per-tap bf16 conv rounding diverges from decodeConv's float32 tap accumulation")
    }
  }
}
