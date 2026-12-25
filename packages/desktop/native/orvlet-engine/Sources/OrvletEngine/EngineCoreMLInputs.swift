// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreFoundation
import CoreML
import Foundation

/// Reads user-supplied prediction inputs without copying their values or paths into a receipt.
struct EngineCoreMLInputs {
  static let maximumDocumentBytes = 32 * 1024 * 1024
  static let maximumFeatures = 256
  static let maximumArrayElements = 16_777_216

  let features: [String: Any]

  init(path: URL) throws {
    guard path.isFileURL,
      let attributes = try? FileManager.default.attributesOfItem(atPath: path.path),
      let size = attributes[.size] as? NSNumber, size.intValue <= Self.maximumDocumentBytes
    else {
      throw CoreFailure(
        code: "invalid_input",
        message: "The input JSON must be a readable file no larger than 32 MiB.")
    }
    let values = try Data(contentsOf: path, options: [.mappedIfSafe])
    guard values.count <= Self.maximumDocumentBytes else {
      throw CoreFailure(code: "invalid_input", message: "The input JSON exceeds 32 MiB.")
    }
    guard let root = try JSONSerialization.jsonObject(with: values) as? [String: Any],
      Set(root.keys) == ["features"], let features = root["features"] as? [String: Any],
      features.count <= Self.maximumFeatures
    else {
      throw CoreFailure(
        code: "invalid_input",
        message:
          "The input JSON must contain only a features object with at most 256 named values.")
    }
    self.features = features
  }

  func provider(for model: MLModel) throws -> MLDictionaryFeatureProvider {
    let descriptions = model.modelDescription.inputDescriptionsByName
    let unknown = Set(features.keys).subtracting(descriptions.keys)
    guard unknown.isEmpty else {
      throw invalid(
        "The input names an unknown model feature: \(unknown.sorted().first ?? "unknown").")
    }
    for description in descriptions.values
    where !description.isOptional && features[description.name] == nil {
      throw invalid("The input is missing the required model feature '\(description.name)'.")
    }
    var values: [String: MLFeatureValue] = [:]
    for (name, raw) in features {
      guard let description = descriptions[name] else { continue }
      let value = try featureValue(raw, description: description)
      guard description.isAllowedValue(value) else {
        throw invalid("The supplied value does not satisfy model feature '\(name)'.")
      }
      values[name] = value
    }
    return try MLDictionaryFeatureProvider(dictionary: values)
  }

  private func featureValue(_ raw: Any, description: MLFeatureDescription) throws -> MLFeatureValue
  {
    switch description.type {
    case .int64:
      guard let number = numeric(raw), let value = exactInt64(number) else {
        throw invalid("Feature '\(description.name)' needs an integer value.")
      }
      return MLFeatureValue(int64: value)
    case .double:
      guard let number = numeric(raw), number.doubleValue.isFinite else {
        throw invalid("Feature '\(description.name)' needs a finite number.")
      }
      return MLFeatureValue(double: number.doubleValue)
    case .string:
      guard let value = raw as? String else {
        throw invalid("Feature '\(description.name)' needs a string value.")
      }
      return MLFeatureValue(string: value)
    case .image:
      guard let path = raw as? String, path.hasPrefix("/"),
        FileManager.default.isReadableFile(atPath: path),
        let constraint = description.imageConstraint
      else {
        throw invalid(
          "Feature '\(description.name)' needs an absolute path to a readable image file.")
      }
      return try MLFeatureValue(
        imageAt: URL(fileURLWithPath: path), constraint: constraint, options: nil)
    case .multiArray:
      return try multiArray(raw, description: description)
    default:
      throw invalid(
        "Feature '\(description.name)' uses an unsupported Core ML input type '\(description.type)'."
      )
    }
  }

  private func multiArray(_ raw: Any, description: MLFeatureDescription) throws -> MLFeatureValue {
    guard let object = raw as? [String: Any], Set(object.keys) == ["shape", "values"],
      let rawShape = object["shape"] as? [Any], let rawValues = object["values"] as? [Any],
      !rawShape.isEmpty, let constraint = description.multiArrayConstraint
    else {
      throw invalid("Feature '\(description.name)' needs {\"shape\":[...],\"values\":[...]}.")
    }
    let shape = try rawShape.map { item -> Int in
      guard let number = numeric(item), let value = Int(exactly: number.doubleValue), value > 0
      else {
        throw invalid("Feature '\(description.name)' has an invalid multi-array shape.")
      }
      return value
    }
    var elementCount = 1
    for dimension in shape {
      let (next, overflow) = elementCount.multipliedReportingOverflow(by: dimension)
      guard !overflow, next <= Self.maximumArrayElements else {
        throw invalid("Feature '\(description.name)' exceeds the multi-array element limit.")
      }
      elementCount = next
    }
    guard rawValues.count == elementCount else {
      throw invalid(
        "Feature '\(description.name)' has \(rawValues.count) values for a shape requiring \(elementCount)."
      )
    }
    let numbers = try rawValues.map { item -> NSNumber in
      guard let number = numeric(item), number.doubleValue.isFinite else {
        throw invalid(
          "Feature '\(description.name)' contains a non-numeric or non-finite array value.")
      }
      switch constraint.dataType {
      case .int32:
        guard Int32(exactly: number.doubleValue) != nil else {
          throw invalid(
            "Feature '\(description.name)' contains a value outside its int32 data type.")
        }
      case .int8:
        guard Int8(exactly: number.doubleValue) != nil else {
          throw invalid(
            "Feature '\(description.name)' contains a value outside its int8 data type.")
        }
      case .float16:
        guard Float16(number.doubleValue).isFinite else {
          throw invalid(
            "Feature '\(description.name)' contains a value outside its float16 data type.")
        }
      case .float32:
        guard Float(number.doubleValue).isFinite else {
          throw invalid(
            "Feature '\(description.name)' contains a value outside its float32 data type.")
        }
      case .double:
        break
      @unknown default:
        throw invalid("Feature '\(description.name)' uses an unsupported multi-array data type.")
      }
      return number
    }
    let array = try MLMultiArray(
      shape: shape.map(NSNumber.init(value:)), dataType: constraint.dataType)
    for (index, number) in numbers.enumerated() { array[index] = number }
    return MLFeatureValue(multiArray: array)
  }

  private func numeric(_ value: Any) -> NSNumber? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
      return nil
    }
    return number
  }

  private func exactInt64(_ number: NSNumber) -> Int64? {
    if let value = Int64(number.stringValue) { return value }
    let double = number.doubleValue
    guard double.isFinite, abs(double) <= 9_007_199_254_740_992 else { return nil }
    return Int64(exactly: double)
  }

  private func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}
