// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

struct EngineChatTemplateSources: Codable, Sendable, Equatable {
  var `default`: String? = nil
  var tool_use: String? = nil
  var isEmpty: Bool { self.default == nil && tool_use == nil }
  func source(hasTools: Bool) -> String? { hasTools ? (tool_use ?? self.default) : self.default }
  func merging(_ overrides: Self) -> Self {
    Self(default: overrides.default ?? self.default, tool_use: overrides.tool_use ?? tool_use)
  }
  func validate(maximumBytes: Int = 32_768) throws {
    for value in [self.default, tool_use].compactMap({ $0 }) {
      guard !value.isEmpty, value.utf8.count <= maximumBytes, !value.contains("\0") else {
        throw CoreFailure(code: "invalid_input", message: "A template must contain 1–\(maximumBytes) UTF-8 bytes and no NUL characters.")
      }
    }
  }
}

struct EngineChatTemplateEdit: Codable, Sendable {
  let expectedRevision: Int
  let baseFingerprint: String
  let overrides: EngineChatTemplateSources
}
struct EngineChatTemplateView: Codable, Sendable {
  let model: String
  let format: String
  let revision: Int
  let baseFingerprint: String
  let installed: EngineChatTemplateSources
  let overrides: EngineChatTemplateSources
  let savedDigest: String
  let activeDigest: String?
  let requiresReload: Bool
  let baseChanged: Bool
}
struct EngineChatTemplatePreview: Codable, Sendable {
  struct Check: Codable, Sendable { let name: String; let tokens: Int }
  let prompt: String
  let tokens: Int
  let checks: [Check]
  var digest: String
  var controlTokenGuardWarning: String? = nil
}
struct EngineChatTemplateBinding: Codable, Sendable, Equatable {
  let sources: EngineChatTemplateSources
  let digest: String
  let custom: Bool
}
struct EngineChatTemplateBase: Sendable {
  let model: String
  let format: String
  let path: String
  let fingerprint: String
  let installed: EngineChatTemplateSources

  static func hash(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
  func binding(_ overrides: EngineChatTemplateSources) throws -> EngineChatTemplateBinding {
    let sources = installed.merging(overrides)
    let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
    return .init(sources: sources, digest: Self.hash(Data(fingerprint.utf8) + (try encoder.encode(sources))), custom: !overrides.isEmpty)
  }

  static func read(_ entry: EngineCatalogEntry) async throws -> Self {
    try await Task.detached(priority: .utility) {
      let path = entry.location.resolvingSymlinksInPath().path
      var identity = Data((entry.id + "\0" + path + "\0" + entry.format).utf8)
      let sources: EngineChatTemplateSources
      if entry.format == "gguf" {
        let metadata = try GGUFModelMetadata.inspect(entry.location)
        sources = .init(default: metadata.template)
        for url in metadata.artifactURLs {
          let attrs = try url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .fileResourceIdentifierKey])
          identity.append(Data("\(url.path)\0\(attrs.fileSize ?? 0)\0\(attrs.contentModificationDate?.timeIntervalSince1970 ?? 0)".utf8))
        }
      } else {
        var config: [String: Any] = [:]
        for name in ["tokenizer.json", "tokenizer.model", "vocab.json", "merges.txt", "tokenizer_config.json", "chat_template.jinja", "chat_template.json", "config.json"] {
          let url = entry.location.appendingPathComponent(name)
          guard FileManager.default.fileExists(atPath: url.path) else { continue }
          let attrs = try url.resourceValues(forKeys: [.fileSizeKey])
          guard (attrs.fileSize ?? Int.max) <= 128 * 1024 * 1024 else {
            throw CoreFailure(code: "invalid_input", message: "The model's tokenizer metadata exceeds 128 MiB.")
          }
          let data = try Data(contentsOf: url)
          identity.append(Data((name + "\0").utf8)); identity.append(data)
          if name == "tokenizer_config.json" { config = (try JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:] }
        }
        let jinja = entry.location.appendingPathComponent("chat_template.jinja")
        let json = entry.location.appendingPathComponent("chat_template.json")
        if FileManager.default.fileExists(atPath: jinja.path) {
          sources = .init(default: try String(contentsOf: jinja, encoding: .utf8))
        } else if FileManager.default.fileExists(atPath: json.path),
          let object = try JSONSerialization.jsonObject(with: Data(contentsOf: json)) as? [String: Any],
          let source = object["chat_template"] as? String {
          sources = .init(default: source)
        } else if let source = config["chat_template"] as? String { sources = .init(default: source) }
        else if let variants = config["chat_template"] as? [[String: Any]] {
          var value = EngineChatTemplateSources()
          for item in variants {
            if item["name"] as? String == "default" { value.default = item["template"] as? String }
            if item["name"] as? String == "tool_use" { value.tool_use = item["template"] as? String }
          }
          sources = value
        } else { sources = .init() }
      }
      // Installed checkpoints retain their existing loader limits. Only user edits use 32 KiB.
      for source in [sources.default, sources.tool_use].compactMap({ $0 }) where source.utf8.count > 1_048_576 {
        throw CoreFailure(code: "invalid_input", message: "This installed template exceeds the editor's 1 MiB display limit.")
      }
      return Self(model: entry.id, format: entry.format == "gguf" ? "gguf" : "mlx", path: path,
        fingerprint: hash(identity), installed: sources)
    }.value
  }
}
