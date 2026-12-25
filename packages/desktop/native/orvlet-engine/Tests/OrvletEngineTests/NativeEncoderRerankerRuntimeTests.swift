// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeEncoderRerankerRuntimeTests {
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_BERT_RERANK_CHECKPOINT"] != nil))
  func exactCheckpointMatchesIndependentCPUReferenceAndCapturesMetal() async throws {
    let environment = ProcessInfo.processInfo.environment
    let directory = URL(fileURLWithPath: try #require(environment["ORVLET_BERT_RERANK_CHECKPOINT"]), isDirectory: true)
    let referenceURL = URL(fileURLWithPath: try #require(environment["ORVLET_BERT_RERANK_REFERENCE"]))
    let output = URL(fileURLWithPath: try #require(environment["ORVLET_BERT_RERANK_OUTPUT"]), isDirectory: true)
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
    let reference = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: referenceURL)) as? [String: Any])
    let cases = try #require(reference["cases"] as? [[String: Any]])
    let tolerance = try #require(reference["tolerance"] as? Double)
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: directory)
    for entry in cases {
      let query = try #require(entry["query"] as? String)
      let documents = try #require(entry["documents"] as? [String])
      let referenceTokens = try #require(entry["tokenIDs"] as? [[Int]])
      let nativeTokens = try documents.map { document in
        try NativeEncoderReranker.pair(query: tokenizer.encode(text: query, addSpecialTokens: false),
          document: tokenizer.encode(text: document, addSpecialTokens: false),
          boundaries: tokenizer.encode(text: "", addSpecialTokens: true), maximum: 512, vocabulary: 30522).ids
      }
      try JSONSerialization.data(withJSONObject: ["query": query, "native": nativeTokens, "reference": referenceTokens], options: [.prettyPrinted])
        .write(to: output.appendingPathComponent("tokenizer-\(resultsSafeName(query)).json"))
      #expect(nativeTokens == referenceTokens)
    }
    let governor = EngineGovernor(observeSystem: false)
    let owner = NativeQwenReranker(governor: governor)
    let trace = output.appendingPathComponent("bert.gputrace")
    var results: [[String: Any]] = []
    for (index, entry) in cases.enumerated() {
      let query = try #require(entry["query"] as? String)
      let documents = try #require(entry["documents"] as? [String])
      let expected = try #require(entry["logits"] as? [Double])
      if index == 0 { GPU.startCapture(url: trace) }
      let start = ContinuousClock.now
      let actual: NativeQwenRerankResult
      do {
        actual = try await owner.rerank(model: NativeEncoderReranker.prefix + directory.path,
          query: query, documents: documents, instruction: nil)
      } catch {
        if index == 0 { GPU.stopCapture(url: trace) }
        throw error
      }
      if index == 0 { GPU.stopCapture(url: trace) }
      let seconds = Double(NativeEmbeddingInputPolicy.nanoseconds(ContinuousClock.now - start)) / 1e9
      #expect(actual.scoring == .bertLogit && actual.scores.count == expected.count)
      #expect(actual.promptTokens == entry["promptTokens"] as? Int)
      let differences = zip(actual.scores, expected).map { abs($0 - $1) }
      #expect((differences.max() ?? .infinity) <= tolerance)
      #expect(governor.reservedBytes == 0)
      results.append(["query": query, "scores": actual.scores, "maximumAbsoluteError": differences.max() ?? 0,
        "endToEndSeconds": seconds, "mlxPeakMemoryBytes": Memory.peakMemory,
        "governorReservedBytesAfter": governor.reservedBytes])
    }
    #expect(FileManager.default.fileExists(atPath: trace.path))
    // Cancel a real checkpoint request after it has reserved model memory.
    let request = Task {
      try await owner.rerank(model: NativeEncoderReranker.prefix + directory.path,
        query: "Which document discusses a city?", documents: Array(repeating: String(repeating: "city ", count: 100), count: 64), instruction: nil)
    }
    for _ in 0..<600 where governor.reservedBytes == 0 {
      try await Task.sleep(for: .milliseconds(10))
    }
    #expect(governor.reservedBytes > 0)
    request.cancel()
    do { _ = try await request.value; Issue.record("The cancelled native checkpoint request completed.") }
    catch is CancellationError { }
    catch { Issue.record("Cancellation produced a different failure: \(error)") }
    #expect(governor.reservedBytes == 0)
    let repeated = try await owner.rerank(model: NativeEncoderReranker.prefix + directory.path,
      query: "What do bees make?", documents: ["Bees make honey.", "Fish swim."], instruction: nil)
    #expect(repeated.scores[0] > repeated.scores[1] && governor.reservedBytes == 0)
    let report: [String: Any] = ["repository": reference["repository"] ?? "", "revision": reference["revision"] ?? "",
      "hardware": MTLCreateSystemDefaultDevice()?.name ?? "unavailable", "physicalMemoryBytes": ProcessInfo.processInfo.physicalMemory,
      "system": ProcessInfo.processInfo.operatingSystemVersionString, "cases": results,
      "metalCapture": trace.path, "cancelledAfterMemoryAdmission": true, "repeatAfterCancellation": true,
      "scope": "Exact native encoder execution, independent numerical reference, Metal capture and cancellation. Real application acceptance is separate."]
    try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
      .write(to: output.appendingPathComponent("receipt.json"))
  }

  private func resultsSafeName(_ query: String) -> String {
    String(query.filter { $0.isLetter || $0.isNumber }.prefix(32))
  }
}
