// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

extension EngineCustomMetalKernel {
  static func execute(_ request: Request) throws -> Result {
    #if !arch(arm64)
      throw CoreFailure(code: "unavailable_capability", message: "MLX custom Metal kernels require Apple Silicon.")
    #else
      try validate(request)
      // MLX reports Metal compiler diagnostics and invalid launches through its error handler.
      // Without a scoped handler they would terminate the process instead of becoming a failure.
      do {
        return try withError { error in try evaluate(request, error: error) }
      } catch let failure as CoreFailure {
        throw failure
      } catch MLXError.caught(let message) {
        throw CoreFailure(code: "kernel_failed",
          message: "MLX custom Metal compilation or execution failed:\n" + String(diagnostic(message).prefix(2_000)))
      } catch {
        throw CoreFailure(code: "kernel_failed",
          message: "MLX custom Metal compilation or execution failed: " + String(String(describing: error).prefix(2_000)))
      }
    #endif
  }

  /// Keeps MLX's compiler log, without the trailing location of the C bridge that caught it.
  static func diagnostic(_ message: String) -> String {
    var text = message
    if let range = text.range(of: "\n at ", options: .backwards) { text = String(text[..<range.lowerBound]) }
    return text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  #if arch(arm64)
    private static func evaluate(_ request: Request, error: ErrorBox) throws -> Result {
      let inputArrays = try request.inputs.map { input in
        try makeArray(input.values, shape: input.shape, dtype: supportedDType(input.dtype)!)
      }
      let outputTypes = request.outputDTypes.map { supportedDType($0)! }
      let template: [(String, any KernelTemplateArg)] = (request.template ?? []).map { item in
        switch item.value {
        case .bool(let value): (item.name, value)
        case .signed(let value): (item.name, Int(value))
        case .unsigned(let value): (item.name, Int(value))
        case .dtype(let value): (item.name, value)
        }
      }
      let kernel = MLXFast.metalKernel(
        name: request.name,
        inputNames: request.inputNames,
        outputNames: request.outputNames,
        source: request.source,
        header: request.header ?? "",
        ensureRowContiguous: request.ensureRowContiguous ?? true,
        atomicOutputs: request.atomicOutputs ?? false)
      let outputs = kernel(
        inputArrays,
        template: template.isEmpty ? nil : template,
        grid: (request.grid[0], request.grid[1], request.grid[2]),
        threadGroup: (request.threadGroup[0], request.threadGroup[1], request.threadGroup[2]),
        outputShapes: request.outputShapes,
        outputDTypes: outputTypes,
        initValue: request.initValue.map(Float.init))
      eval(outputs)
      // Stop before reading output buffers that a failed compile or launch never produced.
      try error.check()
      let namedOutputs = try zip(
        zip(request.outputNames, request.outputShapes), zip(request.outputDTypes, outputs)).map { pair in
          let ((name, shape), (dtypeName, array)) = pair
          return Output(name: name, dtype: dtypeName, shape: shape,
            values: try values(of: array, dtype: supportedDType(dtypeName)!))
        }
      return Result(name: request.name, outputs: namedOutputs)
    }
  #endif

  /// - Parameter onRequest: called with the validated request before MLX work starts; the worker
  ///   process uses it to arm its own deadline.
  static func run(input: FileHandle = .standardInput, output: FileHandle = .standardOutput,
    errorOutput: FileHandle = .standardError, onRequest: (Request) -> Void = { _ in }) -> Int32 {
    do {
      let data = try readRequest(from: input)
      let request = try parse(data)
      onRequest(request)
      let result = try execute(request)
      var encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      try output.write(contentsOf: encoder.encode(result) + Data([0x0A]))
      return 0
    } catch {
      let failure = error as? CoreFailure
      let message = failure?.message ?? "MLX custom Metal compilation or execution failed."
      try? errorOutput.write(contentsOf: Data(("orvlet-engine metal-kernel: " + message + "\n").utf8))
      return 1
    }
  }

  static func readRequest(from input: FileHandle) throws -> Data {
    var data = Data()
    while data.count <= maximumRequestBytes {
      let remaining = maximumRequestBytes + 1 - data.count
      guard let chunk = try input.read(upToCount: min(64 * 1024, remaining)), !chunk.isEmpty else { break }
      data.append(chunk)
    }
    guard data.count <= maximumRequestBytes else { throw invalid("The kernel request is larger than 16 MiB.") }
    return data
  }

  private static func makeArray(_ values: [Value], shape: [Int], dtype: DType) throws -> MLXArray {
    switch dtype {
    case .bool:
      return MLXArray(try values.map { value -> Bool in
        guard case .bool(let result) = value else { throw invalid("Expected boolean input values.") }
        return result
      }).reshaped(shape)
    case .int8: return MLXArray(try integers(values, as: Int8.self)).reshaped(shape)
    case .int16: return MLXArray(try integers(values, as: Int16.self)).reshaped(shape)
    case .int32: return MLXArray(try integers(values, as: Int32.self)).reshaped(shape)
    case .uint8: return MLXArray(try integers(values, as: UInt8.self)).reshaped(shape)
    case .uint16: return MLXArray(try integers(values, as: UInt16.self)).reshaped(shape)
    case .uint32: return MLXArray(try integers(values, as: UInt32.self)).reshaped(shape)
    case .float16, .bfloat16, .float32:
      let floats = try values.map { value -> Float in
        switch value {
        case .signed(let number): Float(number)
        case .unsigned(let number): Float(number)
        case .floating(let number): Float(number)
        case .bool: throw invalid("Floating point tensors must use numeric JSON values.")
        }
      }
      return MLXArray(floats).reshaped(shape).asType(dtype)
    default: throw invalid("This dtype is not supported by the Metal command.")
    }
  }

  private static func integers<T: FixedWidthInteger>(_ values: [Value], as type: T.Type) throws -> [T] {
    try values.map { value in
      switch value {
      case .signed(let number):
        guard let converted = T(exactly: number) else { throw invalid("An integer tensor value is outside the range of its declared dtype.") }
        return converted
      case .unsigned(let number):
        guard let converted = T(exactly: number) else { throw invalid("An integer tensor value is outside the range of its declared dtype.") }
        return converted
      case .bool, .floating: throw invalid("Integer tensors must use whole-number JSON values in range.")
      }
    }
  }

  private static func values(of array: MLXArray, dtype: DType) throws -> [Value] {
    switch dtype {
    case .bool: return array.asType(.bool).asArray(Bool.self).map(Value.bool)
    case .uint8, .uint16, .uint32:
      return array.asType(.uint64).asArray(UInt64.self).map(Value.unsigned)
    case .int8, .int16, .int32:
      return array.asType(.int64).asArray(Int64.self).map(Value.signed)
    case .float16, .bfloat16, .float32:
      let values = array.asType(.float32).asArray(Float.self)
      guard values.allSatisfy(\.isFinite) else { throw invalid("The kernel produced a non-finite value that JSON cannot represent.") }
      return values.map { .floating(Double($0)) }
    default: throw invalid("This dtype is not supported by the Metal command.")
    }
  }
}
