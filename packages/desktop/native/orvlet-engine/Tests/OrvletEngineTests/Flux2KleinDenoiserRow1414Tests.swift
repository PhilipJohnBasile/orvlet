// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import XCTest
@testable import OrvletEngine

final class Flux2KleinDenoiserRow1414Tests: XCTestCase {
  func testClassifierFreeGuidanceCombinesUnconditionalAndConditionalPredictions() {
    let unconditional = MLXArray([Float(1), 3]).reshaped(1, 1, 2)
    let conditional = MLXArray([Float(5), -1]).reshaped(1, 1, 2)
    let guided = Flux2KleinDenoiserRow1414.classifierFreeGuidance(
      unconditional: unconditional,
      conditional: conditional,
      scale: 2)

    XCTAssertEqual(guided.asArray(Float.self), [9, -5])
  }

  func testReferencePositionIDsAssignShiftedTimeAxisIndices() {
    let ids = Flux2KleinTransformerRow1414.positionIDs(
      textLength: 2,
      gridHeight: 1,
      gridWidth: 2,
      referenceGrids: [(height: 1, width: 2), (height: 1, width: 1)])
    // Text (2 tokens): [0,0,0,0], [0,0,0,1]
    // Target (2 tokens): [0,0,0,0], [0,0,1,0]
    // Ref 0 (2 tokens, T=10): [10,0,0,0], [10,0,1,0]
    // Ref 1 (1 token, T=20): [20,0,0,0]
    XCTAssertEqual(ids, [
      0, 0, 0, 0,
      0, 0, 0, 1,
      0, 0, 0, 0,
      0, 0, 1, 0,
      10, 0, 0, 0,
      10, 0, 1, 0,
      20, 0, 0, 0,
    ])
  }

  func testFlux2KleinVAECanEncodeHeaderCheckDistinguishesFullVsDecodeOnly() throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("flux2-klein-vae-check-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root.appendingPathComponent("vae"), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    try NativeModelOptImport.writeSafetensors(
      named: "diffusion_pytorch_model.safetensors",
      tensors: ["decoder.conv_out.weight": ("F32", [1], Data(count: 4))],
      to: root.appendingPathComponent("vae"))
    XCTAssertFalse(ImageModelFiles.flux2KleinVAECanEncode(at: root))

    try NativeModelOptImport.writeSafetensors(
      named: "diffusion_pytorch_model.safetensors",
      tensors: [
        "decoder.conv_out.weight": ("F32", [1], Data(count: 4)),
        "encoder.conv_in.weight": ("F32", [1], Data(count: 4)),
        "quant_conv.weight": ("F32", [1], Data(count: 4)),
      ],
      to: root.appendingPathComponent("vae"))
    XCTAssertTrue(ImageModelFiles.flux2KleinVAECanEncode(at: root))
  }
}
