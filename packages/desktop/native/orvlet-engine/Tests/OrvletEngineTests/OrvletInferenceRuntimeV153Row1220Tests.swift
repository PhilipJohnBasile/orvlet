// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct OrvletInferenceRuntimeV153Row1220Tests {
  /// Locates MLX's Metal library when this suite runs in its own test process.
  init() { MetalLibraryAnchor.register }

  private func localRoot() throws -> URL {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-ffi-row1220-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    return root
  }

  @Test func explicitTemporaryRootsDiscoverOnlyLocalModels() async throws {
    let root = try localRoot()
    defer { try? FileManager.default.removeItem(at: root) }
    let runtime = try OrvletInferenceRuntime(configuration: .init(
      modelsDirectory: root.appendingPathComponent("models", isDirectory: true).path,
      homeDirectory: root.path,
      stateDirectory: root.appendingPathComponent("state", isDirectory: true).path))

    #expect(try await runtime.models(refresh: true).isEmpty)
    try await runtime.unload()
  }

  @Test func invalidConfigurationIsRejectedBeforeCreatingTheHost() throws {
    #expect(throws: OrvletInferenceError.self) {
      try OrvletInferenceRuntime(configuration: .init(idleUnloadSeconds: -1))
    }
    #expect(throws: OrvletInferenceError.self) {
      try OrvletInferenceRuntime(configuration: .init(homeDirectory: "relative/path"))
    }
  }

  @Test func configurationJSONUsesRuntimeDefaultsWhenOptionalFieldsAreOmitted() throws {
    let configuration = try JSONDecoder().decode(OrvletInferenceConfiguration.self, from: Data("{}".utf8))
    #expect(configuration.idleUnloadSeconds == 900)
    #expect(configuration.promptReuse)
    #expect(configuration.modelsDirectory == nil)
  }

  @Test func invalidRequestsFailBeforeModelDiscoveryOrInference() async throws {
    let root = try localRoot()
    defer { try? FileManager.default.removeItem(at: root) }
    let runtime = try OrvletInferenceRuntime(configuration: .init(homeDirectory: root.path))

    do {
      _ = try await runtime.complete(model: "", messages: [.init(role: .user, content: "hello")])
      Issue.record("an empty model identifier must be refused")
    } catch let error as OrvletInferenceError {
      #expect(error.code == "invalid_input")
    }

    do {
      _ = try await runtime.complete(model: "missing-model", messages: [])
      Issue.record("an empty message list must be refused")
    } catch let error as OrvletInferenceError {
      #expect(error.code == "invalid_input")
    }
  }
}
