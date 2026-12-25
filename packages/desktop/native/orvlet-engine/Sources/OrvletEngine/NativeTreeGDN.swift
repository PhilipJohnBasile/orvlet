// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Ancestor-only causal depthwise conv1d and float32 GatedDeltaNet recurrence over arbitrary
/// rooted draft trees, with transactional commit and rollback for hybrid target caches
/// (specs/orvlet-engine-dynamic-draft-trees.md, "Tree GatedDeltaNet state (row 1689)").
///
/// Every node computes its `K`-tap conv window and GDN recurrent state strictly along its
/// root-to-node ancestor chain — never from batch-adjacent siblings — regardless of caller slot
/// ordering, node count, tree depth, or compute device (CPU or GPU).
enum NativeTreeGDN {
  enum InvalidInput: Error, Equatable {
    case emptyTree
    case invalidTree
    case invalidDepths
    case invalidKernelSize
    case invalidTensors
    case invalidCommitNode
  }

  /// Arbitrary rooted tree of `N >= 1` nodes in any caller index order (`-1` marks the unique root).
  struct Topology: Sendable, Equatable {
    /// Caller-supplied parent index per caller node (`-1` for the root).
    let parentIndices: [Int]
    /// BFS topological order: `order[topo]` is the caller index.
    let order: [Int]
    /// Inverse mapping: `index[caller]` is the topological index.
    let index: [Int]
    /// Parent index in topological space (`-1` for topological index 0).
    let topologicalParent: [Int]
    /// Root distance per caller node (`0` for the root, `depths[parent] + 1` for children).
    let depths: [Int]

    var count: Int { parentIndices.count }
    var root: Int { order[0] }

    init(parentIndices: [Int], depths expectedDepths: [Int]? = nil) throws {
      guard !parentIndices.isEmpty else { throw InvalidInput.emptyTree }
      let roots = parentIndices.indices.filter { parentIndices[$0] == -1 }
      guard roots.count == 1,
        parentIndices.indices.allSatisfy({
          parentIndices[$0] == -1 || (parentIndices.indices.contains(parentIndices[$0]) && parentIndices[$0] != $0)
        })
      else { throw InvalidInput.invalidTree }

      var children = [[Int]](repeating: [], count: parentIndices.count)
      for node in parentIndices.indices where parentIndices[node] >= 0 {
        children[parentIndices[node]].append(node)
      }

      var sorted = [roots[0]]
      sorted.reserveCapacity(parentIndices.count)
      var depthByCaller = [Int](repeating: 0, count: parentIndices.count)
      var cursor = 0
      while cursor < sorted.count {
        let current = sorted[cursor]
        for child in children[current] {
          depthByCaller[child] = depthByCaller[current] + 1
          sorted.append(child)
        }
        cursor += 1
      }
      guard sorted.count == parentIndices.count else { throw InvalidInput.invalidTree }
      if let expectedDepths {
        guard expectedDepths == depthByCaller else { throw InvalidInput.invalidDepths }
      }

      var inverse = [Int](repeating: 0, count: parentIndices.count)
      for (topo, caller) in sorted.enumerated() {
        inverse[caller] = topo
      }
      self.parentIndices = parentIndices
      self.order = sorted
      self.index = inverse
      self.topologicalParent = sorted.map { caller in
        let parent = parentIndices[caller]
        return parent < 0 ? -1 : inverse[parent]
      }
      self.depths = depthByCaller
    }

    /// Inclusive root-to-node path in caller indices (`[root, ..., callerNode]`).
    func path(to callerNode: Int) throws -> [Int] {
      guard parentIndices.indices.contains(callerNode) else { throw InvalidInput.invalidCommitNode }
      var reversed: [Int] = []
      var current = callerNode
      while current >= 0 {
        reversed.append(current)
        current = parentIndices[current]
      }
      return reversed.reversed()
    }

    /// Per caller node, the `kernelSize` row indices into `concatenated([convState, projected], axis: 1)`
    /// (oldest tap first, the node's own row last), strictly along its root-to-node ancestor chain.
    func convWindowIndices(kernelSize: Int) throws -> [[Int32]] {
      guard kernelSize >= 1 else { throw InvalidInput.invalidKernelSize }
      let stateWidth = kernelSize - 1
      var windows = [[Int32]](repeating: [], count: count)
      for caller in order {
        let parent = parentIndices[caller]
        let earlier: [Int32] =
          parent < 0
          ? (0 ..< stateWidth).map(Int32.init)
          : Array(windows[parent].dropFirst())
        windows[caller] = earlier + [Int32(stateWidth + caller)]
      }
      return windows
    }
  }

  /// Result of a tree causal depthwise conv1d pass, retaining per-slot post-step conv states and
  /// the immutable pre-round state for commit or rollback.
  struct ConvResult {
    /// Pre-activation conv output `[B, N, C]` in caller order.
    let convPre: MLXArray
    /// Activated output `[B, N, C]` (`silu(convPre)` when `applySiLU == true`, else `convPre`).
    let convOut: MLXArray
    /// Post-step conv cache state per caller slot `[B, N, K - 1, C]`.
    let slotConvStates: MLXArray
    /// Immutable pre-round conv cache state `[B, K - 1, C]`.
    let preRoundConvState: MLXArray
    let topology: Topology

    /// Committed conv state `[B, K - 1, C]` for `node`, or the unmodified pre-round state on nil.
    func convState(accepting node: Int?) throws -> MLXArray {
      guard let node else { return preRoundConvState }
      guard topology.parentIndices.indices.contains(node) else { throw InvalidInput.invalidCommitNode }
      return contiguous(slotConvStates[0..., node, 0..., 0...])
    }
  }

  /// Result of a tree GatedDeltaNet recurrence pass, retaining per-slot recurrent states and the
  /// immutable pre-round state for commit or rollback.
  struct RecurrenceResult {
    /// Recurrence output `[B, N, Hv, Dv]` in caller order.
    let outputs: MLXArray
    /// Post-step float32 recurrent state per caller slot `[N, B, Hv, Dv, Dk]`.
    let slotStates: MLXArray
    /// Immutable pre-round float32 recurrent state `[B, Hv, Dv, Dk]`.
    let preRoundRecurrentState: MLXArray
    let topology: Topology

    /// Committed float32 recurrent state `[B, Hv, Dv, Dk]` for `node`, or the unmodified pre-round
    /// state on nil.
    func recurrentState(accepting node: Int?) throws -> MLXArray {
      guard let node else { return preRoundRecurrentState }
      guard topology.parentIndices.indices.contains(node) else { throw InvalidInput.invalidCommitNode }
      return contiguous(slotStates[node])
    }
  }

  /// Committed (or rolled-back) hybrid GDN layer state after one speculative round.
  struct CommittedState {
    let conv: MLXArray
    let recurrent: MLXArray
    /// Accepted root-to-leaf path in caller indices, or empty on rollback.
    let acceptedPath: [Int]
  }

  /// Combined tree causal conv1d + GatedDeltaNet recurrence verification result with transactional
  /// commit and rollback into a `MambaCache`.
  struct LayerVerification {
    let conv: ConvResult
    let recurrence: RecurrenceResult
    var outputs: MLXArray { recurrence.outputs }
    var topology: Topology { recurrence.topology }

    func commit(accepting node: Int?) throws -> CommittedState {
      let convState = try conv.convState(accepting: node)
      let recState = try recurrence.recurrentState(accepting: node)
      let path = try node.map { try topology.path(to: $0) } ?? []
      return CommittedState(conv: convState, recurrent: recState, acceptedPath: path)
    }

    /// Commits the accepted leaf's `(conv, recurrent)` state into `cache` (advancing by path
    /// length), or restores exact pre-round `(conv, recurrent)` state when `node == nil`.
    func apply(to cache: MambaCache, accepting node: Int?) throws {
      let committed = try commit(accepting: node)
      cache.orvletSaveSpeculativeCheckpoints([], advancedBy: nil)
      cache[0] = committed.conv
      cache[1] = committed.recurrent
      if !committed.acceptedPath.isEmpty {
        cache.advance(committed.acceptedPath.count)
      }
    }
  }

  /// Computes causal depthwise conv1d over an arbitrary draft tree, gathering each node's `K`-tap
  /// window strictly along its root-to-node ancestor chain. Accumulates taps sequentially in
  /// float32 before a single final cast, matching `Qwen35GatedDeltaNet.decodeConv` bit for bit.
  static func treeCausalConv1d(
    projected: MLXArray,
    convState: MLXArray,
    weight: MLXArray,
    bias: MLXArray? = nil,
    topology: Topology,
    applySiLU: Bool = true
  ) throws -> ConvResult {
    guard projected.ndim == 3, projected.dim(0) > 0, projected.dim(1) == topology.count, projected.dim(2) > 0 else {
      throw InvalidInput.invalidTensors
    }
    let batch = projected.dim(0)
    let nodes = projected.dim(1)
    let channels = projected.dim(2)
    let weight2D: MLXArray
    if weight.ndim == 3, weight.dim(0) == channels, weight.dim(2) == 1 {
      weight2D = weight[0..., 0..., 0]
    } else if weight.ndim == 2, weight.dim(0) == channels {
      weight2D = weight
    } else {
      throw InvalidInput.invalidTensors
    }
    let kernelSize = weight2D.dim(1)
    guard kernelSize >= 1 else { throw InvalidInput.invalidKernelSize }
    guard convState.shape == [batch, kernelSize - 1, channels] else {
      throw InvalidInput.invalidTensors
    }
    if let bias, bias.shape != [channels] {
      throw InvalidInput.invalidTensors
    }

    let windows = try topology.convWindowIndices(kernelSize: kernelSize)
    let convInput = kernelSize > 1 ? concatenated([convState, projected], axis: 1) : projected
    let gathered = convInput[0..., MLXArray(windows.flatMap { $0 }), 0...]
      .reshaped(batch, nodes, kernelSize, channels)

    var acc = gathered[0..., 0..., 0, 0...].asType(.float32) * weight2D[0..., 0].asType(.float32)
    for tap in 1 ..< kernelSize {
      acc = acc + gathered[0..., 0..., tap, 0...].asType(.float32) * weight2D[0..., tap].asType(.float32)
    }
    if let bias {
      acc = acc + bias.asType(.float32)
    }
    let convPre = acc.asType(projected.dtype)
    let convOut = applySiLU ? silu(convPre) : convPre
    let slotConvStates =
      kernelSize > 1
      ? contiguous(gathered[0..., 0..., 1..., 0...])
      : MLXArray.zeros([batch, nodes, 0, channels], dtype: projected.dtype)
    return ConvResult(
      convPre: convPre, convOut: convOut, slotConvStates: slotConvStates,
      preRoundConvState: convState, topology: topology)
  }

  /// Scalar decay `g` matching `Qwen35`'s `computeGatedDeltaG(aLog, a, dtBias)` in float32.
  static func decayGate(aLog: MLXArray, a: MLXArray, dtBias: MLXArray) -> MLXArray {
    let decay = -exp(aLog.asType(.float32)) * softplus(a.asType(.float32) + dtBias.asType(.float32))
    return exp(decay)
  }

  /// Computes exact float32 GatedDeltaNet recurrence over an arbitrary draft tree in topological
  /// order so every node starts strictly from its parent's state (never from a sibling). Supports
  /// GQA head expansion (`Hv % Hk == 0`), zero gates, and arbitrary head dimensions on CPU and GPU.
  static func treeGatedDeltaRecurrence(
    queries: MLXArray,
    keys: MLXArray,
    values: MLXArray,
    gates: MLXArray,
    beta: MLXArray,
    initialState: MLXArray? = nil,
    topology: Topology
  ) throws -> RecurrenceResult {
    guard queries.ndim == 4, keys.shape == queries.shape, values.ndim == 4,
      queries.dim(0) > 0, queries.dim(1) == topology.count, queries.dim(2) > 0, queries.dim(3) > 0,
      values.dim(0) == queries.dim(0), values.dim(1) == queries.dim(1),
      values.dim(2) > 0, values.dim(3) > 0, values.dim(2).isMultiple(of: queries.dim(2)),
      gates.shape == [queries.dim(0), topology.count, values.dim(2)],
      beta.shape == gates.shape
    else { throw InvalidInput.invalidTensors }

    let batch = queries.dim(0)
    let nodes = topology.count
    let keyHeads = queries.dim(2)
    let keyDim = queries.dim(3)
    let valueHeads = values.dim(2)
    let valueDim = values.dim(3)
    let baseState: MLXArray
    if let initialState {
      guard initialState.shape == [batch, valueHeads, valueDim, keyDim] else {
        throw InvalidInput.invalidTensors
      }
      baseState = initialState.dtype == .float32 ? initialState : initialState.asType(.float32)
    } else {
      baseState = MLXArray.zeros([batch, valueHeads, valueDim, keyDim], dtype: .float32)
    }

    let repeatFactor = valueHeads / keyHeads
    let qExpanded = repeatFactor > 1 ? repeated(queries, count: repeatFactor, axis: -2) : queries
    let kExpanded = repeatFactor > 1 ? repeated(keys, count: repeatFactor, axis: -2) : keys
    let gatesF32 = gates.dtype == .float32 ? gates : gates.asType(.float32)
    let betaF32 = beta.dtype == .float32 ? beta : beta.asType(.float32)

    var slotStatesByCaller = [MLXArray?](repeating: nil, count: nodes)
    var outputsByCaller = [MLXArray?](repeating: nil, count: nodes)
    for caller in topology.order {
      let parentCaller = topology.parentIndices[caller]
      let parentState = parentCaller < 0 ? baseState : slotStatesByCaller[parentCaller]!
      let qNode = qExpanded[0..., caller, 0..., 0...]
      let kNode = kExpanded[0..., caller, 0..., 0...]
      let vNode = values[0..., caller, 0..., 0...]
      let gNode = gatesF32[0..., caller, 0...]
      let bNode = betaF32[0..., caller, 0...]

      let decayed = parentState * expandedDimensions(gNode, axes: [2, 3])
      let kvMem = (decayed * expandedDimensions(kNode, axis: -2)).sum(axis: -1)
      let delta = (vNode - kvMem) * expandedDimensions(bNode, axis: -1)
      let nextState = decayed + expandedDimensions(kNode, axis: -2) * expandedDimensions(delta, axis: -1)
      let yNode = (nextState * expandedDimensions(qNode, axis: -2)).sum(axis: -1).asType(queries.dtype)

      slotStatesByCaller[caller] = nextState
      outputsByCaller[caller] = yNode
    }

    let outputs = stacked(outputsByCaller.map { $0! }, axis: 1)
    let slotStates = stacked(slotStatesByCaller.map { $0! }, axis: 0)
    return RecurrenceResult(
      outputs: outputs, slotStates: slotStates, preRoundRecurrentState: baseState, topology: topology)
  }

  /// End-to-end single GDN layer tree verification: causal depthwise conv1d + SiLU + Q/K/V split
  /// + Q/K RMS normalization with Qwen3.5 inverse-sqrt scaling + float32 GatedDeltaNet recurrence.
  static func verifyLayer(
    projectedQKV: MLXArray,
    a: MLXArray,
    b: MLXArray,
    aLog: MLXArray,
    dtBias: MLXArray,
    convWeight: MLXArray,
    convBias: MLXArray? = nil,
    convState: MLXArray,
    recurrentState: MLXArray?,
    keyHeads: Int,
    keyDim: Int,
    valueHeads: Int,
    valueDim: Int,
    topology: Topology
  ) throws -> LayerVerification {
    let keyWidth = keyHeads * keyDim
    let valueWidth = valueHeads * valueDim
    guard keyHeads > 0, keyDim > 0, valueHeads > 0, valueDim > 0, valueHeads.isMultiple(of: keyHeads),
      projectedQKV.ndim == 3, projectedQKV.dim(2) == 2 * keyWidth + valueWidth,
      a.shape == [projectedQKV.dim(0), topology.count, valueHeads],
      b.shape == a.shape, aLog.shape == [valueHeads], dtBias.shape == [valueHeads]
    else { throw InvalidInput.invalidTensors }

    let conv = try treeCausalConv1d(
      projected: projectedQKV, convState: convState, weight: convWeight, bias: convBias,
      topology: topology, applySiLU: true)
    let batch = projectedQKV.dim(0)
    let nodes = topology.count
    let parts = MLX.split(conv.convOut, indices: [keyWidth, 2 * keyWidth], axis: -1)
    let q = parts[0].reshaped(batch, nodes, keyHeads, keyDim)
    let k = parts[1].reshaped(batch, nodes, keyHeads, keyDim)
    let v = parts[2].reshaped(batch, nodes, valueHeads, valueDim)

    let dtype = q.dtype
    let invScale = pow(Float(keyDim), -0.5)
    let qNormed = MLXArray(pow(invScale, 2)).asType(dtype) * MLXFast.rmsNorm(q, weight: MLXArray.mlxNone, eps: 1e-6)
    let kNormed = MLXArray(invScale).asType(dtype) * MLXFast.rmsNorm(k, weight: MLXArray.mlxNone, eps: 1e-6)
    let gates = decayGate(aLog: aLog, a: a, dtBias: dtBias)
    let beta = sigmoid(b).asType(.float32)

    let recurrence = try treeGatedDeltaRecurrence(
      queries: qNormed, keys: kNormed, values: v, gates: gates, beta: beta,
      initialState: recurrentState, topology: topology)
    return LayerVerification(conv: conv, recurrence: recurrence)
  }
}
