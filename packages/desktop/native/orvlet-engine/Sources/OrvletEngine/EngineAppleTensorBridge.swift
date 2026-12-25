// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import MetalPerformanceShadersGraph
import MLX
import MLXNN

/// Apple-native execution of a qualified operation set on Engine-owned MLX tensors through
/// Metal Performance Shaders Graph (specs/orvlet-engine-apple-tensor-bridge.md).
///
/// Qualified set: `matmul` of two rank-2 tensors and `conv2d` of an NHWC input with an MLX
/// `[O, kh, kw, I]` kernel (groups 1, symmetric padding), float32 or float16 only. Everything else
/// is refused before any memory is touched: no dtype conversion, layout guess or device change is
/// made. A call needs a live owner, a GPU default device, staging memory admitted by the governor
/// and no cancellation; a refusal leaves the caller's own reservations and tensors as they were,
/// and callers fall back to the MLX operation.
enum EngineAppleTensorBridge {
  static let maximumElements = 64 * 1024 * 1024
  static let maximumCompiledGraphs = 64

  /// The holder of the bridged tensors (a loaded model, or one request). Once expired, no tensor it
  /// owned crosses the bridge again.
  final class Owner: @unchecked Sendable {
    let label: String
    private let lock = NSLock()
    private var expired = false
    init(label: String) { self.label = label }
    var isExpired: Bool { lock.withLock { expired } }
    func expire() { lock.withLock { expired = true } }
  }

  /// Phase costs of one bridged call, in seconds. `inputEvaluation` is the caller's pending MLX
  /// work that had to finish first; it is not a bridge cost but is reported so it is not hidden.
  struct Phases: Codable, Equatable, Sendable {
    var inputEvaluationSeconds = 0.0
    var admissionSeconds = 0.0
    var allocateSeconds = 0.0
    var copyInSeconds = 0.0
    var compileSeconds = 0.0
    var dispatchSeconds = 0.0
    var copyOutSeconds = 0.0
    var copiedInputs = 0
    var stagingBytes: UInt64 = 0
    var compiledGraphReused = false
    var bridgeSeconds: Double { admissionSeconds + allocateSeconds + copyInSeconds + compileSeconds + dispatchSeconds + copyOutSeconds }

    mutating func add(_ other: Phases) {
      inputEvaluationSeconds += other.inputEvaluationSeconds
      admissionSeconds += other.admissionSeconds
      allocateSeconds += other.allocateSeconds
      copyInSeconds += other.copyInSeconds
      compileSeconds += other.compileSeconds
      dispatchSeconds += other.dispatchSeconds
      copyOutSeconds += other.copyOutSeconds
      copiedInputs += other.copiedInputs
      stagingBytes = max(stagingBytes, other.stagingBytes)
    }
  }

  /// Counts for one caller's run: bridged calls, fallbacks by refusal code and summed phases.
  final class Statistics: @unchecked Sendable {
    private let lock = NSLock()
    private var bridgedCalls = 0
    private var fallbackCounts: [String: Int] = [:]
    private var totals = Phases()
    func record(_ phases: Phases) { lock.withLock { bridgedCalls += 1; totals.add(phases) } }
    func fallback(_ code: String) { lock.withLock { fallbackCounts[code, default: 0] += 1 } }
    var snapshot: (bridged: Int, fallbacks: [String: Int], phases: Phases) {
      lock.withLock { (bridgedCalls, fallbackCounts, totals) }
    }
  }

  /// What a bridged call runs under. Set as a task-local value by the one caller that opts in.
  struct Context: Sendable {
    let owner: Owner
    let governor: EngineGovernor?
    let statistics: Statistics
    let isCancelled: @Sendable () -> Bool
    init(owner: Owner, governor: EngineGovernor?, statistics: Statistics = Statistics(),
      isCancelled: @escaping @Sendable () -> Bool = { Task.isCancelled }) {
      self.owner = owner; self.governor = governor; self.statistics = statistics; self.isCancelled = isCancelled
    }
  }

  @TaskLocal static var context: Context?
  /// The context a host requested for this task's image decoding. Only `whileDecoding` turns it
  /// on, so denoisers that share the same layers never cross the bridge.
  @TaskLocal static var requested: Context?

  /// Runs an image decoder with the requested context active, if any.
  static func whileDecoding<T>(_ body: () throws -> T) rethrows -> T {
    guard let requested else { return try body() }
    return try $context.withValue(requested) { try body() }
  }

  struct ConvolutionParameters: Hashable, Sendable {
    var stride: (Int, Int) = (1, 1)
    var padding: (Int, Int) = (0, 0)
    var dilation: (Int, Int) = (1, 1)
    static func == (l: Self, r: Self) -> Bool {
      l.stride == r.stride && l.padding == r.padding && l.dilation == r.dilation
    }
    func hash(into hasher: inout Hasher) {
      for value in [stride.0, stride.1, padding.0, padding.1, dilation.0, dilation.1] { hasher.combine(value) }
    }
  }

  static func refusal(_ code: String, _ message: String) -> CoreFailure { CoreFailure(code: code, message: message) }

  /// The shared MPSGraph dtype of the inputs, or a refusal naming why none applies.
  static func dataType(of arrays: [MLXArray]) throws -> MPSDataType {
    let dtypes = Set(arrays.map(\.dtype))
    guard dtypes.count == 1, let dtype = dtypes.first else {
      throw refusal("unsupported_tensor", "Bridged tensors must share one dtype; no conversion is made.")
    }
    switch dtype {
    case .float32: return .float32
    case .float16: return .float16
    default: throw refusal("unsupported_tensor", "The bridge accepts float32 and float16 tensors only, not \(dtype); no conversion is made.")
    }
  }

  static func checkElements(_ arrays: [MLXArray]) throws {
    for array in arrays where array.shape.contains(where: { $0 <= 0 }) || array.size > maximumElements {
      throw refusal("unsupported_tensor", "Bridged tensors need positive dimensions and at most \(maximumElements) elements.")
    }
  }

  /// `[M, K] × [K, N]`.
  static func validateMatmul(_ a: MLXArray, _ b: MLXArray) throws -> (dtype: MPSDataType, output: [Int]) {
    guard a.ndim == 2, b.ndim == 2 else { throw refusal("unsupported_tensor", "matmul takes two rank-2 tensors.") }
    guard a.shape[1] == b.shape[0] else { throw refusal("unsupported_tensor", "matmul inner dimensions differ (\(a.shape) × \(b.shape)).") }
    try checkElements([a, b])
    return (try dataType(of: [a, b]), [a.shape[0], b.shape[1]])
  }

  /// NHWC input, `[O, kh, kw, I]` kernel, optional `[O]` bias.
  static func validateConv2d(_ x: MLXArray, weight: MLXArray, bias: MLXArray?, parameters p: ConvolutionParameters,
    groups: Int = 1) throws -> (dtype: MPSDataType, output: [Int]) {
    guard groups == 1 else { throw refusal("unsupported_tensor", "Only groups = 1 convolutions are qualified.") }
    guard x.ndim == 4, weight.ndim == 4 else { throw refusal("unsupported_tensor", "conv2d takes an NHWC input and an [O, kh, kw, I] kernel.") }
    guard x.shape[3] == weight.shape[3] else { throw refusal("unsupported_tensor", "conv2d input channels differ from the kernel's.") }
    if let bias, bias.ndim != 1 || bias.shape[0] != weight.shape[0] {
      throw refusal("unsupported_tensor", "conv2d bias must have one value per output channel.")
    }
    guard p.stride.0 >= 1, p.stride.1 >= 1, p.dilation.0 >= 1, p.dilation.1 >= 1, p.padding.0 >= 0, p.padding.1 >= 0 else {
      throw refusal("unsupported_tensor", "conv2d stride and dilation must be at least 1 and padding non-negative.")
    }
    let height = (x.shape[1] + 2 * p.padding.0 - p.dilation.0 * (weight.shape[1] - 1) - 1) / p.stride.0 + 1
    let width = (x.shape[2] + 2 * p.padding.1 - p.dilation.1 * (weight.shape[2] - 1) - 1) / p.stride.1 + 1
    guard height > 0, width > 0 else { throw refusal("unsupported_tensor", "conv2d output would be empty.") }
    try checkElements([x, weight] + (bias.map { [$0] } ?? []))
    return (try dataType(of: [x, weight] + (bias.map { [$0] } ?? [])), [x.shape[0], height, width, weight.shape[0]])
  }

  static func matmul(_ a: MLXArray, _ b: MLXArray, context: Context) throws -> (MLXArray, Phases) {
    let (dtype, output) = try validateMatmul(a, b)
    return try run(.matmul(m: a.shape[0], k: a.shape[1], n: b.shape[1], dtype: dtype), inputs: [a, b],
      outputShape: output, outputDType: a.dtype, context: context)
  }

  static func conv2d(_ x: MLXArray, weight: MLXArray, bias: MLXArray?, parameters: ConvolutionParameters,
    context: Context) throws -> (MLXArray, Phases) {
    let (dtype, output) = try validateConv2d(x, weight: weight, bias: bias, parameters: parameters)
    let key = GraphKey.conv2d(input: x.shape, weight: weight.shape, bias: bias != nil, parameters: parameters, dtype: dtype)
    return try run(key, inputs: [x, weight] + (bias.map { [$0] } ?? []), outputShape: output, outputDType: x.dtype,
      context: context)
  }

  /// The same convolution as `module(x)`, through the bridge.
  static func conv2d(_ module: Conv2d, _ x: MLXArray, context: Context) throws -> (MLXArray, Phases) {
    guard module.groups == 1 else { throw refusal("unsupported_tensor", "Only groups = 1 convolutions are qualified.") }
    return try conv2d(x, weight: module.weight, bias: module.bias,
      parameters: ConvolutionParameters(stride: module.stride, padding: module.padding, dilation: module.dilation),
      context: context)
  }
}

extension Conv2d {
  /// `self(x)`, or the bridged convolution when the current task opted in. A refusal falls back to
  /// MLX with the same inputs and is counted.
  func bridgedWhenEnabled(_ x: MLXArray) -> MLXArray {
    guard let context = EngineAppleTensorBridge.context else { return self(x) }
    do {
      let (output, phases) = try EngineAppleTensorBridge.conv2d(self, x, context: context)
      context.statistics.record(phases)
      return output
    } catch {
      context.statistics.fallback((error as? CoreFailure)?.code ?? "failed")
      return self(x)
    }
  }
}
