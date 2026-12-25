// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

@Suite(.serialized)
struct NativeCurveTQTrellisTests {
  private typealias Contract = NativeKernelContractRow1704
  private static let layouts = [(batch: 1, columns: 128), (batch: 4, columns: 256),
    (batch: 1, columns: 1024), (batch: 2, columns: 67)]

  @Test func fusedMetalMatchesDenseMLX() throws {
    for (batch, columns) in Self.layouts {
      // Cross the 256-block boundary at width 1024 to exercise stripe selection on the GPU.
      let matrix = try Self.fixture(rows: columns == 1024 ? 17 : 3, columns: columns)
      let data = Self.activations(batch * columns).map(Float.init)
      let x = MLXArray(data, [batch, columns])
      let expected = MLX.matmul(x, matrix.dequantized().transposed())
      Self.expectClose(try matrix.matmul(x), expected)
    }
  }

  @Test func decodesPythonGoldenExactly() throws {
    let packed = try #require(Data(base64Encoded: Self.pythonPack))
    let dense = try #require(Data(base64Encoded: Self.pythonDecoded))
    let matrix = try NativeCurveTQTrellis(packed)
    #expect(matrix.rows == 2)
    #expect(matrix.columns == 67)
    let expected = dense.withUnsafeBytes { raw in
      (0..<(raw.count / 4)).map { i in
        Float(bitPattern: UInt32(littleEndian: raw.loadUnaligned(fromByteOffset: i * 4, as: UInt32.self)))
      }
    }
    #expect(matrix.dequantized().asArray(Float.self).map(\.bitPattern) == expected.map(\.bitPattern))
    let diagonal = (0..<(67 * 67)).map { i -> Float in i / 67 == i % 67 ? 1 : 0 }
    let x = MLXArray(diagonal, [67, 67])
    Self.expectClose(try matrix.matmul(x), MLXArray(expected, [2, 67]).transposed())
  }

  @Test func refusesMalformedContainersAndActivations() throws {
    typealias Invalid = NativeCurveTQTrellis.InvalidInput
    let raw = try #require(Data(base64Encoded: Self.pythonPack))
    var corrupt = raw
    corrupt[0] = 0
    #expect(throws: Invalid.header) { try NativeCurveTQTrellis(corrupt) }
    #expect(throws: Invalid.length) { try NativeCurveTQTrellis(raw.dropLast()) }
    #expect(throws: Invalid.length) { try NativeCurveTQTrellis(raw + Data([0])) }
    corrupt = raw
    corrupt[16] = 0x80
    #expect(throws: Invalid.codebook) { try NativeCurveTQTrellis(corrupt) }
    corrupt = raw
    corrupt[144] = 0
    corrupt[145] = 0x7C
    #expect(throws: Invalid.scale) { try NativeCurveTQTrellis(corrupt) }
    corrupt = raw
    corrupt[raw.count - 4 * 18 + 1] |= 0x80
    #expect(throws: Invalid.startState) { try NativeCurveTQTrellis(corrupt) }
    let matrix = try NativeCurveTQTrellis(raw)
    #expect(throws: Invalid.activations) {
      try matrix.matmul(MLXArray.zeros([1, 68], dtype: .float32))
    }
    #expect(throws: Invalid.activations) {
      try matrix.matmul(MLXArray.zeros([1, 67], dtype: .float16))
    }
  }

  @Test func row1704QualifiesTheExactMetalSource() throws {
    let shapes = try Self.layouts.map { batch, columns in
      let matrix = try Self.fixture(rows: 3, columns: columns)
      return Self.testCase("batch=\(batch) columns=\(columns)", matrix: matrix,
        x: Self.activations(batch * columns))
    }

    let ones = try Self.fixture(rows: 1, columns: 1024, uniform: true)
    let special = [Double.nan, .infinity, -.infinity, .infinity].enumerated().flatMap { index, value in
      [value, index == 3 ? -.infinity : 1] + [Double](repeating: 1, count: 1022)
    }
    let accumulation = Self.testCase("4096 with 1023 unit terms", matrix: ones,
      x: [4096] + [Double](repeating: 1, count: 1023))
    // Model half accumulation in each SIMD lane before its reduction.
    let halfLanes = (0..<32).map { lane in
      (0..<16).reduce(Float16.zero) { partial, block in
        let index = block * 64 + lane * 2
        let x = accumulation.launch.inputs[0].values
        return (partial + Float16(x[index])) + Float16(x[index + 1])
      }
    }
    let half = Double(halfLanes.reduce(Float16.zero, +))
    let registration = NativeCurveTQTrellis.registration
    let spec = Contract.KernelSpec(
      name: registration.name,
      registration: registration,
      plantedFor: nil,
      nonFinite: [Self.testCase("NaN +/-Inf and opposing infinities", matrix: ones, x: special)],
      repeatLaunch: shapes[1].launch,
      shapes: shapes,
      accumulation: .init(label: accumulation.label, launch: accumulation.launch,
        expectation: accumulation.expectation, simulations: [(name: "float16 lane sum", outputs: [[half]])]),
      production: { launch in
        let inputs = launch.inputs.map { tensor -> MLXArray in
          if tensor.type == .uint32 {
            // A float intermediary would round the packed bit patterns.
            return MLXArray(tensor.values.map(UInt32.init), tensor.shape)
          }
          return Contract.mlxArray(tensor)
        }
        let outputShape = launch.outputs[0].shape
        let result = NativeCurveTQTrellis.dispatch(inputs, batch: outputShape[0], rows: outputShape[1],
          columns: launch.inputs[0].shape[1])
        return [Contract.doubles(result, .float32)]
      })
    let report = Contract.run([spec], runner: try Contract.MetalRunner())
    let result = try #require(report.results.first)
    for gate in result.gates {
      #expect(gate.applicable && gate.passed, "\(gate.gate.rawValue) \(gate.detail)")
    }
    #expect(report.passed)
  }

  private static func testCase(_ label: String, matrix: NativeCurveTQTrellis, x: [Double]) -> Contract.Case {
    let batch = x.count / matrix.columns
    let launch = Contract.Launch(
      inputs: [.init(type: .float32, shape: [batch, matrix.columns], values: x),
        .init(type: .uint32, shape: matrix.packed.shape, values: matrix.packed.asArray(UInt32.self).map(Double.init)),
        .init(type: .float32, shape: matrix.factors.shape, values: Contract.doubles(matrix.factors, .float32)),
        .init(type: .float32, shape: matrix.table.shape, values: Contract.doubles(matrix.table, .float32))],
      outputs: [.init(type: .float32, shape: [batch, matrix.rows])],
      template: [("ROWS", .int(matrix.rows)), ("COLS", .int(matrix.columns)), ("GROUPS", .int(matrix.groups))],
      grid: (NativeCurveTQTrellis.simdWidth, matrix.rows, batch), threadgroup: (NativeCurveTQTrellis.simdWidth, 1, 1))
    let weights = Contract.doubles(matrix.dequantized(), .float32)
    let gamma = Contract.gamma(matrix.groups * 2 + 6, .float32)
    var values: [Double] = []
    var bounds: [Double] = []
    for b in 0..<batch {
      for row in 0..<matrix.rows {
        var sum = 0.0
        var sumAbs = 0.0
        for col in 0..<matrix.columns {
          let term = Double(Float(x[b * matrix.columns + col])) * weights[row * matrix.columns + col]
          sum += term
          sumAbs += abs(term)
        }
        values.append(sum)
        bounds.append(gamma * sumAbs)
      }
    }
    return .init(label: label, launch: launch, expectation: .init(want: [values], bound: [bounds]))
  }

  private static func fixture(rows: Int, columns: Int, uniform: Bool = false) throws -> NativeCurveTQTrellis {
    let groups = (columns + 63) / 64
    let blocks = rows * groups
    var bytes = Data("ORVCTQ01".utf8)
    func append<T: FixedWidthInteger>(_ value: T) {
      withUnsafeBytes(of: value.littleEndian) { bytes.append(contentsOf: $0) }
    }
    append(UInt32(rows))
    append(UInt32(columns))
    for i in 0..<128 {
      append(UInt8(bitPattern: uniform ? 127 : Int8(i * 2 - 127)))
    }
    for row in 0..<rows {
      append(Float16(uniform ? 1 : 0.5 + Double(row % 3) / 4).bitPattern)
    }
    for group in 0..<groups {
      append(Float16(uniform ? 1 : 0.5 + Double(group % 7) / 8).bitPattern)
    }
    for stripe in 0..<((blocks + 255) / 256) {
      append(Float16(uniform ? 1 : 0.125 + Double(stripe) / 8).bitPattern)
    }
    for pair in 0..<((blocks + 1) / 2) {
      let low = uniform ? 1 : pair % 16
      let high = uniform ? 1 : 15 - pair % 16
      append(UInt8(low | (high << 4)))
    }
    var random = Contract.SeededValues(seed: 1704)
    for _ in 0..<blocks {
      append(UInt16(truncatingIfNeeded: random.next()) & 0x3FFF)
      for _ in 0..<4 {
        append(UInt32(truncatingIfNeeded: random.next()))
      }
    }
    return try NativeCurveTQTrellis(bytes)
  }

  private static func activations(_ count: Int) -> [Double] {
    var random = Contract.SeededValues(seed: 11)
    return (0..<count).map { _ in random.uniform(-0.5, 0.5) }
  }

  private static func expectClose(_ result: MLXArray, _ expected: MLXArray,
    sourceLocation: SourceLocation = #_sourceLocation)
  {
    #expect(result.shape == expected.shape, sourceLocation: sourceLocation)
    let got = result.asArray(Float.self)
    let allFinite = got.allSatisfy(\.isFinite)
    #expect(allFinite, sourceLocation: sourceLocation)
    let error = zip(got, expected.asArray(Float.self)).map { abs($0 - $1) }.max() ?? .infinity
    #expect(error < 1e-4, sourceLocation: sourceLocation)
  }

  // ORVCTQ01 and little-endian float32 outputs emitted by the Python test's golden expert.
  private static let pythonPack =
    "T1JWQ1RRMDECAAAAQwAAAIGUnaSqrrK1uLu+wMLExsjKzM3P0dLU1dbY2drc3d7f4OLj5OXm5+jp6uvs7e7v8PHy8/T19vf4+fr7/P3+/wAAAQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eICEiIyQmJygqKywuLzEzNDY4Ojw+QEJFSEtOUlZcY2x/rzeePGM8TDtvLO/+xiHEkCbYQhCrAo5Le8+JaPqGQB4AAADgAAAAAAAAAAAAAAAAcDDZMg8l2Nb04q6Fu2a9TbqDuj0AAABsAAAAAAAAAAAAAAAA"
  private static let pythonDecoded =
    "kmvavinNUz2Sa9q+TYCwPQoZDL9xM409dTuYvjzt/z3o6bS+DJ0RPrIWrL4fvT0+mHNlvujptD5xM408shasPuDZHr7PRu4+H709vpJr2j7g2R694NmePvL5yj3y+co+AAAAAM9G7r6EU7k91cmIvkl4pT68JkK+cTONPR+9vb4MnRE+PO1/vmCg3D0fvb2+6Om0PnU7mL5xM40+8vlKvnU7mD4pzdM8dTuYPnEzjbxJeKU+mHNlvc9G7j6Yc+U9ChkMvxatpz3PRu6+Fq0nPvL5Sr5xM408H729vnEzjT6yFqy+8vlKPsU2WL6EUzk+PO1/vkl4pT4fvT2+dTuYPq2PHb7FgNk+MzfbvW+jhb8/LzI/bBU8vvUAdb+a+8U+bBU8vm+jhb+a+0U+bBU8Pm+jhb9vowU/hpaKvW+jhb/Lbxk/U5TtvCWuY7+Gloo+AAAAAPUAdb9vowU/bBU8vpr7xb4lrmM/U5TtvLHuSr+bwio/4mKePSWuY79vowU/mvtFvpvCKr/Lbxk/U5TtPctvGb/f1FQ/b6OFviWuY7/iYh4/U5Rtvd/UVL/hmzk/bBW8PpyJD79vowU/EEkoPoMIQb9vo4U/mvvFPeJiHr/1AHU/nImPPm+jBb+bwio/nImPPrHuSr/1AHU/Ja7jPsjhz74cJp0/+VWjPt/U1L5vo4U/+VWjPiWu475fCYw/piONPom6CL8="
}
