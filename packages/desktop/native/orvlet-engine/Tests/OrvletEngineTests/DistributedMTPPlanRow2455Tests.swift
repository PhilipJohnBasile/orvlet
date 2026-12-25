// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

@Suite struct DistributedMTPPlanRow2455Tests {
  @Test func bothStageEntrypointsRejectDraftHeadsAndAcceptTheSamePlainConfig() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("row2455-\(UUID())")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appendingPathComponent("config.json")
    var config: [String: Any] = [
      "model_type": "qwen3", "hidden_size": 32, "num_hidden_layers": 2, "intermediate_size": 64,
      "num_attention_heads": 4, "num_key_value_heads": 2, "vocab_size": 32, "num_nextn_predict_layers": 0,
    ]
    try JSONSerialization.data(withJSONObject: config).write(to: file)
    let pipeline = try DistributedQwen3StageConfiguration.load(directory: directory)
    let tensorSplit = try DistributedQwen3StageConfiguration.load(directory: directory, allowDSA: true)
    #expect(pipeline == tensorSplit)

    config["num_nextn_predict_layers"] = 1
    try JSONSerialization.data(withJSONObject: config).write(to: file)
    for allowDSA in [false, true] {
      #expect {
        try DistributedQwen3StageConfiguration.load(directory: directory, allowDSA: allowDSA)
      } throws: {
        let failure = $0 as? CoreFailure
        return failure?.code == "unavailable_capability"
          && failure?.message.contains("num_nextn_predict_layers=1") == true
      }
    }

    config["num_nextn_predict_layers"] = nil
    try JSONSerialization.data(withJSONObject: config).write(to: file)
    try MLX.save(arrays: ["model.mtp.layers.0.weight": MLXArray([Float(1)])],
      url: directory.appendingPathComponent("model.safetensors"))
    for allowDSA in [false, true] {
      let stage = try DistributedQwen3StageConfiguration.load(directory: directory, allowDSA: allowDSA)
      #expect {
        try DistributedPipelineModelManifest.load(directory: directory, configuration: stage)
      } throws: {
        let failure = $0 as? CoreFailure
        return failure?.code == "unavailable_capability"
          && failure?.message.contains("A weight shard contains an embedded MTP head") == true
      }
    }
  }

  @Test func linkWarningsUseAddressRangesAndKnownInterfaceEvidence() {
    for address in ["169.254.0.1", "169.254.255.254", "fe80::1%en0", "FEBF::1"] {
      #expect(DistributedPlanLink(label: "Peer", address: address).warnings.count == 1)
      #expect(DistributedPlanLink(label: "Peer", address: address, interface: .thunderboltBridgeRDMA).warnings.isEmpty)
    }
    for address in ["169.253.0.1", "fec0::1", "fe7f::1", "192.168.10.2"] {
      #expect(DistributedPlanLink(label: "Peer", address: address).warnings.isEmpty)
    }
    let wifi = DistributedPlanLink(label: "Rank 1", address: "169.254.1.2", interface: .wifi).warnings
    #expect(wifi.count == 2)
    #expect(wifi.contains { $0.contains("Wi-Fi") && $0.contains("Rank 1") })
    let nonWired = DistributedPlanLink(label: "Peer", address: "192.168.10.2", interface: .nonWired).warnings
    #expect(nonWired.contains { $0.contains("non-wired") })
    #expect(DistributedPlanLink(label: "Peer", address: "192.168.10.2", interface: .wired).warnings.isEmpty)
  }
}
