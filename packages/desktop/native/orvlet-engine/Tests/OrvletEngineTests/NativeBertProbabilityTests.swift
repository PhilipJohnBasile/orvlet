// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeBertProbabilityTests {
  init() { MetalLibraryAnchor.register }
  static var originalReference: String? { ProcessInfo.processInfo.environment["ORVLET_BERT_PROBABILITY_REFERENCE"] }

  private func difference(_ actual: [Float], _ expected: [Double]) throws -> Double {
    #expect(actual.count == expected.count)
    let errors = zip(actual, expected).map { abs(Double($0) - $1) }
    return try #require(errors.max())
  }

  private func explicitNormalization(_ logits: MLXArray) -> MLXArray {
    let shifted = logits - MLX.max(logits)
    let exponential = exp(shifted)
    return exponential / MLX.sum(exponential)
  }

  @Test func fullVocabularyNormalizationMatchesIndependentDoubleReference() throws {
    try Device.withDefaultDevice(.gpu) {
      var values = (0..<28_996).map { Float(($0 % 2_051) - 1_025) / 85 }
      values[2_123] = 18.25
      let maximum = Double(try #require(values.max()))
      let exponential = values.map { Darwin.exp(Double($0) - maximum) }
      let total = exponential.reduce(0, +)
      let expected = exponential.map { $0 / total }
      let input = MLXArray(values)
      let production = softmax(input, axis: -1)
      let productionError = try difference(production.asArray(Float.self), expected)
      #expect(production.shape == [28_996] && production.dtype == .float32)
      #expect(productionError <= 0.00001)
      let output = explicitNormalization(input)
      let actual = output.asArray(Float.self)
      let error = try difference(actual, expected)
      #expect(output.shape == [28_996] && output.dtype == .float32)
      #expect(error <= 0.00001)
      #expect(abs(actual.reduce(0.0, { $0 + Double($1) }) - 1) <= 0.00001)
      print("[BERT probability] synthetic full vocabulary; production default GPU normalization maximum error \(productionError), explicit \(error)")
    }
  }

  @Test(.enabled(if: NativeBertProbabilityTests.originalReference != nil,
    "Supply the one-input original CPU receipt to isolate exact BERT probability and GELU math."))
  func separatesOriginalLogitNormalizationFromHeadGELU() throws {
    let path = try #require(Self.originalReference)
    let document = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
    #expect(document["rank"] as? Int == 113)
    #expect(document["repository"] as? String == "google-bert/bert-base-cased")
    #expect(document["revision"] as? String == "cd5ef92a9fb2f889e972770a36d4ed042daf221e")
    let identity = try #require(document["reference"] as? [String: Any])
    #expect(identity["device"] as? String == "cpu" && identity["dtype"] as? String == "float32")
    let logits = try #require(document["logits"] as? [Double])
    let expected = try #require(document["probabilities"] as? [Double])
    let dense = try #require(document["denseInput"] as? [Double])
    let expectedGELU = try #require(document["geluOutput"] as? [Double])
    #expect(logits.count == 28_996 && expected.count == 28_996)
    #expect(dense.count == 768 && expectedGELU.count == 768)
    let finite = (logits + expected + dense + expectedGELU).allSatisfy { $0.isFinite }
    #expect(finite)
    try Device.withDefaultDevice(.gpu) {
      let input = MLXArray(logits.map(Float.init))
      let ordinary = softmax(input, axis: -1).asArray(Float.self)
      let precise = softmax(input, axis: -1, precise: true).asArray(Float.self)
      let explicit = explicitNormalization(input).asArray(Float.self)
      let ordinaryError = try difference(ordinary, expected)
      let preciseError = try difference(precise, expected)
      let explicitError = try difference(explicit, expected)
      #expect(explicitError <= 0.00001, "The original numerical tolerance is unchanged")
      #expect(ordinary == precise, "Pinned float32 Metal softmax uses the same kernel and accumulator in both modes")
      let activationInput = MLXArray(dense.map(Float.init))
      let ordinaryGELU = gelu(activationInput).asArray(Float.self)
      let stableGELU = try NativeStableGELU.apply(activationInput).asArray(Float.self)
      let ordinaryGELUError = try difference(ordinaryGELU, expectedGELU)
      let stableGELUError = try difference(stableGELU, expectedGELU)
      #expect(stableGELUError <= 0.00001)
      print("[BERT probability] original 28,996 CPU logits; default \(ordinaryError), precise \(preciseError), explicit \(explicitError); Paris expected \(expected[2_123]), default \(ordinary[2_123]), precise \(precise[2_123]), explicit \(explicit[2_123])")
      print("[BERT probability] original 768 head inputs; default GELU \(ordinaryGELUError), stable GELU \(stableGELUError)")
    }
  }
}
