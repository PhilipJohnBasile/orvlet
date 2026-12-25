// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import MetalPerformanceShadersGraph
import MLX

extension EngineAppleTensorBridge {
  enum GraphKey: Hashable, Sendable {
    case matmul(m: Int, k: Int, n: Int, dtype: MPSDataType)
    case conv2d(input: [Int], weight: [Int], bias: Bool, parameters: ConvolutionParameters, dtype: MPSDataType)
  }

  /// A compiled graph with its placeholders in input order and in the executable's feed order.
  final class CompiledGraph: @unchecked Sendable {
    let executable: MPSGraphExecutable
    let placeholders: [MPSGraphTensor]
    let feedOrder: [MPSGraphTensor]
    init(executable: MPSGraphExecutable, placeholders: [MPSGraphTensor], feedOrder: [MPSGraphTensor]) {
      self.executable = executable; self.placeholders = placeholders; self.feedOrder = feedOrder
    }
  }

  /// The Metal device, one queue, and compiled graphs by shape (bounded, oldest dropped first).
  final class Runtime: @unchecked Sendable {
    static let shared = Runtime()
    let device: MTLDevice?
    let queue: MTLCommandQueue?
    private let lock = NSLock()
    private var graphs: [GraphKey: CompiledGraph] = [:]
    private var order: [GraphKey] = []
    private init() {
      device = MTLCreateSystemDefaultDevice()
      queue = device?.makeCommandQueue()
    }

    func graph(for key: GraphKey, device: MTLDevice) throws -> (CompiledGraph, reused: Bool) {
      if let found = lock.withLock({ graphs[key] }) { return (found, true) }
      let compiled = try EngineAppleTensorBridge.compile(key, device: device)
      lock.withLock {
        if graphs[key] == nil {
          graphs[key] = compiled
          order.append(key)
          if order.count > EngineAppleTensorBridge.maximumCompiledGraphs { graphs[order.removeFirst()] = nil }
        }
      }
      return (compiled, false)
    }
  }

  private static func shape(_ values: [Int]) -> [NSNumber] { values.map { NSNumber(value: $0) } }

  static func compile(_ key: GraphKey, device: MTLDevice) throws -> CompiledGraph {
    let graph = MPSGraph()
    var feeds: [MPSGraphTensor: MPSGraphShapedType] = [:]
    func placeholder(_ dims: [Int], _ dtype: MPSDataType) -> MPSGraphTensor {
      let tensor = graph.placeholder(shape: shape(dims), dataType: dtype, name: nil)
      feeds[tensor] = MPSGraphShapedType(shape: shape(dims), dataType: dtype)
      return tensor
    }
    let placeholders: [MPSGraphTensor]
    let result: MPSGraphTensor
    switch key {
    case .matmul(let m, let k, let n, let dtype):
      let a = placeholder([m, k], dtype), b = placeholder([k, n], dtype)
      placeholders = [a, b]
      result = graph.matrixMultiplication(primary: a, secondary: b, name: nil)
    case .conv2d(let input, let weight, let hasBias, let p, let dtype):
      let x = placeholder(input, dtype), w = placeholder(weight, dtype)
      // MLX keeps kernels as [O, kh, kw, I]; MPSGraph's NHWC convolution takes HWIO.
      let hwio = graph.transpose(w, permutation: [1, 2, 3, 0].map { NSNumber(value: $0) }, name: nil)
      guard let descriptor = MPSGraphConvolution2DOpDescriptor(
        strideInX: p.stride.1, strideInY: p.stride.0, dilationRateInX: p.dilation.1, dilationRateInY: p.dilation.0,
        groups: 1, paddingLeft: p.padding.1, paddingRight: p.padding.1, paddingTop: p.padding.0,
        paddingBottom: p.padding.0, paddingStyle: .explicit, dataLayout: .NHWC, weightsLayout: .HWIO)
      else { throw refusal("unsupported_tensor", "MPSGraph rejected the convolution parameters.") }
      var y = graph.convolution2D(x, weights: hwio, descriptor: descriptor, name: nil)
      var inputs = [x, w]
      if hasBias {
        let b = placeholder([weight[0]], dtype)
        inputs.append(b)
        y = graph.addition(y, b, name: nil)
      }
      placeholders = inputs
      result = y
    }
    // Full precision: no FP16 Winograd intermediates and no FP32→FP19 operand conversion.
    let descriptor = MPSGraphCompilationDescriptor()
    if #available(macOS 26.0, *) {
      descriptor.reducedPrecisionFastMath = .none
    }
    let executable = graph.compile(with: MPSGraphDevice(mtlDevice: device), feeds: feeds, targetTensors: [result],
      targetOperations: nil, compilationDescriptor: descriptor)
    // The executable takes its inputs in its own feed order.
    let order = executable.feedTensors ?? []
    return CompiledGraph(executable: executable, placeholders: placeholders,
      feedOrder: order.count == placeholders.count ? order : placeholders)
  }

  private static func seconds(since start: UInt64) -> Double {
    Double(DispatchTime.now().uptimeNanoseconds - start) / 1e9
  }

  static func run(_ key: GraphKey, inputs: [MLXArray], outputShape: [Int], outputDType: DType,
    context: Context) throws -> (MLXArray, Phases) {
    var phases = Phases()
    guard !context.owner.isExpired else {
      throw refusal("stale_owner", "The owner of these tensors (\(context.owner.label)) is gone; nothing crossed the bridge.")
    }
    guard Device.defaultDevice().deviceType == .gpu else {
      throw refusal("unsupported_device", "The bridge runs only when MLX computes on the GPU.")
    }
    let runtime = Runtime.shared
    guard let device = runtime.device, let queue = runtime.queue else {
      throw refusal("unsupported_device", "This Mac has no Metal device for Metal Performance Shaders Graph.")
    }
    guard !context.isCancelled() else { throw refusal("cancelled", "The request was cancelled before the bridge ran.") }

    var start = DispatchTime.now().uptimeNanoseconds
    eval(inputs)
    phases.inputEvaluationSeconds = seconds(since: start)

    // Staging: the output plus a copy of every input.
    start = DispatchTime.now().uptimeNanoseconds
    let outputBytes = outputShape.reduce(1, *) * outputDType.size
    let staging = UInt64(outputBytes + inputs.reduce(0) { $0 + $1.nbytes })
    phases.stagingBytes = staging
    var estimate = NativeMemoryEstimate()
    estimate.scratchBytes = staging
    let lease = try context.governor?.reserveModelMemory(estimate, job: "Apple tensor bridge staging")
    phases.admissionSeconds = seconds(since: start)

    return try withExtendedLifetime((lease, inputs)) {
      start = DispatchTime.now().uptimeNanoseconds
      guard let outputBuffer = device.makeBuffer(length: max(outputBytes, 1), options: .storageModeShared) else {
        throw refusal("resource_pressure", "Metal could not allocate the bridge output.")
      }
      phases.allocateSeconds = seconds(since: start)

      start = DispatchTime.now().uptimeNanoseconds
      // Inputs are copied into staging buffers. Wrapping MLX's own memory without a copy
      // (`asMTLBuffer(noCopy:)`) gave intermittent non-finite float16 results in testing, so it is
      // not used.
      var inputBuffers: [MTLBuffer] = []
      for array in inputs {
        guard let copied = array.asMTLBuffer(device: device, noCopy: false) else {
          throw refusal("resource_pressure", "Metal could not stage a bridge input.")
        }
        inputBuffers.append(copied)
        phases.copiedInputs += 1
      }
      phases.copyInSeconds = seconds(since: start)

      start = DispatchTime.now().uptimeNanoseconds
      let (compiled, reused) = try runtime.graph(for: key, device: device)
      phases.compileSeconds = seconds(since: start)
      phases.compiledGraphReused = reused
      guard !context.isCancelled(), !context.owner.isExpired else {
        throw refusal("cancelled", "The request was cancelled or its owner ended before dispatch.")
      }

      let dtype = try dataType(of: inputs)
      // Input i feeds placeholder i; the executable takes them in its own feed order.
      var byPlaceholder: [ObjectIdentifier: MPSGraphTensorData] = [:]
      for (index, buffer) in inputBuffers.enumerated() {
        byPlaceholder[ObjectIdentifier(compiled.placeholders[index])] =
          MPSGraphTensorData(buffer, shape: shape(inputs[index].shape), dataType: dtype)
      }
      let feeds = compiled.feedOrder.compactMap { byPlaceholder[ObjectIdentifier($0)] }
      guard feeds.count == inputs.count else { throw refusal("unsupported_tensor", "The compiled graph's inputs do not match.") }
      let resultData = MPSGraphTensorData(outputBuffer, shape: shape(outputShape), dataType: dtype)
      start = DispatchTime.now().uptimeNanoseconds
      // The output buffer is read on the CPU right after: wait for the GPU to finish writing it.
      let execution = MPSGraphExecutableExecutionDescriptor()
      execution.waitUntilCompleted = true
      _ = compiled.executable.run(with: queue, inputs: feeds, results: [resultData], executionDescriptor: execution)
      phases.dispatchSeconds = seconds(since: start)
      // Work that finished after cancellation is discarded, never returned.
      guard !context.isCancelled(), !context.owner.isExpired else {
        throw refusal("cancelled", "The request was cancelled or its owner ended during dispatch; the result was discarded.")
      }

      start = DispatchTime.now().uptimeNanoseconds
      let bytes = Data(bytes: outputBuffer.contents(), count: outputBytes)
      let output = MLXArray(bytes, outputShape, dtype: outputDType)
      eval(output)
      phases.copyOutSeconds = seconds(since: start)
      return (output, phases)
    }
  }

  /// Largest absolute difference and largest reference magnitude, compared in float32.
  static func difference(_ actual: MLXArray, _ reference: MLXArray) -> (maxAbsolute: Float, maxReference: Float) {
    let a = actual.asType(.float32), r = reference.asType(.float32)
    let maxAbsolute = abs(a - r).max().item(Float.self)
    let maxReference = abs(r).max().item(Float.self)
    return (maxAbsolute, maxReference)
  }
}
