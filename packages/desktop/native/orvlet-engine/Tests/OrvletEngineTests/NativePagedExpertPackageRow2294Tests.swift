// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2294: the resident-plus-paged expert package and its per-drive stripe assignment. Foundation
// only: the package files are synthetic, so no weights or GPU are needed.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct NativePagedExpertPackageRow2294Tests {
  struct Fixture {
    let directory: URL
    let roots: [URL]
    let payloads: [[Float]]

    init(experts: Int = 4, layers: [Int] = [0, 1], stripes: Int = 2, expertBytes: Int = 32) throws {
      directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("row2294-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      var roots: [URL] = []
      for stripe in 0..<stripes {
        let root = directory.appendingPathComponent("drive-\(stripe)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        roots.append(root)
      }
      var payloads: [[Float]] = []
      var byExpert: [[Int: [Float]]] = []
      for layer in layers {
        var valuesForLayer: [Int: [Float]] = [:]
        for expert in 0..<experts {
          valuesForLayer[expert] = (0..<8).map { Float(layer * 1000 + expert * 100 + $0) }
        }
        byExpert.append(valuesForLayer)
        for stripe in 0..<stripes {
          var data = Data()
          for expert in 0..<experts where expert % stripes == stripe {
            data.append(valuesForLayer[expert]!.withUnsafeBufferPointer { Data(buffer: $0) })
          }
          try data.write(to: roots[stripe].appendingPathComponent(
            NativePagedExpertPackage.expertFileName(layer: layer, stripe: stripe)))
        }
        try Data(count: 16).write(to: roots[0].appendingPathComponent("engram-\(layer).bin"))
      }
      for layer in layers {
        let index = layers.firstIndex(of: layer)!
        payloads.append(contentsOf: (0..<experts).map { byExpert[index][$0]! })
      }
      try Data(count: 64).write(to: directory.appendingPathComponent("resident.bin"))
      try Self.manifest(experts: experts, layers: layers, stripes: roots.map(\.path))
        .write(to: directory.appendingPathComponent("paged_experts.json"))
      self.roots = roots
      self.payloads = payloads
    }

    static func manifest(
      experts: Int = 4, layers: [Int] = [0, 1], stripes: [String],
      version: Int = 1, expertBytes: Int = 32, residentBytes: Int = 64,
      engramBytes: Int = 16, duplicate: Bool = false
    ) -> Data {
      var layerEntries: [[String: Any]] = layers.map { ["layer": $0, "experts": experts] }
      if duplicate, let first = layerEntries.first { layerEntries.append(first) }
      let engram = layers.map { ["layer": $0, "file": "engram-\($0).bin", "bytes": engramBytes] }
      let root: [String: Any] = [
        "format": NativePagedExpertPackage.format, "version": version,
        "expert_bytes": expertBytes, "resident_file": "resident.bin",
        "resident_bytes": residentBytes, "layers": layerEntries,
        "engram_tables": engram, "stripes": stripes,
      ]
      return try! JSONSerialization.data(withJSONObject: root)
    }

    func remove() { try? FileManager.default.removeItem(at: directory) }
  }

  @Test func aPackageReadsItsManifestAndPricesResidentPagedAndEngramBytes() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let package = try NativePagedExpertPackage.read(directory: fixture.directory)
    #expect(package.layers.map(\.layer) == [0, 1])
    #expect(package.layers.map(\.experts) == [4, 4])
    #expect(package.pagedBytes == 256)
    #expect(package.engramBytes == 32)
    #expect(package.stripeBytes() == [128, 128])
    #expect(package.layout().segments.count == 8)
    #expect(package.layout().files.count == 4)
  }

  @Test func expertsAreAssignedToStripesByExpertModuloStripeCount() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let package = try NativePagedExpertPackage.read(directory: fixture.directory)
    let first = try package.segment(layer: 0, expert: 1)
    #expect(first.fileIndex == 1, "expert 1 of layer 0 is the second layer file (stripe 1)")
    #expect(first.offset == 0)
    let third = try package.segment(layer: 0, expert: 3)
    #expect(third.fileIndex == 1)
    #expect(third.offset == 32, "expert 3 is the second expert in stripe 1")
    let second = try package.segment(layer: 0, expert: 2)
    #expect(second.fileIndex == 0)
    #expect(second.offset == 32)
  }

  @Test func thePagerServesEveryStripedExpertByteForByte() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let package = try NativePagedExpertPackage.read(directory: fixture.directory)
    let pager = try NativeRoutedExpertPager(layout: package.layout(), capacityBytes: 64)
    var seen = 0
    for layer in [0, 1] {
      for expert in 0..<4 {
        let data = try pager.expert(layer: layer, expert: expert)
        let values = fixture.payloads[seen]
        let expected = values.withUnsafeBufferPointer { Data(buffer: $0) }
        #expect(data == expected, "layer \(layer) expert \(expert) reads its stripe file")
        seen += 1
      }
    }
    #expect(pager.telemetry.hits + pager.telemetry.misses == 8)
    #expect(pager.residentExperts <= pager.slots)
  }

  @Test func malformedPackagesRefuseBeforeAnyRead() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let manifest = fixture.directory.appendingPathComponent("paged_experts.json")
    func rewrite(_ data: Data) throws { try data.write(to: manifest) }

    try rewrite(Fixture.manifest(stripes: fixture.roots.map(\.path), version: 2))
    #expect(throws: NativePagedExpertPackage.PackageError.unsupportedVersion(2)) {
      try NativePagedExpertPackage.read(directory: fixture.directory)
    }
    try rewrite(Fixture.manifest(stripes: []))
    #expect(throws: NativePagedExpertPackage.PackageError.noStripes) {
      try NativePagedExpertPackage.read(directory: fixture.directory)
    }
    try rewrite(Fixture.manifest(stripes: ["relative/path"]))
    #expect(throws: NativePagedExpertPackage.PackageError.invalidField("stripes")) {
      try NativePagedExpertPackage.read(directory: fixture.directory)
    }
    try rewrite(Fixture.manifest(stripes: fixture.roots.map(\.path), duplicate: true))
    #expect(throws: NativePagedExpertPackage.PackageError.duplicateLayer(0)) {
      try NativePagedExpertPackage.read(directory: fixture.directory)
    }
    try rewrite(Fixture.manifest(stripes: fixture.roots.map(\.path), residentBytes: 128))
    #expect(throws: NativePagedExpertPackage.PackageError.self) {
      try NativePagedExpertPackage.read(directory: fixture.directory)
    }
    try rewrite(Fixture.manifest(
      stripes: [fixture.directory.appendingPathComponent("missing").path]))
    #expect(throws: NativePagedExpertPackage.PackageError.self) {
      try NativePagedExpertPackage.read(directory: fixture.directory)
    }
  }
}
