// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// Declared terms and their exact source evidence; not a legal-clearance or runtime receipt.
struct HubCompanionLicense: Codable, Sendable, Equatable {
  let source: ModelHubSource
  let repository: String
  let revision: String
  let scope: String
  let license: HubLicense
  let evidenceFiles: [HubFile]
  let acceptanceKey: String

  static func make(details: HubModelDetails, scope: String, license: HubLicense, evidence: [HubFile]) throws -> Self {
    guard HubModelFiles.immutableRevision(details.revision) != nil, evidence.count <= 32, Set(evidence.map(\.path)).count == evidence.count else {
      throw CoreFailure(code: "unavailable", message: "Companion license evidence is not bounded to an immutable revision.")
    }
    let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
    struct Terms: Encodable {
      let source: ModelHubSource; let repository: String; let scope: String; let kind: String
      let license: HubLicense; let evidenceFiles: [HubFile]
    }
    let files = evidence.sorted { $0.path < $1.path }
    let key = SHA256.hash(data: try encoder.encode(Terms(source: details.source, repository: details.id,
      scope: scope, kind: details.drafter?.kind ?? "unclassified", license: license, evidenceFiles: files))).map { String(format: "%02x", $0) }.joined()
    return Self(source: details.source, repository: details.id, revision: details.revision, scope: scope,
      license: license, evidenceFiles: files, acceptanceKey: key)
  }

  static func evidenceFile(_ file: HubFile) -> Bool {
    let name = (file.path as NSString).lastPathComponent.lowercased()
    return name == "readme.md" || name.hasPrefix("license") || name.hasPrefix("notice")
      || name.hasPrefix("copying") || name.hasPrefix("copyright") || name == "authors"
  }

  static func repositoryTerms(_ details: HubModelDetails) throws -> Self {
    try make(details: details, scope: "repository", license: details.license,
      evidence: details.files.filter { !$0.path.contains("/") && evidenceFile($0) })
  }

  static func enrich(_ details: HubModelDetails, client: HubClient) async throws -> HubModelDetails {
    guard var companion = details.drafter else { return details }
    var result = details
    guard let configFile = companion.files.first(where: { $0.path == "draft/config.json" }) else {
      throw CoreFailure(code: "unavailable", message: "The companion has no pinned configuration.")
    }
    let configBytes = try await metadata(configFile, details: details, client: client)
    guard let config = try JSONSerialization.jsonObject(with: configBytes) as? [String: Any] else {
      throw CoreFailure(code: "unavailable", message: "The companion configuration is not an object.")
    }
    companion = HubCompanionDrafter(kind: LibraryAccelerationComponent.declaredKind(config: config) ?? "unclassified", files: companion.files, totalBytes: companion.totalBytes)
    result.drafter = companion
    let files = companion.files.filter(evidenceFile)
    var declared: HubLicense?
    if let card = files.first(where: { $0.path.lowercased() == "draft/readme.md" }) {
      let data = try await metadata(card, details: details, client: client)
      guard let text = String(data: data, encoding: .utf8) else {
        throw CoreFailure(code: "unavailable", message: "Companion card is not UTF-8 license metadata.")
      }
      declared = HubLicense.fromModelCard(text)
    }
    if let declared {
      companion.licenseEvidence = try make(details: result, scope: "companion-card", license: declared, evidence: files)
    } else if !files.isEmpty {
      companion.licenseEvidence = try make(details: result, scope: "companion-files", license: HubLicense.classify(id: nil), evidence: files)
    } else {
      companion.licenseEvidence = try repositoryTerms(result)
    }
    result.drafter = companion
    return result
  }

  private static func metadata(_ file: HubFile, details: HubModelDetails, client: HubClient) async throws -> Data {
    guard file.size > 0 && file.size <= 1 << 20 else {
      throw CoreFailure(code: "unavailable", message: "Companion metadata exceeds its bounded size.")
    }
    let data = try await client.data(client.fileURL(repository: details.id, revision: details.revision, path: file.path), maximumBytes: 1 << 20)
    try verify(data, file: file)
    return data
  }

  static func verify(_ data: Data, file: HubFile) throws {
    let sha = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    let git = Insecure.SHA1.hash(data: Data("blob \(data.count)\0".utf8) + data).map { String(format: "%02x", $0) }.joined()
    guard Int64(data.count) == file.size,
      (file.sha256.map { $0 == sha } ?? file.gitOid.map { $0 == git } ?? false) else {
      throw CoreFailure(code: "unavailable", message: "Companion license evidence does not match its listed checksum and size.")
    }
  }
}
