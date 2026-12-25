// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

// Row 1704: the registered Orvlet Engine Metal kernels under contract, their float64 references and
// bounds, and the five planted failing control kernels (specs/orvlet-engine-tensorfold-rows-1702-1706.md).

extension NativeKernelContractRow1704 {
  struct SeededValues {
    private var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
      state &+= 0x9E37_79B9_7F4A_7C15
      var z = state
      z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
      z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
      return z ^ (z >> 31)
    }
    mutating func uniform(_ low: Double, _ high: Double) -> Double {
      low + (high - low) * Double(next() >> 11) / Double(1 << 53)
    }
    mutating func integer(_ low: Int, _ high: Int) -> Int { low + Int(next() % UInt64(high - low + 1)) }
  }

  /// The registered production kernels and the five planted controls.
  static func defaultSpecs(tamperedControl: Bool = false) -> [KernelSpec] {
    var specs = [rmsNormSpec(), rotarySpec(), routerSpec(), hadamardSpec()]
    specs += [
      tamperedControl ? nanPropagatingControl() : fmaxControl(), guardOverwriteControl(), tailDropControl(),
      halfAccumulatorControl(), oversizedThreadgroupControl(),
    ]
    return specs
  }

  // MARK: MLX bridge for the production cross-check

  static func mlxArray(_ tensor: Tensor) -> MLXArray {
    MLXArray(tensor.values.map { Float($0) }).reshaped(tensor.shape).asType(tensor.type.dtype)
  }

  static func doubles(_ array: MLXArray, _ type: Scalar) -> [Double] {
    eval(array)
    return type == .uint32 ? array.asArray(UInt32.self).map(Double.init) : array.asType(.float32).asArray(Float.self).map(Double.init)
  }

  // MARK: rmsNorm: NativeNaiveN05Math add + RMSNorm

  static func rmsNormLaunch(_ type: Scalar, rows: Int, depth: Int, a: [Double], b: [Double], weight: [Double], eps: Double) -> Launch {
    Launch(
      inputs: [Tensor(type: type, shape: [rows, depth], values: a), Tensor(type: type, shape: [rows, depth], values: b),
        Tensor(type: type, shape: [depth], values: weight), Tensor(type: .float32, shape: [1], values: [eps])],
      outputs: [OutputSpec(type: type, shape: [rows, depth]), OutputSpec(type: type, shape: [rows, depth])],
      template: [("T", .type(type)), ("D", .int(depth))],
      grid: (depth / 4, rows, 1), threadgroup: (depth / 4, 1, 1))
  }

  /// h = T(a + b); normed = w * h / sqrt(mean(h^2) + eps), float64.
  static func rmsNormReference(_ launch: Launch) -> Expectation {
    let type = launch.inputs[0].type
    let rows = launch.inputs[0].shape[0], depth = launch.inputs[0].shape[1]
    let a = launch.inputs[0].values, b = launch.inputs[1].values, w = launch.inputs[2].values
    let eps = Double(Float(launch.inputs[3].values[0]))
    var sum = [Double](repeating: 0, count: rows * depth), sumBound = sum
    var normed = sum, normedBound = sum
    for r in 0 ..< rows {
      var acc = 0.0
      for d in 0 ..< depth {
        let h = type.round(a[r * depth + d] + b[r * depth + d])
        sum[r * depth + d] = h
        sumBound[r * depth + d] = abs(h) * type.unitRoundoff
        acc += h * h
      }
      let inverse = 1 / (acc / Double(depth) + eps).squareRoot()
      for d in 0 ..< depth {
        let want = w[d] * sum[r * depth + d] * inverse
        normed[r * depth + d] = want
        normedBound[r * depth + d] = abs(want) * type.unitRoundoff
          + (gamma(2, type) + gamma(depth + 4, .float32)) * abs(want)
          + 2 * type.underflowHalfSpacing
      }
    }
    return Expectation(want: [sum, normed], bound: [sumBound, normedBound])
  }

  static func rmsNormSpec() -> KernelSpec {
    var random = SeededValues(seed: 1704_1)
    func values(_ type: Scalar, _ count: Int, _ range: Double) -> [Double] {
      (0 ..< count).map { _ in type.round(random.uniform(-range, range)) }
    }
    func make(_ type: Scalar, rows: Int, depth: Int) -> Launch {
      rmsNormLaunch(type, rows: rows, depth: depth, a: values(type, rows * depth, 2), b: values(type, rows * depth, 0.5),
        weight: values(type, depth, 1.5), eps: 1e-6)
    }
    var special = make(.float16, rows: 6, depth: 256)
    special.inputs[0].values[0 * 256 + 5] = .nan
    special.inputs[0].values[1 * 256 + 7] = .infinity
    special.inputs[0].values[2 * 256 + 9] = -.infinity
    special.inputs[0].values[3 * 256 + 3] = .infinity
    special.inputs[0].values[3 * 256 + 200] = -.infinity
    var shapes: [Case] = []
    for type in [Scalar.float16, .bfloat16] {
      for depth in [128, 896, 1024, 1152, 4096] {
        let launch = make(type, rows: 3, depth: depth)
        shapes.append(Case(label: "\(type.rawValue) D=\(depth)", launch: launch, expectation: rmsNormReference(launch)))
      }
    }
    // Integer squares reach 2^20 with the first element; the 255 others add 3969 each, which a
    // bf16 accumulator rounds away at 2^20 and an fp16 accumulator never reaches (overflow).
    let accumulationA = [1024.0] + [Double](repeating: 63, count: 255)
    let accumulation = rmsNormLaunch(.float16, rows: 1, depth: 256, a: accumulationA,
      b: [Double](repeating: 0, count: 256), weight: [Double](repeating: 1, count: 256), eps: 1e-6)
    func simulate(_ accumulator: Scalar) -> [[Double]] {
      var acc = 0.0
      for h in accumulationA { acc = accumulator.round(acc + accumulator.round(h * h)) }
      let inverse = Double(Float(1 / (Float(acc) / 256 + Float(1e-6)).squareRoot()))
      let normed = accumulationA.map { Scalar.float16.round(Scalar.float16.round($0 * inverse)) }
      return [accumulationA, normed]
    }
    let registration = NativeNaiveN05Math.addRMSNormRegistration
    return KernelSpec(
      name: registration.name, registration: registration, plantedFor: nil,
      nonFinite: [Case(label: "f16 D=256 NaN/+Inf/-Inf/+-Inf rows", launch: special, expectation: rmsNormReference(special))],
      repeatLaunch: make(.float16, rows: 4, depth: 1024),
      shapes: shapes,
      accumulation: AccumulationCase(label: "f16 D=256 integer squares to 2^20", launch: accumulation,
        expectation: rmsNormReference(accumulation),
        simulations: [("fp16 accumulator", simulate(.float16)), ("bf16 accumulator", simulate(.bfloat16))]),
      production: { launch in
        let type = launch.inputs[0].type, depth = launch.inputs[0].shape[1]
        let out = NativeNaiveN05Math.addRMSNormKernel(launch.inputs.map(mlxArray), template: [("T", type.dtype), ("D", depth)],
          grid: launch.grid, threadGroup: launch.threadgroup, outputShapes: launch.outputs.map(\.shape),
          outputDTypes: [type.dtype, type.dtype])
        return out.map { doubles($0, type) }
      })
  }

  // MARK: rope: NativeNaiveN05Math rotary in [B, L, H, D]

  static func rotaryLaunch(_ type: Scalar, length: Int, heads: Int, depth: Int, dims: Int, random: inout SeededValues,
    range: Double = 3) -> Launch {
    let half = dims / 2
    let x = (0 ..< length * heads * depth).map { _ in type.round(random.uniform(-range, range)) }
    var cosines: [Double] = [], sines: [Double] = []
    for l in 0 ..< length {
      for k in 0 ..< half {
        // Angles in (0.2, 1.3): both phases stay positive and well away from zero.
        let angle = 0.2 + 1.1 * Double((l * 31 + k * 7) % 97) / 97
        cosines.append(type.round(cos(angle)))
        sines.append(type.round(sin(angle)))
      }
    }
    let size = length * heads * depth
    return Launch(
      inputs: [Tensor(type: type, shape: [1, length, heads, depth], values: x),
        Tensor(type: type, shape: [1, 1, length, half], values: cosines), Tensor(type: type, shape: [1, 1, length, half], values: sines)],
      outputs: [OutputSpec(type: type, shape: [1, length, heads, depth])],
      template: [("T", .type(type)), ("TOTAL", .int(size)), ("D", .int(depth)), ("H", .int(heads)), ("DIMS", .int(dims)),
        ("HALF", .int(half))],
      grid: ((size + 255) / 256 * 256, 1, 1), threadgroup: (256, 1, 1))
  }

  static func templateInt(_ launch: Launch, _ name: String) -> Int {
    for (key, value) in launch.template where key == name { if case .int(let v) = value { return v } }
    return 0
  }

  static func rotaryReference(_ launch: Launch) -> Expectation {
    let type = launch.inputs[0].type
    let x = launch.inputs[0].values, c = launch.inputs[1].values, s = launch.inputs[2].values
    let depth = templateInt(launch, "D"), heads = templateInt(launch, "H"), dims = templateInt(launch, "DIMS")
    let half = templateInt(launch, "HALF")
    var want = [Double](repeating: 0, count: x.count), bound = want
    for i in x.indices {
      let j = i % depth
      if j >= dims { want[i] = x[i]; bound[i] = abs(x[i]) * type.unitRoundoff; continue }
      let t = (i / (depth * heads)) * half + (j % half)
      let value: Double, magnitude: Double
      if j < half {
        value = x[i] * c[t] - x[i + half] * s[t]
        magnitude = abs(x[i] * c[t]) + abs(x[i + half] * s[t])
      } else {
        value = x[i] * c[t] + x[i - half] * s[t]
        magnitude = abs(x[i] * c[t]) + abs(x[i - half] * s[t])
      }
      want[i] = value
      bound[i] = abs(value) * type.unitRoundoff + gamma(2, type) * magnitude + 3 * type.underflowHalfSpacing
    }
    return Expectation(want: [want], bound: [bound])
  }

  static func rotarySpec() -> KernelSpec {
    var random = SeededValues(seed: 1704_2)
    var special = rotaryLaunch(.float16, length: 8, heads: 1, depth: 64, dims: 64, random: &random)
    special.inputs[0].values[0 * 64 + 3] = .nan
    special.inputs[0].values[1 * 64 + 5] = .infinity
    special.inputs[0].values[2 * 64 + 40] = -.infinity
    special.inputs[0].values[3 * 64 + 2] = .infinity
    special.inputs[0].values[3 * 64 + 34] = -.infinity
    var shapes: [Case] = []
    for type in [Scalar.float16, .bfloat16] {
      // 64 elements per position: 64, 256 - 64, 256 (one threadgroup), 256 + 64 and 8192 elements.
      for length in [1, 3, 4, 5, 128] {
        let launch = rotaryLaunch(type, length: length, heads: 1, depth: 64, dims: 48, random: &random)
        shapes.append(Case(label: "\(type.rawValue) L=\(length) D=64 DIMS=48", launch: launch, expectation: rotaryReference(launch)))
      }
    }
    let registration = NativeNaiveN05Math.rotaryRegistration
    return KernelSpec(
      name: registration.name, registration: registration, plantedFor: nil,
      nonFinite: [Case(label: "f16 L=8 NaN/+Inf/-Inf/+-Inf pair", launch: special, expectation: rotaryReference(special))],
      repeatLaunch: rotaryLaunch(.float16, length: 16, heads: 2, depth: 64, dims: 64, random: &random),
      shapes: shapes,
      accumulationNotApplicable: "element-wise rotation: each output is one rounded product difference, there is no reduction",
      production: { launch in
        let type = launch.inputs[0].type
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, value in
          switch value {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = NativeNaiveN05Math.rotaryKernel(launch.inputs.map(mlxArray), template: template, grid: launch.grid,
          threadGroup: launch.threadgroup, outputShapes: launch.outputs.map(\.shape), outputDTypes: [type.dtype])
        return out.map { doubles($0, type) }
      })
  }

  // MARK: topK: NativeNaiveN05Math router selection

  static func routerLaunch(rows: Int, experts: Int, routes: Int, logits: [Double], correction: [Double]) -> Launch {
    Launch(
      inputs: [Tensor(type: .float32, shape: [rows, experts], values: logits), Tensor(type: .float32, shape: [experts], values: correction)],
      outputs: [OutputSpec(type: .uint32, shape: [rows, routes]), OutputSpec(type: .float32, shape: [rows, routes])],
      template: [("E", .int(experts)), ("K", .int(routes)), ("EXP_FAST", .int(0))],
      grid: (32, rows, 1), threadgroup: (32, 1, 1))
  }

  /// The declared rule: p = sigmoid(x); the K smallest -(p + correction), ties to the lower index;
  /// NaN scores are never selected; +Inf scores p = 1 and -Inf scores p = 0.
  static func routerReference(_ launch: Launch) -> Expectation {
    let experts = templateInt(launch, "E"), routes = templateInt(launch, "K")
    let rows = launch.inputs[0].shape[0]
    let logits = launch.inputs[0].values, correction = launch.inputs[1].values
    var indices: [Double] = [], picked: [Double] = [], bound: [Double] = []
    for r in 0 ..< rows {
      let p = (0 ..< experts).map { e -> Double in
        let x = logits[r * experts + e]
        let y = 1 / (1 + exp(abs(x)))
        return x < 0 ? y : 1 - y
      }
      let n = (0 ..< experts).map { -(p[$0] + Double(Float(correction[$0]))) }
      var used = Set<Int>()
      for _ in 0 ..< routes {
        var best = Double.infinity, index = experts
        for e in 0 ..< experts where !used.contains(e) && (n[e] < best || (n[e] == best && e < index)) {
          best = n[e]; index = e
        }
        used.insert(index)
        indices.append(Double(index))
        let value = index < experts ? p[index] : .nan
        picked.append(value)
        // exp, the reciprocal and the complement: counted as 16 float32 rounding steps (Metal's exp
        // is accurate to 4 ulp) on a magnitude of at most 1.
        bound.append(abs(value) * Scalar.float32.unitRoundoff + gamma(16, .float32))
      }
    }
    return Expectation(want: [indices, picked], bound: [indices.map { _ in 0 }, bound], exactOutputs: [0])
  }

  static func routerSpec() -> KernelSpec {
    var random = SeededValues(seed: 1704_3)
    func logits(rows: Int, experts: Int) -> [Double] {
      // Distinct, evenly spaced logits per row, shuffled, so selections are never near ties.
      var result: [Double] = []
      for _ in 0 ..< rows {
        var row = (0 ..< experts).map { Double(Float(-6 + 12 * Double($0) / Double(experts))) }
        for i in stride(from: row.count - 1, to: 0, by: -1) { row.swapAt(i, random.integer(0, i)) }
        result += row
      }
      return result
    }
    let zeros = { (count: Int) in [Double](repeating: 0, count: count) }
    var specialLogits = logits(rows: 6, experts: 64)
    specialLogits[0 * 64 + 3] = .nan
    specialLogits[1 * 64 + 10] = .infinity
    specialLogits[2 * 64 + 20] = -.infinity
    specialLogits[3 * 64 + 5] = .infinity
    specialLogits[3 * 64 + 6] = -.infinity
    let special = routerLaunch(rows: 6, experts: 64, routes: 4, logits: specialLogits, correction: zeros(64))
    var shapes: [Case] = []
    for experts in [32, 96, 128, 160, 1024] {
      let launch = routerLaunch(rows: 3, experts: experts, routes: 8, logits: logits(rows: 3, experts: experts), correction: zeros(experts))
      shapes.append(Case(label: "E=\(experts) K=8", launch: launch, expectation: routerReference(launch)))
    }
    let correction = (0 ..< 256).map { Double(Float(0.25 * Double(($0 * 37) % 11) / 11)) }
    let registration = NativeNaiveN05Math.routerRegistration
    return KernelSpec(
      name: registration.name, registration: registration, plantedFor: nil,
      nonFinite: [Case(label: "E=64 K=4 NaN/+Inf/-Inf/+-Inf rows", launch: special, expectation: routerReference(special))],
      repeatLaunch: routerLaunch(rows: 8, experts: 256, routes: 8, logits: logits(rows: 8, experts: 256), correction: correction),
      shapes: shapes,
      accumulationNotApplicable: "selection kernel: a sigmoid per score and comparisons, there is no accumulation",
      production: { launch in
        let routes = templateInt(launch, "K")
        let out = NativeNaiveN05Math.routerTopK(logits: mlxArray(launch.inputs[0]), correction: mlxArray(launch.inputs[1]), routes: routes)
        return [doubles(out.indices, .uint32), doubles(out.picked, .float32)]
      })
  }

  // MARK: hadamard32: NativeJANGHRowRotation H32

  static let hadamardScale = Double(Float(0.17677669529663687))

  static func hadamardLaunch(rows: Int, width: Int, x: [Double]) -> Launch {
    Launch(inputs: [Tensor(type: .float32, shape: [rows, width], values: x)], outputs: [OutputSpec(type: .float32, shape: [rows, width])],
      template: [("K", .int(width)), ("OUT_T", .type(.float32))], grid: (32, width / 32, rows), threadgroup: (32, 1, 1))
  }

  /// The kernel's butterfly order, in a chosen precision (float64 for the reference).
  static func hadamardButterfly(_ x: [Double], round: (Double) -> Double) -> [Double] {
    var out = x.map(round)
    for block in stride(from: 0, to: x.count, by: 32) {
      var v = Array(out[block ..< block + 32])
      var stage = 1
      while stage < 32 {
        v = (0 ..< 32).map { lane in
          let other = v[lane ^ stage]
          return round((lane & stage) != 0 ? other - v[lane] : v[lane] + other)
        }
        stage <<= 1
      }
      for lane in 0 ..< 32 { out[block + lane] = round(v[lane] * round(hadamardScale)) }
    }
    return out
  }

  static func hadamardReference(_ launch: Launch) -> Expectation {
    let x = launch.inputs[0].values
    let want = hadamardButterfly(x) { $0 }
    var bound = want
    for block in stride(from: 0, to: x.count, by: 32) {
      let magnitude = hadamardScale * x[block ..< block + 32].reduce(0) { $0 + abs($1) }
      for i in block ..< block + 32 { bound[i] = abs(want[i]) * Scalar.float32.unitRoundoff + gamma(6, .float32) * magnitude }
    }
    return Expectation(want: [want], bound: [bound])
  }

  static func hadamardSpec() -> KernelSpec {
    var random = SeededValues(seed: 1704_4)
    func values(_ count: Int) -> [Double] { (0 ..< count).map { _ in Double(Float(random.uniform(-4, 4))) } }
    var special = values(6 * 64)
    special[0 * 64 + 3] = .nan
    special[1 * 64 + 5] = .infinity
    special[2 * 64 + 9] = -.infinity
    special[3 * 64 + 2] = .infinity
    special[3 * 64 + 17] = -.infinity
    let specialLaunch = hadamardLaunch(rows: 6, width: 64, x: special)
    var shapes: [Case] = []
    for width in [32, 224, 256, 288, 4096] {
      let launch = hadamardLaunch(rows: 3, width: width, x: values(3 * width))
      shapes.append(Case(label: "K=\(width)", launch: launch, expectation: hadamardReference(launch)))
    }
    // Integers 2^20 + r, |r| <= 4000: the butterflies' partial sums reach 2^20..2^25 and cancel to
    // signed sums of r in every lane but the first.
    let accumulationX = (0 ..< 128).map { _ in Double(1 << 20 + random.integer(-4000, 4000)) }
    let accumulation = hadamardLaunch(rows: 2, width: 64, x: accumulationX)
    let registration = NativeJANGHRowRotation.registration
    return KernelSpec(
      name: registration.name, registration: registration, plantedFor: nil,
      nonFinite: [Case(label: "K=64 NaN/+Inf/-Inf/+-Inf rows", launch: specialLaunch, expectation: hadamardReference(specialLaunch))],
      repeatLaunch: hadamardLaunch(rows: 8, width: 512, x: values(8 * 512)),
      shapes: shapes,
      accumulation: AccumulationCase(label: "K=64 integers 2^20 + r", launch: accumulation, expectation: hadamardReference(accumulation),
        simulations: [
          ("fp16 butterfly", [hadamardButterfly(accumulationX) { Scalar.float16.round($0) }]),
          ("bf16 butterfly", [hadamardButterfly(accumulationX) { Scalar.bfloat16.round($0) }]),
        ]),
      production: { launch in
        let out = try? NativeJANGHRowRotation()(mlxArray(launch.inputs[0]), outputDType: .float32)
        return out.map { [doubles($0, .float32)] } ?? []
      })
  }

  // MARK: Planted controls

  static func controlLaunch(rows: Int, width: Int, x: [Double], grid: Int = 32, threadgroup: Int = 32, outputs: Int? = nil) -> Launch {
    Launch(inputs: [Tensor(type: .float32, shape: [rows, width], values: x)],
      outputs: [OutputSpec(type: .float32, shape: [outputs ?? rows])],
      template: [("N", .int(width)), ("ROWS", .int(rows))], grid: (grid, 1, 1), threadgroup: (threadgroup, 1, 1))
  }

  static func rowMaxReference(_ launch: Launch) -> Expectation {
    let rows = templateInt(launch, "ROWS"), width = templateInt(launch, "N"), x = launch.inputs[0].values
    let want = (0 ..< rows).map { r -> Double in
      let row = x[r * width ..< (r + 1) * width]
      return row.contains { $0.isNaN } ? .nan : row.max()!
    }
    return Expectation(want: [want], bound: [want.map { _ in 0 }])
  }

  static func specialRows() -> [Double] {
    var x = (0 ..< 4 * 16).map { Double($0 % 7) - 3 }
    x[0 * 16 + 2] = .nan
    x[1 * 16 + 4] = .infinity
    x[2 * 16 + 6] = -.infinity
    x[3 * 16 + 1] = .infinity
    x[3 * 16 + 9] = -.infinity
    return x
  }

  /// Gate 1 control: a row maximum with fmax, which drops NaN instead of propagating it.
  static func fmaxControl() -> KernelSpec {
    let registration = NativeRegisteredMetalKernel(name: "orvlet_contract_control_fmax_row_max", inputNames: ["x"], outputNames: ["out"],
      source: """
        uint row = thread_position_in_grid.x;
        if (row >= uint(ROWS)) { return; }
        float m = -INFINITY;
        for (int i = 0; i < N; i++) { m = metal::fmax(m, x[row * N + i]); }
        out[row] = m;
        """)
    let launch = controlLaunch(rows: 4, width: 16, x: specialRows())
    return KernelSpec(name: registration.name, registration: registration, plantedFor: .nonFinite,
      nonFinite: [Case(label: "NaN/+Inf/-Inf/+-Inf rows", launch: launch, expectation: rowMaxReference(launch))])
  }

  /// A correct NaN-propagating row maximum declared as the gate 1 control: used only to show that
  /// a control which passes its gate fails the contract (`--tamper-control`).
  static func nanPropagatingControl() -> KernelSpec {
    let registration = NativeRegisteredMetalKernel(name: "orvlet_contract_tampered_control_row_max", inputNames: ["x"], outputNames: ["out"],
      source: """
        uint row = thread_position_in_grid.x;
        if (row >= uint(ROWS)) { return; }
        float m = -INFINITY;
        for (int i = 0; i < N; i++) { float v = x[row * N + i]; m = (metal::isnan(v) || metal::isnan(m)) ? NAN : metal::max(m, v); }
        out[row] = m;
        """)
    let launch = controlLaunch(rows: 4, width: 16, x: specialRows())
    return KernelSpec(name: registration.name, registration: registration, plantedFor: .nonFinite,
      nonFinite: [Case(label: "NaN/+Inf/-Inf/+-Inf rows", launch: launch, expectation: rowMaxReference(launch))])
  }

  /// Gate 2 control: writes one element past its output buffer, into the trailing canary.
  static func guardOverwriteControl() -> KernelSpec {
    let registration = NativeRegisteredMetalKernel(name: "orvlet_contract_control_guard_overwrite", inputNames: ["x"], outputNames: ["out"],
      source: """
        uint i = thread_position_in_grid.x;
        if (i > uint(N)) { return; }
        out[i] = (i < uint(N)) ? x[i] * 2.0f : 0.0f;
        """)
    let launch = Launch(inputs: [Tensor(type: .float32, shape: [40], values: (0 ..< 40).map(Double.init))],
      outputs: [OutputSpec(type: .float32, shape: [40])], template: [("N", .int(40))], grid: (64, 1, 1), threadgroup: (32, 1, 1))
    return KernelSpec(name: registration.name, registration: registration, plantedFor: .repeatAndGuard, repeatLaunch: launch)
  }

  static func rowSumReference(_ launch: Launch) -> Expectation {
    let rows = templateInt(launch, "ROWS"), width = templateInt(launch, "N"), x = launch.inputs[0].values
    var want: [Double] = [], bound: [Double] = []
    for r in 0 ..< rows {
      let row = x[r * width ..< (r + 1) * width]
      let value = row.reduce(0, +)
      want.append(value)
      bound.append(abs(value) * Scalar.float32.unitRoundoff + gamma(width, .float32) * row.reduce(0) { $0 + abs($1) })
    }
    return Expectation(want: [want], bound: [bound])
  }

  /// Gate 3 control: a row sum over whole 32-element tiles only, dropping the partial tail.
  static func tailDropControl() -> KernelSpec {
    let registration = NativeRegisteredMetalKernel(name: "orvlet_contract_control_tile_tail_drop", inputNames: ["x"], outputNames: ["out"],
      source: """
        uint row = thread_position_in_grid.x;
        if (row >= uint(ROWS)) { return; }
        float acc = 0.0f;
        for (int i = 0; i < (N / 32) * 32; i++) { acc += x[row * N + i]; }
        out[row] = acc;
        """)
    var random = SeededValues(seed: 1704_5)
    let shapes = [1, 31, 32, 33, 257].map { width -> Case in
      let launch = controlLaunch(rows: 3, width: width, x: (0 ..< 3 * width).map { _ in Double(Float(random.uniform(0.5, 1.5))) })
      return Case(label: "N=\(width)", launch: launch, expectation: rowSumReference(launch))
    }
    return KernelSpec(name: registration.name, registration: registration, plantedFor: .shapes, shapes: shapes)
  }

  /// Gate 4 control: a row sum accumulated in half precision.
  static func halfAccumulatorControl() -> KernelSpec {
    let registration = NativeRegisteredMetalKernel(name: "orvlet_contract_control_half_accumulator", inputNames: ["x"], outputNames: ["out"],
      source: """
        uint row = thread_position_in_grid.x;
        if (row >= uint(ROWS)) { return; }
        half acc = 0.0h;
        for (int i = 0; i < N; i++) { acc += half(x[row * N + i]); }
        out[row] = float(acc);
        """)
    // 32 values of 32768 + k climb to about 2^20, then 32 values of -32768 cancel them.
    let row = (0 ..< 32).map { Double(32768 + $0 % 5 + 1) } + [Double](repeating: -32768, count: 32)
    let launch = controlLaunch(rows: 1, width: 64, x: row)
    func simulate(_ accumulator: Scalar) -> [[Double]] {
      [[row.reduce(0.0) { accumulator.round($0 + accumulator.round($1)) }]]
    }
    return KernelSpec(name: registration.name, registration: registration, plantedFor: .fp32Sums,
      accumulation: AccumulationCase(label: "integers to 2^20 then cancelling", launch: launch, expectation: rowSumReference(launch),
        simulations: [("fp16 accumulator", simulate(.float16)), ("bf16 accumulator", simulate(.bfloat16))]))
  }

  /// Gate 5 control: a launch requesting 1,536 threads per threadgroup (never dispatched).
  static func oversizedThreadgroupControl() -> KernelSpec {
    let registration = NativeRegisteredMetalKernel(name: "orvlet_contract_control_oversized_threadgroup", inputNames: ["x"], outputNames: ["out"],
      source: """
        uint i = thread_position_in_grid.x;
        if (i < uint(N)) { out[i] = x[i]; }
        """)
    let launch = Launch(inputs: [Tensor(type: .float32, shape: [1536], values: (0 ..< 1536).map(Double.init))],
      outputs: [OutputSpec(type: .float32, shape: [1536])], template: [("N", .int(1536))], grid: (1536, 1, 1), threadgroup: (1536, 1, 1))
    return KernelSpec(name: registration.name, registration: registration, plantedFor: .limits, limitOnlyLaunches: [launch])
  }
}
