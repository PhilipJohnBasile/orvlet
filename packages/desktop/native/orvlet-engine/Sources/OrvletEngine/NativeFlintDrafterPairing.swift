// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The published Flint drafter pairing (row 2205,
/// specs/orvlet-engine-flint-drafter-pairing-row-2205.md).
///
/// Inco AI publishes `incoai/Flint-DFlash2` (Apache-2.0) as a DFlash 2 drafter for the Flint target:
/// one BF16 safetensors checkpoint of 805,137,472 bytes plus its `config.json` (revision
/// `39b0a7f7a12a14461b9eac8d90a9fcec24168889`). There is no GGUF build and no tokenizer; the draft
/// shares the target's embedding, head and tokenizer. The engine records that pairing so the model
/// library and status can offer it by name and report whether it is on this Mac. Loading and
/// execution are the DFlash 2 package path's (`NativeDFlashDraftPackage`); this type only reports.
enum NativeFlintDrafterPairing {
  struct Variant: Codable, Equatable, Sendable {
    let quantization: String
    let bytes: Int64
  }

  struct Published: Codable, Equatable, Sendable {
    let id: String
    let license: String
    let targetFamily: String
    let variants: [Variant]

    /// The smallest published file; a UI can show its size from this without a download.
    var smallestBytes: Int64 { variants.map(\.bytes).min() ?? 0 }
    var largestBytes: Int64 { variants.map(\.bytes).max() ?? 0 }
  }

  static let flintDFlash2 = Published(
    id: "incoai/Flint-DFlash2", license: "Apache-2.0", targetFamily: "flint",
    variants: [.init(quantization: "BF16", bytes: 805_137_472)])

  /// What the library has on disk for the pairing.
  struct Status: Codable, Equatable, Sendable {
    let published: Published
    /// Entries whose repository or id is the published drafter.
    let installed: [Installed]
    let note: String

    var isInstalled: Bool { !installed.isEmpty }
  }

  struct Installed: Codable, Equatable, Sendable {
    let id: String
    let path: String
    let format: String
    let bytes: Int64
    let quantization: String?
  }

  /// Finds the published drafter among the library's catalog entries. `repository` is preferred;
  /// the id's last component matches a folder copied by hand, and the Hugging Face cache folder
  /// spelling (`incoai--Flint-DFlash2`) matches by id, name or path so a library entry for the
  /// downloaded package is reported installed (row 2205).
  static func status(entries: [EngineCatalogEntry]) -> Status {
    let matches = entries.filter { entry in
      if entry.repository?.caseInsensitiveCompare(flintDFlash2.id) == .orderedSame { return true }
      let candidates = [entry.id.split(separator: "/").last.map(String.init), entry.name,
        entry.path.split(separator: "/").last.map(String.init)].compactMap { $0 }
      return candidates.contains { candidate in
        let stripped = candidate.range(of: "--").map { String(candidate[$0.upperBound...]) } ?? candidate
        return stripped.caseInsensitiveCompare("Flint-DFlash2") == .orderedSame
      }
    }
    let installed = matches.map {
      Installed(id: $0.id, path: $0.path, format: $0.format, bytes: $0.sizeBytes, quantization: $0.quantization)
    }
    let note: String
    if installed.isEmpty {
      note = "incoai/Flint-DFlash2 (\(flintDFlash2.license), \(flintDFlash2.largestBytes / 1_000_000) MB BF16 safetensors) is the published Flint drafter; it is not on this Mac."
    } else {
      note = "incoai/Flint-DFlash2 is on this Mac and loads as a Flint target's DFlash 2 draft package."
    }
    return Status(published: flintDFlash2, installed: installed, note: note)
  }

  /// The pairing is only valid for a Flint target. The target family is its `model_type`.
  static func check(targetFamily: String) throws {
    guard targetFamily == flintDFlash2.targetFamily else {
      throw CoreFailure(code: "invalid_input",
        message: "incoai/Flint-DFlash2 drafts for Flint targets only; this target is \(targetFamily).")
    }
  }
}
