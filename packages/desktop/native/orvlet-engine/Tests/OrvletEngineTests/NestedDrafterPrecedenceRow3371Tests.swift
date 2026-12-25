// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3371 nested drafter
// discovery precedence: `dflash2/` > `dspark/`, fail-closed on a present-but-invalid
// `dflash2/`, and `CoreFailure` when neither companion is present.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct NestedDrafterPrecedenceRow3371Tests {

  private func makeTempDir(prefix: String) throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private func writeCompanion(
    in modelDir: URL,
    subdirectory: String,
    config: String
  ) throws -> URL {
    let companion = modelDir.appendingPathComponent(subdirectory, isDirectory: true)
    try FileManager.default.createDirectory(at: companion, withIntermediateDirectories: true)
    try Data(config.utf8).write(to: companion.appendingPathComponent("config.json"))
    return companion
  }

  private let dflashConfig =
    #"{"architectures":["DFlash2DraftModel"],"dflash_config":{"block_size":8},"model_type":"qwen3"}"#
  private let dsparkConfig =
    #"{"architectures":["Qwen3DSparkModel"],"model_type":"qwen3","num_hidden_layers":2}"#

  @Test func dflash2WinsWhenBothCompanionsPresent() throws {
    let root = try makeTempDir(prefix: "orvlet-3371-both")
    defer { try? FileManager.default.removeItem(at: root) }
    let modelDir = root.appendingPathComponent("model", isDirectory: true)
    try FileManager.default.createDirectory(at: modelDir, withIntermediateDirectories: true)
    let dflashDir = try writeCompanion(in: modelDir, subdirectory: "dflash2", config: dflashConfig)
    _ = try writeCompanion(in: modelDir, subdirectory: "dspark", config: dsparkConfig)

    let discovered = try NativeNestedDraftContract.discoverNestedDrafter(in: modelDir)
    #expect(discovered.kind == .dflash2)
    #expect(discovered.directory == dflashDir)
    #expect(discovered.wispSpecReceiptVerified == false)
  }

  @Test func dsparkDiscoveredWhenDflash2Absent() throws {
    let root = try makeTempDir(prefix: "orvlet-3371-dspark-only")
    defer { try? FileManager.default.removeItem(at: root) }
    let modelDir = root.appendingPathComponent("model", isDirectory: true)
    try FileManager.default.createDirectory(at: modelDir, withIntermediateDirectories: true)
    let dsparkDir = try writeCompanion(in: modelDir, subdirectory: "dspark", config: dsparkConfig)

    let discovered = try NativeNestedDraftContract.discoverNestedDrafter(in: modelDir)
    #expect(discovered.kind == .dspark)
    #expect(discovered.directory == dsparkDir)
  }

  @Test func presentButInvalidDflash2FailsClosedInsteadOfFallingThrough() throws {
    let root = try makeTempDir(prefix: "orvlet-3371-invalid-dflash")
    defer { try? FileManager.default.removeItem(at: root) }
    let modelDir = root.appendingPathComponent("model", isDirectory: true)
    try FileManager.default.createDirectory(at: modelDir, withIntermediateDirectories: true)
    _ = try writeCompanion(
      in: modelDir,
      subdirectory: "dflash2",
      config: #"{"architectures":["Qwen3ForCausalLM"],"model_type":"qwen3"}"#
    )
    _ = try writeCompanion(in: modelDir, subdirectory: "dspark", config: dsparkConfig)

    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDrafter(in: modelDir)
    }
  }

  @Test func neitherCompanionThrows() throws {
    let root = try makeTempDir(prefix: "orvlet-3371-neither")
    defer { try? FileManager.default.removeItem(at: root) }
    let modelDir = root.appendingPathComponent("model", isDirectory: true)
    try FileManager.default.createDirectory(at: modelDir, withIntermediateDirectories: true)

    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDrafter(in: modelDir)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDSpark(in: modelDir)
    }
  }

  @Test func invalidDSparkConfigIsRejected() throws {
    let root = try makeTempDir(prefix: "orvlet-3371-invalid-dspark")
    defer { try? FileManager.default.removeItem(at: root) }
    let modelDir = root.appendingPathComponent("model", isDirectory: true)
    try FileManager.default.createDirectory(at: modelDir, withIntermediateDirectories: true)
    _ = try writeCompanion(
      in: modelDir,
      subdirectory: "dspark",
      config: #"{"architectures":["Qwen3ForCausalLM"],"model_type":"qwen3"}"#
    )

    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDSpark(in: modelDir)
    }
  }
}
