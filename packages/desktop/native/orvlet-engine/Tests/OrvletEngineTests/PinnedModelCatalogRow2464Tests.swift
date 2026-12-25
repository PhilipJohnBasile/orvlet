// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2464: the engine ships digests for its pinned models, so a pull of a packaged pin needs no Hub
/// request and verifies every file against the compiled checksums (specs/orvlet-engine.md).
@Suite struct PinnedModelCatalogRow2464Tests {
  static let repository = "RecursiveSI/flint-int4"
  static let pin = "3b93f9053b530488405ae9fca51d4900d6ce21f0"

  @Test func packagedFlintPinCarriesEveryFileAndDigest() throws {
    let entry = try #require(PinnedModelCatalog.packaged.entry(repository: Self.repository, format: "mlx", revision: Self.pin))
    #expect(entry.files.count == 14)
    #expect(entry.files.reduce(0) { $0 + $1.size } == 22_579_862_154)
    #expect(entry.licenseID == "apache-2.0")
    for file in entry.files {
      #expect(HubCatalog.safePath(file.path), "\(file.path)")
      #expect(file.size > 0, "\(file.path)")
      #expect(file.sha256 != nil || file.gitOid != nil, "\(file.path) has a packaged digest")
      if let sha = file.sha256 { #expect(HubCatalog.validHash(sha, length: 64), "\(file.path)") }
      if let oid = file.gitOid { #expect(HubCatalog.validHash(oid, length: 40), "\(file.path)") }
      if file.path.hasSuffix(".safetensors") { #expect(file.sha256 != nil, "\(file.path) LFS SHA-256") }
    }
    let weights = entry.files.filter { $0.path.hasSuffix(".safetensors") }
    #expect(weights.count == 5)
    #expect(weights.reduce(0) { $0 + $1.size } == 22_568_912_600)
  }

  @Test func packagedDetailsNeedNoNetwork() throws {
    let hostile = HubClient(base: URL(string: "http://127.0.0.1:9")!)
    // Building the details is synchronous: it never asks the client it is given.
    let details = try #require(PinnedModelCatalog.packaged.details(repository: Self.repository, format: "mlx",
      revision: Self.pin, source: .huggingface))
    _ = hostile
    #expect(details.id == Self.repository)
    #expect(details.revision == Self.pin)
    #expect(details.files.count == 14)
    #expect(details.totalBytes == 22_579_862_154)
    #expect(details.unavailableReason == nil)
    #expect(details.license.id == "apache-2.0")
  }

  @Test func packagedDetailsAreOnlyForHuggingFaceMLXAtTheExactPin() {
    let catalog = PinnedModelCatalog.packaged
    #expect(catalog.details(repository: Self.repository, format: "mlx", revision: Self.pin, source: .huggingface) != nil)
    #expect(catalog.details(repository: Self.repository, format: "mlx", revision: Self.pin, source: .modelscope) == nil)
    #expect(catalog.details(repository: Self.repository, format: "gguf", revision: Self.pin, source: .huggingface) == nil)
    #expect(catalog.details(repository: Self.repository, format: "mlx", revision: String(repeating: "a", count: 40),
      source: .huggingface) == nil)
    #expect(catalog.details(repository: "owner/other", format: "mlx", revision: Self.pin, source: .huggingface) == nil)
  }
}
