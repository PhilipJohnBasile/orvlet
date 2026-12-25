// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Metal
import Testing
@testable import OrvletEngine

/// Synthetic-bank numerics for the JANGH2 decode kernels and both routed
/// compute paths, compared against a plain Swift implementation of the
/// documented contract (odd-cubic levels, lsb-bitstream rows, H32 rotation).
@Suite(.serialized)
struct NativeJANGHDecodeTests {
  init() { MetalLibraryAnchor.register }

  private let alpha: Float = 0.893
  private let beta: Float = 0.05065

  private func level(_ code: UInt32, bits: Int) -> Float {
    let u = Float(code) - Float((1 << bits) - 1) / 2
    return u * (beta * (u * u) + alpha)
  }

  private func pack(codes: [UInt32], bits: Int) -> [UInt32] {
    let width = codes.count * bits
    precondition(width.isMultiple(of: 32))
    var words = [UInt32](repeating: 0, count: width / 32)
    for (k, code) in codes.enumerated() {
      let bit = k * bits
      let word = bit >> 5
      let shift = bit & 31
      words[word] |= code << UInt32(shift)
      if shift + bits > 32 { words[word + 1] |= code >> UInt32(32 - shift) }
    }
    return words
  }

  private func decodeCodes(words: [UInt32], bits: Int, k: Int) -> [UInt32] {
    (0..<k).map { index in
      let bit = index * bits
      let word = bit >> 5
      let shift = bit & 31
      var code = (words[word] >> UInt32(shift)) & UInt32((1 << bits) - 1)
      if shift + bits > 32 {
        code |= words[word + 1] << UInt32(32 - shift)
      }
      return code & UInt32((1 << bits) - 1)
    }
  }

  private func h32(_ row: [Float]) -> [Float] {
    var output = [Float](repeating: 0, count: row.count)
    for block in stride(from: 0, to: row.count, by: 32) {
      var values = Array(row[block..<(block + 32)])
      for stage in [1, 2, 4, 8, 16] {
        let snapshot = values
        for lane in 0..<32 {
          let other = snapshot[lane ^ stage]
          values[lane] = (lane & stage) != 0 ? other - snapshot[lane] : snapshot[lane] + other
        }
      }
      for lane in 0..<32 { output[block + lane] = values[lane] * 0.17677669529663687 }
    }
    return output
  }

  @Test func decodeMatrixMatchesOddCubicReference() throws {
    for bits in [2, 3, 4] {
      let rows = 6, k = 64
      let words = k * bits / 32
      var codes = [[UInt32]]()
      var scales = [Float]()
      for row in 0..<rows {
        codes.append((0..<k).map { UInt32(($0 * 3 + row * 5) % (1 << bits)) })
        scales.append(Float(0.01 * Double(row + 1)))
      }
      let packed = MLXArray(codes.flatMap { pack(codes: $0, bits: bits) }).reshaped(rows, words)
      let scaleArray = MLXArray(scales).asType(.float16)
      let contract = try NativeJANGHFormatContract(
        configuration: try Self.contractData(bits: bits))
      let kernel = try NativeJANGHDecodeMatrixKernel(
        contract: contract,
        module: "model.layers.1.mlp.switch_mlp.gate_proj")
      let decoded = try kernel.decode(
        packed: packed, scales: scaleArray, inputDimensions: k, outputDType: .float32)
      eval(decoded)
      for row in 0..<rows {
        let wordsRow = pack(codes: codes[row], bits: bits)
        let referenceCodes = decodeCodes(words: wordsRow, bits: bits, k: k)
        let roundedScale = Float(Float16(scales[row]))
        for column in 0..<k {
          let expected = roundedScale * level(referenceCodes[column], bits: bits)
          let got = decoded[row, column].item(Float.self)
          #expect(abs(got - expected) <= 1e-5 * max(1, abs(expected)))
        }
      }
    }
  }

  @Test func rowRotationMatchesReferenceButterfly() throws {
    let rotation = NativeJANGHRowRotation()
    let values = (0..<(4 * 64)).map { Float(sin(Double($0) * 0.37)) * 3 }
    let input = MLXArray(values).reshaped(4, 64)
    let once = try rotation(input, outputDType: .float32)
    let twice = try rotation(once, outputDType: .float32)
    eval(twice)
    for row in 0..<4 {
      let reference = h32(Array(values[(row * 64)..<((row + 1) * 64)]))
      for column in 0..<64 {
        #expect(abs(twice[row, column].item(Float.self) - values[row * 64 + column]) <= 1e-4)
        #expect(abs(once[row, column].item(Float.self) - reference[column]) <= 1e-5 * max(1, abs(reference[column])))
      }
    }
  }

  private func bankCodes(bits: Int, rows: Int, k: Int) -> [[UInt32]] {
    (0..<rows).map { row in (0..<k).map { UInt32(($0 * 7 + row * 11) % (1 << bits)) } }
  }

  private func referenceRouted(
    x: [[Float]], ids: [[Int]], scores: [[Float]], gate: [[UInt32]], up: [[UInt32]],
    down: [[UInt32]], gateScales: [Float], upScales: [Float], downScales: [Float],
    bits: Int, hidden: Int, expertDim: Int
  ) -> [[Float]] {
    var outputs = [[Float]]()
    for (t, routes) in ids.enumerated() {
      var total = [Float](repeating: 0, count: hidden)
      for (r, expert) in routes.enumerated() {
        let xRotated = h32(x[t])
        var g = [Float](repeating: 0, count: expertDim)
        var u = [Float](repeating: 0, count: expertDim)
        for o in 0..<expertDim {
          let gateCodes = gate[expert * expertDim + o]
          let upCodes = up[expert * expertDim + o]
          var gateDot: Float = 0
          var upDot: Float = 0
          for k in 0..<hidden {
            gateDot += xRotated[k] * level(gateCodes[k], bits: bits)
            upDot += xRotated[k] * level(upCodes[k], bits: bits)
          }
          g[o] = gateDot * Float(Float16(gateScales[expert * expertDim + o]))
          u[o] = upDot * Float(Float16(upScales[expert * expertDim + o]))
        }
        var hiddenRow = (0..<expertDim).map { o in
          let gateValue = g[o]
          return (gateValue / (1 + Foundation.exp(-gateValue))) * u[o]
        }
        hiddenRow = h32(hiddenRow)
        var y = [Float](repeating: 0, count: hidden)
        for p in 0..<hidden {
          let downCodes = down[expert * hidden + p]
          var dot: Float = 0
          for o in 0..<expertDim {
            dot += hiddenRow[o] * level(downCodes[o], bits: bits)
          }
          y[p] = dot * Float(Float16(downScales[expert * hidden + p]))
        }
        for p in 0..<hidden { total[p] += scores[t][r] * y[p] }
      }
      outputs.append(total)
    }
    return outputs
  }

  private func makeExpertLayer(bits: Int) throws -> (
    NativeJANGHExperts, [[UInt32]], [[UInt32]], [[UInt32]], [Float], [Float], [Float]
  ) {
    let contract = try NativeJANGHFormatContract(
      configuration: try Self.contractData(bits: bits))
    let config = try NativeNaiveN05Contract(data: try Self.contractData(bits: bits))
    let experts = try NativeJANGHExperts(contract: contract, layer: 1, config: config)
    let expertCount = config.expertCount
    let hidden = config.hiddenDimensions
    let expertDim = config.expertDimensions
    let gate = bankCodes(bits: bits, rows: expertCount * expertDim, k: hidden)
    let up = bankCodes(bits: bits, rows: expertCount * expertDim, k: hidden)
    let down = bankCodes(bits: bits, rows: expertCount * hidden, k: expertDim)
    let gateScales = (0..<(expertCount * expertDim)).map { Float(0.002 * Double($0 % 7 + 1)) }
    let upScales = (0..<(expertCount * expertDim)).map { Float(0.003 * Double($0 % 5 + 1)) }
    let downScales = (0..<(expertCount * hidden)).map { Float(0.001 * Double($0 % 9 + 1)) }
    func packed(_ codes: [[UInt32]], rows: Int, k: Int) -> MLXArray {
      MLXArray(codes.flatMap { pack(codes: $0, bits: bits) }).reshaped(
        expertCount, rows / expertCount, k * bits / 32)
    }
    let weights: [String: MLXArray] = [
      "gate_proj.tq2_packed": packed(gate, rows: expertCount * expertDim, k: hidden),
      "gate_proj.tq2_scales": MLXArray(gateScales).reshaped(expertCount, expertDim)
        .asType(.float16),
      "up_proj.tq2_packed": packed(up, rows: expertCount * expertDim, k: hidden),
      "up_proj.tq2_scales": MLXArray(upScales).reshaped(expertCount, expertDim)
        .asType(.float16),
      "down_proj.tq2_packed": packed(down, rows: expertCount * hidden, k: expertDim),
      "down_proj.tq2_scales": MLXArray(downScales).reshaped(expertCount, hidden)
        .asType(.float16),
    ]
    try experts.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    return (experts, gate, up, down, gateScales, upScales, downScales)
  }

  @Test func routedDecodeAndPrefillPathsMatchReference() throws {
    let bits = 2
    let (experts, gate, up, down, gateScales, upScales, downScales) = try makeExpertLayer(
      bits: bits)
    let hidden = 128, expertDim = 64

    func run(tokens: Int, routes: Int) throws {
      var x = [[Float]]()
      var ids = [[Int]]()
      var scores = [[Float]]()
      for t in 0..<tokens {
        x.append((0..<hidden).map { Float(sin(Double(t * 17 + $0) * 0.11)) })
        let route = (0..<routes).map { ($0 + t) % 4 }
        ids.append(route)
        scores.append(route.indices.map { _ in Float(0.25) })
      }
      let input = MLXArray(x.flatMap { $0 }).reshaped(tokens, hidden)
      let indexArray = MLXArray(ids.flatMap { $0.map(Int32.init) }).reshaped(tokens, routes)
      let scoreArray = MLXArray(scores.flatMap { $0 }).reshaped(tokens, routes)
      let output = experts.callRouted(input, indices: indexArray, scores: scoreArray)
      eval(output)
      let reference = referenceRouted(
        x: x, ids: ids, scores: scores, gate: gate, up: up, down: down,
        gateScales: gateScales, upScales: upScales, downScales: downScales,
        bits: bits, hidden: hidden, expertDim: expertDim)
      for t in 0..<tokens {
        for p in 0..<hidden {
          let got = output[t, p].item(Float.self)
          let want = reference[t][p]
          #expect(abs(got - want) <= 1e-3 * max(1, abs(want)))
        }
      }
    }
    // Decode path: fewer than 64 token x route dispatches.
    try run(tokens: 1, routes: 2)
    // Prefill path: 64 or more.
    try run(tokens: 8, routes: 8)
  }

  /// Synthetic routed block over directly assigned banks of any geometry.
  private func makeBlock(
    bits: Int, experts: Int, hidden: Int, expertDim: Int, limit: Float?,
    variant: NativeJANGHPrefillKernels.Variant = .tile32F32, downRotation: String = "hadamard32"
  ) throws -> NativeJANGHRoutedBlock {
    let contract = try NativeJANGHFormatContract(
      configuration: try Self.contractData(bits: bits, downRotation: downRotation))
    func projection(input: Int, output: Int, salt: UInt32) throws -> NativeJANGHProjection {
      let projection = NativeJANGHProjection(
        experts: experts, input: input, output: output, bits: bits)
      let words = input * bits / 32
      let count = experts * output * words
      // Deterministic pseudo-random words: every code value appears.
      let packed = (0..<count).map { i -> UInt32 in
        var v = UInt32(truncatingIfNeeded: i) &* 2_654_435_761 &+ salt
        v ^= v >> 15
        return v &* 2_246_822_519
      }
      let scales = (0..<(experts * output)).map { Float(0.002 * Double(($0 * 7) % 11 + 1)) }
      try projection.update(
        parameters: ModuleParameters.unflattened([
          "tq2_packed": MLXArray(packed).reshaped(experts, output, words),
          "tq2_scales": MLXArray(scales).reshaped(experts, output).asType(.float16),
        ]), verify: .all)
      return projection
    }
    return try NativeJANGHRoutedBlock(
      contract: contract, parentModule: "model.layers.1.mlp.switch_mlp",
      gate: try projection(input: hidden, output: expertDim, salt: 1),
      up: try projection(input: hidden, output: expertDim, salt: 2),
      down: try projection(input: expertDim, output: hidden, salt: 3),
      hiddenDimensions: hidden, activationLimit: limit, prefillVariant: variant)
  }

  /// Device-built tile descriptors equal the host run split over sorted ids,
  /// followed only by empty slots; every row is covered exactly once.
  @Test func deviceTilesMatchHostRunDescriptors() throws {
    for (rows, experts, rowTile, salt) in [(68, 4, 32, 1), (200, 7, 64, 2), (5, 256, 64, 3), (1024, 16, 32, 4)] {
      let ids = (0..<rows).map { i -> UInt32 in
        // Skewed ragged runs, some experts absent.
        let v = UInt32(truncatingIfNeeded: (i &* 2_654_435_761) ^ (salt &* 40_503))
        return (v % 11 < 6) ? (v % 3) % UInt32(experts) : (v >> 7) % UInt32(experts)
      }
      let host = NativeJANGHPrefillKernels.tiles(sortedExperts: ids.sorted(), rowTile: rowTile)
      let device = try NativeJANGHPrefillKernels.deviceTiles(
        expertIds: MLXArray(ids), experts: experts, rowTile: rowTile).asArray(UInt32.self)
      #expect(device.count.isMultiple(of: 3) && device.count >= host.count)
      #expect(Array(device.prefix(host.count)) == host, "rows \(rows) experts \(experts)")
      let rest = device.dropFirst(host.count)
      #expect(stride(from: 2, to: rest.count, by: 3).allSatisfy { rest[rest.startIndex + $0] == 0 })
    }
  }

  @Test func tiledPrefillMatchesExpandedReferenceOnRaggedRuns() throws {
    // K=160 and H=96 are not multiples of the 64-wide K tile; down N=160 is
    // not a multiple of its 64-column tile. Expert 0 gets 1 row, expert 1 gets
    // 33 rows (one full tile plus a 1-row tile), expert 2 gets 34 rows.
    let tokens = 34, hidden = 160, expertDim = 96
    var ids = [Int32]()
    for t in 0..<tokens { ids += [t < 33 ? 1 : 0, 2] }
    let x = MLXArray((0..<(tokens * hidden)).map { Float(sin(Double($0) * 0.37)) * 2 })
      .reshaped(tokens, hidden).asType(.bfloat16)
    let indices = MLXArray(ids).reshaped(tokens, 2).asType(.uint32)
    let scores = MLXArray((0..<(tokens * 2)).map { Float(0.3 + 0.01 * Double($0 % 13)) })
      .reshaped(tokens, 2)
    for bits in [2, 3, 4] {
      for limit in [nil, Float(0.05)] as [Float?] {
        let block = try makeBlock(
          bits: bits, experts: 4, hidden: hidden, expertDim: expertDim, limit: limit)
        let got = try block.prefill(x, indices: indices, scores: scores, outputDType: .float32)
        // Exact-F32 reference: identical bank decode, CPU-stream GEMM.
        let want = try block.referencePrefill(
          x, indices: indices, scores: scores, outputDType: .float32, stream: .cpu)
        let scale = max(abs(want).max().item(Float.self), 1e-6)
        let error = abs(got - want).max().item(Float.self)
        #expect(got.shape == [tokens, hidden])
        #expect(error <= 1e-3 * scale, "bits \(bits) limit \(String(describing: limit)): \(error) vs \(scale)")
      }
    }
  }

  /// Admission gate for every prefill variant: F32-operand variants must be
  /// bitwise equal to `tile32F32`; reduced-precision variants must stay within
  /// `tolerance` of the largest output magnitude. Ragged expert runs straddle
  /// both the 32- and 64-row tiles; N=96 leaves a partial 64-column tile; both
  /// SwiGLU forms and both down-basis rotations are covered.
  /// Measured worst cases (clamped SwiGLU, bits 4): F16 levels 3.1e-3, BF16
  /// activations 3.9e-2, F16 activations (NAX) 5.5e-3, split gate/up
  /// activations (NAX) 3.2e-3. BF16X and NAX F16X are never auto-selected.
  static let variantTolerance: [NativeJANGHPrefillKernels.Variant: Float] = [
    .tile64F32: 0, .tile64HalfW: 5e-3, .tile64BF16X: 5e-2,
    .nax128F16X: 1e-2, .nax128SplitX: 5e-3,
  ]

  /// Variants checked against the vendor precision contract: on every case
  /// their error against the F32 kernel must not exceed the error of
  /// `vendorPrecisionPrefill` (BF16 banks, activations and route sum) on the
  /// same case. Measured (M5 Max): vendor 5.7e-3...3.2e-2 relative; worst
  /// variant/vendor ratio SplitX 0.11, HalfW 0.11, F16X 0.17, BF16X 1.26.
  /// Passing this bound is necessary, not sufficient: F16X passes it but
  /// flipped a non-tie greedy margin (0.5) on the real pack, so it stays
  /// test-only (specs/naive-n05-flash-architecture.md).
  static let vendorBounded: Set<NativeJANGHPrefillKernels.Variant> = [
    .tile64HalfW, .nax128F16X, .nax128SplitX,
  ]

  @Test func prefillVariantsMatchOriginalKernelOnRaggedRuns() throws {
    let hidden = 160, expertDim = 96
    // (tokens, route-0 expert, route-1 expert) layouts: runs 1/33/34 and 35/65/70/30.
    let layouts: [(Int, (Int) -> Int32, (Int) -> Int32)] = [
      (34, { $0 < 33 ? 1 : 0 }, { _ in 2 }),
      (100, { $0 < 65 ? 1 : 0 }, { $0 < 70 ? 2 : 3 }),
      // Runs 260/40/140/160 straddle the 128-row neural-accelerator tile.
      (300, { $0 < 260 ? 1 : 0 }, { $0 < 140 ? 2 : 3 }),
    ]
    var worst: [NativeJANGHPrefillKernels.Variant: Float] = [:]
    var ratio: [NativeJANGHPrefillKernels.Variant: Float] = [:]
    var vendorWorst: Float = 0, vendorMin = Float.infinity
    defer {
      print("JANGH prefill variant worst relative error: \(worst)")
      print("JANGH prefill vendor-precision relative error: min \(vendorMin) max \(vendorWorst); worst variant/vendor ratio: \(ratio)")
    }
    for (tokens, first, second) in layouts {
      var ids = [Int32]()
      for t in 0..<tokens { ids += [first(t), second(t)] }
      let x = MLXArray((0..<(tokens * hidden)).map { Float(sin(Double($0) * 0.37)) * 2 })
        .reshaped(tokens, hidden).asType(.bfloat16)
      let indices = MLXArray(ids).reshaped(tokens, 2).asType(.uint32)
      let scores = MLXArray((0..<(tokens * 2)).map { Float(0.3 + 0.01 * Double($0 % 13)) })
        .reshaped(tokens, 2)
      for bits in [2, 3, 4] {
        for limit in [nil, Float(0.05)] as [Float?] {
          for rotation in ["hadamard32", "none"] {
            func run(_ variant: NativeJANGHPrefillKernels.Variant) throws -> MLXArray {
              let block = try makeBlock(
                bits: bits, experts: 4, hidden: hidden, expertDim: expertDim, limit: limit,
                variant: variant, downRotation: rotation)
              let out = try block.prefill(
                x, indices: indices, scores: scores, outputDType: .float32)
              eval(out)
              return out
            }
            let want = try run(.tile32F32)
            let scale = max(abs(want).max().item(Float.self), 1e-6)
            // Vendor precision contract (BF16 banks, activations and route sum).
            let vendorBlock = try makeBlock(
              bits: bits, experts: 4, hidden: hidden, expertDim: expertDim, limit: limit,
              variant: .tile32F32, downRotation: rotation)
            let vendor = try vendorBlock.vendorPrecisionPrefill(
              x, indices: indices, scores: scores).asType(.float32)
            let vendorError = abs(vendor - want).max().item(Float.self)
            vendorWorst = max(vendorWorst, vendorError / scale)
            vendorMin = min(vendorMin, vendorError / scale)
            for (variant, tolerance) in Self.variantTolerance where variant.isAvailable {
              let got = try run(variant)
              let error = abs(got - want).max().item(Float.self)
              let label = "\(variant) tokens \(tokens) bits \(bits) limit \(String(describing: limit)) \(rotation)"
              #expect(got.shape == [tokens, hidden])
              #expect(error <= tolerance * scale, "\(label): \(error) vs \(scale)")
              worst[variant] = max(worst[variant] ?? 0, error / scale)
              ratio[variant] = max(ratio[variant] ?? 0, error / max(vendorError, 1e-12))
              #expect(!isNaN(got).any().item(Bool.self) && abs(got).max().item(Float.self).isFinite, "\(label) non-finite")
              if Self.vendorBounded.contains(variant) {
                #expect(error <= vendorError, "\(label): \(error) exceeds vendor precision \(vendorError)")
              }
              if tolerance == 0 { #expect(error == 0, "\(label) not bitwise") }
            }
          }
        }
      }
    }
    #expect(
      [.tile32F32, .tile64F32, .tile64HalfW, .nax128SplitX].contains(NativeJANGHPrefillKernels.automaticVariant))
  }

  /// Older GPUs never get a NAX kernel: the hardware rule picks NAX only with
  /// Metal 4 tensor ops, and those require an Apple10 family GPU.
  @Test func prefillVariantHardwareRuleNeverSelectsNAXWithoutTensorOps() {
    typealias Kernels = NativeJANGHPrefillKernels
    #expect(Kernels.hardwareVariant(device: nil, neuralAccelerators: false) == .tile32F32)
    guard let device = MTLCreateSystemDefaultDevice() else { return }
    let older = Kernels.hardwareVariant(device: device, neuralAccelerators: false)
    #expect(!older.usesNeuralAccelerators)
    #expect(older == (device.supportsFamily(.apple9) ? .tile64HalfW : .tile64F32))
    #expect(Kernels.hardwareVariant(device: device, neuralAccelerators: true) == .nax128SplitX)
    if !device.supportsFamily(.apple10) { #expect(!Kernels.neuralAcceleratorsAvailable) }
    if Kernels.forcedVariant == nil {
      #expect(Kernels.automaticVariant
        == Kernels.hardwareVariant(device: device, neuralAccelerators: Kernels.neuralAcceleratorsAvailable))
    }
  }

  @Test func prefillVariantTiming() throws {
    // Rows = tokens x 2 routes over 2 experts; K=4096, N=2048, bits 2.
    let hidden = 4096, expertDim = 2048, routes = 2
    func time(_ body: () throws -> MLXArray) rethrows -> Double {
      eval(try body())
      var best = Double.infinity
      for _ in 0..<10 {
        let start = DispatchTime.now().uptimeNanoseconds
        eval(try body())
        best = min(best, Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
      }
      return best
    }
    for rows in [256, 2048] {
      let tokens = rows / routes
      let x = MLXArray((0..<(tokens * hidden)).map { Float(sin(Double($0) * 0.013)) })
        .reshaped(tokens, hidden)
      let indices = MLXArray((0..<(tokens * routes)).map { UInt32($0 % routes) })
        .reshaped(tokens, routes)
      let scores = MLXArray([Float](repeating: 0.5, count: tokens * routes))
        .reshaped(tokens, routes)
      var line = "JANGH prefill \(rows)x\(hidden)x\(expertDim) bits2 (auto \(NativeJANGHPrefillKernels.automaticVariant)):"
      for variant in NativeJANGHPrefillKernels.Variant.allCases where variant.isAvailable {
        let block = try makeBlock(
          bits: 2, experts: 2, hidden: hidden, expertDim: expertDim, limit: nil, variant: variant)
        let ms = try time {
          try block.prefill(x, indices: indices, scores: scores, outputDType: .float32)
        }
        line += String(format: " %@ %.2f ms;", variant.rawValue, ms)
      }
      print(line)
    }
  }

  /// TEMPORARY decode cost table (ORVLET_N05_DECODE_BENCH=1): real decode shapes,
  /// 24 chained calls per evaluation, effective weight bandwidth per operation.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_N05_DECODE_BENCH"] == "1"))
  func decodeCostTable() throws {
    let hidden = 4096, expertDim = 2048, experts = 64, chain = 24
    func time(_ body: () throws -> [MLXArray]) rethrows -> Double {
      eval(try body())
      var best = Double.infinity
      for _ in 0..<8 {
        let start = DispatchTime.now().uptimeNanoseconds
        eval(try body())
        best = min(best, Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
      }
      return best / Double(chain)
    }
    func report(_ name: String, _ ms: Double, _ bytes: Double) {
      print(String(format: "N05DECODEBENCH %-28@ %7.3f ms  %6.0f GB/s", name as NSString, ms, bytes / ms / 1e6))
    }
    let x = (MLXRandom.normal([1, hidden], key: MLXRandom.key(1)) * 0.5).asType(.bfloat16)
    eval(x)
    for bits in [2, 3, 4] {
      let block = try makeBlock(bits: bits, experts: experts, hidden: hidden, expertDim: expertDim, limit: nil)
      let scores = MLXArray([Float](repeating: 0.125, count: 8)).reshaped(1, 8)
      let ms = try time {
        try (0..<chain).map { c in
          let ids = MLXArray((0..<8).map { UInt32((c * 8 + $0 * 7) % experts) }).reshaped(1, 8)
          return try block.routed(x, indices: ids, scores: scores, outputDType: .bfloat16)
        }
      }
      // Gate, up and down codes plus scales for 8 experts.
      let bytes = 8.0 * 3 * Double(hidden * expertDim) * Double(bits) / 8 + 8.0 * 3 * Double(expertDim) * 2
      report("moe decode bits\(bits)", ms, bytes)
    }
    for (name, out, inp) in [("q_proj 4096->12288", 12288, 4096), ("o_proj 8192->4096", 4096, 8192),
      ("kv_proj 4096->2560", 2560, 4096), ("lm_head 4096->152576", 152_576, 4096)] {
      let w = MLXRandom.normal([out, inp], key: MLXRandom.key(UInt64(out))).asType(.bfloat16)
      let (wq, scales, biases) = MLX.quantized(w, groupSize: 64, bits: 8)
      eval(wq, scales, biases!)
      let input = (MLXRandom.normal([1, 1, inp], key: MLXRandom.key(3)) * 0.5).asType(.bfloat16)
      let ms = time {
        (0..<chain).map { _ in
          quantizedMatmul(input, wq, scales: scales, biases: biases, transpose: true, groupSize: 64, bits: 8)
        }
      }
      report(name, ms, Double(out * inp) + Double(out * inp / 64) * 4)
    }
  }

  static func contractData(bits: Int, downRotation: String = "hadamard32") throws -> Data {
    let alpha = 0.893, beta = 0.05065
    let levels = (0..<(1 << bits)).map { index -> Double in
      let u = Double(index) - Double((1 << bits) - 1) / 2
      return u * (alpha + beta * u * u)
    }
    let config: [String: Any] = [
      "model_type": "naive_n05_flash",
      "num_hidden_layers": 2, "hidden_size": 128, "intermediate_size": 64,
      "moe_intermediate_size": 64, "n_routed_experts": 4, "num_experts_per_tok": 2,
      "vocab_size": 256, "max_position_embeddings": 4096, "sliding_window": 16,
      "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 64, "v_head_dim": 32,
      "swa_num_attention_heads": 2, "swa_num_key_value_heads": 2, "swa_head_dim": 64,
      "swa_v_head_dim": 32, "swa_rope_theta": 10000,
      "partial_rotary_factor": 0.5,
      "hybrid_layer_pattern": [0, 1], "moe_layer_freq": [0, 1],
      "index_n_heads": 2, "index_head_dim": 32, "index_top_k": 8,
      "jangtq": [
        "version": 2, "packing": "lsb-bitstream", "scale_dtype": "float16",
        "codebook_family": "odd-cubic", "rotation": "hadamard32",
        "codebooks": [
          String(bits): ["alpha": alpha, "beta": beta, "levels": levels]
        ],
      ],
      "quantization": [
        "model.layers.1.mlp.switch_mlp.gate_proj": [
          "mode": "jangtq2", "bits": bits, "rotation": "hadamard32"
        ],
        "model.layers.1.mlp.switch_mlp.up_proj": [
          "mode": "jangtq2", "bits": bits, "rotation": "hadamard32"
        ],
        "model.layers.1.mlp.switch_mlp.down_proj": [
          "mode": "jangtq2", "bits": bits, "rotation": downRotation
        ],
      ],
    ]
    return try JSONSerialization.data(withJSONObject: config)
  }
}
