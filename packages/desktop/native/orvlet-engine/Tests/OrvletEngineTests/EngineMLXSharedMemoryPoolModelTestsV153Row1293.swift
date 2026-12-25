// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Production-loader integration for the process-wide MLX memory pool. No model is downloaded.
@Suite(.serialized) struct EngineMLXSharedMemoryPoolModelTestsV153Row1293 {
  init() { MetalLibraryAnchor.register }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_FOLDER"] != nil,
    "Requires a root-admitted read-only cached MLX model folder; no download"))
  func actualSingleTextLoadDefersPublicClearAndUnloadsItsLease() async throws {
    let folder = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_FOLDER"])
    var options = EngineOptions()
    options.libraryFolders = [EngineLibraryFolder(id: "owned-pool", path: folder)]
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let pool = EngineMLXMemoryPool.shared
    let initial = pool.residentCount
    let before = await host.status().memory
    let allocationBefore = try #require(before.mlxMemoryLimitBytes)
    let cacheBefore = try #require(before.mlxCacheLimitBytes)
    let ceiling = 56 << 30
    let allocationBound = min(allocationBefore, ceiling)
    let wiredBound = min(Int(clamping: before.budgetBytes), ceiling)
    guard allocationBound >= EngineMLXMemoryControlsV153Row1186.minimumConfiguredLimitBytes,
      wiredBound >= EngineMLXMemoryControlsV153Row1186.minimumConfiguredLimitBytes, cacheBefore >= 0 else {
      throw CoreFailure(code: "resource_pressure", message: "Observed native limits cannot admit the bounded cached-model test.")
    }
    options.memoryLimitBytes = allocationBound
    options.wiredLimitBytes = wiredBound
    options.cacheLimitBytes = min(cacheBefore, 256 << 20)
    let entries = await host.models()
    let expectedLocation = URL(fileURLWithPath: folder, isDirectory: true)
      .resolvingSymlinksInPath().standardizedFileURL.path
    let matchingEntry = entries.first(where: {
      $0.kind == "chat" && $0.format != "gguf"
        && $0.location.resolvingSymlinksInPath().standardizedFileURL.path == expectedLocation
    })
    let entry = try #require(matchingEntry, "The pinned cached model was not found in the public catalog.")
    do {
      try await host.configure(options)
      let configured = await host.status().memory
      let allocationAfter = try #require(configured.mlxMemoryLimitBytes)
      let cacheAfter = try #require(configured.mlxCacheLimitBytes)
      guard allocationAfter <= allocationBefore, allocationAfter <= ceiling,
        configured.budgetBytes <= before.budgetBytes, configured.budgetBytes <= UInt64(ceiling),
        cacheAfter <= cacheBefore else {
        throw CoreFailure(code: "resource_pressure", message: "Observed native limits expanded before the cached-model test.")
      }
      _ = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(512)))
      #expect(pool.residentCount == initial + 1, "Production text loader binds the shared pool, not only governor memory")
      let deferred = try await host.clearMLXBufferCache()
      #expect(deferred.deferred == true)
      #expect(pool.residentCount == initial + 1)
      await host.unloadSlotOwned(entry.id)
      #expect(pool.residentCount == initial)
      let cleared = try await host.clearMLXBufferCache()
      #expect(cleared.deferred == (initial != 0))
    } catch { await host.shutdown(); throw error }
    await host.shutdown()
    #expect(pool.residentCount == initial)
  }

  /// Same lifetime proof with explicit read-only model folders (no Hugging Face cache layout needed):
  /// ORVLET_ENGINE_TEST_MODEL_FOLDERS = "<text folder>:<vision folder>:<MLX sentence-encoder folder>".
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_FOLDERS"] != nil,
    "Requires text, vision and MLX embedding model folders; no download"))
  func textVisionAndEmbeddingFoldersShareOnePoolLifetime() async throws {
    let parts = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_FOLDERS"]).split(separator: ":").map(String.init)
    try #require(parts.count == 3, "expected text:vision:encoder folders")
    var options = EngineOptions()
    options.libraryFolders = [
      EngineLibraryFolder(id: "pool-text", path: parts[0]),
      EngineLibraryFolder(id: "pool-vision", path: parts[1]),
      EngineLibraryFolder(id: "pool-encoder", path: parts[2]),
    ]
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let pool = EngineMLXMemoryPool.shared
    let initial = pool.residentCount
    func entry(_ folder: String, kind: String) async throws -> EngineCatalogEntry {
      let expected = URL(fileURLWithPath: folder, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL.path
      let found = await host.models().first(where: {
        $0.kind == kind && $0.format != "gguf" && $0.location.resolvingSymlinksInPath().standardizedFileURL.path == expected
      })
      return try #require(found, "\(folder) was not found as a \(kind) model in the public catalog")
    }
    let textEntry = try await entry(parts[0], kind: "chat")
    let visionEntry = try await entry(parts[1], kind: "chat")
    let embeddingEntry = try await entry(parts[2], kind: "embedding")
    let textModel = try await LocalMLXModel.inspect(textEntry.location)
    let visionModel = try await LocalMLXModel.inspect(visionEntry.location)
    #expect({ if case .language = textModel.loader { true } else { false } }(), "the first folder loads through the text loader")
    #expect({ if case .vision = visionModel.loader { true } else { false } }(), "the second folder loads through the vision loader")
    options.embeddingModel = embeddingEntry.id
    // Unload orders: after each, the pool counts only the models still resident, and clearing is
    // deferred until the final lease is released.
    do {
      try await host.configure(options)
      _ = try await host.load(textEntry.id, profile: NativeLoadProfile(context: .tokens(512)))
      #expect(pool.residentCount == initial + 1)
      _ = try await host.load(visionEntry.id, profile: NativeLoadProfile(context: .tokens(512)))
      #expect(pool.residentCount == initial + 2)
      let (completion, _) = try await host.embed(model: embeddingEntry.id, inputs: ["a small local embedding fixture"])
      // The vector width is the encoder's hidden size: 16 for the synthetic tiny BERT, 384 for a published
      // MiniLM-L6 sentence encoder.
      let encoderConfig = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: parts[2]).appendingPathComponent("config.json"))) as? [String: Any]
      let hiddenSize = try #require(encoderConfig?["hidden_size"] as? Int)
      #expect(completion.vectors.count == 1 && completion.vectors[0].count == hiddenSize, "the encoder answered through the production loader")
      #expect(pool.residentCount == initial + 3, "text, vision and the MLX sentence encoder hold three leases in one pool")
      // MLX keeps one process-wide cache of freed buffers. While any model is resident, nothing clears it:
      // the bytes one model frees stay reusable by the others. The final release clears it to zero.
      Stream.gpu.synchronize()
      let cachedWithThree = Memory.cacheMemory
      print("[row1293] MLX cache bytes with text+vision+encoder resident: \(cachedWithThree)")
      #expect(cachedWithThree > 0, "loading and encoding left reusable buffers in the shared cache")
      let deferred = try await host.clearMLXBufferCache()
      #expect(deferred.deferred == true, "a clear request is deferred while three residents hold leases")
      #expect(Memory.cacheMemory >= cachedWithThree, "a deferred clear leaves the shared cache intact")
      await host.unloadSlotOwned(visionEntry.id)
      #expect(pool.residentCount == initial + 2, "unloading vision keeps the text and embedding leases")
      Stream.gpu.synchronize()
      let cachedAfterVision = Memory.cacheMemory
      print("[row1293] MLX cache bytes after unloading vision (text+encoder resident): \(cachedAfterVision)")
      #expect(cachedAfterVision >= cachedWithThree, "unloading one model keeps the shared cache (its freed buffers join it)")
      #expect(try await host.clearMLXBufferCache().deferred == true)
      await host.unloadSlotOwned(textEntry.id)
      #expect(pool.residentCount == initial + 1, "only the encoder remains")
      Stream.gpu.synchronize()
      let cachedAfterText = Memory.cacheMemory
      print("[row1293] MLX cache bytes after unloading text (encoder resident): \(cachedAfterText)")
      #expect(cachedAfterText > 0, "the shared cache survives while the encoder is resident")
      _ = try await host.unload()
      #expect(pool.residentCount == initial, "the final MLX lease is released")
      if initial == 0 {
        let cachedAfterLast = Memory.cacheMemory
        print("[row1293] MLX cache bytes after the last unload: \(cachedAfterLast)")
        #expect(cachedAfterLast == 0, "the final release clears the shared cache")
      }
      let cleared = try await host.clearMLXBufferCache()
      #expect(cleared.deferred == (initial != 0))
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
    #expect(pool.residentCount == initial)
  }

  /// The pool lifetime must not depend on unload order. The same three production residents (text, vision,
  /// MLX sentence encoder) are loaded and released in three different orders; the encoder is released
  /// through the public configuration path (clearing the selected embedding model).
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_FOLDERS"] != nil,
    "Requires text, vision and MLX embedding model folders; no download"))
  func textVisionAndEmbeddingFoldersReleaseInEveryOrder() async throws {
    let parts = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_FOLDERS"]).split(separator: ":").map(String.init)
    try #require(parts.count == 3, "expected text:vision:encoder folders")
    var options = EngineOptions()
    options.libraryFolders = [
      EngineLibraryFolder(id: "pool-text", path: parts[0]),
      EngineLibraryFolder(id: "pool-vision", path: parts[1]),
      EngineLibraryFolder(id: "pool-encoder", path: parts[2]),
    ]
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let pool = EngineMLXMemoryPool.shared
    let initial = pool.residentCount
    func entry(_ folder: String, kind: String) async throws -> EngineCatalogEntry {
      let expected = URL(fileURLWithPath: folder, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL.path
      let found = await host.models().first(where: {
        $0.kind == kind && $0.format != "gguf" && $0.location.resolvingSymlinksInPath().standardizedFileURL.path == expected
      })
      return try #require(found, "\(folder) was not found as a \(kind) model in the public catalog")
    }
    let textEntry = try await entry(parts[0], kind: "chat")
    let visionEntry = try await entry(parts[1], kind: "chat")
    let embeddingEntry = try await entry(parts[2], kind: "embedding")
    enum Resident: String { case text, vision, encoder }
    let orders: [[Resident]] = [[.encoder, .text, .vision], [.text, .encoder, .vision], [.vision, .text, .encoder]]
    do {
      for order in orders {
        options.embeddingModel = embeddingEntry.id
        try await host.configure(options)
        _ = try await host.load(textEntry.id, profile: NativeLoadProfile(context: .tokens(512)))
        _ = try await host.load(visionEntry.id, profile: NativeLoadProfile(context: .tokens(512)))
        let (completion, _) = try await host.embed(model: embeddingEntry.id, inputs: ["a small local embedding fixture"])
        #expect(completion.vectors.count == 1)
        #expect(pool.residentCount == initial + 3, "order \(order.map(\.rawValue)): three leases before any release")
        var remaining = 3
        for resident in order {
          switch resident {
          case .text: await host.unloadSlotOwned(textEntry.id)
          case .vision: await host.unloadSlotOwned(visionEntry.id)
          case .encoder:
            options.embeddingModel = nil
            try await host.configure(options)
          }
          remaining -= 1
          #expect(pool.residentCount == initial + remaining, "order \(order.map(\.rawValue)): after releasing \(resident.rawValue)")
          let cleared = try await host.clearMLXBufferCache()
          #expect(cleared.deferred == (initial + remaining != 0), "order \(order.map(\.rawValue)): clear deferred only while a lease remains")
        }
        #expect(pool.residentCount == initial)
        if initial == 0 { Stream.gpu.synchronize(); #expect(Memory.cacheMemory == 0, "the final release clears the shared cache") }
      }
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
    #expect(pool.residentCount == initial)
  }

  /// Hugging Face cache layout variant. Without ORVLET_ENGINE_TEST_MODEL_HOME it is reported as skipped
  /// (never as passed); with it, a home that lacks any of the three models fails.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] != nil,
    "Requires ORVLET_ENGINE_TEST_MODEL_HOME with local text, vision and MLX embedding models; no download"))
  func textVisionAndEmbeddingResidentsShareOnePoolLifetime() async throws {
    let home = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"])

    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let pool = EngineMLXMemoryPool.shared
    let initialResidents = pool.residentCount
    let entries = await host.models()
    var textModel: (EngineCatalogEntry, LocalMLXModel)?
    var visionModel: (EngineCatalogEntry, LocalMLXModel)?
    for entry in entries.filter({ $0.kind == "chat" && $0.format != "gguf" }).sorted(by: { $0.sizeBytes < $1.sizeBytes }) {
      guard let selected = try? await LocalMLXModel.inspect(entry.location) else { continue }
      switch selected.loader {
      case .language where textModel == nil: textModel = (entry, selected)
      case .vision where visionModel == nil: visionModel = (entry, selected)
      default: break
      }
      if textModel != nil, visionModel != nil { break }
    }
    var embeddingEntry: EngineCatalogEntry?
    for entry in entries.filter({ $0.kind == "embedding" && $0.format != "gguf" }).sorted(by: { $0.sizeBytes < $1.sizeBytes }) {
      guard let selected = try? await NativeEmbeddingSelection.inspect(entry.location), selected.choice.backend == .mlx else { continue }
      embeddingEntry = entry
      break
    }
    guard let (textEntry, _) = textModel, let (visionEntry, _) = visionModel,
      let embeddingEntry else {
      await host.shutdown()
      Issue.record("ORVLET_ENGINE_TEST_MODEL_HOME must contain chat text, chat vision and MLX embedding models")
      return
    }
    options.embeddingModel = embeddingEntry.id

    do {
      try await host.configure(options)
      _ = try await host.load(textEntry.id, profile: NativeLoadProfile(context: .tokens(512)))
      #expect(pool.residentCount == initialResidents + 1, "the text model holds one process-pool lease")

      _ = try await host.load(visionEntry.id, profile: NativeLoadProfile(context: .tokens(512)))
      #expect(pool.residentCount == initialResidents + 2, "the vision model adds a lease without replacing text")

      _ = try await host.embed(model: embeddingEntry.id, inputs: ["a small local embedding fixture"])
      #expect(pool.residentCount == initialResidents + 3, "the MLX embedding model uses the same pool")

      await host.unloadSlotOwned(textEntry.id)
      #expect(pool.residentCount == initialResidents + 2, "unloading text preserves the other resident models")

      await host.unloadSlotOwned(visionEntry.id)
      #expect(pool.residentCount == initialResidents + 1, "unloading vision preserves the embedding model")

      _ = try await host.unload()
      #expect(pool.residentCount == initialResidents, "the final MLX model releases the process-pool lease")
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }
}
