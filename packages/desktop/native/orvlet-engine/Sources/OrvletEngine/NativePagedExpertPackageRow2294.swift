// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2294: a resident-plus-paged expert package read without gbx-lm
// (specs/orvlet-engine-hybrid-moe-lookaside.md, specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md).
//
// A GreenBitAI paged 4-bit package keeps the resident weights in one file and the routed experts in
// on-disk files. Orvlet has no reader for that layout, so this file defines a bounded, validated
// package manifest and turns it into the same byte-range layout `NativeRoutedExpertPager` already
// serves. Expert files may live under several roots ("stripes"); an expert is assigned to a stripe
// by `expert % stripeCount`, so the read path spreads across drives without a per-expert table.
//
// The format is Orvlet's reading of a paged package, not a byte-compatible GreenBitAI parser: no
// such package exists locally (owner-gated, 181.8 GB), and the reader refuses anything it does not
// understand instead of guessing.

import Darwin
import Foundation

struct NativePagedExpertPackage: Sendable, Equatable {
  static let manifestFileName = "paged_experts.json"
  static let format = "orvlet-paged-experts"
  static let maximumManifestBytes = 4 << 20

  struct Layer: Sendable, Equatable {
    let layer: Int
    let experts: Int
  }

  struct EngramTable: Sendable, Equatable {
    let layer: Int
    let file: String
    let bytes: UInt64
  }

  let expertBytes: UInt64
  let residentFile: String
  let residentBytes: UInt64
  let layers: [Layer]
  let engramTables: [EngramTable]
  /// Absolute roots, one per drive the package is striped across.
  let stripes: [URL]

  enum PackageError: Error, LocalizedError, Equatable {
    case unreadable(String)
    case unsupportedFormat(String)
    case unsupportedVersion(Int)
    case invalidField(String)
    case noStripes
    case duplicateLayer(Int)
    case missingFile(String)
    case wrongFileSize(String, expected: UInt64, found: UInt64)
    case noExperts

    var errorDescription: String? {
      switch self {
      case .unreadable(let reason): return "paged_experts.json could not be read: \(reason)"
      case .unsupportedFormat(let found): return "The paged package declares format '\(found)', not '\(NativePagedExpertPackage.format)'."
      case .unsupportedVersion(let version): return "Paged package version \(version) is not supported."
      case .invalidField(let field): return "The paged package field \(field) is invalid."
      case .noStripes: return "A paged package needs at least one stripe root."
      case .duplicateLayer(let layer): return "The paged package lists layer \(layer) twice."
      case .missingFile(let name): return "The paged package file \(name) is missing."
      case .wrongFileSize(let name, let expected, let found):
        return "\(name) is \(found) bytes; the package declares \(expected)."
      case .noExperts: return "The paged package declares no routed experts."
      }
    }
  }

  /// Reads and validates a package manifest. Only file sizes are checked here; no weight byte is
  /// read.
  static func read(directory: URL) throws -> NativePagedExpertPackage {
    let url = directory.appendingPathComponent(manifestFileName)
    guard let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize), size > 0,
      size <= maximumManifestBytes
    else { throw PackageError.missingFile(manifestFileName) }
    guard let data = try? Data(contentsOf: url) else {
      throw PackageError.unreadable("the manifest is unreadable")
    }
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw PackageError.unreadable("the manifest is not a JSON object")
    }
    guard let format = root["format"] as? String, format == Self.format else {
      throw PackageError.unsupportedFormat(root["format"] as? String ?? "missing")
    }
    guard let version = root["version"] as? Int, version == 1 else {
      throw PackageError.unsupportedVersion(root["version"] as? Int ?? 0)
    }
    guard let expertBytes = root["expert_bytes"] as? Int, expertBytes > 0 else {
      throw PackageError.invalidField("expert_bytes")
    }
    guard let resident = root["resident_file"] as? String, !resident.isEmpty,
      !resident.contains("/"), !resident.contains("\\")
    else { throw PackageError.invalidField("resident_file") }
    guard let residentBytes = root["resident_bytes"] as? Int, residentBytes > 0 else {
      throw PackageError.invalidField("resident_bytes")
    }
    guard let rawLayers = root["layers"] as? [[String: Any]], !rawLayers.isEmpty else {
      throw PackageError.noExperts
    }
    var layers: [Layer] = []
    var seenLayers = Set<Int>()
    for raw in rawLayers {
      guard let layer = raw["layer"] as? Int, layer >= 0,
        let experts = raw["experts"] as? Int, experts > 0
      else { throw PackageError.invalidField("layers") }
      guard seenLayers.insert(layer).inserted else { throw PackageError.duplicateLayer(layer) }
      layers.append(Layer(layer: layer, experts: experts))
    }
    var tables: [EngramTable] = []
    if let raw = root["engram_tables"] as? [[String: Any]] {
      for table in raw {
        guard let layer = table["layer"] as? Int, layer >= 0,
          let file = table["file"] as? String, !file.isEmpty,
          !file.contains("/"), !file.contains("\\"),
          let bytes = table["bytes"] as? Int, bytes > 0
        else { throw PackageError.invalidField("engram_tables") }
        tables.append(EngramTable(layer: layer, file: file, bytes: UInt64(bytes)))
      }
    }
    guard let rawStripes = root["stripes"] as? [String], !rawStripes.isEmpty else {
      throw PackageError.noStripes
    }
    var stripes: [URL] = []
    for path in rawStripes {
      guard path.hasPrefix("/") else { throw PackageError.invalidField("stripes") }
      stripes.append(URL(fileURLWithPath: path, isDirectory: true))
    }
    let package = Self(
      expertBytes: UInt64(expertBytes), residentFile: resident, residentBytes: UInt64(residentBytes),
      layers: layers.sorted { $0.layer < $1.layer }, engramTables: tables, stripes: stripes)
    try package.validateFiles(directory: directory)
    return package
  }

  /// Every declared file must exist at its exact size. The resident file lives in the package
  /// folder; expert and Engram files are looked up under each stripe root.
  private func validateFiles(directory: URL) throws {
    let resident = directory.appendingPathComponent(residentFile)
    guard let size = try? resident.resourceValues(forKeys: [.fileSizeKey]).fileSize else {
      throw PackageError.missingFile(residentFile)
    }
    guard UInt64(size) == residentBytes else {
      throw PackageError.wrongFileSize(residentFile, expected: residentBytes, found: UInt64(size))
    }
    for layer in layers {
      for (stripe, root) in stripes.enumerated() {
        let name = Self.expertFileName(layer: layer.layer, stripe: stripe)
        let url = root.appendingPathComponent(name)
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize else {
          throw PackageError.missingFile("\(root.path)/\(name)")
        }
        let expected = UInt64(expertsOnStripe(layer: layer.layer, stripe: stripe, count: stripes.count))
          * expertBytes
        guard UInt64(size) == expected else {
          throw PackageError.wrongFileSize("\(root.path)/\(name)", expected: expected, found: UInt64(size))
        }
      }
    }
    // Engram tables are read from the first stripe root; their mmap path does not stripe.
    if let root = stripes.first {
      for table in engramTables {
        let url = root.appendingPathComponent(table.file)
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize else {
          throw PackageError.missingFile("\(root.path)/\(table.file)")
        }
        guard UInt64(size) == table.bytes else {
          throw PackageError.wrongFileSize(
            "\(root.path)/\(table.file)", expected: table.bytes, found: UInt64(size))
        }
      }
    }
  }

  static func expertFileName(layer: Int, stripe: Int) -> String {
    "layer-\(layer)-stripe-\(stripe).bin"
  }

  /// Experts of `layer` assigned to `stripe`: `expert % stripeCount == stripe`.
  func expertsOnStripe(layer: Int, stripe: Int, count: Int) -> Int {
    guard let layer = layers.first(where: { $0.layer == layer }) else { return 0 }
    return (0..<layer.experts).filter { $0 % count == stripe }.count
  }

  /// The byte range an expert reads: its stripe file, at its rank within that stripe.
  func segment(layer: Int, expert: Int) throws -> NativeRoutedExpertSegment {
    guard let declared = layers.first(where: { $0.layer == layer }) else {
      throw PackageError.invalidField("layers")
    }
    guard expert >= 0, expert < declared.experts else {
      throw PackageError.invalidField("expert \(layer).\(expert)")
    }
    let stripeCount = stripes.count
    let stripe = expert % stripeCount
    let rank = expert / stripeCount
    let fileIndex = layers.firstIndex(where: { $0.layer == layer })! * stripeCount + stripe
    return NativeRoutedExpertSegment(
      fileIndex: fileIndex, offset: Int64(rank) * Int64(expertBytes), length: Int(expertBytes))
  }

  /// The package as the pager's byte-range layout. Files are the stripe files of every layer.
  func layout() -> NativeRoutedExpertLayout {
    var files: [URL] = []
    var segments: [NativeRoutedExpertLayout.Expert: [NativeRoutedExpertSegment]] = [:]
    for (index, layer) in layers.enumerated() {
      for stripe in 0..<stripes.count {
        files.append(stripes[stripe].appendingPathComponent(
          Self.expertFileName(layer: layer.layer, stripe: stripe)))
        for expert in 0..<layer.experts where expert % stripes.count == stripe {
          let key = NativeRoutedExpertLayout.Expert(layer: layer.layer, expert: expert)
          segments[key] = [NativeRoutedExpertSegment(
            fileIndex: index * stripes.count + stripe,
            offset: Int64(expert / stripes.count) * Int64(expertBytes), length: Int(expertBytes))]
        }
      }
    }
    return NativeRoutedExpertLayout(
      segments: segments, files: files, expertBytes: Int(expertBytes))
  }

  /// Paged routed-expert bytes and the resident/Engram bytes that never page.
  var pagedBytes: UInt64 {
    layers.reduce(0) { $0 + UInt64($1.experts) * expertBytes }
  }
  var engramBytes: UInt64 { engramTables.reduce(0) { $0 + $1.bytes } }

  /// Bytes each stripe file holds, so a caller can check striping is even.
  func stripeBytes() -> [UInt64] {
    (0..<stripes.count).map { stripe in
      layers.reduce(0) { total, layer in
        total + UInt64(expertsOnStripe(layer: layer.layer, stripe: stripe, count: stripes.count))
          * expertBytes
      }
    }
  }
}
