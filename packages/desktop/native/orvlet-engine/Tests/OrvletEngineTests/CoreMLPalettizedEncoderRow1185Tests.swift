// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1185 (specs/coreml-palettization-row-1185.md): a folder the Core ML palettization job
/// installed reloads through the Engine's Core ML sentence-encoder contract (row 1122), and its
/// vectors on the job's held-out sentences agree with the job's own report. Enabled only when
/// ORVLET_ROW1185_PALETTIZED_DIR names such a folder (receipt 1185-coreml-palettize-20261024).
struct CoreMLPalettizedEncoderRow1185Tests {
  private static var folder: String? { ProcessInfo.processInfo.environment["ORVLET_ROW1185_PALETTIZED_DIR"] }

  private static func cosine(_ left: [Double], _ right: [Double]) -> Double {
    var dot = 0.0, l = 0.0, r = 0.0
    for (a, b) in zip(left, right) { dot += a * b; l += a * a; r += b * b }
    return dot / max(1e-12, (l * r).squareRoot())
  }

  @Test(.enabled(if: folder != nil))
  func aPalettizedEncoderReloadsThroughTheEngineAndMatchesItsReport() async throws {
    MetalLibraryAnchor.register
    let folder = URL(fileURLWithPath: try #require(Self.folder), isDirectory: true)
    let report = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf:
      folder.appendingPathComponent("palettization.json"))) as? [String: Any])
    let final = try #require((report["trainingAware"] ?? report["ptq"]) as? [String: Any])
    let quality = try #require(final["holdoutQuality"] as? [String: Any])
    let reportedMean = try #require(quality["meanCosineToFp32"] as? Double)
    let reportedMin = try #require(quality["minCosineToFp32"] as? Double)
    let lookupTables = (final["lookupTableOperations"] as? [String: Int] ?? [:]).values.reduce(0, +)
    #expect(lookupTables > 0, "the artifact holds lookup tables")
    let reference = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf:
      folder.appendingPathComponent("holdout-reference.json"))) as? [String: Any])
    let items = try #require(reference["items"] as? [[String: Any]])
    #expect(!items.isEmpty)

    let selection = try await NativeEmbeddingSelection.inspect(folder)
    #expect(selection.choice.backend == .coreML)
    let model = try await NativeEmbeddingModel.load(selection, core: EngineGovernor(observeSystem: false))
    let plan = try #require(model.computePlanReport)
    #expect(plan.modelStructure == "program")
    var cosines: [Double] = []
    for item in items {
      let text = try #require(item["text"] as? String)
      let expected = try #require(item["vector"] as? [Double])
      let value = try #require(try await model.encode(text))
      #expect(value.vector.count == expected.count)
      cosines.append(Self.cosine(value.vector, expected))
    }
    let mean = cosines.reduce(0, +) / Double(cosines.count)
    let minimum = cosines.min() ?? 0
    // The report's held-out numbers were measured with coremltools on the same compiled program;
    // the Engine's Core ML path must reproduce them (fp16 arithmetic differences only).
    #expect(abs(mean - reportedMean) <= 0.005, "engine mean \(mean) vs report \(reportedMean)")
    #expect(minimum >= reportedMin - 0.005, "engine min \(minimum) vs report \(reportedMin)")
    let summary = try JSONSerialization.data(withJSONObject: [
      "folder": folder.lastPathComponent, "items": cosines.count, "engineMeanCosineToFp32": mean,
      "engineMinCosineToFp32": minimum, "reportMeanCosineToFp32": reportedMean, "reportMinCosineToFp32": reportedMin,
      "neuralEnginePreferredOperations": plan.neuralEnginePreferredOperations, "modelStructure": plan.modelStructure,
    ] as [String: Any], options: [.sortedKeys])
    print("row1185-engine-reload " + String(decoding: summary, as: UTF8.self))
  }
}
