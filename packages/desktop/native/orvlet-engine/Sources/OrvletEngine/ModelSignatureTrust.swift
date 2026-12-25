// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import CryptoKit
import Darwin

struct ModelSignatureView: Codable, Sendable {
  let model: String
  let status: String
  let publisher: String?
  let fingerprint: String?
  let coveredFiles: Int
  let allowed: Bool
  let detail: String
  var publishers: [ModelPublisherView] = []
}
struct ModelPublisherView: Codable, Sendable { let fingerprint: String; let label: String; let decision: String }

/// The host's single persisted publisher-trust and verified-artifact owner.
actor ModelSignatureTrust {
  struct Publisher: Codable, Sendable { let publicKey: String; let label: String; let decision: String }
  struct Store: Codable { var version = 1; var publishers: [String: Publisher] = [:]; var signedLocations: [String: String] = [:] }
  private let directory: URL?
  private var stored: Store?
  private var receipts: [String: ModelArtifactSignature.Receipt] = [:]
  init(directory: String?) { self.directory = directory.map { URL(fileURLWithPath: $0, isDirectory: true) } }
  private func load() async throws -> Store {
    if let stored { return stored }
    guard let directory else { return Store() }
    let file = directory.appendingPathComponent("model-publisher-trust.json")
    let result: Store = try await Task.detached {
      var metadata = stat()
      if lstat(file.path, &metadata) != 0 {
        guard errno == ENOENT else { throw ModelArtifactSignature.invalid("The publisher trust store cannot be read.") }; return Store()
      }
      let fd = try ModelArtifactSignature.openFile(root: directory, path: file.lastPathComponent)
      let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true); defer { try? handle.close() }
      let data = try handle.read(upToCount: 256 * 1024 + 1) ?? Data()
      guard data.count <= 256 * 1024, let value = try? JSONDecoder().decode(Store.self, from: data), value.version == 1, value.publishers.count <= 512, value.signedLocations.count <= 4096, value.signedLocations.allSatisfy({ $0.key.utf8.count <= 8192 && value.publishers[$0.value] != nil }) else {
        throw ModelArtifactSignature.invalid("The local publisher trust store is invalid. It was preserved; signed models are blocked.")
      }
      for (fingerprint, publisher) in value.publishers {
        guard let key = Data(base64Encoded: publisher.publicKey), key.count == 32,
          ModelArtifactSignature.hex(SHA256.hash(data: key)) == fingerprint,
          ["trusted", "revoked"].contains(publisher.decision), publisher.label.utf8.count <= 256 else {
          throw ModelArtifactSignature.invalid("The local publisher trust store has an invalid record. It was preserved.")
        }
      }
      return value
    }.value
    stored = result; return result
  }
  private func receipt(_ location: URL, fresh: Bool) async throws -> ModelArtifactSignature.Receipt? {
    guard try ModelArtifactSignature.present(location) else {
      let pinned = try await load().signedLocations[location.standardizedFileURL.path]
      guard receipts[location.path] == nil, pinned == nil else { throw ModelArtifactSignature.invalid("The signature of a previously signed model was removed. Restore the signed artifact; it cannot silently become unsigned.") }
      return nil
    }
    let entrypoint = ModelArtifactSignature.paths(location).entrypoint
    if !fresh, let prior = receipts[location.path], try ModelArtifactSignature.unchanged(prior, entrypoint: entrypoint) { return prior }
    let value = try await ModelArtifactSignature.verify(location)
    if receipts.count >= 64 { receipts.removeAll() }
    receipts[location.path] = value
    return value
  }
  func publishers() async throws -> [ModelPublisherView] {
    try await load().publishers.sorted { $0.key < $1.key }.map { .init(fingerprint: $0.key, label: $0.value.label, decision: $0.value.decision) }
  }
  func inspect(model: String, location: URL, fresh: Bool = true) async -> ModelSignatureView {
    do {
      guard let receipt = try await receipt(location, fresh: fresh) else {
        return .init(model: model, status: "unsigned", publisher: nil, fingerprint: nil, coveredFiles: 0, allowed: true,
          detail: "No signature sidecar is present. Unsigned local models remain supported.")
      }
      let store = try await load()
      let decision = store.publishers[receipt.fingerprint]?.decision ?? "unknown"
      let detail = decision == "trusted" ? "The signed artifact set matches SHA-256 and this fingerprint is locally trusted."
        : decision == "revoked" ? "This publisher fingerprint was revoked locally. Loading is blocked."
        : "The signature and artifact hashes are valid, but this fingerprint is not trusted locally. Compare it independently before trusting it."
      return .init(model: model, status: decision, publisher: receipt.publisher, fingerprint: receipt.fingerprint,
        coveredFiles: receipt.files.count, allowed: decision == "trusted", detail: detail)
    } catch {
      return .init(model: model, status: "invalid", publisher: nil, fingerprint: nil, coveredFiles: 0, allowed: false,
        detail: LocalModelServer.message(for: error))
    }
  }
  func admit(model: String, location: URL) async throws {
    try Task.checkCancellation()
    let view = await inspect(model: model, location: location, fresh: false)
    try Task.checkCancellation()
    guard view.allowed else { throw ModelArtifactSignature.invalid("\(model): \(view.detail)") }
    if let fingerprint = view.fingerprint {
      var next = try await load()
      let path = location.standardizedFileURL.path
      if next.signedLocations[path] != fingerprint {
        guard next.signedLocations.count < 4096 else { throw ModelArtifactSignature.invalid("The signed model location list is full.") }
        next.signedLocations[path] = fingerprint
        try await persist(next)
      }
    }
  }
  private func persist(_ next: Store) async throws {
    guard let directory else { throw ModelArtifactSignature.invalid("A persistent trust directory is required.") }
    let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
    let data = try encoder.encode(next)
    guard data.count <= 256 * 1024 else { throw ModelArtifactSignature.invalid("The local publisher trust store exceeds 256 KiB.") }
    try await Task.detached {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let target = directory.appendingPathComponent("model-publisher-trust.json")
      try data.write(to: target, options: [.atomic])
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
    }.value
    stored = next
  }
  func decide(model: String, location: URL, fingerprint: String, decision: String) async throws -> ModelSignatureView {
    guard ["trusted", "revoked"].contains(decision), directory != nil else {
      throw ModelArtifactSignature.invalid("Publisher trust changes need a persistent engine state directory and a valid decision.")
    }
    var next = try await load()
    if decision == "revoked", let existing = next.publishers[fingerprint] {
      next.publishers[fingerprint] = Publisher(publicKey: existing.publicKey, label: existing.label, decision: decision)
    } else {
      guard let verified = try await receipt(location, fresh: true), verified.fingerprint == fingerprint else {
        throw ModelArtifactSignature.invalid("The publisher fingerprint changed since inspection. Verify the model again before deciding.")
      }
      guard next.publishers[fingerprint] != nil || next.publishers.count < 512 else { throw ModelArtifactSignature.invalid("The local trust store already contains 512 publishers.") }
      guard next.signedLocations.count < 4096 || next.signedLocations[location.standardizedFileURL.path] != nil else { throw ModelArtifactSignature.invalid("The signed model location list is full.") }
      next.publishers[fingerprint] = Publisher(publicKey: verified.publicKey, label: verified.publisher, decision: decision)
      next.signedLocations[location.standardizedFileURL.path] = fingerprint
    }
    try await persist(next)
    return await inspect(model: model, location: location, fresh: false)
  }
}

extension EngineModelHost {
  func modelSignature(_ id: String, fingerprint: String? = nil, decision: String? = nil) async throws -> ModelSignatureView {
    guard (fingerprint == nil) == (decision == nil), fingerprint == nil || (fingerprint!.utf8.count == 64 && fingerprint!.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })) else { throw ModelArtifactSignature.invalid("A decision requires its exact SHA-256 publisher fingerprint.") }
    try await acquire()
    defer { release() }
    let entry = id == "*" ? nil : await entry(id)
    guard id == "*" || entry != nil else { throw CoreFailure(code: "model_not_found", message: "This model is no longer in the Library.") }
    var result: ModelSignatureView
    if let decision {
      guard let fingerprint, decision == "revoked" || entry != nil else { throw ModelArtifactSignature.invalid("Inspect a model publisher fingerprint before trusting it.") }
      result = try await modelSignatures.decide(model: id, location: entry?.location ?? URL(fileURLWithPath: "/__orvlet_no_model__"), fingerprint: fingerprint, decision: decision)
      await signaturePolicyChanged()
    } else if let entry {
      result = await modelSignatures.inspect(model: id, location: entry.location)
    } else {
      result = .init(model: id, status: "unsigned", publisher: nil, fingerprint: nil, coveredFiles: 0, allowed: true, detail: "These decisions are local to this Orvlet installation. Revoking a publisher unloads resident models.")
    }
    result.publishers = try await modelSignatures.publishers()
    return result
  }

  func admitModelSignature(_ entry: EngineCatalogEntry) async throws {
    try await modelSignatures.admit(model: entry.id, location: entry.location)
  }
}
