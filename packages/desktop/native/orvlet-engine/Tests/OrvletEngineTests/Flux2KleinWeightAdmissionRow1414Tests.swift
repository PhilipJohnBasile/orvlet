// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The FLUX.2 Klein VAE checkpoint carries BatchNorm's I64 `bn.num_batches_tracked` scalar. The
/// safetensors preflight admits exactly that named scalar for that component and nothing wider.
struct Flux2KleinWeightAdmissionRow1414Tests {
  private func header(counter shape: [Int]) -> [String: Any] {
    let counterBytes = shape.reduce(8, *)
    return [
      "bn.running_mean": ["dtype": "BF16", "shape": [128], "data_offsets": [0, 256]],
      "bn.num_batches_tracked": ["dtype": "I64", "shape": shape, "data_offsets": [256, 256 + counterBytes]],
    ]
  }

  private let source = URL(fileURLWithPath: "/tmp/vae.safetensors")

  @Test func admitsOnlyTheNamedScalarCounter() throws {
    let scalar = header(counter: [])
    #expect(throws: (any Error).self) {
      try DiffusionLoRAsV153.largestFloat32WeightBytes(header: scalar, dataBytes: 264, source: source)
    }
    _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(
      header: scalar, dataBytes: 264, source: source, scalarCounters: ["bn.num_batches_tracked"])
    #expect(throws: (any Error).self) {
      try DiffusionLoRAsV153.largestFloat32WeightBytes(
        header: header(counter: [2]), dataBytes: 272, source: source, scalarCounters: ["bn.num_batches_tracked"])
    }
    #expect(throws: (any Error).self) {
      try DiffusionLoRAsV153.largestFloat32WeightBytes(
        header: scalar, dataBytes: 264, source: source, scalarCounters: ["other.counter"])
    }
  }
}
