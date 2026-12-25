// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Beyond-256K context with a confirmation (specs/orvlet-engine-flint-context-row-2200.md). The arithmetic runs anywhere; the load and
/// the 400K needle are opt-in (`ORVLET_ENGINE_TEST_FLINT_FOLDER`, and `ORVLET_ENGINE_TEST_FLINT_NEEDLE_TOKENS` for the needle).
@Suite(.serialized) struct NativeFlintContextRow2200Tests {
  init() { MetalLibraryAnchor.register }

  @Test func theGeometryDeclaresTwiceTheTrainedWindowAsItsExtendedCeiling() throws {
    let flint = try KVCacheGeometry(config: NativeFlintLongContextRow2037Tests.flintConfig)
    #expect(flint.trainedContextTokens == 262_144 && flint.extendedContextTokens == 524_288)
    var other = NativeFlintLongContextRow2037Tests.flintConfig
    other["model_type"] = "llama"
    other["layer_types"] = nil
    #expect(try KVCacheGeometry(config: other).extendedContextTokens == nil, "other models keep the clamp")
  }

  @Test func residentKernelAdmissionHonorsItsStorageBoundary() {
    #expect(NativeFlintMegakernel.contextRefusal(262_144) == nil)
    #expect(NativeFlintMegakernel.contextRefusal(262_145) != nil)
    #expect(NativeFlintMegakernel.contextRefusal(400_000) != nil)
    #expect(NativeFlintMegakernel.contextRefusal(524_288) != nil)
  }

  @Test func theCatalogKeepsTrainedContextAndPublishesOnlyTheNativeExtension() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("flint-context-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    var config = NativeFlintLongContextRow2037Tests.flintConfig
    let file = folder.appendingPathComponent("config.json")
    try JSONSerialization.data(withJSONObject: config).write(to: file)
    let entry = ModelDiscovery.folderEntry(id: "test", name: "test", source: "library", folder: folder)
    #expect(entry.contextTokens == 262_144 && entry.extendedContextTokens == 524_288)
    config["max_position_embeddings"] = 524_288
    try JSONSerialization.data(withJSONObject: config).write(to: file)
    #expect(ModelDiscovery.folderEntry(id: "test", name: "test", source: "library", folder: folder).extendedContextTokens == 1_048_576)
    config["max_position_embeddings"] = 1_048_576
    try JSONSerialization.data(withJSONObject: config).write(to: file)
    #expect(ModelDiscovery.folderEntry(id: "test", name: "test", source: "library", folder: folder).extendedContextTokens == nil)
    config["max_position_embeddings"] = 128
    try JSONSerialization.data(withJSONObject: config).write(to: file)
    #expect(ModelDiscovery.folderEntry(id: "test", name: "test", source: "library", folder: folder).extendedContextTokens == nil)
    config["max_position_embeddings"] = 262_144
    config["model_type"] = "llama"
    try JSONSerialization.data(withJSONObject: config).write(to: file)
    let ordinary = ModelDiscovery.folderEntry(id: "test", name: "Flint name is not admission", source: "library", folder: folder)
    #expect(ordinary.contextTokens == 262_144 && ordinary.extendedContextTokens == nil)
  }

  @Test func aConfirmedContextRaisesTheCeilingAndAutomaticNeverPassesTheTrainedWindow() throws {
    let geometry = try KVCacheGeometry(config: NativeFlintLongContextRow2037Tests.flintConfig)
    let cost = geometry.cost(.float16)
    let plenty: UInt64 = 80 << 30
    let clamped = try NativeContextFit.choose(requested: .tokens(400_000), trainedTokens: 262_144, cache: cost, workingBytes: 1 << 30, availableBytes: plenty)
    #expect(clamped.contextTokens == 262_144, "without a raised ceiling an explicit request is clamped, as before")
    let confirmed = try NativeContextFit.choose(requested: .tokens(400_000), trainedTokens: 262_144, cache: cost, workingBytes: 1 << 30,
      availableBytes: plenty, ceilingTokens: 524_288)
    #expect(confirmed.contextTokens == 400_000 && confirmed.trainedTokens == 262_144)
    let automatic = try NativeContextFit.choose(requested: .automatic, trainedTokens: 262_144, cache: cost, workingBytes: 1 << 30,
      availableBytes: plenty, ceilingTokens: 524_288)
    #expect(automatic.contextTokens == 262_144)
    #expect(throws: CoreFailure.self) {
      _ = try NativeContextFit.choose(requested: .tokens(524_288), trainedTokens: 262_144, cache: cost, workingBytes: 1 << 30,
        availableBytes: 6 << 30, ceilingTokens: 524_288)
    }
  }

  @Test func theLoadProfileCarriesTheConfirmationAndOldSettingsStillDecode() throws {
    var profile = NativeLoadProfile()
    profile.context = .tokens(400_000)
    profile.acknowledgeBeyondRecommendedContext = true
    let decoded = try JSONDecoder().decode(NativeLoadProfile.self, from: JSONEncoder().encode(profile))
    #expect(decoded.acknowledgeBeyondRecommendedContext == true && decoded.context == .tokens(400_000))
    let old = try JSONDecoder().decode(NativeLoadProfile.self, from: Data(#"{"kvPrecision":"fp16"}"#.utf8))
    #expect(old.acknowledgeBeyondRecommendedContext == nil)
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func theRealLoadRefusesWithoutAConfirmationNamingTheLimitAndAcceptsWithIt() async throws {
    let folder = try #require(NativeFlintLongContextRow2037Tests.folder)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "flint", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first { $0.kind == "chat" })
    var profile = NativeLoadProfile()
    profile.context = .tokens(400_000)
    do {
      _ = try await host.load(entry.id, profile: profile)
      Issue.record("a context beyond 262,144 needs a confirmation")
    } catch let failure as CoreFailure {
      #expect(failure.code == "confirmation_required")
      #expect(failure.message.contains("262144") && failure.message.contains("256K") && failure.message.contains("524288"), "\(failure.message)")
    }
    profile.context = .tokens(600_000)
    profile.acknowledgeBeyondRecommendedContext = true
    do { _ = try await host.load(entry.id, profile: profile); Issue.record("524,288 is the ceiling") } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_input" && failure.message.contains("524288"))
    }
    profile.context = .tokens(400_000)
    let loaded = try await host.load(entry.id, profile: profile)
    #expect(loaded.model?.contextTokens == 400_000, "\(String(describing: loaded.model?.contextTokens))")
    #expect(await host.residentFlintKernelActive(id: entry.id) == false, "extended context cannot use the fixed 256K resident banks")
    profile.context = .automatic
    profile.flintKernel = false // Automatic context clamping is independent of resident-kernel parity.
    profile.acknowledgeBeyondRecommendedContext = nil
    let automatic = try await host.load(entry.id, profile: profile)
    #expect((automatic.model?.contextTokens ?? 0) <= 262_144)
  }
}
