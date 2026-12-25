// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A repository at one pinned commit whose file sizes and digests are packaged with the engine (row 2464,
/// specs/orvlet-engine.md, "Hugging Face mirror for file downloads"). A pull that names a packaged pin reads the
/// revision, file list, sizes and checksums here instead of asking Hugging Face first, so a configured mirror is the
/// only network the pull needs. The digests are compiled into the binary; a file that changes under the pin fails
/// verification instead of being accepted.
struct PinnedModel: Sendable, Equatable {
  let repository: String
  let revision: String
  let format: String
  let licenseID: String
  /// Every file the Hub lists at the pin, with the same checksums the Hub publishes.
  let files: [HubFile]
}

struct PinnedModelCatalog: Sendable, Equatable {
  let entries: [PinnedModel]

  func entry(repository: String, format: String, revision: String) -> PinnedModel? {
    entries.first { $0.repository == repository && $0.format == format && $0.revision == revision }
  }

  /// Details for a packaged pin, or nil when this catalog does not carry the repository at that commit.
  func details(repository: String, format: String, revision: String, source: ModelHubSource) -> HubModelDetails? {
    guard source == .huggingface, format == "mlx", let entry = entry(repository: repository, format: format, revision: revision) else {
      return nil
    }
    let selected = HubCatalog.mlxFiles(entry.files)
    let weights = selected.filter { $0.path.hasSuffix(".safetensors") }
    return HubModelDetails(
      source: source, id: repository, revision: revision, format: entry.format, gated: "false",
      license: HubLicense.classify(id: entry.licenseID), pipelineTag: "text-generation", files: selected,
      totalBytes: selected.reduce(0) { $0 + max(0, $1.size) }, variants: [],
      weightBytes: weights.isEmpty ? nil : weights.reduce(0) { $0 + max(0, $1.size) },
      contextTokens: nil, quantization: nil, shape: nil, capabilities: ["text"])
  }

  /// Recursive Flint's MLX 4-bit build at the revision the Library entry names (specs/flint-model-library.md).
  /// The Hub listing recorded by the engine when this revision was installed on 2026-10-26.
  static let flint = PinnedModel(
    repository: "RecursiveSI/flint-int4",
    revision: "3b93f9053b530488405ae9fca51d4900d6ce21f0",
    format: "mlx",
    licenseID: "apache-2.0",
    files: [
      HubFile(path: "LICENSE", size: 11356, sha256: nil, gitOid: "f49a4e16e68b128803cc2dcea614603632b04eac"),
      HubFile(path: "README.md", size: 1621, sha256: nil, gitOid: "a4ea959c04990eace144e2068e374e5ff88e7086"),
      HubFile(path: "chat_template.jinja", size: 2328, sha256: nil, gitOid: "c70e1186a4bf2211cb559098eb44eacbac194a50"),
      HubFile(path: "config.json", size: 3082, sha256: nil, gitOid: "7085a01d275f0dd0af7a8f07cc5b6cbf85611fe6"),
      HubFile(path: "flint-int4.json", size: 1206, sha256: nil, gitOid: "feecfa165d0cb827d4f8d1dfe162a0704d100ee9"),
      HubFile(path: "generation_config.json", size: 202, sha256: nil, gitOid: "a19207ebc9ead0c5b163131d55a8574abc93d06e"),
      HubFile(path: "model-00000.safetensors", size: 4745746152, sha256: "1a362742a0136c95ed751e2c56d83e63d4ed9ac674984b23b368f105d16cfe7a", gitOid: "6830b58094cd1a113953637c6a40ff0ba5679a01"),
      HubFile(path: "model-00001.safetensors", size: 4682022280, sha256: "12979140fa019042ff5cdec4c0237cc87db13b56428ce7fe093dd9d33893ea32", gitOid: "dec76441ce8142a9f622a2a38333ebfc89cf2a55"),
      HubFile(path: "model-00002.safetensors", size: 4682022280, sha256: "01805c6b882fdec008b0184ec68e7516102205b521e63ca5126f9d52b9aed87b", gitOid: "30e0c1f0d2cb2520fc65d23666c8fd12e119555b"),
      HubFile(path: "model-00003.safetensors", size: 4682022280, sha256: "9380ed032d90e0ff566d49672faf292f354b3b0e7320820c150eeed8c75e9d42", gitOid: "1695caba50f914a84b681b729598dd92f127284c"),
      HubFile(path: "model-00004.safetensors", size: 3777099608, sha256: "c1ba12d2c2a80feb5e554554a01cfde2b71c2638e27fc0ee597b4121399eff99", gitOid: "d64bea27a3305733fe63b97220d4e00696f5e4dc"),
      HubFile(path: "special_tokens_map.json", size: 20192, sha256: nil, gitOid: "c7c7477a42df8aeb569118bf9ba441649a6366d2"),
      HubFile(path: "tokenizer.json", size: 10879128, sha256: "a263cce0b7e2b03f7ee07ce809783ef4b47f160c3f268a4ea1524f638da45b68", gitOid: "69af000a64abe09316cf2248ebdde9a248846f2c"),
      HubFile(path: "tokenizer_config.json", size: 30439, sha256: nil, gitOid: "ba3dc958917acb0f130ecfd7b7b359b1fd81e1b6"),
    ])

  /// Pins Orvlet ships digests for. A pin outside this list still reads Hugging Face, as before.
  static let packaged = PinnedModelCatalog(entries: [flint])
}
