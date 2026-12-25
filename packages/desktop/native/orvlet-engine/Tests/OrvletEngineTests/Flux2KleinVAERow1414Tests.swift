// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import XCTest
@testable import OrvletEngine

final class Flux2KleinVAERow1414Tests: XCTestCase {
  func testAcceptsOfficialKleinVAEConfigurationShape() throws {
    let json: [String: Any] = [
      "_class_name": "AutoencoderKLFlux2",
      "block_out_channels": [128, 256, 512, 512],
      "layers_per_block": 2,
      "latent_channels": 32,
      "in_channels": 3,
      "out_channels": 3,
      "norm_num_groups": 32,
      "mid_block_add_attention": true,
      "use_quant_conv": true,
      "use_post_quant_conv": true,
      "batch_norm_eps": 1e-4,
      "patch_size": [2, 2],
    ]

    let configuration = try Flux2KleinVAEConfigurationRow1414(json: json)

    XCTAssertEqual(configuration.autoencoder.latentChannels, 32)
    XCTAssertEqual(configuration.autoencoder.downsampling, 8)
    XCTAssertEqual(configuration.patchSize, [2, 2])
    XCTAssertEqual(configuration.batchNormEpsilon, 1e-4)
  }

  func testRejectsUnsupportedPatchSize() {
    var json: [String: Any] = [
      "_class_name": "AutoencoderKLFlux2",
      "block_out_channels": [128, 256, 512, 512],
      "layers_per_block": 2,
      "latent_channels": 32,
      "in_channels": 3,
      "out_channels": 3,
      "norm_num_groups": 32,
      "mid_block_add_attention": true,
      "use_quant_conv": true,
      "use_post_quant_conv": true,
      "batch_norm_eps": 1e-4,
      "patch_size": [1, 2],
    ]

    XCTAssertThrowsError(try Flux2KleinVAEConfigurationRow1414(json: json))
    json["patch_size"] = [2, 2]
    json["_class_name"] = "AutoencoderKL"
    XCTAssertThrowsError(try Flux2KleinVAEConfigurationRow1414(json: json))
  }

  func testDenormalizesPackedChannelsUsingRunningStatistics() {
    let normalized = MLXArray([0.0, 2.0, -1.0, 0.5] as [Float32]).reshaped(1, 2, 2)
    let mean = MLXArray([1.0, -2.0] as [Float32])
    let variance = MLXArray([3.0, 8.0] as [Float32])

    let result = Flux2KleinVAERow1414.denormalize(normalized, mean: mean, variance: variance, epsilon: 1e-4)
      .asArray(Float.self)

    XCTAssertEqual(result.count, 4)
    XCTAssertEqual(result[0], 1.0, accuracy: 1e-5)
    XCTAssertEqual(result[1], -2.0 + 2 * sqrt(8.0001), accuracy: 1e-5)
    XCTAssertEqual(result[2], 1.0 - sqrt(3.0001), accuracy: 1e-5)
    XCTAssertEqual(result[3], -2.0 + 0.5 * sqrt(8.0001), accuracy: 1e-5)
  }
}
