// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import XCTest
@testable import OrvletEngine

/// Original end-to-end token generation. App admission, lifecycle and UI remain separate gates.
final class NativeT5OriginalGenerationTests: XCTestCase {
  override func setUp() { super.setUp(); MetalLibraryAnchor.register }
  struct Failure: Error { let message: String }
  static func require(_ value: Bool, _ message: String) throws { if !value { throw Failure(message: message) } }
  static func unwrap<T>(_ value: T?) throws -> T { guard let value else { throw Failure(message: "Missing required generation fixture field.") }; return value }
  static func sha(_ url: URL) throws -> String {
    let resource = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
    try require(resource.isRegularFile == true && resource.isSymbolicLink != true,
      "Generation bindings require regular files without symbolic links.")
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    var digest = SHA256()
    while let chunk = try file.read(upToCount: 1 << 20), !chunk.isEmpty { digest.update(data: chunk) }
    return digest.finalize().map { String(format: "%02x", $0) }.joined()
  }
  static func json(_ url: URL) throws -> [String: Any] { try unwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]) }

  func testEmptyBuildArtifactsRemainBoundWithoutAdmittingEmptyCheckpoints() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: directory) }
    let artifact = directory.appendingPathComponent("CodeSignature")
    try Data().write(to: artifact)
    XCTAssertEqual(try Self.sha(artifact), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
    XCTAssertThrowsError(try NativeT5Checkpoint.pin(artifact, checkCancellation: {}))
    let link = directory.appendingPathComponent("alias")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: artifact)
    XCTAssertThrowsError(try Self.sha(link))
    XCTAssertThrowsError(try Self.sha(directory))
  }

  func testOriginalGreedyAndFourBeamGeneration() throws {
    let environment = ProcessInfo.processInfo.environment
    guard let fixturePath = environment["ORVLET_T5_GENERATION_MANIFEST"] else { throw XCTSkip("Requires frozen original task policies and exact model fixtures.") }
    let url = URL(fileURLWithPath: fixturePath)
    let expectedSHA = try Self.unwrap(environment["ORVLET_T5_GENERATION_MANIFEST_SHA256"])
    try Self.require(try Self.sha(url) == expectedSHA, "Generation manifest differs.")
    let plan = try Self.json(url)
    try Self.require(plan["generationCases"] as? Int == 44 && plan["componentBoundUnchanged"] as? Double == 0.001
      && plan["modelExecution"] as? Bool == false && plan["acceptanceClaim"] as? Bool == false, "Generation scope differs.")
    let root = URL(fileURLWithPath: try Self.unwrap(environment["ORVLET_T5_SOURCE_ROOT"]))
    var pins = try Self.unwrap(plan["pins"] as? [[String: String]])
    pins.append(["path": url.path, "sha256": expectedSHA])
    for (relative, hash) in try Self.unwrap(plan["sourceTargets"] as? [String: String]) {
      try Self.require(!relative.hasPrefix("/") && !relative.split(separator: "/").contains(".."), "Invalid source target.")
      pins.append(["path": root.appendingPathComponent(relative).path, "sha256": hash])
    }
    pins.append(["path": #filePath, "sha256": try Self.unwrap(environment["ORVLET_T5_GENERATION_TEST_SHA256"])])
    func checkPins() throws {
      for pin in pins { try Self.require(try Self.sha(URL(fileURLWithPath: Self.unwrap(pin["path"]))) == Self.unwrap(pin["sha256"]), "Generation source/model/fixture pin differs.") }
    }
    try checkPins()
    try Self.require(environment["ORVLET_T5_DEVICE"] == "gpu" && environment["MLX_ENABLE_TF32"] == "0", "Original F32 GPU request is required.")
    let output = URL(fileURLWithPath: try Self.unwrap(environment["ORVLET_T5_GENERATION_OUTPUT"])).resolvingSymlinksInPath()
    try Self.require(output.path.hasPrefix("/private/tmp/") && !FileManager.default.fileExists(atPath: output.path), "Use a fresh private output directory.")
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: false)
    let original = try Self.json(URL(fileURLWithPath: Self.unwrap(plan["originalManifest"] as? String)))
    let originalModels = try Self.unwrap(original["models"] as? [[String: Any]])
    let bindings = try Self.unwrap(plan["models"] as? [[String: Any]])
    try Self.require(bindings.compactMap { $0["rank"] as? Int } == [9, 824, 368, 1190, 175, 1787]
      && originalModels.compactMap { $0["rank"] as? Int } == [9, 824, 368, 1190, 175, 1787], "Six original checkpoint order differs.")
    var results: [[String: Any]] = []
    var failure: String?
    do {
      try Device.withDefaultDevice(.gpu) {
        for binding in bindings {
          let rank = try Self.unwrap(binding["rank"] as? Int)
          let directory = URL(fileURLWithPath: try Self.unwrap(binding["directory"] as? String))
          let originals = try Self.unwrap(originalModels.first { $0["rank"] as? Int == rank }?["cases"] as? [[String: Any]])
          let cases = try Self.unwrap(Self.json(URL(fileURLWithPath: Self.unwrap(binding["cases"] as? String)))["cases"] as? [[String: Any]])
          let checkpoint = try NativeT5Checkpoint.inspect(directory: directory, checkCancellation: {})
          let model = try NativeT5Model(admitted: checkpoint, checkCancellation: {})
          for sample in cases {
            let name = try Self.unwrap(sample["name"] as? String)
            let generation = try Self.unwrap(originals.first(where: { $0["name"] as? String == name })?["generation"] as? [String: Any])
            let resolved = try NativeT5GenerationPolicy.resolve(configuration: checkpoint.configuration,
              generation: checkpoint.generation, task: sample["originalTask"] as? String, geometry: checkpoint.geometry)
            let policy = resolved.policy
            let requestText = try Self.unwrap(sample["requestText"] as? String)
            let sourceText = try Self.unwrap(sample["sourceText"] as? String)
            try Self.require(resolved.prefix + requestText == sourceText, "Original task prefix must be applied exactly once.")
            let expectedPolicy = try Self.unwrap(generation["effectiveOriginalGenerationConfig"] as? [String: Any])
            let actualPolicy: [String: Any] = ["max_length": policy.maximumLength, "min_length": policy.minimumLength,
              "num_beams": policy.beams, "early_stopping": policy.earlyStopping, "length_penalty": Double(policy.lengthPenalty),
              "no_repeat_ngram_size": policy.noRepeatNGram, "decoder_start_token_id": policy.start,
              "eos_token_id": policy.eos, "pad_token_id": policy.pad]
            let expectedFields = expectedPolicy.filter { actualPolicy[$0.key] != nil }
            let policyEqual = NSDictionary(dictionary: actualPolicy).isEqual(to: expectedFields)
            let expectedInput = try Self.unwrap(sample["input_ids"] as? [Int]).map(Int32.init)
            let input = try model.tokenizer.encode(sourceText)
            try Self.require(input == expectedInput, "Original input tokens differ; generation may not proceed with substitute input.")
            let hidden = try model.core.encoderHidden(input)
            let started = Date()
            let generated = try NativeT5Generation.generate(policy: policy, vocabulary: checkpoint.geometry.vocabulary, checkCancellation: {}) {
              try model.core.nextLogProbabilities($0, encoderHidden: hidden, checkCancellation: {})
            }
            let sequences = try Self.unwrap(generation["sequences"] as? [[Int]])
            let expectedTokens = try Self.unwrap(sequences.first).map(Int32.init)
            let actualText = try model.tokenizer.decode(generated.tokens, cleanUpTokenizationSpaces: false)
            let expectedText = try Self.unwrap(generation["decoded"] as? String)
            let passed = generated.tokens == expectedTokens && actualText == expectedText && policyEqual
            results.append(["rank": rank, "case": name, "beams": policy.beams, "passed": passed,
              "inputTokensEqual": true, "originalPolicyEqual": policyEqual, "actualPolicy": actualPolicy, "expectedPolicy": expectedFields, "actualTokenIDs": generated.tokens.map(Int.init), "expectedTokenIDs": expectedTokens.map(Int.init),
              "actualText": actualText, "expectedText": expectedText, "stoppedByEOS": generated.stoppedByEOS,
              "elapsedSeconds": Date().timeIntervalSince(started)])
          }
          try checkpoint.verifyUnchanged(checkCancellation: {})
        }
      }
      try checkPins()
    } catch { failure = String(describing: error) }
    let passed = failure == nil && results.count == 44 && results.allSatisfy { $0["passed"] as? Bool == true }
    let receipt: [String: Any] = ["generationScopePassed": passed, "cases": results.count, "results": results,
      "failure": failure as Any? ?? NSNull(), "componentToleranceChanged": false, "deviceRequested": "gpu",
      "appAcceptance": false, "hardwareAttributionClaim": false,
      "scope": "Original exact generated token IDs and decoded outputs only; lifecycle, public route and installed app acceptance remain separate."]
    try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys]).write(to: output.appendingPathComponent("receipt.json"))
    try Self.require(passed, "Original T5 generation differs; inspect the retained receipt.")
  }
}
