// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Metal

// Row 1704 (specs/orvlet-engine-tensorfold-rows-1702-1706.md): a five-gate contract harness for the
// Orvlet Engine's registered custom Metal kernels. Each registered kernel's exact MLX source is
// compiled with the signature MLX's `metal_kernel` generates and launched on raw Metal buffers that
// carry 64-byte canary guards, so the harness can see every byte the GPU writes. Results are checked
// against float64 references, and the same launches are cross-checked bit for bit against the
// production MLX registration. Every gate also runs a planted failing control kernel through the
// same path; a control that passes its gate fails the contract.

/// A custom Metal kernel the engine registers with MLX. The engine builds its MLX kernel from this
/// value, and the kernel-contract harness compiles the same source.
struct NativeRegisteredMetalKernel: Sendable {
  let name: String
  let inputNames: [String]
  let outputNames: [String]
  let source: String
  var ensureRowContiguous = true

  init(name: String, inputNames: [String], outputNames: [String], source: String, ensureRowContiguous: Bool = true) {
    self.name = name
    self.inputNames = inputNames
    self.outputNames = outputNames
    self.source = source
    self.ensureRowContiguous = ensureRowContiguous
  }

  func make() -> MLXFast.MLXFastKernel {
    MLXFast.metalKernel(name: name, inputNames: inputNames, outputNames: outputNames, source: source,
      ensureRowContiguous: ensureRowContiguous)
  }
}

enum NativeKernelContractRow1704 {
  enum Gate: String, CaseIterable, Sendable {
    case nonFinite, repeatAndGuard, shapes, fp32Sums, limits
  }

  // MARK: Scalars

  enum Scalar: String, Sendable {
    case float16, bfloat16, float32, uint32

    var bytes: Int { self == .float16 || self == .bfloat16 ? 2 : 4 }
    /// MLX's `get_type_string`.
    var metalName: String {
      switch self {
      case .float16: "float16_t"
      case .bfloat16: "bfloat16_t"
      case .float32: "float"
      case .uint32: "uint32_t"
      }
    }
    /// Unit roundoff u (half the machine epsilon).
    var unitRoundoff: Double {
      switch self {
      case .float16: 0x1p-11
      case .bfloat16: 0x1p-8
      case .float32: 0x1p-24
      case .uint32: 0
      }
    }
    /// Half the smallest subnormal spacing: the absolute error of one rounding in gradual underflow.
    var underflowHalfSpacing: Double {
      switch self {
      case .float16: 0x1p-25
      case .bfloat16: 0x1p-134
      case .float32: 0x1p-150
      case .uint32: 0
      }
    }
    var dtype: DType {
      switch self {
      case .float16: .float16
      case .bfloat16: .bfloat16
      case .float32: .float32
      case .uint32: .uint32
      }
    }

    func round(_ value: Double) -> Double {
      switch self {
      case .float16: Double(Float16(value))
      case .bfloat16: Self.bf16Value(Self.bf16Bits(Float(value)))
      case .float32: Double(Float(value))
      case .uint32: value
      }
    }

    static func bf16Bits(_ value: Float) -> UInt16 {
      if value.isNaN { return 0x7FC0 }
      let bits = value.bitPattern
      return UInt16(truncatingIfNeeded: (bits &+ 0x7FFF &+ ((bits >> 16) & 1)) >> 16)
    }

    static func bf16Value(_ bits: UInt16) -> Double { Double(Float(bitPattern: UInt32(bits) << 16)) }

    func encode(_ values: [Double]) -> Data {
      var data = Data(capacity: values.count * bytes)
      for value in values {
        switch self {
        case .float16: withUnsafeBytes(of: Float16(value).bitPattern.littleEndian) { data.append(contentsOf: $0) }
        case .bfloat16: withUnsafeBytes(of: Self.bf16Bits(Float(value)).littleEndian) { data.append(contentsOf: $0) }
        case .float32: withUnsafeBytes(of: Float(value).bitPattern.littleEndian) { data.append(contentsOf: $0) }
        case .uint32: withUnsafeBytes(of: UInt32(value).littleEndian) { data.append(contentsOf: $0) }
        }
      }
      return data
    }

    func decode(_ raw: UnsafeRawBufferPointer, count: Int) -> [Double] {
      (0 ..< count).map { index in
        switch self {
        case .float16: Double(Float16(bitPattern: raw.loadUnaligned(fromByteOffset: index * 2, as: UInt16.self)))
        case .bfloat16: Self.bf16Value(raw.loadUnaligned(fromByteOffset: index * 2, as: UInt16.self))
        case .float32: Double(Float(bitPattern: raw.loadUnaligned(fromByteOffset: index * 4, as: UInt32.self)))
        case .uint32: Double(raw.loadUnaligned(fromByteOffset: index * 4, as: UInt32.self))
        }
      }
    }
  }

  /// gamma(n) = n u / (1 - n u).
  static func gamma(_ depth: Int, _ type: Scalar) -> Double {
    let nu = Double(depth) * type.unitRoundoff
    return nu / (1 - nu)
  }

  enum IEEEClass: String { case finite, nan, posInf, negInf }
  static func ieeeClass(_ value: Double) -> IEEEClass {
    value.isNaN ? .nan : value == .infinity ? .posInf : value == -.infinity ? .negInf : .finite
  }

  // MARK: Launch description

  enum TemplateValue: Sendable {
    case int(Int), type(Scalar)
    var literal: String {
      switch self {
      case .int(let value): String(value)
      case .type(let type): type.metalName
      }
    }
    var parameter: String {
      switch self {
      case .int: "int"
      case .type: "typename"
      }
    }
  }

  struct Tensor {
    var type: Scalar
    var shape: [Int]
    var values: [Double]
    var count: Int { shape.reduce(1, *) }
  }

  struct OutputSpec {
    var type: Scalar
    var shape: [Int]
    var count: Int { shape.reduce(1, *) }
  }

  struct Launch {
    var inputs: [Tensor]
    var outputs: [OutputSpec]
    var template: [(String, TemplateValue)]
    var grid: (Int, Int, Int)
    var threadgroup: (Int, Int, Int)
    var threadsPerThreadgroup: Int { threadgroup.0 * threadgroup.1 * threadgroup.2 }
  }

  /// The float64 reference for one launch: wanted values, per-element error bounds, and which
  /// outputs must match exactly (integer index outputs).
  struct Expectation {
    var want: [[Double]]
    var bound: [[Double]]
    var exactOutputs: Set<Int> = []
  }

  struct Case {
    var label: String
    var launch: Launch
    var expectation: Expectation
  }

  struct AccumulationCase {
    var label: String
    var launch: Launch
    var expectation: Expectation
    /// CPU simulations of the same computation with a reduced-precision accumulator.
    var simulations: [(name: String, outputs: [[Double]])]
  }

  struct KernelSpec {
    var name: String
    var registration: NativeRegisteredMetalKernel
    /// The gate a planted control must fail; nil for a registered production kernel.
    var plantedFor: Gate?
    var nonFinite: [Case] = []
    var repeatLaunch: Launch?
    var shapes: [Case] = []
    var accumulation: AccumulationCase?
    var accumulationNotApplicable: String?
    /// Extra launches whose limits gate 5 checks (controls that must never be dispatched).
    var limitOnlyLaunches: [Launch] = []
    /// Runs the production MLX registration on a launch's inputs.
    var production: ((Launch) -> [[Double]])?
  }

  // MARK: Chip limits

  struct ChipLimits: Sendable {
    let chip: String
    let family: String
    let maxThreadsPerThreadgroup: Int
    let maxThreadgroupMemory: Int
    let simdWidth: Int
  }

  /// Apple Silicon Mac GPU families (Metal feature set tables): M1 Apple7, M2 Apple8, M3 and M4
  /// Apple9, M5 Apple10.
  static let familyLimits: [ChipLimits] = [
    ChipLimits(chip: "M1", family: "apple7", maxThreadsPerThreadgroup: 1024, maxThreadgroupMemory: 32768, simdWidth: 32),
    ChipLimits(chip: "M2", family: "apple8", maxThreadsPerThreadgroup: 1024, maxThreadgroupMemory: 32768, simdWidth: 32),
    ChipLimits(chip: "M3", family: "apple9", maxThreadsPerThreadgroup: 1024, maxThreadgroupMemory: 32768, simdWidth: 32),
    ChipLimits(chip: "M4", family: "apple9", maxThreadsPerThreadgroup: 1024, maxThreadgroupMemory: 32768, simdWidth: 32),
    ChipLimits(chip: "M5", family: "apple10", maxThreadsPerThreadgroup: 1024, maxThreadgroupMemory: 32768, simdWidth: 32),
  ]

  struct DeviceLimits: Sendable {
    let name: String
    let families: [String]
    let maxThreadsPerThreadgroup: (Int, Int, Int)
    let maxThreadgroupMemory: Int
  }

  // MARK: Metal runner

  struct Execution {
    var outputs: [[Double]]
    var outputBytes: [Data]
    var guardsIntact: Bool
    var inputsUnchanged: Bool
    var distinctBuffers: Bool
    var pipelineMaxThreads: Int
    var staticThreadgroupMemory: Int
    var simdWidth: Int
  }

  final class MetalRunner {
    static let leadBytes = 256
    static let guardBytes = 64
    static let canary: UInt8 = 0xA5
    let device: MTLDevice
    let queue: MTLCommandQueue
    private var pipelines: [String: MTLComputePipelineState] = [:]

    init() throws {
      guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue() else {
        throw CoreFailure(code: "unavailable_capability", message: "kernel-contract needs a Metal GPU.")
      }
      self.device = device
      self.queue = queue
    }

    var limits: DeviceLimits {
      let size = device.maxThreadsPerThreadgroup
      let families = [(1007, "apple7"), (1008, "apple8"), (1009, "apple9"), (1010, "apple10")]
        .compactMap { (raw: Int, name: String) -> String? in
          guard let family = MTLGPUFamily(rawValue: raw), device.supportsFamily(family) else { return nil }
          return name
        }
      return DeviceLimits(name: device.name, families: families,
        maxThreadsPerThreadgroup: (size.width, size.height, size.depth), maxThreadgroupMemory: device.maxThreadgroupMemoryLength)
    }

    /// The source MLX's `metal_kernel` would generate for this launch (signature, template and
    /// host-name instantiation), after a minimal preamble.
    static func source(_ kernel: NativeRegisteredMetalKernel, _ launch: Launch) -> (source: String, function: String) {
      var name = "contract_" + kernel.name
      if !launch.template.isEmpty {
        name += "_" + launch.template.map { $0.1.literal }.joined(separator: "_")
      }
      for input in launch.inputs { name += "_" + input.type.metalName + (input.count < 8 ? "c" : "") }
      for output in launch.outputs { name += "_" + output.type.metalName }
      var text = "#include <metal_stdlib>\nusing namespace metal;\ntypedef half float16_t;\ntypedef bfloat bfloat16_t;\n"
      if !launch.template.isEmpty {
        text += "template <" + launch.template.map { "\($0.1.parameter) \($0.0)" }.joined(separator: ", ") + ">\n"
      }
      var arguments: [String] = []
      var index = 0
      for (inputName, input) in zip(kernel.inputNames, launch.inputs) {
        let location = input.count < 8 ? "constant" : "device"
        arguments.append("  const \(location) \(input.type.metalName)* \(inputName) [[buffer(\(index))]]")
        index += 1
      }
      for (outputName, output) in zip(kernel.outputNames, launch.outputs) {
        arguments.append("  device \(output.type.metalName)* \(outputName) [[buffer(\(index))]]")
        index += 1
      }
      let attributes: [(String, String)] = [
        ("simdgroup_index_in_threadgroup", "uint"), ("simdgroups_per_threadgroup", "uint"),
        ("thread_execution_width", "uint"), ("thread_index_in_simdgroup", "uint"),
        ("thread_index_in_threadgroup", "uint"), ("thread_position_in_grid", "uint3"),
        ("thread_position_in_threadgroup", "uint3"), ("threadgroup_position_in_grid", "uint3"),
        ("threadgroups_per_grid", "uint3"), ("threads_per_grid", "uint3"),
        ("threads_per_simdgroup", "uint"), ("threads_per_threadgroup", "uint3"),
      ]
      for (attribute, type) in attributes where kernel.source.contains(attribute) {
        arguments.append("  \(type) \(attribute) [[\(attribute)]]")
      }
      text += "[[kernel]] void \(name)(\n" + arguments.joined(separator: ",\n") + ") {\n" + kernel.source + "\n}\n"
      if !launch.template.isEmpty {
        let definition = name + "<" + launch.template.map { $0.1.literal }.joined(separator: ", ") + ">"
        text += "\ntemplate [[host_name(\"\(name)\")]] [[kernel]] decltype(\(definition)) \(definition);\n"
      }
      return (text, name)
    }

    func pipeline(_ kernel: NativeRegisteredMetalKernel, _ launch: Launch) throws -> MTLComputePipelineState {
      let (text, function) = Self.source(kernel, launch)
      if let cached = pipelines[text] { return cached }
      let options = MTLCompileOptions()
      // MLX's default compile options: safe math and the newest language version.
      if #available(macOS 15.0, *) { options.mathMode = .safe } else { options.fastMathEnabled = false }
      if let version = MTLLanguageVersion(rawValue: (4 << 16) + 1) { options.languageVersion = version }
      let library: MTLLibrary
      do { library = try device.makeLibrary(source: text, options: options) } catch {
        throw CoreFailure(code: "kernel_failed", message: "Compiling \(kernel.name) failed: \(error.localizedDescription)")
      }
      guard let entry = library.makeFunction(name: function) else {
        throw CoreFailure(code: "kernel_failed", message: "The compiled \(kernel.name) has no \(function).")
      }
      let state = try device.makeComputePipelineState(function: entry)
      pipelines[text] = state
      return state
    }

    private func guarded(_ payload: Data, length: Int) -> (MTLBuffer, Data)? {
      let total = Self.leadBytes + length + Self.guardBytes
      var bytes = Data(repeating: Self.canary, count: total)
      bytes.replaceSubrange(Self.leadBytes ..< Self.leadBytes + payload.count, with: payload)
      guard let buffer = bytes.withUnsafeBytes({ device.makeBuffer(bytes: $0.baseAddress!, length: total, options: .storageModeShared) })
      else { return nil }
      return (buffer, bytes)
    }

    func execute(_ kernel: NativeRegisteredMetalKernel, _ launch: Launch) throws -> Execution {
      let state = try pipeline(kernel, launch)
      var inputBuffers: [(MTLBuffer, Data)] = []
      for input in launch.inputs {
        let payload = input.type.encode(input.values)
        guard let buffer = guarded(payload, length: payload.count) else {
          throw CoreFailure(code: "kernel_failed", message: "Allocating an input buffer failed.")
        }
        inputBuffers.append(buffer)
      }
      var outputBuffers: [(MTLBuffer, Int)] = []
      for output in launch.outputs {
        let length = output.count * output.type.bytes
        guard let buffer = guarded(Data(repeating: Self.canary, count: length), length: length) else {
          throw CoreFailure(code: "kernel_failed", message: "Allocating an output buffer failed.")
        }
        outputBuffers.append((buffer.0, length))
      }
      guard let command = queue.makeCommandBuffer(), let encoder = command.makeComputeCommandEncoder() else {
        throw CoreFailure(code: "kernel_failed", message: "Metal command encoding failed.")
      }
      encoder.setComputePipelineState(state)
      var index = 0
      for (buffer, _) in inputBuffers { encoder.setBuffer(buffer, offset: Self.leadBytes, index: index); index += 1 }
      for (buffer, _) in outputBuffers { encoder.setBuffer(buffer, offset: Self.leadBytes, index: index); index += 1 }
      let (gx, gy, gz) = launch.grid, (tx, ty, tz) = launch.threadgroup
      encoder.dispatchThreads(MTLSize(width: gx, height: gy, depth: gz),
        threadsPerThreadgroup: MTLSize(width: min(tx, gx), height: min(ty, gy), depth: min(tz, gz)))
      encoder.endEncoding()
      command.commit()
      command.waitUntilCompleted()
      if let error = command.error {
        throw CoreFailure(code: "kernel_failed", message: "The \(kernel.name) launch failed: \(error.localizedDescription)")
      }
      var inputsUnchanged = true
      for (buffer, original) in inputBuffers {
        let now = Data(bytes: buffer.contents(), count: original.count)
        if now != original { inputsUnchanged = false }
      }
      var guardsIntact = true
      var outputs: [[Double]] = []
      var outputBytes: [Data] = []
      for ((buffer, length), spec) in zip(outputBuffers, launch.outputs) {
        let raw = UnsafeRawBufferPointer(start: buffer.contents(), count: Self.leadBytes + length + Self.guardBytes)
        let before = raw[(Self.leadBytes - Self.guardBytes) ..< Self.leadBytes]
        let after = raw[(Self.leadBytes + length) ..< (Self.leadBytes + length + Self.guardBytes)]
        if before.contains(where: { $0 != Self.canary }) || after.contains(where: { $0 != Self.canary }) { guardsIntact = false }
        let body = UnsafeRawBufferPointer(rebasing: raw[Self.leadBytes ..< Self.leadBytes + length])
        outputs.append(spec.type.decode(body, count: spec.count))
        outputBytes.append(Data(body))
      }
      let all = inputBuffers.map { ObjectIdentifier($0.0) } + outputBuffers.map { ObjectIdentifier($0.0) }
      return Execution(outputs: outputs, outputBytes: outputBytes, guardsIntact: guardsIntact, inputsUnchanged: inputsUnchanged,
        distinctBuffers: Set(all).count == all.count, pipelineMaxThreads: state.maxTotalThreadsPerThreadgroup,
        staticThreadgroupMemory: state.staticThreadgroupMemoryLength, simdWidth: state.threadExecutionWidth)
    }
  }

  // MARK: Results

  struct GateResult: Sendable {
    let gate: Gate
    let passed: Bool
    let applicable: Bool
    let detail: String
  }

  struct KernelResult: Sendable {
    let name: String
    let isControl: Bool
    let expectedFailureGate: Gate?
    let gates: [GateResult]
    var failedGates: Set<Gate> { Set(gates.filter { $0.applicable && !$0.passed }.map(\.gate)) }
    /// A production kernel passes every applicable gate; a planted control must fail its gate.
    var passedContract: Bool {
      if let expectedFailureGate { return failedGates.contains(expectedFailureGate) }
      return failedGates.isEmpty
    }
  }

  struct Report: Sendable {
    let device: DeviceLimits
    let results: [KernelResult]
    var passed: Bool { !results.isEmpty && results.allSatisfy(\.passedContract) }
  }

  // MARK: Gates

  static func run(_ specs: [KernelSpec], runner: MetalRunner) -> Report {
    let device = runner.limits
    let results = specs.map { spec in evaluate(spec, runner: runner, device: device) }
    return Report(device: device, results: results)
  }

  static func evaluate(_ spec: KernelSpec, runner: MetalRunner, device: DeviceLimits) -> KernelResult {
    var gates: [GateResult] = []
    let wanted: Set<Gate> = spec.plantedFor.map { [$0] } ?? Set(Gate.allCases)
    var launches: [Launch] = []
    func exec(_ launch: Launch) throws -> Execution {
      launches.append(launch)
      if let problem = limitProblems(launch, pipeline: try runner.pipeline(spec.registration, launch), device: device).first {
        throw CoreFailure(code: "invalid_input", message: "launch refused by gate 5: \(problem)")
      }
      return try runner.execute(spec.registration, launch)
    }
    if wanted.contains(.nonFinite) {
      gates.append(gate(.nonFinite, applicable: !spec.nonFinite.isEmpty, "no non-finite case") {
        var mismatches = 0, checked = 0
        for item in spec.nonFinite {
          let run = try exec(item.launch)
          for (o, (got, want)) in zip(run.outputs, item.expectation.want).enumerated() {
            for (g, w) in zip(got, want) {
              checked += 1
              if item.expectation.exactOutputs.contains(o) ? !(g == w || (g.isNaN && w.isNaN)) : ieeeClass(g) != ieeeClass(w) {
                mismatches += 1
              }
            }
          }
        }
        return (mismatches == 0, "\(checked) elements, \(mismatches) IEEE-class mismatches")
      })
    }
    if wanted.contains(.repeatAndGuard) {
      gates.append(gate(.repeatAndGuard, applicable: spec.repeatLaunch != nil, "no repeat case") {
        let launch = spec.repeatLaunch!
        var first: [Data]?
        var identical = true, guards = true, inputs = true, distinct = true
        for _ in 0 ..< 5 {
          let run = try exec(launch)
          if let first, first != run.outputBytes { identical = false }
          if first == nil { first = run.outputBytes }
          guards = guards && run.guardsIntact
          inputs = inputs && run.inputsUnchanged
          distinct = distinct && run.distinctBuffers
        }
        return (identical && guards && inputs && distinct,
          "5 runs: bitwise identical \(identical), inputs unchanged \(inputs), 64-byte canaries intact \(guards), "
            + "distinct buffers (no approved aliases) \(distinct)")
      })
    }
    if wanted.contains(.shapes) {
      gates.append(gate(.shapes, applicable: !spec.shapes.isEmpty, "no shape cases") {
        var failures: [String] = []
        var productionChecked = 0, productionDiffering = 0
        var worst = 0.0
        for item in spec.shapes {
          let run = try exec(item.launch)
          let (ok, ratio) = within(run.outputs, item.expectation)
          worst = max(worst, ratio)
          if !ok { failures.append(item.label) }
          if !run.guardsIntact { failures.append(item.label + " (canary)") }
          if let production = spec.production {
            let reference = production(item.launch)
            productionChecked += 1
            if !bitEqual(reference, run.outputs) { productionDiffering += 1 }
          }
        }
        let crossCheck = spec.production == nil ? "" : "; production MLX registration bit-equal on \(productionChecked - productionDiffering)/\(productionChecked) cases"
        return (failures.isEmpty && productionDiffering == 0,
          "\(spec.shapes.map(\.label).joined(separator: ", ")); worst error/bound \(String(format: "%.3g", worst))"
            + (failures.isEmpty ? "" : "; out of bound: \(failures.joined(separator: ", "))") + crossCheck)
      })
    }
    if wanted.contains(.fp32Sums) {
      if let item = spec.accumulation {
        gates.append(gate(.fp32Sums, applicable: true, "") {
          let run = try exec(item.launch)
          let (ok, ratio) = within(run.outputs, item.expectation)
          var misses: [String] = []
          var allMiss = true
          for simulation in item.simulations {
            let miss = missRatio(simulation.outputs, item.expectation)
            misses.append("\(simulation.name) misses by \(miss.isFinite ? String(format: "%.3g", miss) : "inf")x the bound")
            if !(miss >= 100) { allMiss = false }
          }
          return (ok && allMiss && !item.simulations.isEmpty,
            "\(item.label): kernel error/bound \(String(format: "%.3g", ratio)); " + misses.joined(separator: "; "))
        })
      } else {
        gates.append(GateResult(gate: .fp32Sums, passed: true, applicable: false,
          detail: spec.accumulationNotApplicable ?? "no accumulation"))
      }
    }
    if wanted.contains(.limits) {
      gates.append(gate(.limits, applicable: true, "") {
        var problems: [String] = []
        let all = launches + spec.limitOnlyLaunches
        if all.isEmpty, let launch = spec.repeatLaunch { problems += limitProblems(launch, pipeline: try runner.pipeline(spec.registration, launch), device: device) }
        for launch in all { problems += limitProblems(launch, pipeline: try runner.pipeline(spec.registration, launch), device: device) }
        let unique = Array(Set(problems)).sorted()
        return (unique.isEmpty, "\(all.count) launches checked against \(device.name) and M1-M5"
          + (unique.isEmpty ? "" : ": " + unique.prefix(3).joined(separator: "; ")))
      })
    }
    return KernelResult(name: spec.name, isControl: spec.plantedFor != nil, expectedFailureGate: spec.plantedFor, gates: gates)
  }

  private static func gate(_ gate: Gate, applicable: Bool, _ reason: String, _ body: () throws -> (Bool, String)) -> GateResult {
    guard applicable else { return GateResult(gate: gate, passed: true, applicable: false, detail: reason) }
    do {
      let (passed, detail) = try body()
      return GateResult(gate: gate, passed: passed, applicable: true, detail: detail)
    } catch {
      return GateResult(gate: gate, passed: false, applicable: true, detail: LocalModelServer.message(for: error))
    }
  }

  /// Threads, threadgroup memory and SIMD width of a launch against this device's pipeline limits
  /// and every M1-M5 family limit.
  static func limitProblems(_ launch: Launch, pipeline: MTLComputePipelineState, device: DeviceLimits) -> [String] {
    var problems: [String] = []
    let threads = launch.threadsPerThreadgroup
    let memory = pipeline.staticThreadgroupMemoryLength
    let (tx, ty, tz) = launch.threadgroup
    if threads > pipeline.maxTotalThreadsPerThreadgroup {
      problems.append("\(threads) threads per threadgroup exceed this pipeline's \(pipeline.maxTotalThreadsPerThreadgroup)")
    }
    if tx > device.maxThreadsPerThreadgroup.0 || ty > device.maxThreadsPerThreadgroup.1 || tz > device.maxThreadsPerThreadgroup.2 {
      problems.append("threadgroup \(tx)x\(ty)x\(tz) exceeds \(device.name)'s per-dimension limit")
    }
    if memory > device.maxThreadgroupMemory {
      problems.append("\(memory) B threadgroup memory exceeds \(device.name)'s \(device.maxThreadgroupMemory) B")
    }
    for family in familyLimits {
      if threads > family.maxThreadsPerThreadgroup {
        problems.append("\(threads) threads per threadgroup exceed \(family.chip) (\(family.family)) \(family.maxThreadsPerThreadgroup)")
      }
      if memory > family.maxThreadgroupMemory {
        problems.append("\(memory) B threadgroup memory exceeds \(family.chip) \(family.maxThreadgroupMemory) B")
      }
      if pipeline.threadExecutionWidth != family.simdWidth {
        problems.append("SIMD width \(pipeline.threadExecutionWidth) differs from \(family.chip)'s \(family.simdWidth)")
      }
    }
    return problems
  }

  /// Whether every element is within its bound (exact outputs equal), and the worst error/bound.
  static func within(_ outputs: [[Double]], _ expectation: Expectation) -> (Bool, Double) {
    var ok = outputs.count == expectation.want.count
    var worst = 0.0
    for (o, got) in outputs.enumerated() where o < expectation.want.count {
      let want = expectation.want[o], bound = expectation.bound[o]
      guard got.count == want.count else { ok = false; continue }
      for i in got.indices {
        if expectation.exactOutputs.contains(o) {
          if got[i] != want[i] { ok = false; worst = .infinity }
          continue
        }
        let error = abs(got[i] - want[i])
        if !error.isFinite || error > bound[i] { ok = false }
        let ratio = bound[i] > 0 ? error / bound[i] : (error == 0 ? 0 : .infinity)
        worst = max(worst, ratio.isNaN ? .infinity : ratio)
      }
    }
    return (ok, worst)
  }

  /// The largest error/bound ratio of a simulation (non-finite results count as infinite).
  static func missRatio(_ outputs: [[Double]], _ expectation: Expectation) -> Double {
    var worst = 0.0
    for (o, got) in outputs.enumerated() where o < expectation.want.count && !expectation.exactOutputs.contains(o) {
      for (i, value) in got.enumerated() where i < expectation.want[o].count {
        let error = abs(value - expectation.want[o][i])
        let bound = expectation.bound[o][i]
        let ratio = !error.isFinite ? Double.infinity : bound > 0 ? error / bound : (error == 0 ? 0 : .infinity)
        worst = max(worst, ratio)
      }
    }
    return worst
  }

  static func bitEqual(_ a: [[Double]], _ b: [[Double]]) -> Bool {
    guard a.count == b.count else { return false }
    for (x, y) in zip(a, b) {
      guard x.count == y.count else { return false }
      for (p, q) in zip(x, y) where !(p == q || (p.isNaN && q.isNaN)) { return false }
    }
    return true
  }

  // MARK: Report

  static func json(_ report: Report) -> [String: Any] {
    [
      "passed": report.passed,
      "device": ["name": report.device.name, "families": report.device.families,
        "maxThreadsPerThreadgroup": [report.device.maxThreadsPerThreadgroup.0, report.device.maxThreadsPerThreadgroup.1,
          report.device.maxThreadsPerThreadgroup.2],
        "maxThreadgroupMemoryBytes": report.device.maxThreadgroupMemory],
      "familyLimits": familyLimits.map { ["chip": $0.chip, "family": $0.family, "maxThreadsPerThreadgroup": $0.maxThreadsPerThreadgroup,
        "maxThreadgroupMemoryBytes": $0.maxThreadgroupMemory, "simdWidth": $0.simdWidth] },
      "kernelsPassed": report.results.filter { !$0.isControl && $0.passedContract }.count,
      "kernelsFailed": report.results.filter { !$0.isControl && !$0.passedContract }.count,
      "controlsFailedAsRequired": report.results.filter { $0.isControl && $0.passedContract }.count,
      "controlsUnexpectedlyPassed": report.results.filter { $0.isControl && !$0.passedContract }.count,
      "kernels": report.results.map { result in
        [
          "name": result.name,
          "isControl": result.isControl,
          "plantedFor": result.expectedFailureGate?.rawValue ?? NSNull(),
          "passedContract": result.passedContract,
          "failedGates": result.failedGates.map(\.rawValue).sorted(),
          "gates": result.gates.map { ["gate": $0.gate.rawValue, "applicable": $0.applicable, "passed": $0.passed, "detail": $0.detail] },
        ] as [String: Any]
      },
    ]
  }
}
