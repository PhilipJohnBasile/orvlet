// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX

enum NativeTreeWYTwigGDN {
  enum InvalidInput: Error, Equatable {
    case unsupportedNodeCount
    case invalidTree
    case invalidTensors
    case invalidCommitNode
  }

  static let nodeBudgets = [8, 16, 32, 64]

  struct Topology {
    /// Topological index to caller index, and its inverse.
    let order: [Int32]
    let index: [Int32]
    let parent: [Int32]

    init(parent: [Int]) throws {
      guard nodeBudgets.contains(parent.count) else { throw InvalidInput.unsupportedNodeCount }
      let roots = parent.indices.filter { parent[$0] == -1 }
      guard roots.count == 1, parent.indices.allSatisfy({
        parent[$0] == -1 || (parent.indices.contains(parent[$0]) && parent[$0] != $0)
      }) else { throw InvalidInput.invalidTree }
      var children = [[Int32]](repeating: [], count: parent.count)
      for node in parent.indices where parent[node] >= 0 {
        children[parent[node]].append(Int32(node))
      }

      var sorted = [Int32(roots[0])]
      var next = 0
      while next < sorted.count {
        sorted.append(contentsOf: children[Int(sorted[next])])
        next += 1
      }
      guard sorted.count == parent.count else { throw InvalidInput.invalidTree }

      var inverse = [Int32](repeating: 0, count: parent.count)
      for (node, original) in sorted.enumerated() {
        inverse[Int(original)] = Int32(node)
      }
      order = sorted
      index = inverse
      self.parent = sorted.map { original in
        let ancestor = parent[Int(original)]
        return ancestor < 0 ? -1 : inverse[ancestor]
      }
    }

    /// Inclusive path in child-to-root order.
    func path(from node: Int) -> [Int] {
      var path = [node]
      var ancestor = Int(parent[node])
      while ancestor >= 0 {
        path.append(ancestor)
        ancestor = Int(parent[ancestor])
      }
      return path
    }
  }

  struct Verification {
    let outputs: MLXArray
    private let keys: MLXArray
    private let pseudo: MLXArray
    private let gates: MLXArray
    private let base: MLXArray
    private let topology: Topology

    fileprivate init(outputs: MLXArray, keys: MLXArray, pseudo: MLXArray, gates: MLXArray,
      base: MLXArray, topology: Topology)
    {
      self.outputs = outputs
      self.keys = keys
      self.pseudo = pseudo
      self.gates = gates
      self.base = base
      self.topology = topology
    }

    /// A single key-major state [H, Dk, Dv]. The caller publishes it if the round is accepted.
    func committedState(accepting node: Int?) throws -> MLXArray {
      guard let node else { return base }
      guard topology.index.indices.contains(node) else { throw InvalidInput.invalidCommitNode }
      let path = topology.path(from: Int(topology.index[node]))
      let indices = MLXArray(path.map(Int32.init))
      let (weights, baseWeight) = pathWeights(path, gates: gates)
      let weighted = pseudo.take(indices, axis: 1) * stacked(weights, axis: 1).expandedDimensions(axis: -1)
      let keyRows = keys.take(indices, axis: 1)
      // MLX's float32 matmul accumulates with reduced precision on the GPU (measured
      // 2.3e-4 absolute error on a 64-node chain), so reconstruct the committed state
      // in float64 on the CPU and round back to float32. This is one [H, Dk, Dv]
      // tensor per accepted round, so the CPU pass is negligible next to a forward.
      return Device.withDefaultDevice(.cpu) {
        (base.asType(.float64) * baseWeight.asType(.float64).reshaped([base.dim(0), 1, 1])
          + matmul(keyRows.asType(.float64).transposed(0, 2, 1), weighted.asType(.float64)))
          .asType(.float32)
      }
    }
  }

  struct StateMemory {
    let snapshotBytes: Int
    let factorBytes: Int

    var reduction: Double { Double(snapshotBytes) / Double(factorBytes) }
  }

  /// Per-round retained state. The base state, ordinary inputs and outputs are common to both paths.
  static func stateMemory(heads: Int, nodes: Int, keyWidth: Int, valueWidth: Int) -> StateMemory {
    StateMemory(
      snapshotBytes: 4 * heads * nodes * keyWidth * valueWidth,
      factorBytes: 4 * heads * nodes * (keyWidth + valueWidth + 1) + 4 * 3 * nodes)
  }

  enum Backend {
    case auto
    case mlxReference
    case metal
  }

  /// `base` is key-major and `queries`, `keys` and `values` are head/node/feature-major.
  /// The verifier keeps the committed state immutable, including when the GPU work is evaluated lazily.
  static func verify(parent: [Int], queries: MLXArray, keys: MLXArray, values: MLXArray,
    gates: MLXArray, beta: MLXArray, base: MLXArray, backend: Backend = .auto) throws -> Verification
  {
    let topology = try Topology(parent: parent)
    guard keys.ndim == 3, values.ndim == 3, queries.shape == keys.shape,
      keys.dim(0) > 0, keys.dim(1) == parent.count, keys.dim(2) > 0, values.dim(2) > 0,
      values.dim(0) == keys.dim(0), values.dim(1) == keys.dim(1),
      base.shape == [keys.dim(0), keys.dim(2), values.dim(2)],
      gates.shape == [keys.dim(0), parent.count], beta.shape == gates.shape,
      [queries, keys, values, gates, beta, base].allSatisfy({ $0.dtype == .float32 })
    else { throw InvalidInput.invalidTensors }

    let order = MLXArray(topology.order)
    let k = keys.take(order, axis: 1)
    let q = queries.take(order, axis: 1)
    let v = values.take(order, axis: 1)
    let g = gates.take(order, axis: 1)
    let b = beta.take(order, axis: 1)
    let resolvedBackend: Backend =
      backend == .auto ? (Device.defaultDevice().deviceType == .gpu ? .metal : .mlxReference) : backend
    let outputs: MLXArray
    let pseudo: MLXArray
    switch resolvedBackend {
    case .mlxReference, .auto:
      let (sortedOutputs, solved) = reference(topology: topology, q: q, k: k, v: v, g: g, b: b, base: base)
      outputs = sortedOutputs.take(MLXArray(topology.index), axis: 1)
      pseudo = solved
    case .metal:
      let parents = MLXArray(topology.parent)
      pseudo = dispatch(k: k, vectors: v, g: g, b: b, base: base, parents: parents, order: order,
        pseudo: v, solve: true)
      outputs = dispatch(k: k, vectors: q, g: g, b: b, base: base, parents: parents, order: order,
        pseudo: pseudo, solve: false)
    }

    return Verification(outputs: outputs, keys: k, pseudo: pseudo, gates: g, base: base, topology: topology)
  }

  private static func pathWeights(_ path: [Int], gates: MLXArray) -> ([MLXArray], MLXArray) {
    var product = MLXArray.ones([gates.dim(0)], dtype: .float32)
    var weights: [MLXArray] = []
    for node in path {
      weights.append(product)
      product = product * gates[0..., node]
    }
    return (weights, product)
  }

  private static func reference(topology: Topology, q: MLXArray, k: MLXArray, v: MLXArray,
    g: MLXArray, b: MLXArray, base: MLXArray) -> (MLXArray, MLXArray)
  {
    // As in committedState, MLX's float32 matmul accumulates with reduced precision
    // on the GPU, so the base projections are computed in float64 on the CPU.
    let kBase = Device.withDefaultDevice(.cpu) {
      matmul(k.asType(.float64), base.asType(.float64)).asType(.float32)
    }
    let qBase = Device.withDefaultDevice(.cpu) {
      matmul(q.asType(.float64), base.asType(.float64)).asType(.float32)
    }
    var pseudo: [MLXArray] = []
    var outputs: [MLXArray] = []
    for node in topology.parent.indices {
      let path = topology.path(from: node)
      let (weights, baseWeight) = pathWeights(path, gates: g)
      let key = k[0..., node, 0...]
      let query = q[0..., node, 0...]
      let baseColumn = baseWeight.expandedDimensions(axis: -1)
      var residual = v[0..., node, 0...] - baseColumn * kBase[0..., node, 0...]
      for (ancestor, weight) in zip(path.dropFirst(), weights.dropFirst()) {
        let inner = (key * k[0..., ancestor, 0...]).sum(axis: -1)
        residual = residual - (weight * inner).expandedDimensions(axis: -1) * pseudo[ancestor]
      }
      let u = b[0..., node].expandedDimensions(axis: -1) * residual
      pseudo.append(u)
      var output = baseColumn * qBase[0..., node, 0...]
      for (ancestor, weight) in zip(path, weights) {
        let inner = (query * k[0..., ancestor, 0...]).sum(axis: -1)
        output = output + (weight * inner).expandedDimensions(axis: -1) * pseudo[ancestor]
      }
      // Release the evaluated row's temporary MLX graph before constructing the next row.
      eval(u, output)
      outputs.append(output)
    }
    return (stacked(outputs, axis: 1), stacked(pseudo, axis: 1))
  }

  private static func dispatch(k: MLXArray, vectors: MLXArray, g: MLXArray, b: MLXArray,
    base: MLXArray, parents: MLXArray, order: MLXArray, pseudo: MLXArray, solve: Bool) -> MLXArray
  {
    let groupWidth = 64
    return kernel([k, vectors, g, b, base, parents, order, pseudo],
      template: [("N", k.dim(1)), ("DK", k.dim(2)), ("DV", base.dim(2)), ("SOLVE", solve ? 1 : 0)],
      grid: (groupWidth, solve ? 1 : k.dim(1), k.dim(0)), threadGroup: (groupWidth, 1, 1),
      outputShapes: [[k.dim(0), k.dim(1), base.dim(2)]], outputDTypes: [.float32])[0]
  }

  private static let kernel = MLXFast.metalKernel(
    name: "orvlet_twig_gdn_tree_v1",
    inputNames: ["keys", "vectors", "gates", "beta", "base", "parents", "order", "pseudo"],
    outputNames: ["out"],
    source: """
      const int lane = int(thread_position_in_threadgroup.x);
      const int head = int(thread_position_in_grid.z);
      const int first = SOLVE ? 0 : int(thread_position_in_grid.y);
      const int end = SOLVE ? N : first + 1;
      const int offset = head * N;
      threadgroup float coefficients[N];
      threadgroup int ancestors[N];
      threadgroup float baseWeight;

      for (int node = first; node < end; ++node) {
        // Lanes build the ancestor-only row independently. No divisions by cumulative gates.
        int ancestor = node;
        float decay = 1.0f;
        for (int step = 0; step < lane && ancestor >= 0; ++step) {
          decay *= gates[offset + ancestor];
          ancestor = parents[ancestor];
        }
        if (lane == 0) {
          float product = 1.0f;
          for (int j = node; j >= 0; j = parents[j]) {
            product *= gates[offset + j];
          }
          baseWeight = product;
        }
        if (lane < N) {
          ancestors[lane] = ancestor;
          if (ancestor >= 0 && (!SOLVE || lane > 0)) {
            float dot = 0.0f;
            for (int d = 0; d < DK; ++d) {
              const float lhs = SOLVE ? keys[(offset + node) * DK + d] : vectors[(offset + node) * DK + d];
              dot += lhs * keys[(offset + ancestor) * DK + d];
            }
            coefficients[lane] = decay * dot;
          }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);

        for (int value = lane; value < DV; value += 64) {
          float projected = 0.0f;
          for (int d = 0; d < DK; ++d) {
            const float lhs = SOLVE ? keys[(offset + node) * DK + d] : vectors[(offset + node) * DK + d];
            projected += lhs * base[(head * DK + d) * DV + value];
          }
          float result = baseWeight * projected;
          for (int j = SOLVE ? 1 : 0; j < N && ancestors[j] >= 0; ++j) {
            const int index = (offset + ancestors[j]) * DV + value;
            // In the solve each lane reads only its own previously written value channels.
            result += coefficients[j] * (SOLVE ? out[index] : pseudo[index]);
          }
          const int dst = SOLVE ? node : order[node];
          out[(offset + dst) * DV + value] =
            SOLVE ? beta[offset + node] * (vectors[(offset + node) * DV + value] - result) : result;
        }
        if (SOLVE) {
          threadgroup_barrier(mem_flags::mem_threadgroup);
        }
      }
      """)
}

/// Allocates one verification tick's available node slots across caller-ordered requests.
enum NativeTwigVerificationBudgeter {
  enum InvalidBudget: Error {
    case invalidBatch
  }

  static func allocate(requested: [Int], nodeLimit: Int) throws -> [Int] {
    let budgets = NativeTreeWYTwigGDN.nodeBudgets
    guard nodeLimit >= 0, requested.allSatisfy({ budgets.contains($0) }) else {
      throw InvalidBudget.invalidBatch
    }
    var remaining = nodeLimit
    var granted = [Int](repeating: 0, count: requested.count)
    for budget in budgets {
      let previous = budget == budgets[0] ? 0 : budget / 2
      let cost = budget - previous
      for index in requested.indices where granted[index] == previous && requested[index] >= budget {
        guard remaining >= cost else { return granted }
        granted[index] = budget
        remaining -= cost
      }
    }
    return granted
  }
}
