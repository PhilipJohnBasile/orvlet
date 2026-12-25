// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2294: the real GreenBitAI paged package manifest (`gbx-paged-experts-v1`), record offsets and
// per-drive stripe assignment. The synthetic fixture needs no weights; the real test names the
// package folder in `ORVLET_ROW2294_FOLDER` and skips without it.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeGreenBitPagedExpertsRow2294Tests {
  init() { MetalLibraryAnchor.register }

  static let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2294_FOLDER"]

  struct Fixture {
    let directory: URL
    let roots: [URL]

    init(layers: [Int] = [3, 4], experts: Int = 4, roots: Int = 2) throws {
      directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("row2294-gbx-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      var urls: [URL] = []
      for index in 0..<roots {
        let root = directory.appendingPathComponent("drive-\(index)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        urls.append(root)
      }
      let fields: [[String: Any]] = [
        ["proj": "gate_proj", "field": "weight", "dtype": "uint32", "shape": [8, 8], "offset": 0, "nbytes": 256],
        ["proj": "gate_proj", "field": "scales", "dtype": "bfloat16", "shape": [8, 1], "offset": 256, "nbytes": 16],
        ["proj": "gate_proj", "field": "biases", "dtype": "bfloat16", "shape": [8, 1], "offset": 272, "nbytes": 16],
        ["proj": "up_proj", "field": "weight", "dtype": "uint32", "shape": [8, 8], "offset": 288, "nbytes": 256],
        ["proj": "up_proj", "field": "scales", "dtype": "bfloat16", "shape": [8, 1], "offset": 544, "nbytes": 16],
        ["proj": "up_proj", "field": "biases", "dtype": "bfloat16", "shape": [8, 1], "offset": 560, "nbytes": 16],
        ["proj": "down_proj", "field": "weight", "dtype": "uint32", "shape": [8, 4], "offset": 576, "nbytes": 128],
        ["proj": "down_proj", "field": "scales", "dtype": "bfloat16", "shape": [8, 1], "offset": 704, "nbytes": 16],
        ["proj": "down_proj", "field": "biases", "dtype": "bfloat16", "shape": [8, 1], "offset": 720, "nbytes": 16],
      ]
      let record = 736
      let manifest: [String: Any] = [
        "format": NativeGreenBitExpertIndex.format, "num_layers": layers.count,
        "num_experts": experts, "layers": layers, "fields": fields,
        "payload_bytes": record, "record_bytes": record, "align": 4096,
        "region": "experts.bin", "trunk": "model.safetensors",
      ]
      try JSONSerialization.data(withJSONObject: manifest)
        .write(to: directory.appendingPathComponent(NativeGreenBitExpertIndex.fileName))
      let region = Data(count: record * layers.count * experts)
      for (index, root) in urls.enumerated() {
        try region.write(to: root.appendingPathComponent("experts.bin"))
        if index == 0 { try region.write(to: directory.appendingPathComponent("experts.bin")) }
      }
      try JSONSerialization.data(withJSONObject: ["roots": urls.map(\.path)])
        .write(to: directory.appendingPathComponent(NativeGreenBitPagedPackage.stripesFileName))
      self.roots = urls
    }

    func remove() { try? FileManager.default.removeItem(at: directory) }
  }

  @Test func theRealManifestShapesAndRecordGeometryAreValidated() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let package = try #require(try NativeGreenBitPagedPackage.detect(directory: fixture.directory))
    #expect(package.index.layers == [3, 4])
    #expect(package.index.experts == 4)
    #expect(package.index.recordBytes == 736)
    #expect(package.roots.count == 2)
    let store = try package.store()
    let record = try store.record(layer: 4, expert: 3)
    #expect(record.count == 736)
    let telemetry = store.telemetry
    #expect(telemetry.reads == 1 && telemetry.bytesRead == 736)
    // (layer slot 1 * 4) + expert 3 = record 7, an odd record: the second root.
    #expect(telemetry.perRootReads == [0, 1])
  }

  @Test func aShardOutsideTheManifestIsRefused() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    try Data(count: 100).write(to: fixture.directory.appendingPathComponent("experts.bin"))
    #expect(throws: NativeGreenBitExpertIndex.IndexError.self) {
      _ = try NativeGreenBitExpertIndex.read(directory: fixture.directory)
    }
  }


  /// The row's striping clause, measured on the real region without a model forward: the same
  /// 336-record token's-worth of expert bytes from one root and from two roots. `ORVLET_ROW2294_TWO_ROOT`
  /// names the second drive's copy of `experts.bin`.
  @Test func expertReadsStripeAcrossTwoRootsAndReportBytesPerSecond() throws {
    guard let folder = Self.folder,
      let second = ProcessInfo.processInfo.environment["ORVLET_ROW2294_TWO_ROOT"]
    else {
      print("skipped: set ORVLET_ROW2294_FOLDER and ORVLET_ROW2294_TWO_ROOT")
      return
    }
    let directory = URL(fileURLWithPath: folder, isDirectory: true)
    let index = try NativeGreenBitExpertIndex.read(directory: directory)
    let secondRoot = URL(fileURLWithPath: second, isDirectory: true)
    let layers = Array(3..<45)
    let expertsPerLayer = 8
    func run(_ roots: [URL], label: String) throws -> (seconds: Double, telemetry: NativeGreenBitExpertStore.Telemetry) {
      let store = try NativeGreenBitExpertStore(index: index, roots: roots)
      let started = Date()
      var bytes = 0
      for layer in layers {
        for expert in 0..<expertsPerLayer {
          bytes += try store.record(layer: layer, expert: (layer * 37 + expert * 11) % index.experts).count
        }
      }
      let seconds = Date().timeIntervalSince(started)
      let rate = Double(bytes) / 1_048_576 / max(seconds, 0.001)
      print("ROW2294 stripe \(label): roots=\(roots.count) records=\(layers.count * expertsPerLayer) "
        + "bytes=\(bytes) seconds=\(String(format: "%.2f", seconds)) MiBPerSecond=\(String(format: "%.0f", rate)) "
        + "readsPerRoot=\(store.telemetry.perRootReads)")
      return (seconds, store.telemetry)
    }
    let one = try run([directory], label: "one-root")
    let two = try run([directory, secondRoot], label: "two-root")
    #expect(two.telemetry.perRootReads.count == 2 && two.telemetry.perRootReads.allSatisfy { $0 > 0 },
      "both drives must serve records: \(two.telemetry.perRootReads)")
    #expect(two.telemetry.perRootReads.reduce(0, +) == two.telemetry.reads)
    #expect(two.telemetry.reads == one.telemetry.reads)
    print("ROW2294 stripe speedup: \(String(format: "%.2f", one.seconds / max(two.seconds, 0.001)))x")
  }

  @Test func theRealPackageRecordDecodesToThePublishedAffinePlanes() throws {
    guard let folder = Self.folder else {
      print("skipped: set ORVLET_ROW2294_FOLDER to the GreenBitAI paged package")
      return
    }
    let directory = URL(fileURLWithPath: folder, isDirectory: true)
    let index = try NativeGreenBitExpertIndex.read(directory: directory)
    print("ROW2294 manifest: layers=\(index.layers.count) experts=\(index.experts) "
      + "record=\(index.recordBytes) region=\(index.region)")
    #expect(index.layers.first == 3 && index.layers.last == 44)
    #expect(index.experts == 288 && index.recordBytes == 14_155_776)
    let store = try NativeGreenBitExpertStore(index: index, roots: [directory])
    let record = try store.record(layer: 3, expert: 0)
    let decoded = try #require(NativeGreenBitFieldDecoder.projections(record, index: index))
    #expect(decoded.gate.0.shape == [2048, 512])
    #expect(decoded.gate.1.shape == [2048, 64])
    #expect(decoded.down.0.shape == [4096, 256])
    #expect(decoded.gate.1.dtype == .bfloat16)
    // One real 4-bit matmul from the record, and the same product from the dequantized weight.
    let x = MLXArray.ones([2, 4096]).asType(.bfloat16)
    let fast = quantizedMM(
      x, decoded.gate.0, scales: decoded.gate.1, biases: decoded.gate.2,
      transpose: true, groupSize: 64, bits: 4)
    let dense = dequantized(
      decoded.gate.0, scales: decoded.gate.1, biases: decoded.gate.2, groupSize: 64, bits: 4)
    let reference = matmul(x, dense.transposed())
    let difference = abs(fast.asType(.float32) - reference.asType(.float32)).max().item(Float.self)
    let magnitude = abs(reference.asType(.float32)).max().item(Float.self)
    print("ROW2294 gate matmul: max|fast-ref|=\(difference) max|ref|=\(magnitude)")
    #expect(difference.isFinite && magnitude.isFinite)
    #expect(difference <= max(1e-3, magnitude * 0.02), "the packed planes disagree with dequantize")
  }
}
