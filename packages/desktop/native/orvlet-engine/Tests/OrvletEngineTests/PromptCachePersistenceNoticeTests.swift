// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Inert disk-cache option (specs/orvlet-engine-cache-and-reasoning.md, "Inert disk-cache option").
/// The real-weight test needs ORVLET_ENGINE_TEST_LIBRARY_FOLDER (Qwen3-0.6B-4bit) and
/// ORVLET_ENGINE_TEST_GGUF_FOLDER (Qwen3-1.7B GGUF).
@Suite(.serialized) struct PromptCachePersistenceNoticeTests {
  init() { MetalLibraryAnchor.register }

  static let honoured = PromptCachePersistenceNotice.Inputs(promptReuse: true, isGGUF: false, recurrentLayers: false,
    fullPrecisionKV: true, adapterLoaded: false, languageLoader: true, hasVocabulary: true, hasCacheLayout: true)

  @Test func reasonsFollowThePrecedenceAndAHonouringModelHasNone() {
    #expect(PromptCachePersistenceNotice.inertReason(Self.honoured) == nil)
    var gguf = Self.honoured; gguf.isGGUF = true; gguf.promptReuse = false
    #expect(PromptCachePersistenceNotice.inertReason(gguf)?.hasPrefix("GGUF") == true)
    var quantized = Self.honoured; quantized.fullPrecisionKV = false
    #expect(PromptCachePersistenceNotice.inertReason(quantized)?.contains("quantized") == true)
    var hybrid = Self.honoured; hybrid.recurrentLayers = true
    #expect(PromptCachePersistenceNotice.inertReason(hybrid) == nil)
    var unqualifiedHybrid = hybrid; unqualifiedHybrid.hasCacheLayout = false
    #expect(PromptCachePersistenceNotice.inertReason(unqualifiedHybrid)?.contains("layout") == true)
    var noLayout = Self.honoured; noLayout.hasCacheLayout = false
    #expect(PromptCachePersistenceNotice.inertReason(noLayout)?.contains("layout") == true)
    let line = PromptCachePersistenceNotice.line(model: "m", reason: "r")
    #expect(line == "disk prompt cache is inert for m: r; its prompt cache stays in memory only." && !line.contains("\n"))
  }

  final class Lines: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String] = []
    func add(_ line: String) { lock.withLock { storage.append(line) } }
    var all: [String] { lock.withLock { storage } }
  }

  private func host(folder: String, id: String, persistence: Bool, lines: Lines) async -> (EngineModelHost, String?) {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: id, path: folder)]
    options.automaticPromptCachePersistence = persistence
    options.stateDirectory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-notice-\(UUID().uuidString)").path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    await host.setStartupNotice { lines.add($0) }
    let model = await host.models().first { $0.kind == "chat" && $0.libraryFolderId == id }?.id
    return (host, model)
  }

  @Test func realModelsReportAnInertOptionOnceAndHonouringOnesStaySilent() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let mlx = environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"], let gguf = environment["ORVLET_ENGINE_TEST_GGUF_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_LIBRARY_FOLDER and ORVLET_ENGINE_TEST_GGUF_FOLDER"); return
    }
    let lines = Lines()
    let (host, mlxID) = await host(folder: mlx, id: "notice-mlx", persistence: true, lines: lines)
    let id = try #require(mlxID)
    _ = try await host.load(id)
    #expect(lines.all.isEmpty, "a float16 MLX model honours the option: \(lines.all)")
    _ = try await host.load(id, profile: NativeLoadProfile(kvPrecision: .int8))
    print("quantized KV: \(lines.all)")
    #expect(lines.all.count == 1 && lines.all[0].contains(id) && lines.all[0].contains("quantized"))
    await host.shutdown()

    let ggufLines = Lines()
    let (ggufHost, ggufID) = await self.host(folder: gguf, id: "notice-gguf", persistence: true, lines: ggufLines)
    let ggufModel = try #require(ggufID)
    _ = try await ggufHost.load(ggufModel)
    print("GGUF: \(ggufLines.all)")
    #expect(ggufLines.all.count == 1 && ggufLines.all[0].contains("GGUF models have no cold cache format"))
    await ggufHost.shutdown()

    let offLines = Lines()
    let (offHost, offID) = await self.host(folder: gguf, id: "notice-off", persistence: false, lines: offLines)
    _ = try await offHost.load(try #require(offID))
    #expect(offLines.all.isEmpty, "nothing prints when the option is off")
    await offHost.shutdown()
  }
}
