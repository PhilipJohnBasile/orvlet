// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import MLXVLM

/// Local loader and family gate for the pinned MLXVLM Gemma 4 assistant implementation. It drafts
/// language tokens from the target's shared hidden/KV state; it is not a vision encoder and must
/// never enable image input for another MTP drafter.
enum NativeGemma4AssistantMTPRow1274 {
  private static let pairs: Set<String> = [
    "gemma4\u{0}gemma4_assistant",
    "gemma4_unified\u{0}gemma4_unified_assistant",
  ]

  struct Loaded: Sendable {
    let container: MTPDrafterContainer
    let assistantFamily: String
    let weightsBytes: UInt64
  }

  struct Prepared: Sendable {
    let directory: URL
    let assistantFamily: String
    let weightsBytes: UInt64
    fileprivate let configIdentity: LocalMLXModel.FileIdentity
    fileprivate let inventory: Inventory
  }

  static func supports(targetFamily: String, assistantFamily: String) -> Bool {
    pairs.contains(targetFamily + "\u{0}" + assistantFamily)
  }

  static func acceptsImages(targetFamily: String, assistantFamily: String, hasImages: Bool) -> Bool
  {
    !hasImages || supports(targetFamily: targetFamily, assistantFamily: assistantFamily)
  }

  /// Validates only an already-installed assistant folder. The caller reserves the returned weight
  /// estimate with the Engine memory owner before calling `load(_:)`.
  static func prepareLocal(directory: URL, targetFamily: String) throws -> Prepared {
    let root = directory.standardizedFileURL
    guard root.isFileURL, root.path.hasPrefix("/"),
      let config = try config(at: root),
      supports(targetFamily: targetFamily, assistantFamily: config.family)
    else {
      throw CoreFailure(
        code: "unavailable_capability",
        message:
          "Choose an installed Gemma 4 assistant checkpoint that matches the loaded Gemma 4 target."
      )
    }

    let before = try inventory(root)
    guard before.bytes > 0 else {
      throw CoreFailure(
        code: "invalid_input",
        message: "The Gemma 4 assistant folder has no completed safetensors weights.")
    }
    return Prepared(
      directory: root, assistantFamily: config.family, weightsBytes: before.bytes,
      configIdentity: config.identity, inventory: before)
  }

  /// Loads an already-validated folder directly from disk. No downloader or model registry id is
  /// involved. The factory's configuration decoder and weight loader remain the authority.
  static func load(_ prepared: Prepared) async throws -> Loaded {
    let root = prepared.directory
    guard try config(at: root)?.identity == prepared.configIdentity,
      try inventory(root) == prepared.inventory
    else {
      throw CoreFailure(
        code: "provider_changed",
        message:
          "The Gemma 4 assistant files changed before loading. Refresh the model list and retry.")
    }
    await register()
    let factory = MTPDrafterModelFactory.shared
    let modelConfiguration = ModelConfiguration(directory: root, defaultPrompt: "")
    let resolved = modelConfiguration.resolved(modelDirectory: root, tokenizerDirectory: root)
    let context = try await factory._load(
      configuration: resolved, tokenizerLoader: NativeMLXTokenizerLoader())
    guard try config(at: root)?.identity == prepared.configIdentity,
      try inventory(root) == prepared.inventory
    else {
      throw CoreFailure(
        code: "provider_changed",
        message:
          "The Gemma 4 assistant files changed while they were loading. Refresh the model list and retry."
      )
    }
    guard context.model is Gemma4AssistantDraftModel else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "The selected local checkpoint did not load as a Gemma 4 assistant drafter.")
    }
    return Loaded(
      container: factory._wrap(context), assistantFamily: prepared.assistantFamily,
      weightsBytes: prepared.weightsBytes)
  }

  static func register() async {
    await Gemma4AssistantRegistration.register()
  }

  private struct AssistantConfig {
    let family: String
    let identity: LocalMLXModel.FileIdentity
  }

  fileprivate struct Inventory: Sendable, Equatable {
    let files: [LocalMLXModel.FileIdentity]
    let bytes: UInt64
  }

  private static func config(at directory: URL) throws -> AssistantConfig? {
    let url = directory.appendingPathComponent("config.json")
    let identity = try LocalMLXModel.fileIdentity(url)
    guard identity.size <= 1_048_576,
      let object = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any],
      let family = object["model_type"] as? String
    else { return nil }
    return AssistantConfig(family: family, identity: identity)
  }

  private static func inventory(_ directory: URL) throws -> Inventory {
    let files = try FileManager.default.contentsOfDirectory(
      at: directory, includingPropertiesForKeys: nil
    )
    .filter { ["json", "jinja", "safetensors"].contains($0.pathExtension) }
    .sorted { $0.lastPathComponent < $1.lastPathComponent }
    guard files.count <= 512, files.contains(where: { $0.pathExtension == "safetensors" }) else {
      throw CoreFailure(
        code: "invalid_input",
        message: "The Gemma 4 assistant folder is incomplete or contains too many files.")
    }
    var bytes: UInt64 = 0
    var identities: [LocalMLXModel.FileIdentity] = []
    for file in files {
      let identity = try LocalMLXModel.fileIdentity(file)
      if file.pathExtension == "safetensors" {
        let (next, overflow) = bytes.addingReportingOverflow(identity.size)
        guard !overflow else {
          throw CoreFailure(
            code: "invalid_input", message: "The assistant checkpoint is too large to load.")
        }
        bytes = next
      }
      identities.append(identity)
    }
    return Inventory(files: identities, bytes: bytes)
  }
}
