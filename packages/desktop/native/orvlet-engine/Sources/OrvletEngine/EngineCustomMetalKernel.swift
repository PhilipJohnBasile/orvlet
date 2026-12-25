// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// A one-shot developer entry point for running an inline MSL kernel through MLX's JIT API.
///
/// `mlx-swift` owns Metal library creation and compilation. This layer validates the JSON boundary,
/// creates request-local MLX arrays, invokes the compiled operation, evaluates its outputs, and
/// serializes one result. It is intentionally separate from the long-lived inference host.
enum EngineCustomMetalKernel {
  static let maximumRequestBytes = 16 * 1024 * 1024
  static let maximumSourceBytes = 64 * 1024
  static let maximumHeaderBytes = 32 * 1024
  static let maximumTensorElements = 250_000
  static let maximumRank = 8
  static let maximumInputs = 8
  static let maximumOutputs = 8
  static let maximumTemplateArguments = 16
  static let maximumThreadgroupThreads = 1024
  static let defaultTimeoutMilliseconds = 30_000
  static let maximumTimeoutMilliseconds = 600_000

  struct Request: Decodable {
    let name: String
    let inputNames: [String]
    let outputNames: [String]
    /// The body of the generated Metal function. MLX creates the function signature.
    let source: String
    let header: String?
    let inputs: [Tensor]
    let template: [TemplateArgument]?
    let grid: [Int]
    let threadGroup: [Int]
    let outputShapes: [[Int]]
    let outputDTypes: [String]
    let ensureRowContiguous: Bool?
    let atomicOutputs: Bool?
    let initValue: Double?
    /// Wall-clock limit for compilation and execution in the supervised kernel process.
    let timeoutMilliseconds: Int?
    /// Runs the kernel process under Metal shader validation, which reports out-of-bounds buffer
    /// access instead of letting it silently read or corrupt memory.
    let boundsChecking: Bool?
  }

  struct Tensor: Decodable {
    let shape: [Int]
    let dtype: String
    let values: [Value]
  }

  struct TemplateArgument: Decodable {
    let name: String
    let value: TemplateValue
  }

  enum TemplateValue: Decodable {
    case bool(Bool)
    case signed(Int64)
    case unsigned(UInt64)
    case dtype(DType)

    init(from decoder: Decoder) throws {
      let container = try decoder.singleValueContainer()
      if let value = try? container.decode(Bool.self) {
        self = .bool(value)
      } else if let value = try? container.decode(Int64.self) {
        self = .signed(value)
      } else if let value = try? container.decode(UInt64.self) {
        self = .unsigned(value)
      } else if let value = try? container.decode(String.self), let dtype = EngineCustomMetalKernel.supportedDType(value) {
        self = .dtype(dtype)
      } else {
        throw DecodingError.dataCorruptedError(in: container, debugDescription: "Template arguments must be booleans, 32-bit integers or supported dtype names.")
      }
    }
  }

  /// JSON numbers retain integer precision where possible; booleans remain a separate type.
  enum Value: Decodable, Encodable, Equatable {
    case bool(Bool)
    case signed(Int64)
    case unsigned(UInt64)
    case floating(Double)

    init(from decoder: Decoder) throws {
      let container = try decoder.singleValueContainer()
      if let value = try? container.decode(Bool.self) {
        self = .bool(value)
      } else if let value = try? container.decode(Int64.self) {
        self = .signed(value)
      } else if let value = try? container.decode(UInt64.self) {
        self = .unsigned(value)
      } else {
        let value = try container.decode(Double.self)
        guard value.isFinite else {
          throw DecodingError.dataCorruptedError(in: container, debugDescription: "Kernel values must be finite JSON numbers.")
        }
        self = .floating(value)
      }
    }

    func encode(to encoder: Encoder) throws {
      var container = encoder.singleValueContainer()
      switch self {
      case .bool(let value): try container.encode(value)
      case .signed(let value): try container.encode(value)
      case .unsigned(let value): try container.encode(value)
      case .floating(let value): try container.encode(value)
      }
    }
  }

  struct Output: Encodable, Equatable {
    let name: String
    let dtype: String
    let shape: [Int]
    let values: [Value]
  }

  struct Result: Encodable, Equatable {
    let object = "orvlet.metal-kernel"
    let name: String
    let outputs: [Output]
  }

  static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }

  static func supportedDType(_ name: String) -> DType? {
    switch name {
    case "bool": .bool
    case "uint8": .uint8
    case "uint16": .uint16
    case "uint32": .uint32
    case "int8": .int8
    case "int16": .int16
    case "int32": .int32
    case "float16": .float16
    case "bfloat16": .bfloat16
    case "float32": .float32
    default: nil
    }
  }

  static func parse(_ data: Data) throws -> Request {
    guard !data.isEmpty, data.count <= maximumRequestBytes else {
      throw invalid("The kernel request must contain JSON and be at most 16 MiB.")
    }
    let request: Request
    do {
      request = try JSONDecoder().decode(Request.self, from: data)
    } catch {
      throw invalid("The kernel request is not valid JSON for the documented request shape.")
    }
    try validate(request)
    return request
  }

  static func validate(_ request: Request) throws {
    guard identifier(request.name) else { throw invalid("name must be a Metal identifier of at most 64 ASCII characters.") }
    guard !request.source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      request.source.utf8.count <= maximumSourceBytes else {
      throw invalid("source must contain an MSL function body no larger than 64 KiB.")
    }
    let header = request.header ?? ""
    guard header.utf8.count <= maximumHeaderBytes else { throw invalid("header must be no larger than 32 KiB.") }
    guard request.inputNames.count == request.inputs.count,
      request.inputNames.count <= maximumInputs else {
      throw invalid("inputNames must match inputs and contain at most 8 entries.")
    }
    guard !request.outputNames.isEmpty, request.outputNames.count <= maximumOutputs,
      request.outputNames.count == request.outputShapes.count,
      request.outputNames.count == request.outputDTypes.count else {
      throw invalid("outputNames, outputShapes and outputDTypes must match and contain 1 to 8 entries.")
    }

    var identifiers: Set<String> = [request.name]
    for name in request.inputNames + request.outputNames {
      guard identifier(name), identifiers.insert(name).inserted else {
        throw invalid("Input and output names must be unique Metal identifiers of at most 64 ASCII characters.")
      }
    }
    let template = request.template ?? []
    guard template.count <= maximumTemplateArguments else { throw invalid("template may contain at most 16 arguments.") }
    for item in template {
      guard identifier(item.name), identifiers.insert(item.name).inserted else {
        throw invalid("Template names must be unique Metal identifiers of at most 64 ASCII characters.")
      }
      switch item.value {
      case .bool: break
      case .signed(let value):
        guard Int32(exactly: value) != nil else { throw invalid("Integer template arguments must fit in a signed 32-bit value.") }
      case .unsigned(let value):
        guard value <= UInt64(Int32.max) else { throw invalid("Integer template arguments must fit in a signed 32-bit value.") }
      case .dtype: break
      }
    }

    var totalElements = 0
    for input in request.inputs {
      guard let dtype = supportedDType(input.dtype) else { throw invalid("An input dtype is not supported by the Metal command.") }
      let count = try elementCount(input.shape)
      guard count == input.values.count else { throw invalid("Input values must match their declared tensor shape.") }
      totalElements = try addElements(totalElements, count)
      try validateValues(input.values, dtype: dtype)
    }
    for (shape, dtypeName) in zip(request.outputShapes, request.outputDTypes) {
      guard supportedDType(dtypeName) != nil else { throw invalid("An output dtype is not supported by the Metal command.") }
      totalElements = try addElements(totalElements, elementCount(shape))
    }
    guard request.grid.count == 3, request.threadGroup.count == 3,
      request.grid.allSatisfy({ $0 > 0 && $0 <= Int(Int32.max) }),
      request.threadGroup.allSatisfy({ $0 > 0 && $0 <= Int(Int32.max) }) else {
      throw invalid("grid and threadGroup must each contain three positive 32-bit dimensions.")
    }
    _ = try boundedProduct(request.grid, maximum: maximumTensorElements, label: "grid")
    _ = try boundedProduct(request.threadGroup, maximum: maximumThreadgroupThreads, label: "threadGroup")
    if let initValue = request.initValue, !initValue.isFinite || abs(initValue) > Double(Float.greatestFiniteMagnitude) {
      throw invalid("initValue must be a finite Float value.")
    }
    if let timeout = request.timeoutMilliseconds, !(1...maximumTimeoutMilliseconds).contains(timeout) {
      throw invalid("timeoutMilliseconds must be between 1 and 600000.")
    }
  }

  private static func identifier(_ value: String) -> Bool {
    let bytes = Array(value.utf8)
    guard !bytes.isEmpty, bytes.count <= 64 else { return false }
    func letterOrUnderscore(_ byte: UInt8) -> Bool { byte == 95 || (65...90).contains(byte) || (97...122).contains(byte) }
    return letterOrUnderscore(bytes[0]) && bytes.dropFirst().allSatisfy {
      letterOrUnderscore($0) || (48...57).contains($0)
    }
  }

  private static func elementCount(_ shape: [Int]) throws -> Int {
    guard shape.count <= maximumRank else { throw invalid("Tensor rank may not exceed 8.") }
    return try boundedProduct(shape, maximum: maximumTensorElements, label: "tensor")
  }

  private static func boundedProduct(_ dimensions: [Int], maximum: Int, label: String) throws -> Int {
    var count = 1
    for dimension in dimensions {
      guard dimension > 0 else { throw invalid("Tensor dimensions must be positive.") }
      let (next, overflow) = count.multipliedReportingOverflow(by: dimension)
      guard !overflow, next <= maximum else {
        throw invalid("\(label) may contain at most \(maximum) elements.")
      }
      count = next
    }
    return count
  }

  private static func addElements(_ current: Int, _ next: Int) throws -> Int {
    let (sum, overflow) = current.addingReportingOverflow(next)
    guard !overflow, sum <= maximumTensorElements else { throw invalid("Inputs and outputs together may contain at most 250000 elements.") }
    return sum
  }

  private static func validateValues(_ values: [Value], dtype: DType) throws {
    for value in values {
      switch dtype {
      case .bool:
        guard case .bool = value else { throw invalid("Boolean tensors must use true and false JSON values.") }
      case .int8: try requireInteger(value, as: Int8.self)
      case .int16: try requireInteger(value, as: Int16.self)
      case .int32: try requireInteger(value, as: Int32.self)
      case .uint8: try requireInteger(value, as: UInt8.self)
      case .uint16: try requireInteger(value, as: UInt16.self)
      case .uint32: try requireInteger(value, as: UInt32.self)
      case .float16, .bfloat16, .float32:
        switch value {
        case .signed(let number):
          guard Float(number).isFinite else { throw invalid("Floating point input values must fit in Float32.") }
        case .unsigned(let number):
          guard Float(number).isFinite else { throw invalid("Floating point input values must fit in Float32.") }
        case .floating(let number):
          guard Float(number).isFinite else { throw invalid("Floating point input values must fit in Float32.") }
        case .bool: throw invalid("Floating point tensors must use numeric JSON values.")
        }
      default: throw invalid("This dtype is not supported by the Metal command.")
      }
    }
  }

  private static func requireInteger<T: FixedWidthInteger>(_ value: Value, as type: T.Type) throws {
    switch value {
    case .signed(let number):
      guard T(exactly: number) != nil else { throw invalid("An integer tensor value is outside the range of its declared dtype.") }
    case .unsigned(let number):
      guard T(exactly: number) != nil else { throw invalid("An integer tensor value is outside the range of its declared dtype.") }
    case .bool, .floating: throw invalid("Integer tensors must use whole-number JSON values in range.")
    }
  }

}
