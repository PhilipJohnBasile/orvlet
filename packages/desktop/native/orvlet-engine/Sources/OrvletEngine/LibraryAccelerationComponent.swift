// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import CoreFoundation

/// Derived installed metadata only. The runtime's config, tensor and memory adapters own admission.
struct LibraryAccelerationComponent: Codable, Equatable, Sendable {
  let kind: String
  let storage: String
  let selectionField: String
  let revision: String?
  let license: HubLicense?

  static func discover(_ entry: EngineCatalogEntry, folder: URL) -> [Self]? {
    let record = entry.source == "orvlet"
      ? HubModelFiles.json(folder.appendingPathComponent(".orvlet-model.json")) : nil
    // A cache snapshot is immutable; arbitrary directory names and branch refs are not provenance.
    let snapshotRevision = folder.deletingLastPathComponent().lastPathComponent == "snapshots"
      && entry.source == "huggingface" ? HubModelFiles.immutableRevision(folder.lastPathComponent) : nil
    let revision = HubModelFiles.immutableRevision(record?["revision"] as? String) ?? snapshotRevision
    var result: [Self] = []
    if entry.format != "gguf", let kind = declaredKind(folder) {
      result.append(Self(kind: kind, storage: "standalone", selectionField: route(kind),
        revision: revision, license: entry.license))
    }
    if entry.format != "gguf" {
      var seenCompanionKinds: Set<String> = []
      for subdir in ["draft", "dflash2"] {
        let companion = folder.appendingPathComponent(subdir, isDirectory: true)
        // Reuse library completeness and bounded metadata reads; do not load weights or invent a record.
        if HubModelFiles.complete(companion), let kind = declaredKind(companion), !seenCompanionKinds.contains(kind) {
          seenCompanionKinds.insert(kind)
          let ownCard = ModelLibraryInfo.smallText(companion.appendingPathComponent("README.md"), maximumBytes: 256 * 1024)
          result.append(Self(kind: kind, storage: "companion", selectionField: route(kind),
            revision: companionRevision(companion, subdirectory: subdir, kind: kind, parentRecord: record),
            license: ownCard.flatMap { HubLicense.fromModelCard($0) }))
        }
      }
    }
    if entry.format == "gguf" ? entry.mtp == true : declaresMTP(folder) {
      result.append(Self(kind: "native-mtp", storage: "embedded", selectionField: "mtpDepth",
        revision: revision, license: entry.license))
    }
    return result.isEmpty ? nil : result
  }

  private static func route(_ kind: String) -> String { kind == "eagle3" ? "mtpAssistant" : "draftModel" }

  private static func declaresMTP(_ folder: URL) -> Bool {
    if let schema = NativeWisp21Eagle3Contract.declaredSchemaVersion(directory: folder),
      schema == NativeWisp21Eagle3Contract.supportedSchemaVersion
        || schema == NativeWisp2MTPContract.supportedSchemaVersion {
      return true
    }
    guard let root = HubModelFiles.json(folder.appendingPathComponent("config.json")) else { return false }
    let text = root["text_config"] as? [String: Any] ?? root
    let raw = text["mtp_num_hidden_layers"] ?? text["num_nextn_predict_layers"]
    guard let count = raw as? NSNumber, CFGetTypeID(count) != CFBooleanGetTypeID() else { return false }
    let value = count.doubleValue
    guard value.isFinite && value > 0 && value.rounded(.towardZero) == value else { return false }
    if let hasTensors = EngineModelHost.indexedCheckpointHasMTPTensors(folder, config: root) {
      return hasTensors
    }
    return true
  }

  private static func companionRevision(
    _ companion: URL,
    subdirectory: String = "draft",
    kind: String,
    parentRecord: [String: Any]?
  ) -> String? {
    if let ownRecord = HubModelFiles.json(companion.appendingPathComponent(".orvlet-model.json")) {
      return HubModelFiles.immutableRevision(ownRecord["revision"] as? String)
    }
    guard let revision = HubModelFiles.immutableRevision(parentRecord?["revision"] as? String),
      let drafter = parentRecord?["drafter"] as? [String: Any], drafter["kind"] as? String == kind,
      let files = drafter["files"] as? [[String: Any]], !files.isEmpty, files.count <= 512
    else { return nil }
    let paths = files.compactMap { $0["path"] as? String }
    guard paths.count == files.count, paths.allSatisfy({ path in
      let pieces = path.split(separator: "/", omittingEmptySubsequences: false)
      return pieces.count == 2 && pieces[0] == Substring(subdirectory) && HubModelFiles.safeComponent(String(pieces[1]))
    }), paths.contains("\(subdirectory)/config.json"), paths.contains(where: { $0.hasSuffix(".safetensors") })
    else { return nil }
    return revision
  }

  private static func declaredKind(_ folder: URL) -> String? {
    guard let config = HubModelFiles.json(folder.appendingPathComponent("config.json")) else { return nil }
    return declaredKind(config: config)
  }

  static func declaredKind(config: [String: Any]) -> String? {
    if NativeDSparkDraftConfiguration.isDSpark(config) { return "dspark" }
    if config["architectures"] as? [String] == [NativeDFlashDraftConfiguration.architecture],
      config["dflash_config"] is [String: Any] { return "dflash2" }
    if config["speculators_model_type"] as? String == "eagle3" { return "eagle3" }
    return nil
  }
}
