// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2205: the published Flint-DFlash2 drafter pairing. The published repository holds one BF16
/// safetensors checkpoint (805,137,472 bytes) and its config; there is no GGUF build. The real
/// pair's token identity and acceptance are proven by NativeFlintDFlash2Row2205RealTests.
struct NativeFlintDrafterPairingRow2205Tests {
  @Test func thePublishedPairingMatchesTheRelease() {
    let published = NativeFlintDrafterPairing.flintDFlash2
    #expect(published.id == "incoai/Flint-DFlash2")
    #expect(published.license == "Apache-2.0")
    #expect(published.targetFamily == "flint")
    #expect(published.variants.map(\.quantization) == ["BF16"])
    #expect(published.smallestBytes == 805_137_472)
    #expect(published.largestBytes == 805_137_472)
  }

  @Test func anAbsentDrafterIsNamedWithItsSizes() {
    let status = NativeFlintDrafterPairing.status(entries: [])
    #expect(!status.isInstalled)
    #expect(status.note.contains("incoai/Flint-DFlash2"))
    #expect(status.note.contains("805 MB BF16 safetensors"))
    #expect(status.note.contains("not on this Mac"))
  }

  @Test func anInstalledEntryIsReportedByRepositoryOrFolderName() {
    let entry = EngineCatalogEntry(id: "incoai/Flint-DFlash2", name: "Flint-DFlash2", source: "huggingface",
      format: "safetensors", path: "/models/Flint-DFlash2", sizeBytes: 805_137_472, quantization: "BF16",
      repository: "incoai/Flint-DFlash2")
    let status = NativeFlintDrafterPairing.status(entries: [entry])
    #expect(status.isInstalled)
    #expect(status.installed.first?.path == "/models/Flint-DFlash2")
    #expect(status.installed.first?.quantization == "BF16")
    #expect(status.note.contains("loads as a Flint target's DFlash 2 draft package"))
    let byName = EngineCatalogEntry(id: "orvlet/Flint-DFlash2", name: "Flint-DFlash2", source: "orvlet",
      format: "safetensors", path: "/models/Flint-DFlash2", sizeBytes: 805_137_472)
    #expect(NativeFlintDrafterPairing.status(entries: [byName]).isInstalled)
    // The downloaded package reaches the catalog under the Hugging Face cache folder spelling,
    // and as a library entry whose id carries no model name at all.
    let byCacheFolder = EngineCatalogEntry(id: "orvlet/incoai--Flint-DFlash2", name: "incoai--Flint-DFlash2",
      source: "orvlet", format: "safetensors", path: "/models/incoai--Flint-DFlash2", sizeBytes: 805_137_472)
    #expect(NativeFlintDrafterPairing.status(entries: [byCacheFolder]).isInstalled)
    let byLibraryPath = EngineCatalogEntry(id: "library/draft/_root", name: "Flint DFlash2",
      source: "orvlet", format: "safetensors", path: "/models/incoai--Flint-DFlash2", sizeBytes: 805_137_472)
    #expect(NativeFlintDrafterPairing.status(entries: [byLibraryPath]).isInstalled)
    let other = EngineCatalogEntry(id: "orvlet/z-lab--Qwen3.8-27B-DFlash2", name: "z-lab--Qwen3.8-27B-DFlash2",
      source: "orvlet", format: "safetensors", path: "/models/z-lab--Qwen3.8-27B-DFlash2", sizeBytes: 1)
    #expect(!NativeFlintDrafterPairing.status(entries: [other]).isInstalled)
  }

  @Test func thePairingRefusesANonFlintTarget() throws {
    try NativeFlintDrafterPairing.check(targetFamily: "flint")
    #expect(throws: CoreFailure.self) { try NativeFlintDrafterPairing.check(targetFamily: "qwen3_5_text") }
  }

  @Test func theEngineReportsThePairingOnTheControlChannel() {
    let status = NativeFlintDrafterPairing.status(entries: [])
    #expect(status.published.license == "Apache-2.0")
    #expect(status.installed.isEmpty)
  }
}
