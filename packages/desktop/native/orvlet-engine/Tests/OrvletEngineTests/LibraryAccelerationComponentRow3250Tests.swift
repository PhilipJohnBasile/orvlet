// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Metadata fixtures only; no weights are loaded and no inference is performed.
@Suite struct LibraryAccelerationComponentRow3250Tests {
  private func fixture(_ config: [String: Any]) throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("component-metadata-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: config).write(to: folder.appendingPathComponent("config.json"))
    return folder
  }

  private func entry(_ folder: URL) -> EngineCatalogEntry {
    EngineCatalogEntry(id: "orvlet/fixture", name: "Fixture", source: "orvlet", format: "safetensors",
      path: folder.path, sizeBytes: 0, quantization: nil)
  }

  @Test func declarationsKeepTheirRuntimeRoutesAndNeverInventARevision() throws {
    for (config, kind, route) in [
      (["architectures": ["Qwen3DSparkModel"]] as [String: Any], "dspark", "draftModel"),
      (["architectures": ["DFlash2DraftModel"], "dflash_config": ["block_size": 8]] as [String: Any], "dflash2", "draftModel"),
      (["speculators_model_type": "eagle3"] as [String: Any], "eagle3", "mtpAssistant")
    ] {
      let folder = try fixture(config)
      defer { try? FileManager.default.removeItem(at: folder) }
      let components = LibraryAccelerationComponent.discover(entry(folder), folder: folder)
      #expect(components?.count == 1)
      #expect(components?.first?.kind == kind)
      #expect(components?.first?.selectionField == route)
      #expect(components?.first?.revision == nil)
      #expect(components?.first?.license == nil)
    }
  }

  @Test func embeddedMTPIsOnlyATargetCapability() throws {
    let folder = try fixture(["model_type": "qwen3", "mtp_num_hidden_layers": 1])
    defer { try? FileManager.default.removeItem(at: folder) }
    var model = entry(folder)
    model.mtp = true
    let component = LibraryAccelerationComponent.discover(model, folder: folder)?.first
    #expect(component?.kind == "native-mtp")
    #expect(component?.storage == "embedded")
    #expect(component?.selectionField == "mtpDepth")
  }

  @Test func dflashOneAndMalformedDeclarationsAreNotDflashTwo() throws {
    for config: [String: Any] in [
      ["architectures": ["DFlashDraftModel"]],
      ["architectures": ["OtherModel"], "dflash_config": "invalid"],
      ["architectures": ["DFlash2DraftModel"], "dflash_config": false]
    ] {
      let folder = try fixture(config)
      defer { try? FileManager.default.removeItem(at: folder) }
      #expect(LibraryAccelerationComponent.discover(entry(folder), folder: folder) == nil)
    }
  }

  @Test func onlyStructuredAffirmativeMTPCountsEstablishTheDeclaration() throws {
    let invalid: [Any] = [0, false, NSNull(), -1, 1.5, "1"]
    for value in invalid {
      for key in ["mtp_num_hidden_layers", "num_nextn_predict_layers"] {
        let folder = try fixture([key: value])
        defer { try? FileManager.default.removeItem(at: folder) }
        var model = entry(folder); model.mtp = true
        #expect(LibraryAccelerationComponent.discover(model, folder: folder) == nil)
      }
    }
    for config: [String: Any] in [
      ["mtp_num_hidden_layers_disabled": 1],
      ["mtp_num_hidden_layers": 0, "num_nextn_predict_layers": 1],
      ["mtp_num_hidden_layers": 1, "text_config": ["mtp_num_hidden_layers": 0]]
    ] {
      let folder = try fixture(config)
      defer { try? FileManager.default.removeItem(at: folder) }
      var model = entry(folder); model.mtp = true
      #expect(LibraryAccelerationComponent.discover(model, folder: folder) == nil)
    }
    let nested = try fixture(["text_config": ["mtp_num_hidden_layers": 1]])
    defer { try? FileManager.default.removeItem(at: nested) }
    var model = entry(nested); model.mtp = true
    #expect(LibraryAccelerationComponent.discover(model, folder: nested)?.first?.kind == "native-mtp")
    var gguf = EngineCatalogEntry(id: "orvlet/gguf", name: "GGUF", source: "orvlet", format: "gguf",
      path: nested.path, sizeBytes: 0, quantization: nil)
    gguf.mtp = true
    #expect(LibraryAccelerationComponent.discover(gguf, folder: nested)?.first?.kind == "native-mtp")
  }

  @Test func companionRevisionRequiresItsOwnRecordOrRecordedParentTransaction() throws {
    let folder = try fixture(["model_type": "qwen3"])
    defer { try? FileManager.default.removeItem(at: folder) }
    let draft = folder.appendingPathComponent("draft")
    try FileManager.default.createDirectory(at: draft, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: ["architectures": ["DFlash2DraftModel"],
      "dflash_config": ["block_size": 8]]).write(to: draft.appendingPathComponent("config.json"))
    try Data([1]).write(to: draft.appendingPathComponent("model.safetensors"))
    let targetRevision = String(repeating: "a", count: 40), ownRevision = String(repeating: "b", count: 40)
    var record: [String: Any] = ["revision": targetRevision]
    func saveParent() throws {
      try JSONSerialization.data(withJSONObject: record).write(to: folder.appendingPathComponent(".orvlet-model.json"))
    }
    try saveParent()
    #expect(LibraryAccelerationComponent.discover(entry(folder), folder: folder)?.first?.revision == nil)
    record["drafter"] = ["kind": "dflash2", "files": [["path": "draft/config.json"], ["path": "draft/model.safetensors"]]]
    try saveParent()
    #expect(LibraryAccelerationComponent.discover(entry(folder), folder: folder)?.first?.revision == targetRevision)
    record["drafter"] = ["kind": "eagle3", "files": [["path": "draft/config.json"], ["path": "draft/model.safetensors"]]]
    try saveParent()
    #expect(LibraryAccelerationComponent.discover(entry(folder), folder: folder)?.first?.revision == nil)
    try JSONSerialization.data(withJSONObject: ["revision": ownRevision]).write(to: draft.appendingPathComponent(".orvlet-model.json"))
    #expect(LibraryAccelerationComponent.discover(entry(folder), folder: folder)?.first?.revision == ownRevision)
  }

  @Test func companionDoesNotInheritTheTargetLicense() throws {
    let folder = try fixture(["model_type": "qwen3"])
    defer { try? FileManager.default.removeItem(at: folder) }
    let draft = folder.appendingPathComponent("draft")
    try FileManager.default.createDirectory(at: draft, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: ["dflash_config": ["block_size": 8],
      "architectures": ["DFlash2DraftModel"]]).write(to: draft.appendingPathComponent("config.json"))
    // Only the completeness sentinel is read, never a tensor or a model.
    try Data([1]).write(to: draft.appendingPathComponent("model.safetensors"))
    var model = entry(folder)
    model.license = HubLicense.classify(id: "mit", name: nil, link: nil)
    #expect(LibraryAccelerationComponent.discover(model, folder: folder)?.first?.license == nil)
    try Data("---\nlicense: apache-2.0\n---\n".utf8).write(to: draft.appendingPathComponent("README.md"))
    #expect(LibraryAccelerationComponent.discover(model, folder: folder)?.first?.license?.id == "apache-2.0")
  }

  @Test func nestedDFlash2SubdirectoryAndWisp21SidecarAreDiscovered() throws {
    let bundled = try fixture(["model_type": "qwen3"])
    defer { try? FileManager.default.removeItem(at: bundled) }
    let dflash2 = bundled.appendingPathComponent("dflash2", isDirectory: true)
    try FileManager.default.createDirectory(at: dflash2, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: [
      "architectures": ["DFlash2DraftModel"],
      "dflash_config": ["block_size": 8],
    ]).write(to: dflash2.appendingPathComponent("config.json"))
    try Data([1]).write(to: dflash2.appendingPathComponent("model.safetensors"))
    let bundledComponents = LibraryAccelerationComponent.discover(entry(bundled), folder: bundled)
    #expect(bundledComponents?.count == 1)
    #expect(bundledComponents?.first?.kind == "dflash2")
    #expect(bundledComponents?.first?.storage == "companion")
    #expect(bundledComponents?.first?.selectionField == "draftModel")

    let wisp21 = try fixture(["model_type": "qwen2"])
    defer { try? FileManager.default.removeItem(at: wisp21) }
    try JSONSerialization.data(withJSONObject: [
      "schema_version": "wisp_qwen2_eagle3_v2",
    ]).write(to: wisp21.appendingPathComponent("mtp_config.json"))
    let wisp21Components = LibraryAccelerationComponent.discover(entry(wisp21), folder: wisp21)
    #expect(wisp21Components?.first?.kind == "native-mtp")
    #expect(wisp21Components?.first?.storage == "embedded")
  }
}
