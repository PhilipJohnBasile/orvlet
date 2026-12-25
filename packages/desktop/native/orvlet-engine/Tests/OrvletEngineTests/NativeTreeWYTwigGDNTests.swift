// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

@Suite(.serialized)
struct NativeTreeWYTwigGDNTests {
  @Test(arguments: [16, 32])
  func everyOutputAndOffPrefixCommitMatchSequential(nodes: Int) throws {
    let fixture = Fixture(nodes: nodes, keyWidth: 17, valueWidth: 13)
    let sequential = fixture.sequential()
    let reference = try fixture.verify(.mlxReference)
    let metal = try fixture.verify(.metal)
    Self.expectClose(reference.outputs, sequential.output)
    Self.expectClose(metal.outputs, sequential.output)
    Self.expectClose(metal.outputs, reference.outputs.asArray(Float.self))

    for node in [0, nodes / 3, nodes / 2, nodes - 1] {
      Self.expectClose(try reference.committedState(accepting: node), sequential.states[node])
      Self.expectClose(try metal.committedState(accepting: node), sequential.states[node])
    }
    let unchanged = try metal.committedState(accepting: nil)
    #expect(unchanged.asArray(Float.self) == fixture.base)
    #expect(throws: NativeTreeWYTwigGDN.InvalidInput.invalidCommitNode) {
      try metal.committedState(accepting: nodes)
    }
  }

  @Test(arguments: [8, 64])
  func boundarySizesAndDeepChains(nodes: Int) throws {
    let fixture = Fixture(nodes: nodes, keyWidth: 9, valueWidth: 75, chain: true)
    let sequential = fixture.sequential()
    let metal = try fixture.verify(.metal)
    Self.expectClose(metal.outputs, sequential.output)
    Self.expectClose(try metal.committedState(accepting: 0), sequential.states[0])
  }

  @Test func rejectsMalformedTopologyAndTensorShape() throws {
    typealias Verifier = NativeTreeWYTwigGDN
    #expect(throws: Verifier.InvalidInput.unsupportedNodeCount) {
      try Verifier.Topology(parent: [-1, 0])
    }
    for parent in [[-1, -1, 1, 2, 3, 4, 5, 6], [-1, 2, 1, 0, 0, 4, 4, 0], [-1, 9, 0, 0, 0, 0, 0, 0]] {
      #expect(throws: Verifier.InvalidInput.invalidTree) {
        try Verifier.Topology(parent: parent)
      }
    }
    let vector = MLXArray.zeros([1, 8, 4], dtype: .float32)
    let gates = MLXArray.ones([1, 8], dtype: .float32)
    let wrongBase = MLXArray.zeros([1, 4, 3], dtype: .float32)
    #expect(throws: Verifier.InvalidInput.invalidTensors) {
      try Verifier.verify(parent: [-1, 0, 1, 2, 3, 4, 5, 6],
        queries: vector, keys: vector, values: vector, gates: gates, beta: gates, base: wrongBase)
    }
  }

  @Test func retainedStateBytesAtWidth128() {
    for nodes in NativeTreeWYTwigGDN.nodeBudgets {
      let memory = NativeTreeWYTwigGDN.stateMemory(heads: 4, nodes: nodes, keyWidth: 128, valueWidth: 128)
      #expect(memory.snapshotBytes == 4 * nodes * 128 * 128 * MemoryLayout<Float>.size)
      #expect(memory.factorBytes == (4 * nodes * (128 + 128 + 1) + 3 * nodes) * MemoryLayout<Float>.size)
      #expect(memory.reduction >= 50)
    }
  }

  @Test func sharesBatchBudgetAtMinimumBeforeUpgrading() throws {
    #expect(try NativeTwigVerificationBudgeter.allocate(requested: [64, 32, 8], nodeLimit: 56) == [32, 16, 8])
    #expect(try NativeTwigVerificationBudgeter.allocate(requested: [64, 32, 8], nodeLimit: 23) == [8, 8, 0])
    #expect(try NativeTwigVerificationBudgeter.allocate(requested: [32], nodeLimit: 0) == [0])
    #expect(try NativeTwigVerificationBudgeter.allocate(requested: [], nodeLimit: 0) == [])
    #expect(throws: NativeTwigVerificationBudgeter.InvalidBudget.self) {
      try NativeTwigVerificationBudgeter.allocate(requested: [12], nodeLimit: 16)
    }
  }

  private static func expectClose(_ result: MLXArray, _ expected: [Float], sourceLocation: SourceLocation = #_sourceLocation) {
    let got = result.asArray(Float.self)
    #expect(got.count == expected.count, sourceLocation: sourceLocation)
    let allFinite = got.allSatisfy(\.isFinite)
    #expect(allFinite, sourceLocation: sourceLocation)
    let error = zip(got, expected).map { abs($0 - $1) }.max() ?? .infinity
    #expect(error < 1e-5, sourceLocation: sourceLocation)
  }

  private struct Fixture {
    let heads = 2
    let nodes: Int
    let keyWidth: Int
    let valueWidth: Int
    let order: [Int]
    let parent: [Int]
    let q: [Float]
    let k: [Float]
    let v: [Float]
    let g: [Float]
    let beta: [Float]
    let base: [Float]

    init(nodes: Int, keyWidth: Int, valueWidth: Int, chain: Bool = false) {
      self.nodes = nodes
      self.keyWidth = keyWidth
      self.valueWidth = valueWidth
      let order = Array((0..<nodes).reversed())
      self.order = order
      var parent = [Int](repeating: -1, count: nodes)
      for i in 1..<nodes {
        parent[order[i]] = order[chain ? i - 1 : (i - 1) / 2]
      }
      self.parent = parent

      var random = NativeKernelContractRow1704.SeededValues(seed: UInt64(nodes))
      func tensor(_ count: Int, _ magnitude: Double) -> [Float] {
        (0..<count).map { _ in Float(random.uniform(-magnitude, magnitude)) }
      }
      q = tensor(heads * nodes * keyWidth, 0.55)
      k = tensor(heads * nodes * keyWidth, 1 / Double(keyWidth).squareRoot())
      v = tensor(heads * nodes * valueWidth, 0.8)
      g = (0..<(heads * nodes)).map { index in
        index.isMultiple(of: 11) ? 0 : Float(random.uniform(0.7, 1))
      }
      beta = (0..<(heads * nodes)).map { _ in Float(random.uniform(0, 1)) }
      base = tensor(heads * keyWidth * valueWidth, 0.25)
    }

    func verify(_ backend: NativeTreeWYTwigGDN.Backend) throws -> NativeTreeWYTwigGDN.Verification {
      try NativeTreeWYTwigGDN.verify(parent: parent,
        queries: MLXArray(q, [heads, nodes, keyWidth]), keys: MLXArray(k, [heads, nodes, keyWidth]),
        values: MLXArray(v, [heads, nodes, valueWidth]), gates: MLXArray(g, [heads, nodes]),
        beta: MLXArray(beta, [heads, nodes]), base: MLXArray(base, [heads, keyWidth, valueWidth]),
        backend: backend)
    }

    /// Independent float32 recurrence with a full state copy for each node.
    func sequential() -> (output: [Float], states: [[Float]]) {
      var states = [[Float]](repeating: [], count: nodes)
      var output = [Float](repeating: 0, count: v.count)
      for node in order {
        var state = parent[node] < 0 ? base : states[parent[node]]
        for head in 0..<heads {
          let token = head * nodes + node
          let headOffset = head * keyWidth * valueWidth
          for value in 0..<valueWidth {
            var projection: Float = 0
            for key in 0..<keyWidth {
              let index = headOffset + key * valueWidth + value
              state[index] *= g[token]
              projection += state[index] * k[token * keyWidth + key]
            }
            let delta = beta[token] * (v[token * valueWidth + value] - projection)
            for key in 0..<keyWidth {
              let index = headOffset + key * valueWidth + value
              state[index] += k[token * keyWidth + key] * delta
              output[token * valueWidth + value] += state[index] * q[token * keyWidth + key]
            }
          }
        }
        states[node] = state
      }
      return (output, states)
    }
  }
}
