// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct GGUFDeviceTopologyV153Row1275Tests {
  @Test func expandsSortedHalfOpenCpuLayerRanges() throws {
    let data = Data(#"{"version":1,"cpuLayerRanges":[{"start":0,"end":2},{"start":4,"end":5}]}"#.utf8)
    let topology = try GGUFDeviceTopologyV153Row1275.parse(data, layerCount: 8)
    #expect(topology.cpuLayerIndices == [0, 1, 4])
  }

  @Test func rejectsUnknownOrMalformedDocuments() {
    let invalidDocuments = [
      #"{"version":2,"cpuLayerRanges":[{"start":0,"end":1}]}"#,
      #"{"version":1,"cpuLayerRanges":[{"start":0,"end":1}],"device":"cpu"}"#,
      #"{"version":1,"cpuLayerRanges":[]}"#,
      #"{"version":1,"cpuLayerRanges":[{"start":true,"end":1}]}"#,
      #"{"version":1,"cpuLayerRanges":[{"start":2,"end":2}]}"#,
      #"{"version":1,"cpuLayerRanges":[{"start":0,"end":9}]}"#,
      #"{"version":1,"cpuLayerRanges":[{"start":2,"end":4},{"start":1,"end":3}]}"#,
    ]
    for document in invalidDocuments {
      #expect(throws: CoreFailure.self) {
        try GGUFDeviceTopologyV153Row1275.parse(Data(document.utf8), layerCount: 8)
      }
    }
    #expect(throws: CoreFailure.self) {
      try GGUFDeviceTopologyV153Row1275.parse(Data(#"{"version":1,"cpuLayerRanges":[{"start":0,"end":1}]}"#.utf8), layerCount: 0)
    }
  }

  @Test func discoversOnlyTheAdjacentSidecarAndDefaultsWhenMissing() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("gguf-topology-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }

    let model = folder.appendingPathComponent("model.gguf")
    #expect(GGUFDeviceTopologyV153Row1275.sidecarURL(for: model).lastPathComponent == "model.gguf.orvlet-topology.json")
    #expect(try await GGUFDeviceTopologyV153Row1275.loadIfPresent(nextTo: model, layerCount: 4) == nil)

    try Data(#"{"version":1,"cpuLayerRanges":[{"start":1,"end":3}]}"#.utf8)
      .write(to: GGUFDeviceTopologyV153Row1275.sidecarURL(for: model))
    let topology = try await GGUFDeviceTopologyV153Row1275.loadIfPresent(nextTo: model, layerCount: 4)
    #expect(topology?.cpuLayerIndices == [1, 2])
  }

  @Test func refusesSymlinkSidecars() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("gguf-topology-link-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }

    let model = folder.appendingPathComponent("model.gguf")
    let target = folder.appendingPathComponent("topology.json")
    try Data(#"{"version":1,"cpuLayerRanges":[{"start":0,"end":1}]}"#.utf8).write(to: target)
    try FileManager.default.createSymbolicLink(at: GGUFDeviceTopologyV153Row1275.sidecarURL(for: model), withDestinationURL: target)
    do {
      _ = try await GGUFDeviceTopologyV153Row1275.loadIfPresent(nextTo: model, layerCount: 4)
      Issue.record("A symlink topology sidecar must be refused.")
    } catch let error as CoreFailure {
      #expect(error.code == "invalid_input")
    }
  }
}
