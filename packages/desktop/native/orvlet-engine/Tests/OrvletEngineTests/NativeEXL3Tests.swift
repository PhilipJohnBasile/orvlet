// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

/// EXL3 trellis reader and Metal kernels against the plain-Swift reference
/// (specs/exl3-sushi-packs.md). Real-pack checks run only when
/// ORVLET_ENGINE_SUSHI_PACK_HEADERS names a directory of fetched headers.
@Suite(.serialized)
struct NativeEXL3Tests {
  init() { MetalLibraryAnchor.register }

  private struct Generator {
    var state: UInt64
    mutating func next() -> UInt64 {
      state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
      return state >> 11
    }
    mutating func word() -> UInt16 { UInt16(truncatingIfNeeded: next()) }
    mutating func unit() -> Float { Float(next() % 2_000_001) / 1_000_000 - 1 }
  }

  @Test func packedStepsFormTheTailBitingTrellis() throws {
    var rng = Generator(state: 7)
    for bits in 1...8 {
      let steps = (0..<256).map { _ in UInt16(truncatingIfNeeded: rng.next()) & UInt16((1 << bits) - 1) }
      let tile = NativeEXL3Reference.pack(steps: steps, bits: bits)
      let rate = try NativeEXL3Rate(halfwords: 16 * bits)
      let codewords = NativeEXL3Reference.codewords(tile[...], rate: rate)
      for t in 0..<256 {
        #expect(codewords[t] & UInt32((1 << bits) - 1) == UInt32(steps[t]))
        let previous = codewords[(t + 255) % 256]
        #expect(codewords[t] == ((previous << UInt32(bits)) | UInt32(steps[t])) & 0xFFFF)
      }
    }
  }

  @Test func tensorCorePermutationClosedFormIsItsInverse() {
    let perm = NativeEXL3Reference.tensorCorePermutation
    #expect(Set(perm).count == 256)
    for r in 0..<16 {
      for c in 0..<16 { #expect(perm[NativeEXL3Reference.encodeIndex(row: r, column: c)] == r * 16 + c) }
    }
  }

  @Test func codebooksAreFiniteUnitScale() {
    for codebook in [NativeEXL3Codebook.mcg, .mul1] {
      var sum = 0.0, squares = 0.0
      for cw in 0..<65_536 {
        let v = Double(Float16(bitPattern: NativeEXL3Reference.decode(codeword: UInt32(cw), codebook: codebook)))
        #expect(v.isFinite)
        sum += v
        squares += v * v
      }
      #expect(abs(sum / 65_536) < 0.05)
      #expect((0.6...1.6).contains((squares / 65_536).squareRoot()))
    }
  }

  @Test func expertQuantDeclarationIsStrict() throws {
    let quant = try NativeEXL3ExpertQuant(declaration: ["format": "exl3", "k": 4, "codebook": "mcg", "window": 15])
    #expect(quant.maxHalfwords == 64 && quant.decode.window == 15 && quant.decode.codebook == .mcg)
    #expect(try NativeEXL3ExpertQuant(declaration: ["format": "exl3", "k": 2.25, "codebook": "mul1"]).decode.window == 16)
    let invalid: [[String: Any]] = [
      ["format": "exl2", "k": 4, "codebook": "mcg"],
      ["format": "exl3", "k": 4, "codebook": "3inst"],
      ["format": "exl3", "k": 4.03, "codebook": "mcg"],
      ["format": "exl3", "k": 9, "codebook": "mcg"],
      ["format": "exl3", "k": "4", "codebook": "mcg"],
      ["format": "exl3", "k": 4, "codebook": "mcg", "window": 7],
      ["format": "exl3", "k": 4, "codebook": "mcg", "window": 15.5],
      ["format": "exl3", "k": 4, "codebook": "mcg", "out_scales": "sv"],
    ]
    for declaration in invalid {
      #expect(throws: CoreFailure.self) { try NativeEXL3ExpertQuant(declaration: declaration) }
    }
  }

  private func syntheticBank(
    experts: Int, input: Int, output: Int, halfwords: Int, rng: inout Generator
  ) -> [UInt16] {
    (0..<(experts * (input / 16) * (output / 16) * halfwords)).map { _ in rng.word() }
  }

  @Test func kernelDequantizeIsBitExact() throws {
    var rng = Generator(state: 11)
    let cases: [(Int, NativeEXL3Codebook, Int)] = [(64, .mcg, 15), (48, .mul1, 16), (36, .mcg, 12), (128, .mul1, 8)]
    for (halfwords, codebook, window) in cases {
      let (experts, input, output) = (3, 256, 128)
      let words = syntheticBank(experts: experts, input: input, output: output, halfwords: halfwords, rng: &rng)
      let decode = try NativeEXL3Decode(codebook: codebook, window: window)
      let rate = try NativeEXL3Rate(halfwords: halfwords)
      let trellis = MLXArray(words, [experts, input / 16, output / 16, halfwords])
      for expert in [0, 2] {
        let got = try NativeEXL3Kernels.shared.dequantize(trellis: trellis, expert: expert, decode: decode)
          .asArray(Float16.self).map(\.bitPattern)
        let span = (input / 16) * (output / 16) * halfwords
        let want = NativeEXL3Reference.innerMatrix(
          trellis: words[(expert * span)..<((expert + 1) * span)], input: input, output: output,
          rate: rate, decode: decode)
        #expect(got == want, "n\(halfwords) \(codebook) w\(window) expert \(expert)")
      }
    }
  }

  @Test func routedExpertsMatchReference() throws {
    var rng = Generator(state: 23)
    let (experts, hidden, intermediate, tokens, routes) = (4, 256, 128, 3, 2)
    let decode = try NativeEXL3Decode(codebook: .mcg, window: 15)
    let rate = try NativeEXL3Rate(halfwords: 64)
    let module = try NativeEXL3RoutedExperts(
      experts: experts, hidden: hidden, intermediate: intermediate, decode: decode,
      gateRate: rate, upRate: rate, downRate: rate)
    func bank(_ input: Int, _ output: Int) -> ([UInt16], [Float16], [Float16]) {
      let trellis = syntheticBank(experts: experts, input: input, output: output, halfwords: 64, rng: &rng)
      let suh = (0..<(experts * input)).map { _ in Float16(rng.unit() * 0.04) }
      let svh = (0..<(experts * output)).map { _ in Float16(rng.unit() * 0.04) }
      return (trellis, suh, svh)
    }
    let banks = [bank(hidden, intermediate), bank(hidden, intermediate), bank(intermediate, hidden)]
    var weights: [String: MLXArray] = [:]
    for (role, (projection, values)) in zip(["gate_proj", "up_proj", "down_proj"], zip([module.gate, module.up, module.down], banks)) {
      let shape = projection.trellis.shape
      weights[role + ".trellis"] = MLXArray(values.0, shape)
      weights[role + ".suh"] = MLXArray(values.1, [experts, shape[1] * 16])
      weights[role + ".svh"] = MLXArray(values.2, [experts, shape[2] * 16])
    }
    try module.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    let x = (0..<(tokens * hidden)).map { _ in rng.unit() * 3 }
    let ids: [UInt32] = [0, 3, 2, 0, 1, 3]
    let scores: [Float] = [0.7, 0.3, 0.5, 0.5, 0.9, 0.1]
    let got = try module.routed(
      MLXArray(x, [tokens, hidden]), indices: MLXArray(ids, [tokens, routes]),
      scores: MLXArray(scores, [tokens, routes])).asArray(Float.self)

    func project(_ v: [Float], _ b: ([UInt16], [Float16], [Float16]), _ e: Int, _ input: Int, _ output: Int) -> [Float] {
      let span = (input / 16) * (output / 16) * 64
      return NativeEXL3Reference.project(
        v, trellis: b.0[(e * span)..<((e + 1) * span)], suh: b.1[(e * input)..<((e + 1) * input)],
        svh: b.2[(e * output)..<((e + 1) * output)], input: input, output: output, rate: rate, decode: decode)
    }
    var want = [Float](repeating: 0, count: tokens * hidden)
    for t in 0..<tokens {
      let row = Array(x[(t * hidden)..<((t + 1) * hidden)])
      for r in 0..<routes {
        let e = Int(ids[t * routes + r])
        let g = project(row, banks[0], e, hidden, intermediate)
        let u = project(row, banks[1], e, hidden, intermediate)
        let h = zip(g, u).map { $0 / (1 + exp(-$0)) * $1 }
        let d = project(h, banks[2], e, intermediate, hidden)
        for i in 0..<hidden { want[t * hidden + i] += scores[t * routes + r] * d[i] }
      }
    }
    let scale = want.map(abs).max() ?? 0
    let error = zip(got, want).map { abs($0 - $1) }.max() ?? .infinity
    #expect(scale > 0 && got.allSatisfy(\.isFinite))
    #expect(error <= 1e-4 * scale, "max error \(error) vs scale \(scale)")
  }

  // MARK: - Real Sushi pack headers (opt-in)

  private static let packDirectory = ProcessInfo.processInfo.environment["ORVLET_ENGINE_SUSHI_PACK_HEADERS"]

  @Test(.enabled(if: packDirectory != nil))
  func realSushiHeadersAdmitAndTheContractAcceptsThePack() throws {
    let directory = URL(fileURLWithPath: Self.packDirectory!)
    let configData = try Data(contentsOf: directory.appendingPathComponent("config.json"))
    let root = try #require(try JSONSerialization.jsonObject(with: configData) as? [String: Any])
    let text = try #require(root["text_config"] as? [String: Any])
    let quant = try NativeEXL3ExpertQuant(declaration: try #require(root["expert_quant"]))
    let expected = try NativeEXL3Decode(codebook: .mcg, window: 15)
    #expect(quant.maxHalfwords == 64 && quant.decode == expected)
    let headers = try FileManager.default.contentsOfDirectory(atPath: directory.path)
      .filter { $0.hasPrefix("model-exl3-") && $0.hasSuffix(".safetensors.header") }.sorted()
    #expect(!headers.isEmpty)
    for name in headers {
      let banks = try NativeEXL3Headers.admit(
        try Data(contentsOf: directory.appendingPathComponent(name)), quant: quant,
        experts: try #require(text["num_experts"] as? Int), hidden: try #require(text["hidden_size"] as? Int),
        intermediate: try #require(text["moe_intermediate_size"] as? Int))
      #expect(banks.count == 1 && banks[0].rate.halfwords == 64, "\(name)")
    }
    let contract = try NativeQwen4ExpContract(data: configData)
    #expect(contract.expertQuant == quant)
    #expect(contract.ngramTable == .init(file: "ngram_table.bin"))
    #expect(contract.rotary.yarn?.factor == 4 && contract.rotary.yarn?.originalContext == 262_144)
  }

  /// One real expert (layer 0 gate, expert 0) fetched by byte range, decoded by
  /// the kernel and the reference, against the bf16 source checkpoint.
  @Test(.enabled(if: packDirectory.map {
    FileManager.default.fileExists(atPath: $0 + "/probe/e0_gate_trellis.bin")
  } ?? false))
  func realExpertDecodesToTheSourceWeights() throws {
    let probe = URL(fileURLWithPath: Self.packDirectory! + "/probe")
    func load<T>(_ name: String, _: T.Type) throws -> [T] {
      let data = try Data(contentsOf: probe.appendingPathComponent(name))
      return data.withUnsafeBytes { Array($0.bindMemory(to: T.self)) }
    }
    let (input, output) = (2560, 640)
    let trellis = try load("e0_gate_trellis.bin", UInt16.self)
    let suh = try load("e0_gate_suh.bin", Float16.self), svh = try load("e0_gate_svh.bin", Float16.self)
    let source = try load("orig_e0_gate_up.bin", UInt16.self)  // bf16 [1280, 2560], gate rows first
    let decode = try NativeEXL3Decode(codebook: .mcg, window: 15)
    let rate = try NativeEXL3Rate(halfwords: 64)
    let inner = NativeEXL3Reference.innerMatrix(trellis: trellis[...], input: input, output: output, rate: rate, decode: decode)
    let kernel = try NativeEXL3Kernels.shared.dequantize(
      trellis: MLXArray(trellis, [1, input / 16, output / 16, 64]), expert: 0, decode: decode)
      .asArray(Float16.self).map(\.bitPattern)
    #expect(kernel == inner)
    // Rebuild W[:, o] by projecting basis vectors would be slow; instead take
    // y = x W for random x and compare with the source weights' x W.
    var rng = Generator(state: 5)
    var dot = 0.0, normA = 0.0, normB = 0.0, diff = 0.0
    for _ in 0..<4 {
      let x = (0..<input).map { _ in rng.unit() }
      let y = NativeEXL3Reference.project(
        x, trellis: trellis[...], suh: suh[...], svh: svh[...], input: input, output: output, rate: rate, decode: decode)
      for o in 0..<output {
        var reference = 0.0
        for k in 0..<input {
          reference += Double(x[k]) * Double(Float(bitPattern: UInt32(source[o * input + k]) << 16))
        }
        dot += Double(y[o]) * reference
        normA += Double(y[o] * y[o])
        normB += reference * reference
        diff += (Double(y[o]) - reference) * (Double(y[o]) - reference)
      }
    }
    let cosine = dot / (normA * normB).squareRoot()
    #expect(cosine > 0.99, "cosine \(cosine)")
    #expect((diff / normB).squareRoot() < 0.12)
  }
}
