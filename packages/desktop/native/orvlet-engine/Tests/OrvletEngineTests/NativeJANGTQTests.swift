// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Legacy JANGTQ routed experts for DeepSeek V4 (specs/deepseek-v4-architecture.md, "JANGTQ
/// reader"): the vendor kernels against a plain Swift reference of the documented format,
/// strict sidecar and bank admission, stamp dispatch, and whole-model equivalence with the
/// affine path on dequantized weights.
@Suite(.serialized)
struct NativeJANGTQTests {
  init() { MetalLibraryAnchor.register }

  // MARK: - Fixtures

  /// SplitMix64: reproducible test data without global state.
  private struct Random {
    var state: UInt64

    mutating func next() -> UInt64 {
      state &+= 0x9E37_79B9_7F4A_7C15
      var z = state
      z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
      z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
      return z ^ (z >> 31)
    }

    mutating func unit() -> Float { Float(next() >> 40) / Float(1 << 24) }
    mutating func symmetric() -> Float { unit() * 2 - 1 }
    mutating func sign() -> Float { next() & 1 == 0 ? -1 : 1 }
    mutating func code(bits: Int) -> UInt32 { UInt32(next() % UInt64(1 << bits)) }
  }

  /// One stacked bank with its unpacked codes and FP16-exact norms.
  private struct Bank {
    let experts: Int
    let rows: Int
    let inFeatures: Int
    let bits: Int
    let codes: [[UInt32]]
    let norms: [Float]

    init(
      _ random: inout Random, experts: Int, rows: Int, inFeatures: Int, bits: Int,
      norms range: ClosedRange<Float>
    ) {
      self.experts = experts
      self.rows = rows
      self.inFeatures = inFeatures
      self.bits = bits
      codes = (0..<(experts * rows)).map { _ in
        (0..<inFeatures).map { _ in random.code(bits: bits) }
      }
      norms = (0..<(experts * rows)).map { _ in
        Float(Float16(range.lowerBound + (range.upperBound - range.lowerBound) * random.unit()))
      }
    }

    var columns: Int { NativeJANGTQFormat.packedColumns(inFeatures: inFeatures, bits: bits) }

    var packed: MLXArray {
      MLXArray(codes.flatMap { Reference.pack($0, bits: bits) }).reshaped(experts, rows, columns)
    }

    var normArray: MLXArray { MLXArray(norms).asType(.float16).reshaped(experts, rows) }

    func values(expert: Int, row: Int, codebook: [Float]) -> [Float] {
      codes[expert * rows + row].map { codebook[Int($0)] }
    }

    func norm(expert: Int, row: Int) -> Float { norms[expert * rows + row] }

    /// `dot(x, codebook[codes]) * norm` for one bank row.
    func project(_ x: [Float], expert: Int, row: Int, codebook: [Float]) -> Float {
      var sum: Float = 0
      for (value, weight) in zip(x, values(expert: expert, row: row, codebook: codebook)) {
        sum += value * weight
      }
      return sum * norm(expert: expert, row: row)
    }
  }

  /// Plain Swift statement of the documented format.
  private enum Reference {
    /// LSB-first, `32 / bits` codes per word, a partial last word zero-padded.
    static func pack(_ codes: [UInt32], bits: Int) -> [UInt32] {
      let perWord = 32 / bits
      var words = [UInt32](repeating: 0, count: (codes.count + perWord - 1) / perWord)
      for (index, code) in codes.enumerated() {
        words[index / perWord] |= code << UInt32((index % perWord) * bits)
      }
      return words
    }

    /// Per power-of-two block, largest first: `H(x * signs) / sqrt(block)`.
    static func hadamard(_ row: [Float], signs: [Float]? = nil) -> [Float] {
      var output = [Float](repeating: 0, count: row.count)
      var offset = 0
      for block in NativeJANGTQKernels.decomposePow2(row.count) {
        var values = (0..<block).map { row[offset + $0] * (signs?[offset + $0] ?? 1) }
        var half = 1
        while half < block {
          for start in stride(from: 0, to: block, by: 2 * half) {
            for i in start..<(start + half) {
              let (a, b) = (values[i], values[i + half])
              values[i] = a + b
              values[i + half] = a - b
            }
          }
          half *= 2
        }
        let scale = 1 / Float(block).squareRoot()
        for i in 0..<block { output[offset + i] = values[i] * scale }
        offset += block
      }
      return output
    }

    /// The clamp travels to the kernel as `round(limit * 1000)`.
    static func kernelLimit(_ limit: Float) -> Float {
      Float(UInt32((limit * 1000).rounded())) * 0.001
    }

    static func limitedSwiGLU(gate: Float, up: Float, limit: Float) -> Float {
      var g = gate
      var u = up
      if limit > 0 {
        g = min(g, limit)
        u = max(min(u, limit), -limit)
      }
      return g / (1 + Foundation.exp(-g)) * u
    }
  }

  private func codebook(bits: Int) -> [Float] {
    let count = 1 << bits
    return (0..<count).map { Float(-0.3) + 0.6 * Float($0) / Float(count - 1) }
  }

  private func close(_ got: Float, _ want: Float, _ tolerance: Float = 1e-4) -> Bool {
    abs(got - want) <= tolerance * max(1, abs(want))
  }

  private func expectRefusal(
    _ fragment: String? = nil, sourceLocation: SourceLocation = #_sourceLocation,
    _ body: () throws -> Void
  ) {
    do {
      try body()
      Issue.record("expected an invalid_model refusal", sourceLocation: sourceLocation)
    } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_model", sourceLocation: sourceLocation)
      if let fragment {
        #expect(
          failure.message.contains(fragment), "\(failure.message)", sourceLocation: sourceLocation)
      }
    } catch {
      Issue.record("unexpected error \(error)", sourceLocation: sourceLocation)
    }
  }

  private func config(_ changes: [String: Any] = [:]) throws -> Data {
    var config: [String: Any] = [
      "model_type": "deepseek_v4",
      "vocab_size": 64, "hidden_size": 64, "num_hidden_layers": 2,
      "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 32,
      "qk_rope_head_dim": 8, "q_lora_rank": 16,
      "o_groups": 2, "o_lora_rank": 8,
      "n_routed_experts": 4, "n_shared_experts": 1, "num_experts_per_tok": 2,
      "moe_intermediate_size": 16, "num_hash_layers": 1,
      "hc_mult": 2, "hc_sinkhorn_iters": 2,
      "sliding_window": 8, "compress_ratios": [0, 4],
      "index_n_heads": 2, "index_head_dim": 16, "index_topk": 4,
      "max_position_embeddings": 128,
    ]
    config.merge(changes) { _, new in new }
    return try JSONSerialization.data(withJSONObject: config)
  }

  /// Sidecar tables for the test geometry (hidden 64, expert width 16).
  private func sidecar(bits: Int = 2, seed: Int = 42, _ random: inout Random) -> (
    arrays: [String: MLXArray], inputSigns: [Float], hiddenSigns: [Float]
  ) {
    let inputSigns = (0..<64).map { _ in random.sign() }
    let hiddenSigns = (0..<16).map { _ in random.sign() }
    let arrays: [String: MLXArray] = [
      "codebook.64.\(bits)": MLXArray(codebook(bits: bits)),
      "codebook.16.\(bits)": MLXArray(codebook(bits: bits)),
      "signs.64.\(seed)": MLXArray(inputSigns),
      "signs.16.\(seed)": MLXArray(hiddenSigns),
    ]
    return (arrays, inputSigns, hiddenSigns)
  }

  /// Key-derived values, so two models share every common tensor exactly.
  private func seeded(_ model: Module, skipping skip: (String) -> Bool = { _ in false })
    -> [String: MLXArray]
  {
    var weights: [String: MLXArray] = [:]
    for (key, tensor) in model.parameters().flattened() where !skip(key) {
      let seed = key.utf8.reduce(UInt32(2_166_136_261)) { ($0 ^ UInt32($1)) &* 16_777_619 }
      let values = (0..<tensor.size).map {
        Float(sin(Double(Int(seed % 9973) + $0) * 0.13)) * 0.08
      }
      var array = MLXArray(values).reshaped(tensor.shape)
      if tensor.dtype != array.dtype { array = array.asType(tensor.dtype) }
      weights[key] = array
    }
    return weights
  }

  private func runtimeEntries(_ arrays: [String: MLXArray]) -> [String: MLXArray] {
    Dictionary(
      uniqueKeysWithValues: arrays.map {
        (NativeJANGTQFormat.runtimeParameterPath(sidecarKey: $0.key), $0.value)
      })
  }

  // MARK: - Provenance

  @Test func kernelBodiesAreByteIdenticalToPinnedUpstream() {
    // SHA-256 of the kernel string literals in vmlx-swift a428d30f
    // Libraries/MLXLMCommon/JANGTQKernels.swift.
    let upstream = [
      "hadamard_multiblock": "88786c1ddfadb4e401adaf579d451a6d61c0413c13ce7a559a80635d3788f1b6",
      "hadamard_shuffle_le1024": "f5540ed0822a0ceeedf24d9a0f64e899255723087051e19dd4afc6c242636317",
      "fused_gate_up_swiglu": "e028ffb4f8e6379b5830282622aa8eef8faa3c972f728cd548a6868ba1c3281f",
      "gather_tq_matmul": "3654c57cf1412ed5bbd6b3091f5b1e34c04499b32d5ab3f9403f47aa203cb58e",
      "gather_tq_scored_matmul": "249683d7c336d4c07822a6b2b5b55d0cbcce7d1b71eadb585eb02032bcc1e4f4",
    ]
    #expect(Set(NativeJANGTQKernels.sources.keys) == Set(upstream.keys))
    for (name, digest) in upstream {
      let source = NativeJANGTQKernels.sources[name] ?? ""
      #expect(NativeJANGHKernelIdentity.digest(source) == digest, "\(name)")
    }
  }

  // MARK: - Kernels

  @Test func signedHadamardMatchesButterflyReference() throws {
    var random = Random(state: 11)
    // Shuffle path (one and several blocks), shared-memory path, and the split above 8192.
    for dimension in [24, 96, 1536, 2048, 3072, 16384] {
      let rows = 3
      let values = (0..<(rows * dimension)).map { _ in random.symmetric() }
      let signs = (0..<dimension).map { _ in random.sign() }
      let rotated = NativeJANGTQKernels.hadamardRotate(
        MLXArray(values).reshaped(rows, dimension), signs: MLXArray(signs), dimension: dimension)
      #expect(rotated.dtype == .float32)
      #expect(rotated.shape == [rows, dimension])
      let got = rotated.asArray(Float.self)
      var worst: Float = 0
      for row in 0..<rows {
        let want = Reference.hadamard(
          Array(values[(row * dimension)..<((row + 1) * dimension)]), signs: signs)
        for column in 0..<dimension {
          worst = max(worst, abs(got[row * dimension + column] - want[column]))
        }
      }
      #expect(worst <= 1e-5, "dimension \(dimension): max error \(worst)")
    }
    // Activations of any float dtype rotate from their own values.
    let half = (0..<64).map { _ in Float(Float16(random.symmetric())) }
    let signs = (0..<64).map { _ in random.sign() }
    let rotated = NativeJANGTQKernels.hadamardRotate(
      MLXArray(half).asType(.float16).reshaped(1, 1, 64), signs: MLXArray(signs), dimension: 64)
    #expect(rotated.shape == [1, 1, 64])
    let want = Reference.hadamard(half, signs: signs)
    for (got, expected) in zip(rotated.asArray(Float.self), want) {
      #expect(abs(got - expected) <= 1e-5)
    }
  }

  @Test func fusedGateUpLimitedSwiGLUMatchesReference() throws {
    var random = Random(state: 21)
    // 1024 inputs: every lane walks several packed words; 37 outputs: a partial group of 10.
    let experts = 3, inFeatures = 1024, outFeatures = 37, tokens = 2, routes = 2
    for bits in [2, 4] {
      let book = codebook(bits: bits)
      let gate = Bank(
        &random, experts: experts, rows: outFeatures, inFeatures: inFeatures, bits: bits,
        norms: 0.5...4)
      let up = Bank(
        &random, experts: experts, rows: outFeatures, inFeatures: inFeatures, bits: bits,
        norms: 0.5...4)
      let x = (0..<(tokens * inFeatures)).map { _ in random.symmetric() }
      let ids = (0..<(tokens * routes)).map { UInt32(($0 * 2 + 1) % experts) }
      for limit in [Float(10), 0] {
        let output = NativeJANGTQKernels.fusedGateUpSwiGLU(
          xRot: MLXArray(x).reshaped(tokens, inFeatures), packedGate: gate.packed,
          normsGate: gate.normArray, packedUp: up.packed, normsUp: up.normArray,
          codebook: MLXArray(book), indices: MLXArray(ids), tokens: tokens, routes: routes,
          outFeatures: outFeatures,
          meta: NativeJANGTQKernels.gateUpMeta(
            routes: routes, inFeatures: inFeatures, outFeatures: outFeatures, bits: bits,
            swigluLimit: limit))
        #expect(output.shape == [tokens * routes, outFeatures])
        let got = output.asArray(Float.self)
        var clampedGate = 0
        var clampedUp = 0
        for dispatch in 0..<(tokens * routes) {
          let token = dispatch / routes
          let row = Array(x[(token * inFeatures)..<((token + 1) * inFeatures)])
          let expert = Int(ids[dispatch])
          for o in 0..<outFeatures {
            let g = gate.project(row, expert: expert, row: o, codebook: book)
            let u = up.project(row, expert: expert, row: o, codebook: book)
            if g > 10 { clampedGate += 1 }
            if abs(u) > 10 { clampedUp += 1 }
            let want = Reference.limitedSwiGLU(
              gate: g, up: u, limit: Reference.kernelLimit(limit))
            #expect(
              close(got[dispatch * outFeatures + o], want),
              "bits \(bits) limit \(limit) dispatch \(dispatch) row \(o)")
          }
        }
        // The fixture reaches the DeepSeek V4 clamp on both sides.
        #expect(clampedGate > 0 && clampedUp > 0)
      }
    }
  }

  @Test func gatherAndScoredDownMatchReference() throws {
    var random = Random(state: 31)
    // 640 inputs: uneven lane coverage of the packed words; 45 outputs: a partial group of 20.
    let experts = 3, inFeatures = 640, outFeatures = 45, tokens = 3, routes = 2
    for bits in [2, 4] {
      let book = codebook(bits: bits)
      let down = Bank(
        &random, experts: experts, rows: outFeatures, inFeatures: inFeatures, bits: bits,
        norms: 0.25...2)
      let rows = tokens * routes
      let x = (0..<(rows * inFeatures)).map { _ in random.symmetric() }
      let ids = (0..<rows).map { UInt32(($0 + $0 / routes) % experts) }
      let scores = (0..<rows).map { _ in 0.1 + random.unit() }
      let xRot = MLXArray(x).reshaped(rows, inFeatures)
      let perRow = NativeJANGTQKernels.gatherTQ(
        xRot: xRot, packed: down.packed, norms: down.normArray, codebook: MLXArray(book),
        indices: MLXArray(ids), rows: rows, outFeatures: outFeatures,
        meta: NativeJANGTQKernels.downMeta(
          routes: 1, inFeatures: inFeatures, outFeatures: outFeatures, bits: bits))
      let scored = NativeJANGTQKernels.gatherTQScored(
        xRot: xRot, packed: down.packed, norms: down.normArray, codebook: MLXArray(book),
        indices: MLXArray(ids), scores: MLXArray(scores), tokens: tokens,
        outFeatures: outFeatures,
        meta: NativeJANGTQKernels.downMeta(
          routes: routes, inFeatures: inFeatures, outFeatures: outFeatures, bits: bits))
      #expect(perRow.shape == [rows, outFeatures])
      #expect(scored.shape == [tokens, outFeatures])
      let gotRows = perRow.asArray(Float.self)
      let gotTokens = scored.asArray(Float.self)
      for token in 0..<tokens {
        for o in 0..<outFeatures {
          var total: Float = 0
          for route in 0..<routes {
            let r = token * routes + route
            let y = down.project(
              Array(x[(r * inFeatures)..<((r + 1) * inFeatures)]), expert: Int(ids[r]), row: o,
              codebook: book)
            #expect(close(gotRows[r * outFeatures + o], y), "bits \(bits) row \(r) out \(o)")
            total += y * scores[r]
          }
          #expect(close(gotTokens[token * outFeatures + o], total), "bits \(bits) token \(token)")
        }
      }
    }
  }

  @Test func switchGLURunsTheReferenceDataFlow() throws {
    var random = Random(state: 41)
    // Hidden 128 is one rotation block; expert width 96 is two (64 + 32).
    let hidden = 128, width = 96, experts = 4, routes = 2, bits = 2
    let book = codebook(bits: bits)
    let inputSigns = (0..<hidden).map { _ in random.sign() }
    let hiddenSigns = (0..<width).map { _ in random.sign() }
    let tables = NativeJANGTQRuntimeTables()
    let requirements = NativeJANGTQRuntimeSidecar.Requirements(
      codebooks: [.init(inFeatures: hidden, bits: bits), .init(inFeatures: width, bits: bits)],
      signs: [.init(inFeatures: hidden, seed: 42), .init(inFeatures: width, seed: 42)])
    tables.install(
      try NativeJANGTQRuntimeSidecar(
        arrays: [
          "codebook.128.2": MLXArray(book), "codebook.96.2": MLXArray(book),
          "signs.128.42": MLXArray(inputSigns), "signs.96.42": MLXArray(hiddenSigns),
        ], requirements: requirements))
    let module = NativeJANGTQSwitchGLU(
      inputDims: hidden, hiddenDims: width, numExperts: experts, routes: routes, bits: bits,
      swigluLimit: 10, tables: tables)
    let gate = Bank(
      &random, experts: experts, rows: width, inFeatures: hidden, bits: bits, norms: 1...3)
    let up = Bank(
      &random, experts: experts, rows: width, inFeatures: hidden, bits: bits, norms: 1...3)
    let down = Bank(
      &random, experts: experts, rows: hidden, inFeatures: width, bits: bits, norms: 0.5...2)
    try module.update(
      parameters: ModuleParameters.unflattened([
        "gate_proj.tq_packed": gate.packed, "gate_proj.tq_norms": gate.normArray,
        "up_proj.tq_packed": up.packed, "up_proj.tq_norms": up.normArray,
        "down_proj.tq_packed": down.packed, "down_proj.tq_norms": down.normArray,
      ]), verify: .all)

    // Decode (one token) and a short prefill share the kernels.
    for length in [1, 3] {
      let x = (0..<(length * hidden)).map { _ in random.symmetric() }
      let ids = (0..<(length * routes)).map { Int32(($0 * 3 + 1) % experts) }
      let scores = (0..<(length * routes)).map { _ in 0.2 + random.unit() }
      let input = MLXArray(x).reshaped(1, length, hidden)
      let indices = MLXArray(ids).reshaped(1, length, routes)
      let perRoute = module(input, indices)
      let reduced = module.reduced(
        input, indices: indices, scores: MLXArray(scores).reshaped(1, length, routes))
      #expect(perRoute.shape == [1, length, routes, hidden])
      #expect(perRoute.dtype == .float32)
      #expect(reduced.shape == [1, length, hidden])
      let gotRoutes = perRoute.asArray(Float.self)
      let gotReduced = reduced.asArray(Float.self)
      for token in 0..<length {
        let rotated = Reference.hadamard(
          Array(x[(token * hidden)..<((token + 1) * hidden)]), signs: inputSigns)
        var total = [Float](repeating: 0, count: hidden)
        for route in 0..<routes {
          let r = token * routes + route
          let expert = Int(ids[r])
          let activated = (0..<width).map { o in
            Reference.limitedSwiGLU(
              gate: gate.project(rotated, expert: expert, row: o, codebook: book),
              up: up.project(rotated, expert: expert, row: o, codebook: book), limit: 10)
          }
          let hiddenRotated = Reference.hadamard(activated, signs: hiddenSigns)
          for p in 0..<hidden {
            let y = down.project(hiddenRotated, expert: expert, row: p, codebook: book)
            #expect(close(gotRoutes[r * hidden + p], y), "length \(length) route \(r) out \(p)")
            total[p] += y * scores[r]
          }
        }
        for p in 0..<hidden {
          #expect(close(gotReduced[token * hidden + p], total[p]), "length \(length) out \(p)")
        }
      }
    }
  }

  // MARK: - Sidecar admission

  @Test func sidecarReaderAdmitsOnlyWellFormedTables() throws {
    var random = Random(state: 51)
    let tables = sidecar(&random).arrays
    let requirements = try NativeJANGTQLayout(
      contract: NativeDeepseekV4Contract(data: config()),
      declaration: .init(stamp: .mxtq, seed: 42)
    ).requirements
    let admitted = try NativeJANGTQRuntimeSidecar(arrays: tables, requirements: requirements)
    #expect(admitted.codebooks.count == 2)
    #expect(admitted.signs.count == 2)
    // Extra well-formed tables for other geometries are carried, not required.
    _ = try NativeJANGTQRuntimeSidecar(
      arrays: tables.merging(["codebook.32.4": MLXArray(codebook(bits: 4))]) { a, _ in a },
      requirements: requirements)

    expectRefusal("codebook.16.2, codebook.64.2, signs.16.42, signs.64.42") {
      _ = try NativeJANGTQRuntimeSidecar(arrays: [:], requirements: requirements)
    }
    expectRefusal(NativeJANGTQFormat.sidecarFileName) {
      _ = try NativeJANGTQRuntimeSidecar(
        arrays: tables.filter { $0.key != "signs.16.42" }, requirements: requirements)
    }
    let refused: [(String, MLXArray)] = [
      ("codebook.64.2", MLXArray(codebook(bits: 2)).asType(.float16)),
      ("codebook.64.2", MLXArray(codebook(bits: 3))),
      ("codebook.64.2", MLXArray([Float(0.3), 0.1, -0.1, -0.3])),
      ("codebook.64.2", MLXArray([Float(-1.5), -0.1, 0.1, 0.3])),
      ("codebook.64.2", MLXArray([Float.nan, -0.1, 0.1, 0.3])),
      ("signs.64.42", MLXArray((0..<64).map { $0 == 3 ? Float(0.5) : 1 })),
      ("signs.64.42", MLXArray([Float](repeating: 1, count: 32))),
      ("signs.64.42", MLXArray([Int32](repeating: 1, count: 64))),
    ]
    for (name, array) in refused {
      expectRefusal(name) {
        _ = try NativeJANGTQRuntimeSidecar(
          arrays: tables.merging([name: array]) { _, new in new }, requirements: requirements)
      }
    }
    for name in [
      "codebook.064.2", "codebook.64", "codebook.64.2.1", "signs.x.42", "scales.64.2",
      "codebook.64.9", "signs.0.42",
    ] {
      expectRefusal(name) {
        _ = try NativeJANGTQRuntimeSidecar(
          arrays: tables.merging([name: MLXArray([Float(1)])]) { a, _ in a },
          requirements: requirements)
      }
    }

    // The file reader applies the same admission.
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-jangtq-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appendingPathComponent(NativeJANGTQFormat.sidecarFileName)
    try MLX.save(arrays: tables, url: file)
    let fromFile = try NativeJANGTQRuntimeSidecar(contentsOf: file, requirements: requirements)
    let fileSigns = fromFile.signs[NativeJANGTQRuntimeSidecar.SignsKey(inFeatures: 64, seed: 42)]
    #expect(fileSigns?.shape == [64])
    expectRefusal(NativeJANGTQFormat.sidecarFileName) {
      _ = try NativeJANGTQRuntimeSidecar(
        contentsOf: directory.appendingPathComponent("absent.safetensors"),
        requirements: requirements)
    }
  }

  // MARK: - Stamp dispatch

  @Test func weightFormatStampSelectsJANGTQExperts() async throws {
    await NativeDeepseekV4ArchitectureRegistration.register()
    func make(_ changes: [String: Any]) async throws -> NativeDeepseekV4Model {
      let model = try await LLMTypeRegistry.shared.createModel(
        configuration: config(changes), modelType: "deepseek_v4")
      return try #require(model as? NativeDeepseekV4Model)
    }
    func experts(_ model: NativeDeepseekV4Model, _ layer: Int) -> NativeJANGTQSwitchGLU? {
      model.model.layers[layer].mlp.switchMLP as? NativeJANGTQSwitchGLU
    }

    for (stamp, bits) in [("mxtq", 2), ("MXTQ", 2), ("jangtq2", 2), ("jangtq4", 4)] {
      let model = try await make(["weight_format": stamp])
      #expect(model.jangtqLayout?.bitsByLayer == [bits, bits], "\(stamp)")
      #expect(model.jangtqRuntime != nil)
      #expect(experts(model, 0)?.bits == bits)
      #expect(model.additionalWeightFiles == [NativeJANGTQFormat.sidecarFileName])
      let parameters = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
      // Exact placeholders: [experts, rows, ceil(in / (32 / bits))].
      #expect(
        parameters["model.layers.0.mlp.switch_mlp.gate_proj.tq_packed"]?.shape
          == [4, 16, 64 * bits / 32])
      #expect(
        parameters["model.layers.1.mlp.switch_mlp.down_proj.tq_packed"]?.shape
          == [4, 64, 16 * bits / 32])
      #expect(parameters["model.layers.1.mlp.switch_mlp.down_proj.tq_norms"]?.shape == [4, 64])
      #expect(parameters["model.layers.0.mlp.switch_mlp.gate_proj.weight"] == nil)
    }

    // A per-layer bit plan wins over the stamp's width.
    let planned = try await make([
      "weight_format": "jangtq2",
      "routed_expert_bit_plan": ["default_bits": 2, "routed_layer_bits": ["1": 4]],
    ])
    #expect(planned.jangtqLayout?.bitsByLayer == [2, 4])
    #expect(experts(planned, 1)?.bits == 4)
    let seeded = try await make(["weight_format": "mxtq", "mxtq_seed": 7])
    let seededSigns: Set<NativeJANGTQRuntimeSidecar.SignsKey> = [
      .init(inFeatures: 64, seed: 7), .init(inFeatures: 16, seed: 7),
    ]
    #expect(seeded.jangtqLayout?.requirements.signs == seededSigns)

    // No stamp (or another format) keeps the affine experts until the checkpoint says otherwise.
    for changes in [[:], ["weight_format": "bf16"]] as [[String: Any]] {
      let model = try await make(changes)
      #expect(model.jangtqLayout == nil)
      #expect(model.jangtqRuntime == nil)
      #expect(model.model.layers[0].mlp.switchMLP is SwitchGLU)
    }

    for changes in [
      ["weight_format": "jangtq3"], ["weight_format": "mxtq4"], ["weight_format": 2],
      ["weight_format": "mxtq", "mxtq_seed": "x"], ["weight_format": "mxtq", "mxtq_seed": -1],
      ["weight_format": "mxtq", "routed_expert_bit_plan": ["routed_layer_bits": ["1": 3]]],
      ["weight_format": "mxtq", "routed_expert_bits": 8],
    ] as [[String: Any]] {
      await #expect(throws: CoreFailure.self, "\(changes)") { _ = try await make(changes) }
    }
    let ready = await NativeModelReadiness.assess(
      try config(["weight_format": "mxtq"]), hasProcessor: false)
    #expect(ready.loader == .language)
  }

  // MARK: - Checkpoint keys

  @Test func sanitizeStacksBanksAndAdoptsCheckpointDeclaredJANGTQ() throws {
    var random = Random(state: 61)
    // No stamp: the checkpoint's own banks and tables declare the format.
    let model = try NativeDeepseekV4Model(NativeDeepseekV4Contract(data: config()))
    #expect(model.jangtqLayout == nil)
    let (tables, _, _) = sidecar(&random)
    var vendor = tables
    // Layer 0: a prestacked bank without the `tq_` prefix.
    for (projection, rows, inFeatures) in [
      ("gate_proj", 16, 64), ("up_proj", 16, 64), ("down_proj", 64, 16),
    ] {
      let bank = Bank(
        &random, experts: 4, rows: rows, inFeatures: inFeatures, bits: 2, norms: 1...2)
      vendor["layers.0.mlp.switch_mlp.\(projection).packed"] = bank.packed
      vendor["layers.0.mlp.switch_mlp.\(projection).norms"] = bank.normArray
      vendor["layers.0.mlp.switch_mlp.\(projection).tq_bits"] = MLXArray(Int32(2))
    }
    // Layer 1: legacy per-expert banks.
    for expert in 0..<4 {
      for (name, rows, inFeatures) in [("w1", 16, 64), ("w3", 16, 64), ("w2", 64, 16)] {
        let bank = Bank(
          &random, experts: 1, rows: rows, inFeatures: inFeatures, bits: 2, norms: 1...2)
        let base = "layers.1.ffn.experts.\(expert).\(name)"
        vendor["\(base).tq_packed"] = bank.packed.squeezed(axis: 0)
        vendor["\(base).tq_norms"] = bank.normArray.squeezed(axis: 0)
        vendor["\(base).tq_bits"] = MLXArray(Int32(2))
      }
    }
    let sanitized = model.sanitize(weights: vendor)
    #expect(model.jangtqLayout?.bitsByLayer == [2, 2])
    #expect(model.jangtqRuntime != nil)
    #expect(model.model.layers[1].mlp.switchMLP is NativeJANGTQSwitchGLU)
    #expect(sanitized["model.layers.0.mlp.switch_mlp.gate_proj.tq_packed"]?.shape == [4, 16, 4])
    #expect(sanitized["model.layers.0.mlp.switch_mlp.gate_proj.packed"] == nil)
    #expect(sanitized["model.layers.1.mlp.switch_mlp.up_proj.tq_packed"]?.shape == [4, 16, 4])
    #expect(sanitized["model.layers.1.mlp.switch_mlp.down_proj.tq_norms"]?.shape == [4, 64])
    let leftovers = sanitized.keys.filter { $0.contains(".experts.") || $0.hasSuffix(".tq_bits") }
    #expect(leftovers.isEmpty)
    #expect(sanitized["jangtq_runtime.codebook%2E64%2E2"] != nil)
    #expect(sanitized.count == 6 * 2 + 4)

    var weights = seeded(model) { $0.contains(".switch_mlp.") }
    weights.merge(sanitized) { _, new in new }
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    #expect(model.jangtqTables.isAdmitted)
    let logits = model(MLXArray([Int32(3), 11, 7]).reshaped(1, 3), cache: nil)
    eval(logits)
    #expect(logits.shape == [1, 3, 64])
    let finite = logits.asArray(Float.self).allSatisfy { $0.isFinite }
    #expect(finite)
  }

  @Test func strictLoadingRefusesIncompleteOrForeignJANGTQ() throws {
    var random = Random(state: 71)
    let contract = try NativeDeepseekV4Contract(data: config())
    func fresh() throws -> NativeDeepseekV4Model {
      try NativeDeepseekV4Model(contract, jangtq: .init(stamp: .mxtq, seed: 42))
    }
    func banks(bits: Int = 2) -> [String: MLXArray] {
      var result: [String: MLXArray] = [:]
      for layer in 0..<2 {
        for (projection, rows, inFeatures) in [
          ("gate_proj", 16, 64), ("up_proj", 16, 64), ("down_proj", 64, 16),
        ] {
          let bank = Bank(
            &random, experts: 4, rows: rows, inFeatures: inFeatures, bits: bits, norms: 1...2)
          let base = "model.layers.\(layer).mlp.switch_mlp.\(projection)"
          result["\(base).tq_packed"] = bank.packed
          result["\(base).tq_norms"] = bank.normArray
        }
      }
      return result
    }
    let runtime = runtimeEntries(sidecar(&random).arrays)
    func load(_ model: NativeDeepseekV4Model, _ checkpoint: [String: MLXArray]) throws {
      var weights = seeded(model) { $0.contains(".switch_mlp.") }
      weights.merge(checkpoint) { _, new in new }
      try model.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    }

    let complete = banks().merging(runtime) { a, _ in a }
    try load(try fresh(), complete)

    expectRefusal(NativeJANGTQFormat.sidecarFileName) { try load(try fresh(), banks()) }
    expectRefusal("tq_packed must be uint32") {
      // 4-bit rows where the declaration says 2-bit.
      try load(try fresh(), banks(bits: 4).merging(runtime) { a, _ in a })
    }
    expectRefusal("tq_packed must be uint32") {
      try load(
        try fresh(),
        complete.merging([
          "model.layers.0.mlp.switch_mlp.gate_proj.tq_packed": MLXArray.zeros(
            [4, 16, 4], dtype: .int32)
        ]) { _, new in new })
    }
    expectRefusal("tq_norms must be floating") {
      try load(
        try fresh(),
        complete.merging([
          "model.layers.1.mlp.switch_mlp.down_proj.tq_norms": MLXArray.zeros(
            [4, 64], dtype: .int16)
        ]) { _, new in new })
    }
    let downNorms = "model.layers.1.mlp.switch_mlp.down_proj.tq_norms"
    expectRefusal(downNorms) {
      try load(try fresh(), complete.filter { $0.key != downNorms })
    }
    expectRefusal("one representation") {
      try load(
        try fresh(),
        complete.merging([
          "model.layers.0.mlp.switch_mlp.up_proj.weight": MLXArray.zeros([4, 16, 64])
        ]) { _, new in new })
    }
    expectRefusal("scales.64.2") {
      try load(
        try fresh(),
        complete.merging(runtimeEntries(["scales.64.2": MLXArray([Float(1)])])) { _, new in new })
    }

    // A checkpoint-declared pack whose declared width the kernels cannot read.
    let unsupported = try NativeDeepseekV4Model(
      NativeDeepseekV4Contract(data: config(["routed_expert_bits": 3])))
    let adopted = unsupported.sanitize(weights: sidecar(&random).arrays)
    #expect(unsupported.jangtqRuntime != nil)
    #expect(unsupported.jangtqLayout == nil)
    #expect(unsupported.model.layers[0].mlp.switchMLP is SwitchGLU)
    expectRefusal("3-bit") {
      var weights = seeded(unsupported)
      weights.merge(adopted) { _, new in new }
      try unsupported.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    }
  }

  // MARK: - Whole model

  /// The JANGTQ model equals the affine model whose routed weights are the dequantized
  /// banks: `W[o][j] = norm[o] * signs[j] * H(codebook[codes[o]])[j]` (H is symmetric).
  @Test func jangtqModelMatchesAffineModelOnDequantizedExperts() throws {
    var random = Random(state: 81)
    let contract = try NativeDeepseekV4Contract(data: config())
    let jangtq = try NativeDeepseekV4Model(contract, jangtq: .init(stamp: .mxtq, seed: 42))
    let affine = try NativeDeepseekV4Model(contract)
    let (tables, inputSigns, hiddenSigns) = sidecar(&random)
    let book = codebook(bits: 2)

    // Control: the same banks dequantized without the rotation convention.
    let unrotated = try NativeDeepseekV4Model(contract)

    var jangtqWeights = seeded(jangtq) { $0.contains(".switch_mlp.") }
    var affineWeights = seeded(affine) { $0.contains(".switch_mlp.") }
    #expect(Set(jangtqWeights.keys) == Set(affineWeights.keys))
    var controlWeights = affineWeights
    jangtqWeights.merge(runtimeEntries(tables)) { a, _ in a }
    for layer in 0..<2 {
      for (projection, rows, inFeatures, signs) in [
        ("gate_proj", 16, 64, inputSigns), ("up_proj", 16, 64, inputSigns),
        ("down_proj", 64, 16, hiddenSigns),
      ] {
        let bank = Bank(
          &random, experts: 4, rows: rows, inFeatures: inFeatures, bits: 2, norms: 0.5...2)
        let base = "model.layers.\(layer).mlp.switch_mlp.\(projection)"
        jangtqWeights["\(base).tq_packed"] = bank.packed
        jangtqWeights["\(base).tq_norms"] = bank.normArray
        var dense: [Float] = []
        var plain: [Float] = []
        for expert in 0..<4 {
          for row in 0..<rows {
            let values = bank.values(expert: expert, row: row, codebook: book)
            let rotated = Reference.hadamard(values)
            let norm = bank.norm(expert: expert, row: row)
            dense += (0..<inFeatures).map { norm * signs[$0] * rotated[$0] }
            plain += values.map { norm * $0 }
          }
        }
        affineWeights["\(base).weight"] = MLXArray(dense).reshaped(4, rows, inFeatures)
        controlWeights["\(base).weight"] = MLXArray(plain).reshaped(4, rows, inFeatures)
      }
    }
    try jangtq.update(parameters: ModuleParameters.unflattened(jangtqWeights), verify: .all)
    try affine.update(parameters: ModuleParameters.unflattened(affineWeights), verify: .all)
    try unrotated.update(parameters: ModuleParameters.unflattened(controlWeights), verify: .all)

    let prompt = MLXArray([Int32(3), 11, 7, 25]).reshaped(1, 4)
    let jangtqCache = try jangtq.newCache(parameters: nil)
    let affineCache = try affine.newCache(parameters: nil)
    let fullJ = jangtq(prompt, cache: jangtqCache)
    let fullA = affine(prompt, cache: affineCache)
    let fullControl = unrotated(prompt, cache: nil)
    // Single-token decode against the cached prefix.
    let step = MLXArray([Int32(19)]).reshaped(1, 1)
    let decodeJ = jangtq(step, cache: jangtqCache)
    let decodeA = affine(step, cache: affineCache)
    eval(fullJ, fullA, fullControl, decodeJ, decodeA)
    #expect(fullJ.shape == [1, 4, 64])
    #expect(decodeJ.shape == [1, 1, 64])
    for (got, want) in zip(fullJ.asArray(Float.self), fullA.asArray(Float.self)) {
      #expect(close(got, want, 1e-3), "prefill \(got) vs \(want)")
    }
    for (got, want) in zip(decodeJ.asArray(Float.self), decodeA.asArray(Float.self)) {
      #expect(close(got, want, 1e-3), "decode \(got) vs \(want)")
    }
    // The comparison is load-bearing: a wrong rotation convention moves the logits far
    // beyond the tolerance above.
    let controlGap = zip(fullJ.asArray(Float.self), fullControl.asArray(Float.self))
      .map { abs($0 - $1) }.max() ?? 0
    #expect(controlGap > 2e-2, "control gap \(controlGap)")
  }
}
