// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// specs/orvlet-engine-embedding-runtime-identity.md
private struct IdentityEncoder: NativeSentenceEncoder {
  let dimensions = 3
  let files: String
  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
    ([1, 0, 0], 2)
  }
  func compatibilityIdentity(policy: NativeEmbeddingInputPolicy, contextTokens: Int?, checkpoint: Bool) -> KnowledgeEmbeddingIdentity? {
    policy.identity(.init(provider: "mlx-swift-embedding-v1", model: files, language: "und", revision: 1, dimension: 3,
      systemVersion: NativeEmbeddingRuntime.mlx, strategy: "mean", normalization: "l2-v1", pipeline: "dense|v1"), contextTokens: contextTokens)
  }
}

private struct AnonymousEncoder: NativeSentenceEncoder {
  let dimensions = 3
  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
    ([1, 0, 0], 2)
  }
}

@Suite(.serialized) struct NativeEmbeddingRuntimeIdentityTests {
  init() { MetalLibraryAnchor.register }

  private static let packageDirectory = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

  @Test func everySelectionReportsThePinnedRuntimeRevisions() throws {
    #expect(NativeEmbeddingSelection.runtime == NativeEmbeddingRuntime.mlx)
    #expect(NativeDecoderEmbeddingSelection.runtime == NativeEmbeddingRuntime.mlx)
    #expect(!NativeEmbeddingRuntime.mlx.contains("604fae710a4e3324346fc59e3845952350acd4b7"))
    let resolved = try JSONSerialization.jsonObject(with: Data(contentsOf: Self.packageDirectory.appendingPathComponent("Package.resolved"))) as? [String: Any]
    let pins = try #require(resolved?["pins"] as? [[String: Any]])
    func state(_ identity: String) -> [String: Any]? { pins.first { $0["identity"] as? String == identity }?["state"] as? [String: Any] }
    #expect(state("mlx-swift")?["revision"] as? String == NativeEmbeddingRuntime.mlxSwiftRevision)
    // Since the 2026-10-29 MLX 0.32.4 bump mlx-swift is pinned by revision (no SwiftPM version is
    // recorded), so the constant names the MLX version that revision carries:
    #expect(state("mlx-swift")?["version"] == nil)
    let versionHeader = try String(contentsOf: Self.packageDirectory
      .appendingPathComponent(".build/checkouts/mlx-swift/Source/Cmlx/mlx/mlx/version.h"), encoding: .utf8)
    let major = try #require(versionHeader.components(separatedBy: "\n").first { $0.contains("MLX_VERSION_MAJOR") }
      .map { Int($0.split(separator: " ").last ?? "") })
    let minor = try #require(versionHeader.components(separatedBy: "\n").first { $0.contains("MLX_VERSION_MINOR") }
      .map { Int($0.split(separator: " ").last ?? "") })
    let patch = try #require(versionHeader.components(separatedBy: "\n").first { $0.contains("MLX_VERSION_PATCH") }
      .map { Int($0.split(separator: " ").last ?? "") })
    #expect("\(major ?? -1).\(minor ?? -1).\(patch ?? -1)" == NativeEmbeddingRuntime.mlxSwiftVersion)
    #expect(state("mlx-swift-lm")?["revision"] as? String == NativeEmbeddingRuntime.mlxSwiftLMRevision)
    #expect(state("swift-transformers")?["revision"] as? String == NativeEmbeddingRuntime.tokenizersRevision)
    #expect(state("swift-transformers")?["version"] as? String == NativeEmbeddingRuntime.tokenizersVersion)
    #expect(NativeEmbeddingRuntime.coreML.hasSuffix("tokenizers-\(NativeEmbeddingRuntime.tokenizersVersion)@\(NativeEmbeddingRuntime.tokenizersRevision)"))
  }

  @Test func compatibilityKeyCoversEveryFieldAndEscapesSeparators() {
    let base = KnowledgeEmbeddingIdentity(provider: "p", model: "m", language: "und", revision: 1, dimension: 384,
      systemVersion: "s", strategy: "mean", normalization: "l2-v1", pipeline: "a|b%c")
    #expect(base.compatibilityKey == "v1|p|m|und|1|384|s|mean|l2-v1|a%7Cb%25c")
    let variants = [
      KnowledgeEmbeddingIdentity(provider: "q", model: "m", language: "und", revision: 1, dimension: 384, systemVersion: "s", strategy: "mean", normalization: "l2-v1", pipeline: "a|b%c"),
      .init(provider: "p", model: "n", language: "und", revision: 1, dimension: 384, systemVersion: "s", strategy: "mean", normalization: "l2-v1", pipeline: "a|b%c"),
      .init(provider: "p", model: "m", language: "en", revision: 1, dimension: 384, systemVersion: "s", strategy: "mean", normalization: "l2-v1", pipeline: "a|b%c"),
      .init(provider: "p", model: "m", language: "und", revision: 2, dimension: 384, systemVersion: "s", strategy: "mean", normalization: "l2-v1", pipeline: "a|b%c"),
      .init(provider: "p", model: "m", language: "und", revision: 1, dimension: 768, systemVersion: "s", strategy: "mean", normalization: "l2-v1", pipeline: "a|b%c"),
      .init(provider: "p", model: "m", language: "und", revision: 1, dimension: 384, systemVersion: "t", strategy: "mean", normalization: "l2-v1", pipeline: "a|b%c"),
      .init(provider: "p", model: "m", language: "und", revision: 1, dimension: 384, systemVersion: "s", strategy: "first", normalization: "l2-v1", pipeline: "a|b%c"),
      .init(provider: "p", model: "m", language: "und", revision: 1, dimension: 384, systemVersion: "s", strategy: "mean", normalization: "none", pipeline: "a|b%c"),
      .init(provider: "p", model: "m", language: "und", revision: 1, dimension: 384, systemVersion: "s", strategy: "mean", normalization: "l2-v1", pipeline: "a|b%d"),
    ]
    #expect(Set(variants.map(\.compatibilityKey) + [base.compatibilityKey]).count == variants.count + 1)
  }

  @Test func embeddingResponsesCarryTheEncodersIdentityForTheRequestedPolicy() async throws {
    func host(_ encoder: any NativeSentenceEncoder) -> EngineModelHost {
      var options = EngineOptions(); options.home = "/nonexistent"; options.embeddingModel = "encoder"; options.idleUnloadSeconds = 0
      return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options, scanCatalog: { settings in
        var entry = EngineCatalogEntry(id: "encoder", name: "encoder", source: "library", format: "gguf", path: settings.home ?? "/fixture", sizeBytes: 0, quantization: nil)
        entry.kind = "embedding"
        return EngineCatalogScan(entries: [entry], folders: [])
      }, loadEmbedding: { _, _ in encoder })
    }
    let owner = host(IdentityEncoder(files: "a"))
    let (complete, descriptor) = try await owner.embed(model: "encoder", inputs: ["one", "two"])
    let expected = IdentityEncoder(files: "a").compatibilityIdentity(policy: .completeWindows, contextTokens: nil, checkpoint: false)!
    #expect(complete.identity == expected.compatibilityKey)
    let (truncated, _) = try await owner.embed(model: "encoder", inputs: ["one"], options: .init(policy: .truncate))
    #expect(truncated.identity != complete.identity)
    let request = try LocalEmbeddingRequest(body: Data(#"{"model":"encoder","input":["one","two"]}"#.utf8))
    let response = try request.response(complete, descriptor: descriptor)
    #expect((response["orvlet"] as? [String: Any])?["embedding_identity"] as? String == expected.compatibilityKey)
    await owner.shutdown()

    // A replaced checkpoint (other file contents) reports another identity.
    let replaced = host(IdentityEncoder(files: "b"))
    #expect(try await replaced.embed(model: "encoder", inputs: ["one"]).0.identity != complete.identity)
    await replaced.shutdown()

    // An encoder without an identity reports none, so the Host refuses to store its vectors.
    let anonymous = host(AnonymousEncoder())
    let (plain, plainDescriptor) = try await anonymous.embed(model: "encoder", inputs: ["one"])
    #expect(plain.identity == nil)
    let plainResponse = try LocalEmbeddingRequest(body: Data(#"{"model":"encoder","input":"one"}"#.utf8)).response(plain, descriptor: plainDescriptor)
    #expect((plainResponse["orvlet"] as? [String: Any])?["embedding_identity"] == nil)
    await anonymous.shutdown()
  }
}
