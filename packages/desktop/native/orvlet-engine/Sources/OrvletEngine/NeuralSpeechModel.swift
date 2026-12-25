// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The one neural speech model Orvlet supports (specs/neural-voice-synthesis.md): Qwen3-TTS 1.7B
/// custom-voice on Core ML, as TTSKit 1.1.0 lays it out, plus the Qwen3 tokenizer files.
enum NeuralSpeechModel {
  static let modelID = "qwen3-tts-1.7b"
  static let displayName = "Qwen3-TTS 1.7B"
  /// Argmax documents the 1.7B download as about 2.2 GB.
  static let expectedBytes: Int64 = 2_200_000_000
  static let repository = "argmaxinc/ttskit-coreml"
  static let tokenizerRepository = "Qwen/Qwen3-0.6B"
  /// The upstream weights the Core ML files convert (specs/neural-voice-synthesis.md, "Model licences
  /// and acceptance"): Qwen states Apache-2.0 for them, while the conversion repository states no
  /// licence at the pinned commit, so its licence is `unknown` and a download needs the user's
  /// acceptance (key `none`). The installer re-checks the live listing; this pinned value only lets
  /// the status surface the licence before any download is attempted.
  static let upstreamRepository = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice"
  static let upstreamLicenseID = "apache-2.0"
  static let modelLicense = HubLicense.classify(id: nil)
  /// Pinned commits (specs/neural-voice-synthesis.md): a download never follows a moving branch.
  /// `ttskit-coreml` at 2026-07-27 (the 1.7B components total 2,168,126,409 bytes there).
  static let revision = "065712357592bc0d194cf7cd91852c5cde3eb1b8"
  /// `Qwen3-0.6B` at 2025-07-26.
  static let tokenizerRevision = "c1899de289a04d12100db370d81485cdf75e47ca"
  /// TTSKit's `Qwen3TTSConstants.modelFamilyDir`.
  static let familyDirectory = "qwen3_tts"
  /// TTSKit's `TTSModelVariant.qwen3TTS_1_7b.versionDir`.
  static let versionDirectory = "12hz-1.7b-customvoice"
  /// Component folder → TTSKit 1.1.0's default quantization variant (`Qwen3VariantDefaults`).
  static let components: [(component: String, variant: String)] = [
    ("text_projector", "W8A16"),
    ("code_embedder", "W16A16"),
    ("multi_code_embedder", "W16A16"),
    ("code_decoder", "W8A16-stateful"),
    ("multi_code_decoder", "W8A16-multifunction"),
    ("speech_decoder", "W8A16-multifunction"),
  ]
  static let requiredTokenizerFiles: Set<String> = ["tokenizer.json", "tokenizer_config.json"]
  static let optionalTokenizerFiles: Set<String> = ["config.json"]
  /// Files deeper than this or with unexpected characters are never written.
  static let maximumPathComponents = 12
  static let maximumFiles = 2_000

  /// The folder prefix (`qwen3_tts/<component>/<version>/<variant>/`) of each component.
  static var componentPrefixes: [String] {
    components.map { "\(familyDirectory)/\($0.component)/\(versionDirectory)/\($0.variant)/" }
  }

  /// A relative path that is safe to create under the install folder.
  static func safeRelativePath(_ path: String) -> Bool {
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    return path.utf8.count <= 1024 && (1...maximumPathComponents).contains(parts.count)
      && parts.allSatisfy { HubModelFiles.safeComponent(String($0)) }
  }

  /// The model files of a repository listing: everything inside the six component folders.
  static func selectModelFiles(_ files: [HubFile]) throws -> [HubFile] {
    let prefixes = componentPrefixes
    let selected = files.filter { file in prefixes.contains { file.path.hasPrefix($0) } }
    for prefix in prefixes where !selected.contains(where: { $0.path.hasPrefix(prefix) }) {
      throw CoreFailure(code: "neural_speech_listing",
        message: "\(repository) does not contain \(prefix.dropLast()); the neural speech model cannot be installed.")
    }
    try checkListed(selected, repository: repository)
    return selected
  }

  /// The tokenizer files of the tokenizer repository listing.
  static func selectTokenizerFiles(_ files: [HubFile]) throws -> [HubFile] {
    let selected = files.filter { requiredTokenizerFiles.contains($0.path) || optionalTokenizerFiles.contains($0.path) }
    for name in requiredTokenizerFiles.sorted() where !selected.contains(where: { $0.path == name }) {
      throw CoreFailure(code: "neural_speech_listing", message: "\(tokenizerRepository) does not list \(name).")
    }
    try checkListed(selected, repository: tokenizerRepository)
    return selected
  }

  private static func checkListed(_ files: [HubFile], repository: String) throws {
    guard files.count <= maximumFiles else {
      throw CoreFailure(code: "neural_speech_listing", message: "\(repository) lists more files than Orvlet accepts.")
    }
    for file in files {
      guard safeRelativePath(file.path), file.size >= 0, file.sha256 != nil || file.gitOid != nil else {
        throw CoreFailure(code: "neural_speech_listing",
          message: "\(repository) lists \(file.path) without a size and checksum Orvlet can verify.")
      }
    }
  }

  /// One speaker of the 1.7B custom-voice model (TTSKit's `Qwen3Speaker`).
  struct Voice: Sendable, Equatable {
    let id: String
    let name: String
    /// The speaker's native language, where it sounds best.
    let language: String
    let description: String
    var json: [String: Any] { ["id": id, "name": name, "language": language, "description": description] }
  }

  static let voices: [Voice] = [
    Voice(id: "ryan", name: "Ryan", language: "English", description: "Dynamic male voice with strong rhythmic drive."),
    Voice(id: "aiden", name: "Aiden", language: "English", description: "Sunny American male voice with a clear midrange."),
    Voice(id: "ono-anna", name: "Ono Anna", language: "Japanese", description: "Playful Japanese female voice with a light, nimble timbre."),
    Voice(id: "sohee", name: "Sohee", language: "Korean", description: "Warm Korean female voice with rich emotion."),
    Voice(id: "eric", name: "Eric", language: "Chinese (Sichuan)", description: "Lively Chengdu male voice with a slightly husky brightness."),
    Voice(id: "dylan", name: "Dylan", language: "Chinese (Beijing)", description: "Youthful Beijing male voice with a clear, natural timbre."),
    Voice(id: "serena", name: "Serena", language: "Chinese", description: "Warm, gentle young female voice."),
    Voice(id: "vivian", name: "Vivian", language: "Chinese", description: "Bright, slightly edgy young female voice."),
    Voice(id: "uncle-fu", name: "Uncle Fu", language: "Chinese", description: "Seasoned male voice with a low, mellow timbre."),
  ]

  /// TTSKit's `Qwen3Language` raw values.
  static let languages = ["english", "chinese", "japanese", "korean", "german", "french", "russian", "portuguese",
    "spanish", "italian"]

  // MARK: Installed layout

  /// `<root>/staging` while downloading, `<root>/installed` once complete.
  struct Layout: Sendable {
    let root: URL
    var staging: URL { root.appendingPathComponent("staging", isDirectory: true) }
    var installed: URL { root.appendingPathComponent("installed", isDirectory: true) }
    /// Model files under `<installed>/model/…`, tokenizer files under `<installed>/tokenizer/…`.
    static let modelFolderName = "model"
    static let tokenizerFolderName = "tokenizer"
    static let manifestName = "manifest.json"
    var modelFolder: URL { installed.appendingPathComponent(Self.modelFolderName, isDirectory: true) }
    var tokenizerFolder: URL { installed.appendingPathComponent(Self.tokenizerFolderName, isDirectory: true) }
    var manifest: URL { installed.appendingPathComponent(Self.manifestName) }

    init(stateDirectory: URL) {
      root = stateDirectory.appendingPathComponent("neural-speech", isDirectory: true)
        .appendingPathComponent(NeuralSpeechModel.modelID, isDirectory: true)
    }
  }

  /// What `manifest.json` records about an installation.
  struct Manifest: Codable, Sendable, Equatable {
    struct File: Codable, Sendable, Equatable {
      /// Relative to the install folder (`model/…` or `tokenizer/…`).
      let path: String
      let size: Int64
      let sha256: String?
      let gitOid: String?
    }
    let model: String
    let repository: String
    let revision: String
    let tokenizerRepository: String
    let tokenizerRevision: String
    let installedAt: Double
    let files: [File]
    var bytes: Int64 { files.reduce(0) { $0 + $1.size } }
  }

  /// Checks an installed folder without network: the manifest, every listed file's size, each
  /// component folder and the tokenizer. Returns the manifest, or why the install is unusable.
  static func validate(_ layout: Layout) -> Result<Manifest, CoreFailure> {
    let files = FileManager.default
    guard let data = try? Data(contentsOf: layout.manifest), data.count <= 8 << 20,
      let manifest = try? JSONDecoder().decode(Manifest.self, from: data), manifest.model == modelID else {
      return .failure(unavailable("The neural speech model is not installed. Download it in Settings → Voice."))
    }
    for file in manifest.files {
      guard safeRelativePath(file.path) else { return .failure(unavailable("The neural speech model's manifest is invalid. Remove and download it again.")) }
      let url = layout.installed.appendingPathComponent(file.path)
      let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize.map(Int64.init)
      guard size == file.size else {
        return .failure(unavailable("The neural speech model is incomplete (\(file.path)). Remove and download it again."))
      }
    }
    for prefix in componentPrefixes {
      var isDirectory: ObjCBool = false
      guard files.fileExists(atPath: layout.modelFolder.appendingPathComponent(prefix).path, isDirectory: &isDirectory),
        isDirectory.boolValue else {
        return .failure(unavailable("The neural speech model is missing \(prefix.dropLast()). Remove and download it again."))
      }
    }
    guard files.fileExists(atPath: layout.tokenizerFolder.appendingPathComponent("tokenizer.json").path) else {
      return .failure(unavailable("The neural speech tokenizer is missing. Remove and download the model again."))
    }
    return .success(manifest)
  }

  static func unavailable(_ message: String) -> CoreFailure { CoreFailure(code: "unavailable_capability", message: message) }
}
