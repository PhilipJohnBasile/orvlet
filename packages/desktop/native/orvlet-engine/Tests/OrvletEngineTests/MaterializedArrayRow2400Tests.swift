// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 2400: evaluated tensors cross Swift concurrency domains as mlx-swift's immutable
/// `MaterializedArray` snapshots, not as lazy `MLXArray` handles or lossy `[Float]` copies. The test
/// is compiled in Swift 6 language mode, so capturing the snapshot in `@Sendable` task and actor
/// closures is checked by the strict-concurrency checker; concurrent reads must agree.
@Suite(.serialized) struct MaterializedArrayRow2400Tests {
  init() { MetalLibraryAnchor.register }

  private actor Sink {
    private(set) var received: [[Float]] = []

    func put(_ array: MaterializedArray) {
      received.append(array.asArray(Float.self))
    }
  }

  @Test func evaluatedTensorsCrossTaskAndActorBoundaries() async {
    let first = (MLXArray([Float(1), 2, 3, 4]) * 2).reshaped([2, 2])
    let second = first + 1
    let snapshots = EngineMaterializedTensorsRow2400.snapshot([first, second])
    #expect(snapshots.count == 2)
    #expect(snapshots[0].asArray(Float.self) == [2, 4, 6, 8])
    #expect(snapshots[1].asArray(Float.self) == [3, 5, 7, 9])

    let observed = await withTaskGroup(of: (Int, [Float]).self, returning: [[Float]?].self) { group in
      for index in 0..<16 {
        group.addTask { (index, snapshots[index % snapshots.count].asArray(Float.self)) }
      }
      var all = [[Float]?](repeating: nil, count: 16)
      for await (index, value) in group { all[index] = value }
      return all
    }
    let expected: [[Float]] = [[2, 4, 6, 8], [3, 5, 7, 9]]
    #expect(observed.count == 16)
    for (index, value) in observed.enumerated() {
      #expect(value == expected[index % expected.count])
    }

    let sink = Sink()
    await sink.put(snapshots[0])
    let received = await sink.received
    #expect(received == [[2, 4, 6, 8]])
  }

  @Test func thePipelineReferenceUsesMaterializedLogits() {
    let logits = [MLXArray([Float(0.5), 1.5]), MLXArray([Float(-1), 2])]
    let snapshots = EngineMaterializedTensorsRow2400.snapshot(logits)
    #expect(snapshots[0].asArray(Float.self) == [0.5, 1.5])
    #expect(snapshots[1].asArray(Float.self) == [-1, 2])
    let reference = MLXArray([Float(0.25), 1.75])
    #expect(abs(reference - snapshots[0]).max().item(Float.self) == 0.25)
  }
}
