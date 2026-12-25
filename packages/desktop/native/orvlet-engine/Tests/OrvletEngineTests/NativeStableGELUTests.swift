// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeStableGELUTests {
  init() { MetalLibraryAnchor.register }
  static var checkpointReference: String? { ProcessInfo.processInfo.environment["ORVLET_SENTENCE_REFERENCE"] }

  private func reference(_ x: Float) -> Double {
    0.5 * Double(x) * Darwin.erfc(-Double(x) / sqrt(2.0))
  }

  @Test func matchesIndependentDoubleReferenceAcrossBoundariesAndNegativeTails() throws {
    try Device.withDefaultDevice(.gpu) {
      var values = (-24_576...24_576).map { Float($0) / 2_048 }
      for boundary in [Float(0), 1, 2, 4, 8].map({ $0 * sqrt(2) }) {
        values += [boundary.nextDown, boundary, boundary.nextUp, -boundary.nextDown, -boundary, -boundary.nextUp]
      }
      values += [-16, 16, -.greatestFiniteMagnitude, .greatestFiniteMagnitude, -0.0]
      let output = try NativeStableGELU.apply(MLXArray(values))
      let actual = output.asArray(Float.self)
      var maximumAbsoluteError = 0.0, maximumRelativeError = 0.0
      for (input, result) in zip(values, actual) {
        let expected = reference(input)
        let error = abs(Double(result) - expected)
        maximumAbsoluteError = max(maximumAbsoluteError, error)
        if abs(expected) > 1e-35 { maximumRelativeError = max(maximumRelativeError, error / abs(expected)) }
        #expect(error <= max(2e-7, abs(expected) * 1e-6), "GELU error at \(input): \(error)")
        if input <= -3 && input >= -12 {
          #expect(error <= abs(expected) * 1e-6, "Negative-tail relative error at \(input)")
        }
      }
      #expect(output.shape == [values.count] && output.dtype == .float32)
      print("[stable GELU] \(values.count) Double references; max absolute \(maximumAbsoluteError), relative \(maximumRelativeError)")
    }
  }

  @Test func preservesTensorShapeStridesAndNonfiniteSemantics() throws {
    try Device.withDefaultDevice(.gpu) {
      let original = MLXArray((0..<105).map { Float($0 - 52) / 7 }).reshaped(3, 5, 7).transposed(2, 0, 1)
      let output = try NativeStableGELU.apply(original)
      #expect(output.shape == original.shape)
      for (input, actual) in zip(original.asArray(Float.self), output.asArray(Float.self)) {
        #expect(abs(Double(actual) - reference(input)) <= max(2e-7, abs(reference(input)) * 1e-6))
      }
      let special = try NativeStableGELU.apply(MLXArray([Float.infinity, -.infinity, .nan])).asArray(Float.self)
      #expect(special[0] == .infinity && special[1] == 0 && special[2].isNaN)
      #expect(throws: (any Error).self) { try NativeStableGELU.apply(MLXArray([1, 2]).asType(.float16)) }
      #expect(throws: (any Error).self) { try NativeStableGELU.apply(MLXArray.zeros([0])) }
    }
    try Device.withDefaultDevice(.cpu) {
      #expect(throws: (any Error).self) { try NativeStableGELU.apply(MLXArray([Float(1)])) }
    }
  }

  @Test func measuresRepresentativeWarmEncoderShapes() throws {
    try Device.withDefaultDevice(.gpu) {
      for shape in [[1, 12, 3_072], [1, 512, 4_096]] {
        let count = shape.reduce(1, *)
        let input = MLXArray((0..<count).map { Float(($0 % 8191) - 4095) / 683 }).reshaped(shape)
        eval(input)
        for stable in [false, true] {
          var elapsed: [Double] = []
          for iteration in 0..<25 {
            let clock = ContinuousClock(), start = clock.now
            let varied = input + Float(iteration) * 1e-7
            let output = try stable ? NativeStableGELU.apply(varied) : gelu(varied)
            eval(output)
            let duration = start.duration(to: clock.now).components
            if iteration >= 5 { elapsed.append(Double(duration.seconds) * 1_000 + Double(duration.attoseconds) / 1e15) }
          }
          elapsed.sort()
          print("[stable GELU] shape \(shape), stable \(stable), warm median milliseconds \(elapsed[elapsed.count / 2])")
        }
      }
    }
  }

  @Test(.enabled(if: NativeStableGELUTests.checkpointReference != nil,
    "Supply ORVLET_SENTENCE_REFERENCE for exact checkpoint identity admission."))
  func checkpointIdentitySeparatesRepairedBertFromOtherEncoderFamilies() async throws {
    let path = try #require(Self.checkpointReference)
    let document = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
    let models = try #require(document["models"] as? [[String: Any]])
    var bertCount = 0, otherCount = 0
    for model in models {
      let folder = URL(fileURLWithPath: try #require(model["checkpoint"] as? String))
      let selection = try await NativeEmbeddingSelection.inspect(folder)
      let revised = selection.choice.identity.pipeline.hasSuffix("/" + NativeStableGELU.pipelineRevision)
      #expect(revised == (selection.bert != nil))
      if revised {
        bertCount += 1
        let current = selection.choice.identity
        var stored = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(current)) as? [String: Any])
        stored["pipeline"] = String(current.pipeline.dropLast(NativeStableGELU.pipelineRevision.count + 1))
        let previous = try JSONDecoder().decode(KnowledgeEmbeddingIdentity.self, from: JSONSerialization.data(withJSONObject: stored))
        #expect(previous != selection.choice.identity, "A prior index must not mix repaired vectors with its old identity")
      } else { otherCount += 1 }
    }
    #expect(bertCount > 0 && otherCount > 0)
    print("[stable GELU] checked identities: \(bertCount) dense BERT, \(otherCount) other encoders")
  }
}
