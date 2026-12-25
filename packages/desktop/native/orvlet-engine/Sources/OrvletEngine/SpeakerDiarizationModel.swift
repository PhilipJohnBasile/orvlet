// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The one speaker diarization model Orvlet supports (specs/speakerkit-voiceprint-diarization-v153-row-1190.md):
/// Argmax's Core ML conversion of the pyannote segmenter, WeSpeaker embedder and PLDA projector, laid
/// out as SpeakerKit 1.1.0 expects. Weights are CC BY 4.0 and total about 12 MB.
enum SpeakerDiarizationModel {
  static let modelID = "speakerkit-pyannote"
  static let displayName = "SpeakerKit speaker diarization (pyannote)"
  static let expectedBytes: Int64 = 12_000_000
  static let repository = "argmaxinc/speakerkit-coreml"
  /// `speakerkit-coreml` at 2026-09-13; a download never follows a moving branch.
  static let revision = "556fc52a13327837688f02289457cded017802e9"
  /// Folder → variant, matching SpeakerKit 1.1.0's macOS 15+ defaults (`ModelInfo.segmenter()`,
  /// `.embedder()`, `.plda()`). `SpeakerKitSpeakerDiarizer` passes these exact variants.
  static let components: [(folder: String, version: String, variant: String)] = [
    ("speaker_segmenter", "pyannote-v3", "W8A16"),
    ("speaker_embedder", "pyannote-v3", "W8A16"),
    ("speaker_clusterer", "pyannote-v4", "W32A32"),
  ]
  static let maximumPathComponents = 10
  static let maximumFiles = 200

  static var componentPrefixes: [String] { components.map { "\($0.folder)/\($0.version)/\($0.variant)/" } }

  static func safeRelativePath(_ path: String) -> Bool {
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    return path.utf8.count <= 1024 && (1...maximumPathComponents).contains(parts.count)
      && parts.allSatisfy { HubModelFiles.safeComponent(String($0)) }
  }

  /// The files inside the three component folders of a repository listing.
  static func selectFiles(_ files: [HubFile]) throws -> [HubFile] {
    let prefixes = componentPrefixes
    let selected = files.filter { file in prefixes.contains { file.path.hasPrefix($0) } }
    for prefix in prefixes where !selected.contains(where: { $0.path.hasPrefix(prefix) }) {
      throw CoreFailure(code: "diarization_listing",
        message: "\(repository) does not contain \(prefix.dropLast()); speaker diarization cannot be installed.")
    }
    guard selected.count <= maximumFiles else {
      throw CoreFailure(code: "diarization_listing", message: "\(repository) lists more files than Orvlet accepts.")
    }
    for file in selected {
      guard safeRelativePath(file.path), file.size >= 0, file.sha256 != nil || file.gitOid != nil else {
        throw CoreFailure(code: "diarization_listing",
          message: "\(repository) lists \(file.path) without a size and checksum Orvlet can verify.")
      }
    }
    return selected
  }

  /// `<state>/speaker-diarization/<model>/{staging,installed}`; voiceprints live beside the model in
  /// `<state>/speaker-diarization/voiceprints.json`, never inside the model folder.
  struct Layout: Sendable {
    let root: URL
    var staging: URL { root.appendingPathComponent("staging", isDirectory: true) }
    var installed: URL { root.appendingPathComponent("installed", isDirectory: true) }
    var manifest: URL { installed.appendingPathComponent("manifest.json") }

    init(stateDirectory: URL) {
      root = SpeakerDiarizationModel.folder(stateDirectory).appendingPathComponent(SpeakerDiarizationModel.modelID, isDirectory: true)
    }
  }

  static func folder(_ stateDirectory: URL) -> URL {
    stateDirectory.appendingPathComponent("speaker-diarization", isDirectory: true)
  }

  struct Manifest: Codable, Sendable, Equatable {
    struct File: Codable, Sendable, Equatable {
      let path: String
      let size: Int64
      let sha256: String?
      let gitOid: String?
    }
    let model: String
    let repository: String
    let revision: String
    let installedAt: Double
    let files: [File]
    var bytes: Int64 { files.reduce(0) { $0 + $1.size } }
  }

  /// Checks an installed folder without network: manifest, every file's size and each component.
  static func validate(_ layout: Layout) -> Result<Manifest, CoreFailure> {
    guard let data = try? Data(contentsOf: layout.manifest), data.count <= 1 << 20,
      let manifest = try? JSONDecoder().decode(Manifest.self, from: data), manifest.model == modelID,
      manifest.revision == revision else {
      return .failure(unavailable("The speaker diarization model is not installed. Download it in Settings → Voice."))
    }
    for file in manifest.files {
      guard safeRelativePath(file.path) else {
        return .failure(unavailable("The speaker diarization model's manifest is invalid. Remove and download it again."))
      }
      let size = (try? layout.installed.appendingPathComponent(file.path).resourceValues(forKeys: [.fileSizeKey]))?.fileSize
      guard size.map(Int64.init) == file.size else {
        return .failure(unavailable("The speaker diarization model is incomplete (\(file.path)). Remove and download it again."))
      }
    }
    for prefix in componentPrefixes {
      var isDirectory: ObjCBool = false
      guard FileManager.default.fileExists(atPath: layout.installed.appendingPathComponent(prefix).path, isDirectory: &isDirectory),
        isDirectory.boolValue else {
        return .failure(unavailable("The speaker diarization model is missing \(prefix.dropLast()). Remove and download it again."))
      }
    }
    return .success(manifest)
  }

  static func unavailable(_ message: String) -> CoreFailure {
    CoreFailure(code: "diarization_model_unavailable", message: message)
  }
}
