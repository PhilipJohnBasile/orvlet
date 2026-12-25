// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// The GGUF opaque-state envelope shares the existing bounded, private slot folder while remaining
/// distinguishable from MLX tensor snapshots (specs/orvlet-engine-gguf-cache-slots.md).
@Suite struct GGUFPromptCacheSlotTests {
  private func metadata(partition: String = "default") -> [String: String] {
    [
      "orvlet.model": "sha256:fixture-model",
      "orvlet.modelId": "fixture/gguf",
      "orvlet.runtimeRevision": NativeGGUFModel.revision,
      "orvlet.cacheMode": "gguf-metal-fresh-kv",
      "orvlet.kvType": "fp16",
      "orvlet.partition": partition,
      "orvlet.contextTokens": "4096",
      "orvlet.batchTokens": "512",
      "orvlet.flashAttention": "auto",
      "orvlet.contextShift": "false",
      "orvlet.createdAt": "1780344000",
    ]
  }

  @Test func stateEnvelopeIsPrivateBoundedAndDistinctFromMLX() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-gguf-slot-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let slots = PromptCacheSlots(stateDirectory: root)
    let state = Data((0..<4096).map { UInt8(truncatingIfNeeded: $0 * 37) })
    let tokens: [Int32] = [1, 17, 2048]
    let info = try slots.saveGGUF(name: "checkpoint-1", state: state, tokens: tokens,
      metadata: metadata())

    #expect(info.name == "checkpoint-1" && info.tokens == tokens.count)
    #expect(info.model == "fixture/gguf" && info.bytes > state.count)
    #expect(slots.list().map(\.name) == ["checkpoint-1"])
    #expect(slots.summary().count == 1)

    let file = try slots.file("checkpoint-1")
    var status = stat()
    #expect(lstat(slots.folder.path, &status) == 0 && status.st_mode & 0o777 == 0o700)
    #expect(lstat(file.path, &status) == 0 && status.st_mode & 0o777 == 0o600)
    let header = try slots.inspectGGUF("checkpoint-1")
    #expect(header.tokens == tokens)
    #expect(header.metadata["orvlet.backend"] == "gguf")
    #expect(header.metadata["orvlet.runtimeRevision"] == NativeGGUFModel.revision)
    #expect(!PromptCacheSlots.hasBoundaryState(header.metadata), "opaque llama.cpp bytes are never MLX cache tensors")
    #expect(try slots.readGGUFState(header) == state)
    #expect(PromptCacheSlots.readMetadata(file)["orvlet.backend"] == "gguf")

    try slots.erase("checkpoint-1")
    #expect(slots.list().isEmpty)
    #expect(throws: EngineAPIFailure.self) { try slots.inspectGGUF("checkpoint-1") }
  }

  @Test func stateDigestDetectsReplacementAndSymbolicLinksAreRejected() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-gguf-slot-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let slots = PromptCacheSlots(stateDirectory: root)
    let tokens: [Int32] = [4, 5, 6]
    let state = Data(repeating: 0x5a, count: 1024)
    _ = try slots.saveGGUF(name: "state", state: state, tokens: tokens, metadata: metadata())
    _ = try slots.inspectGGUF("state")
    let slotFile = try slots.file("state")
    var changed = try Data(contentsOf: slotFile)
    changed[changed.count - 1] ^= 0xff
    try changed.write(to: slotFile, options: .atomic)
    let changedHeader = try slots.inspectGGUF("state")
    #expect(throws: EngineAPIFailure.self) { try slots.readGGUFState(changedHeader) }

    let outside = root.appendingPathComponent("outside")
    try Data("leave untouched".utf8).write(to: outside)
    let link = slots.folder.appendingPathComponent("linked.safetensors")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
    #expect(throws: EngineAPIFailure.self) { try slots.file("linked") }
    #expect(throws: EngineAPIFailure.self) { try slots.inspectGGUF("linked") }
    #expect(throws: EngineAPIFailure.self) { try slots.erase("linked") }
    #expect(try Data(contentsOf: outside) == Data("leave untouched".utf8))
  }
}
