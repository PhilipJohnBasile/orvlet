// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2805: importance-matrix GGUF quantization with tensor-type overrides. Parsing runs everywhere; the real-model test needs
/// ORVLET_ENGINE_TEST_GGUF_F16 (a 16-bit GGUF, for example bge-small-en-v1.5-f16.gguf) and is skipped without it.
@Suite(.serialized) struct GGUFImatrixQuantizeRow2805Tests {
  @Test func parsesTheImatrixFileAndEveryTensorTypeOverride() throws {
    let options = try EngineQuantizeCommand.parse(["--input", "/a/in.gguf", "--output", "/a/out.gguf", "--type", "q4_k_m",
      "--imatrix", "/a/m.dat", "--tensor-type", "attn_v=Q8_0", "--tensor-type", "output=q6_k"])
    #expect(options.imatrix == "/a/m.dat")
    #expect(options.tensorTypes.map { "\($0.pattern)=\($0.type)" } == ["attn_v=q8_0", "output=q6_k"])
    for bad in [["--imatrix", "relative.dat"], ["--tensor-type", "novalue"], ["--tensor-type", "=q8_0"], ["--tensor-type", "attn=iq1_s"],
      ["--tensor-type", "a=q8_0", "--imatrix", "/a", "--imatrix", "/b"]] {
      #expect(throws: CoreFailure.self) {
        _ = try EngineQuantizeCommand.parse(["--input", "/a/in.gguf", "--output", "/a/out.gguf", "--type", "q4_k_m"] + bad)
      }
    }
    #expect(throws: CoreFailure.self) {
      _ = try EngineQuantizeCommand.check(.init(input: "/nonexistent.gguf", output: "/a/out.gguf", type: "q4_k_m", imatrix: "/m.dat"))
    }
  }

  /// A 16-bit GGUF's weight tensors (name, elements per row, byte size) from its header.
  private func weightTensors(_ url: URL) throws -> [(name: String, width: Int, bytes: Int)] {
    let data = try Data(contentsOf: url, options: .mappedIfSafe)
    var offset = 0
    func take<T: FixedWidthInteger>(_ type: T.Type) -> T {
      let value = data.subdata(in: offset..<offset + MemoryLayout<T>.size).withUnsafeBytes { $0.loadUnaligned(as: T.self) }
      offset += MemoryLayout<T>.size
      return value
    }
    func string() -> String {
      let length = Int(take(UInt64.self))
      defer { offset += length }
      return String(decoding: data.subdata(in: offset..<offset + length), as: UTF8.self)
    }
    func skipValue(_ type: UInt32) {
      switch type {
      case 0, 1, 7: offset += 1
      case 2, 3: offset += 2
      case 4, 5, 6: offset += 4
      case 10, 11, 12: offset += 8
      case 8: _ = string()
      case 9:
        let inner = take(UInt32.self)
        let count = Int(take(UInt64.self))
        for _ in 0..<count { skipValue(inner) }
      default: break
      }
    }
    #expect(take(UInt32.self) == 0x4655_4747)
    _ = take(UInt32.self)
    let tensors = Int(take(UInt64.self)), pairs = Int(take(UInt64.self))
    for _ in 0..<pairs { _ = string(); skipValue(take(UInt32.self)) }
    var infos: [(name: String, dims: [Int], type: UInt32)] = []
    for _ in 0..<tensors {
      let name = string()
      let count = Int(take(UInt32.self))
      let dims = (0..<count).map { _ in Int(take(UInt64.self)) }
      infos.append((name, dims, take(UInt32.self)))
      _ = take(UInt64.self)
    }
    // 16-bit weights (type 1 = F16) with two dimensions.
    return infos.filter { $0.dims.count == 2 && $0.type == 1 && $0.name.hasSuffix(".weight") }
      .map { ($0.name, $0.dims[0], $0.dims[0] * $0.dims[1] * 2) }
  }

  /// llama.cpp's legacy imatrix.dat with importance that favors the first quarter of every row.
  private func writeImatrix(_ tensors: [(name: String, width: Int, bytes: Int)], to url: URL) throws {
    var data = Data()
    func put<T: FixedWidthInteger>(_ value: T) { var copy = value; withUnsafeBytes(of: &copy) { data.append(contentsOf: $0) } }
    put(Int32(tensors.count))
    for tensor in tensors {
      put(Int32(tensor.name.utf8.count)); data.append(Data(tensor.name.utf8))
      put(Int32(10)); put(Int32(tensor.width))
      for column in 0..<tensor.width {
        var value = Float(column < tensor.width / 4 ? 40 : 1) * 10
        withUnsafeBytes(of: &value) { data.append(contentsOf: $0) }
      }
    }
    try data.write(to: url)
  }

  @Test func theImatrixAndTheOverridesChangeTheQuantizedFile() throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GGUF_F16"] else {
      print("skipped: set ORVLET_ENGINE_TEST_GGUF_F16 to a 16-bit GGUF"); return
    }
    let input = URL(fileURLWithPath: path)
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-imatrix-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let tensors = try weightTensors(input)
    #expect(!tensors.isEmpty)
    let matrix = root.appendingPathComponent("m.dat")
    try writeImatrix(tensors, to: matrix)

    func quantize(_ name: String, _ extra: [String]) throws -> (bytes: Int, data: Data) {
      let output = root.appendingPathComponent(name).path
      let printed = Printed()
      let status = EngineQuantizeCommand.run(["--input", input.path, "--output", output, "--type", "q4_k_m"] + extra) { printed.add($0) }
      #expect(status == 0, "\(name): \(printed.all)")
      let data = try Data(contentsOf: URL(fileURLWithPath: output), options: .mappedIfSafe)
      return (data.count, data)
    }
    let plain = try quantize("plain.gguf", [])
    let weighted = try quantize("imatrix.gguf", ["--imatrix", matrix.path])
    let wide = try quantize("override.gguf", ["--tensor-type", "attn_v=q8_0"])
    #expect(weighted.bytes == plain.bytes, "the same types fill the same bytes")
    #expect(weighted.data != plain.data, "the importance matrix changes the quantized values")
    #expect(wide.bytes > plain.bytes, "attn_v at Q8_0 is larger than at the default k-quant: \(wide.bytes) vs \(plain.bytes)")

    // A damaged matrix and a bad pattern fail without leaving an output.
    let broken = root.appendingPathComponent("broken.dat")
    try Data([1, 2, 3]).write(to: broken)
    let output = root.appendingPathComponent("broken.gguf").path
    #expect(EngineQuantizeCommand.run(["--input", input.path, "--output", output, "--type", "q4_k_m", "--imatrix", broken.path]) { _ in } == 1)
    #expect(!FileManager.default.fileExists(atPath: output) && !FileManager.default.fileExists(atPath: output + ".partial"))
    let badPattern = root.appendingPathComponent("badpattern.gguf").path
    #expect(EngineQuantizeCommand.run(["--input", input.path, "--output", badPattern, "--type", "q4_k_m", "--tensor-type", "([=q8_0"]) { _ in } == 1)
    #expect(!FileManager.default.fileExists(atPath: badPattern))
  }
}
