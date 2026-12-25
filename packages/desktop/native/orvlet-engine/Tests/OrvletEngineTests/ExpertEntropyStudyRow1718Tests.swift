// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 1718 (specs/expert-pack-entropy-study-row1718.md): the canonical-Huffman nibble row codec,
/// its bit-exact GPU decode, and the study's verdict and pack handling. A real pack is studied when
/// `ORVLET_ENGINE_TEST_ROW1718_PACK` names one (it prints a skip line otherwise).
@Suite(.serialized) struct ExpertEntropyStudyRow1718Tests {
  init() { MetalLibraryAnchor.register }

  static func skewedBytes(rows: Int, rowBytes: Int, seed: UInt64) -> [UInt8] {
    var state = seed
    func next() -> UInt64 {
      state = state &* 6364136223846793005 &+ 1442695040888963407
      return state >> 33
    }
    // Nibbles concentrated near the middle of the range, like affine 4-bit codes.
    func nibble() -> UInt8 {
      let a = Int(next() % 16), b = Int(next() % 16)
      return UInt8((a + b) / 2)
    }
    return (0 ..< rows * rowBytes).map { _ in nibble() | (nibble() << 4) }
  }

  @Test func codeLengthsAreCompleteAndCanonical() {
    let counts = [50, 30, 10, 5, 3, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    let code = NibbleHuffmanCode(counts: counts)
    #expect(abs(code.kraftSum - 1) < 1e-12)
    #expect(code.lengths[0] <= code.lengths[1] && code.lengths[1] <= code.lengths[5])
    #expect(code.lengths[7] == 0)
    #expect(code.table.count == 1 << code.maximumUsedLength)
    #expect(code.table.allSatisfy { $0 >> 4 > 0 }, "every slot resolves to a codeword")
    let single = NibbleHuffmanCode(counts: [0, 0, 0, 9] + [Int](repeating: 0, count: 12))
    #expect(single.lengths[3] == 1 && single.maximumUsedLength == 1)
    let uniform = NibbleHuffmanCode(counts: [Int](repeating: 7, count: 16))
    #expect(uniform.lengths.allSatisfy { $0 == 4 })
    #expect(NibbleHuffmanCode.lengths(counts: [Int](repeating: 0, count: 16)).allSatisfy { $0 == 0 })
    // Fibonacci counts force the longest code a 16-symbol alphabet allows.
    var fibonacci = [1, 1]
    while fibonacci.count < 16 { fibonacci.append(fibonacci[fibonacci.count - 1] + fibonacci[fibonacci.count - 2]) }
    let deep = NibbleHuffmanCode(counts: fibonacci)
    #expect(deep.maximumUsedLength == 15 && abs(deep.kraftSum - 1) < 1e-12)
  }

  @Test(arguments: ["skewed", "uniform", "single", "deep"])
  func cpuAndGPUDecodeAreBitExact(kind: String) throws {
    let rows = 777, rowBytes = 96
    var bytes = Self.skewedBytes(rows: rows, rowBytes: rowBytes, seed: 1718)
    switch kind {
    case "uniform": bytes = (0 ..< rows * rowBytes).map { UInt8(truncatingIfNeeded: ($0 &* 2654435761) >> 7) }
    case "single": bytes = [UInt8](repeating: 0x55, count: rows * rowBytes)
    case "deep":
      // Rare symbols get long codes, so rows end mid-window and the decoder must not read past them.
      bytes = (0 ..< rows * rowBytes).map { index in index % 997 == 0 ? 0xF0 | UInt8(index % 13) : UInt8(index % 3) | (UInt8(index % 2) << 4) }
    default: break
    }
    let (stream, code) = try bytes.withUnsafeBufferPointer { buffer in
      let code = NibbleHuffmanCode(counts: NibbleRowStream.histogram(buffer))
      return (try NibbleRowStream.encode(buffer, rowBytes: rowBytes, code: code), code)
    }
    #expect(stream.offsets.count == rows + 1 && Int(stream.offsets.last!) == stream.payload.count)
    #expect(stream.decode(rowBytes: rowBytes, code: code) == bytes, "CPU reference round trip")
    let prepared = NibbleHuffmanGPUDecoder.prepare(stream, rows: rows, rowBytes: rowBytes, code: code)
    let decoded = NibbleHuffmanGPUDecoder.decode(prepared)
    let repacked = NibbleHuffmanGPUDecoder.repack(decoded).asArray(UInt8.self)
    #expect(repacked == bytes, "GPU decode of \(kind)")
    if kind == "single" { #expect(stream.payload.count < bytes.count, "one symbol codes at one bit") }
    if kind == "skewed" { #expect(stream.payload.count < bytes.count * 95 / 100) }
  }

  @Test func mlxQuantizedCodesDecodeBitExactAndACorruptedPayloadIsCaught() throws {
    let weight = MLXRandom.normal([512, 1024], key: MLXRandom.key(1718)).asType(.float16)
    let (packed, _, _) = quantized(weight, groupSize: 64, bits: 4)
    eval(packed)
    let bytes = packed.asArray(UInt32.self).withUnsafeBytes { Array($0) }
    let rowBytes = packed.dim(-1) * 4
    let (stream, code) = try bytes.withUnsafeBufferPointer { buffer in
      let code = NibbleHuffmanCode(counts: NibbleRowStream.histogram(buffer))
      return (try NibbleRowStream.encode(buffer, rowBytes: rowBytes, code: code), code)
    }
    let prepared = NibbleHuffmanGPUDecoder.prepare(stream, rows: 512, rowBytes: rowBytes, code: code)
    let original = MLXArray(bytes).reshaped([512, rowBytes])
    #expect((NibbleHuffmanGPUDecoder.repack(NibbleHuffmanGPUDecoder.decode(prepared)) .== original).all().item(Bool.self))
    print("[row 1718] MLX affine 4-bit g64 codes: \(bytes.count) bytes -> \(stream.payload.count + 4 * 512 + 16)")
    var damaged = stream.payload
    damaged[damaged.count / 2] ^= 0x5A
    let bad = NibbleHuffmanGPUDecoder.prepare(NibbleRowStream(payload: damaged, offsets: stream.offsets), rows: 512, rowBytes: rowBytes, code: code)
    #expect(!(NibbleHuffmanGPUDecoder.repack(NibbleHuffmanGPUDecoder.decode(bad)) .== original).all().item(Bool.self))
  }

  @Test func theVerdictComparesStorageTimeSavedWithDecodeTimeAdded() {
    // 1 GB of codes per token at 10 GB/s: a 20% saving is 20 ms, against 5 ms of decode.
    let yes = EngineExpertEntropyStudy.verdict(codeBytesPerToken: 1e9, compressedFraction: 0.8, storageGBPerSecond: 10,
      decodeMillisecondsPerToken: 5, streamable: true, installed: true)
    #expect(yes.headroom && yes.proposeEngineChange && abs(yes.storageMillisecondsSavedPerToken - 20) < 1e-9)
    let no = EngineExpertEntropyStudy.verdict(codeBytesPerToken: 1e9, compressedFraction: 0.95, storageGBPerSecond: 10,
      decodeMillisecondsPerToken: 6, streamable: true, installed: true)
    #expect(!no.headroom && !no.proposeEngineChange)
    let resident = EngineExpertEntropyStudy.verdict(codeBytesPerToken: 1e9, compressedFraction: 0.8, storageGBPerSecond: 10,
      decodeMillisecondsPerToken: 5, streamable: false, installed: true)
    #expect(resident.headroom && !resident.proposeEngineChange, "a pack the store does not stream proposes nothing")
    #expect(EngineExpertEntropyStudy.groupKey("model.layers.3.mlp.experts.17.up_proj.weight") == ("model.layers.3.mlp.experts.*.up_proj.weight", 17))
    #expect(EngineExpertEntropyStudy.layer("model.layers.12.mlp.switch_mlp.gate_proj.tq2_packed") == 12)
  }

  /// A tiny two-layer pack with per-expert MLX codes, one shard missing.
  @Test func aPartialPackIsRefusedUnlessAllowedAndStudiedWhenAllowed() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("entropy-1718-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    var map: [String: String] = [:]
    for layer in 0 ..< 2 {
      var arrays: [String: MLXArray] = [:]
      for expert in 0 ..< 4 {
        for projection in ["gate_proj", "up_proj", "down_proj"] {
          let base = "model.layers.\(layer).mlp.experts.\(expert).\(projection)"
          let (q, s, b) = quantized(MLXRandom.normal([64, 128], key: MLXRandom.key(UInt64(layer * 100 + expert))).asType(.float16),
            groupSize: 64, bits: 4)
          arrays[base + ".weight"] = q
          arrays[base + ".scales"] = s
          arrays[base + ".biases"] = b!
        }
      }
      let file = "model-0000\(layer + 1)-of-00003.safetensors"
      try MLX.save(arrays: arrays, url: folder.appendingPathComponent(file))
      for key in arrays.keys { map[key] = file }
    }
    map["model.layers.2.mlp.experts.0.gate_proj.weight"] = "model-00003-of-00003.safetensors"
    try JSONSerialization.data(withJSONObject: ["weight_map": map]).write(to: folder.appendingPathComponent("model.safetensors.index.json"))
    try JSONSerialization.data(withJSONObject: ["model_type": "olmoe", "num_experts": 4, "num_experts_per_tok": 2])
      .write(to: folder.appendingPathComponent("config.json"))
    #expect(throws: CoreFailure.self) { try EngineExpertEntropyStudy.run(.init(input: folder)) }
    var options = EngineExpertEntropyStudy.Options(input: folder)
    options.allowPartial = true
    options.repeats = 2
    let report = try EngineExpertEntropyStudy.run(options)
    #expect(!report.pack.installed && !report.pack.streamable && report.pack.shardsStudied.count == 2)
    #expect(report.groups.count == 6 && report.groups.allSatisfy { $0.bitExact && $0.experts == 4 && $0.tokenRows == 128 })
    #expect(report.pack.routedLayers == 3 && report.pack.studiedLayers == 2)
    // Per token: 2 experts of 4, three projections of 64 rows × 64 bytes each, over 3 routed layers.
    #expect(abs(report.verdict.codeBytesPerToken - 2.0 * (3 * 4 * 64 * 64) / 4 * 3) < 1e-6)
    #expect(!report.verdict.proposeEngineChange)
  }

  @Test func aRealPackIsStudied() throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW1718_PACK"] else {
      print("skip: set ORVLET_ENGINE_TEST_ROW1718_PACK to an MoE pack folder"); return
    }
    var options = EngineExpertEntropyStudy.Options(input: URL(fileURLWithPath: path, isDirectory: true))
    options.allowPartial = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW1718_PARTIAL"] == "1"
    options.repeats = 3
    let report = try EngineExpertEntropyStudy.run(options)
    #expect(report.groups.allSatisfy { $0.bitExact } && report.codeBytes > 0)
    print("[row 1718 real] \(report.pack.modelType) ratio \(Double(report.compressedBytes) / Double(report.codeBytes)) verdict \(report.verdict.reason)")
  }
}
