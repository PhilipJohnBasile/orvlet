// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import Testing
@testable import OrvletEngine

private struct DraftFileEvidence: Codable, Equatable {
  let bytes: Int
  let sha256: String
}
private struct DraftTensorEvidence: Codable {
  let arrays: Int
  let bytes: Int
  let packedBytes: Int
  let packedSHA256: String
}

/// An opt-in fixture producer, never an application model migration or download path.
@Suite(.serialized) struct DerivedDraftFixtureTests {
  @Test func createExplicitLossyTwoBitDraftInNewDirectory() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let sourcePath = environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"],
      let destinationPath = environment["ORVLET_ENGINE_DERIVED_DRAFT_OUTPUT"] else {
      print("skipped: derived draft creation needs explicit source and new destination paths")
      return
    }
    let source = URL(fileURLWithPath: sourcePath).resolvingSymlinksInPath()
    let destination = URL(fileURLWithPath: destinationPath).standardizedFileURL
    let allowed = URL(fileURLWithPath: "/private/tmp/orvlet-parity-fixtures").resolvingSymlinksInPath()
    let parent = destination.deletingLastPathComponent().resolvingSymlinksInPath()
    try #require(parent.path == allowed.path, "Use a new direct child of the approved fixture root")
    try #require(!FileManager.default.fileExists(atPath: destination.path), "Never overwrite a fixture")
    MetalLibraryAnchor.register
    let sourceFiles = try Self.files(source)
    let main = try await LocalMLXModel.inspect(source)
    try #require(main.weightsBytes <= 1 << 30)
    var config = try #require(JSONSerialization.jsonObject(with: Data(contentsOf:
      source.appendingPathComponent("config.json"))) as? [String: Any])
    for key in ["quantization", "quantization_config"] {
      var quantization = try #require(config[key] as? [String: Any])
      try #require(quantization["bits"] as? Int == 4 && quantization["group_size"] as? Int == 64)
      try #require(Set(quantization.keys).isSubset(of: ["bits", "group_size", "mode"]))
      try #require(quantization["mode"] == nil || quantization["mode"] as? String == "affine")
      quantization["bits"] = 2
      config[key] = quantization
    }
    let weightsName = "model.safetensors"
    try #require(sourceFiles.keys.filter { $0.hasSuffix(".safetensors") } == [weightsName])
    let input = try MLX.loadArrays(url: source.appendingPathComponent(weightsName))
    let before = Self.tensors(input)
    var output = input
    var converted: [String] = []
    let started = ContinuousClock.now
    for name in input.keys.sorted() where name.hasSuffix(".weight") && input[name]?.dtype == .uint32 {
      try autoreleasepool {
        let prefix = String(name.dropLast(".weight".count))
        let weight = try #require(input[name])
        let scales = try #require(input[prefix + ".scales"])
        let biases = try #require(input[prefix + ".biases"])
        let approximation = MLX.dequantized(weight, scales: scales, biases: biases,
          groupSize: 64, bits: 4, mode: .affine)
        let result = MLX.quantized(approximation, groupSize: 64, bits: 2, mode: .affine)
        let newBiases = try #require(result.biases)
        eval(result.wq, result.scales, newBiases)
        output[name] = result.wq
        output[prefix + ".scales"] = result.scales
        output[prefix + ".biases"] = newBiases
        converted.append(prefix)
      }
    }
    let duration = started.duration(to: ContinuousClock.now).components
    let after = Self.tensors(output)
    try #require(!converted.isEmpty && after.packedBytes * 2 == before.packedBytes)
    try #require(after.packedSHA256 != before.packedSHA256 && after.bytes < before.bytes)
    try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: false)
    let rewritten: Set<String> = ["config.json", weightsName, "model.safetensors.index.json"]
    for name in sourceFiles.keys where !rewritten.contains(name) {
      try FileManager.default.copyItem(at: source.appendingPathComponent(name),
        to: destination.appendingPathComponent(name))
    }
    try JSONSerialization.data(withJSONObject: config, options: [.prettyPrinted, .sortedKeys])
      .write(to: destination.appendingPathComponent("config.json"), options: .atomic)
    try MLX.save(arrays: output, metadata: ["format": "mlx"], url: destination.appendingPathComponent(weightsName))
    let index: [String: Any] = ["metadata": ["total_size": after.bytes],
      "weight_map": Dictionary(uniqueKeysWithValues: output.keys.map { ($0, weightsName) })]
    try JSONSerialization.data(withJSONObject: index, options: [.prettyPrinted, .sortedKeys])
      .write(to: destination.appendingPathComponent("model.safetensors.index.json"), options: .atomic)
    let resultFiles = try Self.files(destination)
    try #require(try Self.files(source) == sourceFiles, "Source files must remain byte-identical")
    for name in sourceFiles.keys where !rewritten.contains(name) {
      try #require(resultFiles[name] == sourceFiles[name], "Metadata/tokenizer/attribution must be byte-identical")
    }
    let draft = try await LocalMLXModel.inspect(destination)
    try NativeDraftModel.check(draft, main: main, precision: .float16)
    try #require(draft.identity != main.identity && draft.weightsBytes < main.weightsBytes)
    let package = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Package.resolved")
    let pins = try JSONSerialization.jsonObject(with: Data(contentsOf: package))
    let encoder = JSONEncoder()
    func json<T: Encodable>(_ value: T) throws -> Any { try JSONSerialization.jsonObject(with: encoder.encode(value)) }
    let receipt: [String: Any] = [
      "recipe": "Lossy affine 4-bit -> dequantized approximation -> affine 2-bit, group size 64; not original full precision",
      "source": source.path, "destination": destination.path, "sourceIdentity": main.identity,
      "draftIdentity": draft.identity, "nativeDraftCompatibilityPassed": true,
      "sourceFiles": try json(sourceFiles), "outputFiles": try json(resultFiles),
      "sourceTensors": try json(before), "outputTensors": try json(after), "convertedModules": converted,
      "sourceWeightArtifactBytes": main.weightsBytes, "draftWeightArtifactBytes": draft.weightsBytes,
      "conversionMilliseconds": Double(duration.seconds) * 1000 + Double(duration.attoseconds) / 1e15,
      "packagePins": pins,
      "scope": "Fixture creation and native compatibility only; no generation, quality or speed claim"
    ]
    let receiptURL = destination.appendingPathComponent("derived-draft-receipt.json")
    try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys]).write(to: receiptURL)
    for name in try FileManager.default.contentsOfDirectory(atPath: destination.path) {
      try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: destination.appendingPathComponent(name).path)
    }
    try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: destination.path)
    print("Derived draft receipt: \(receiptURL.path)")
  }

  private static func files(_ directory: URL) throws -> [String: DraftFileEvidence] {
    var result: [String: DraftFileEvidence] = [:]
    for url in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey]) {
      let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
      try #require(values.isRegularFile == true && values.isSymbolicLink != true)
      let file = try FileHandle(forReadingFrom: url)
      defer { try? file.close() }
      var digest = SHA256(), bytes = 0
      while let data = try file.read(upToCount: 4 << 20), !data.isEmpty {
        bytes += data.count; digest.update(data: data)
      }
      result[url.lastPathComponent] = .init(bytes: bytes, sha256: digest.finalize().map { String(format: "%02x", $0) }.joined())
    }
    return result
  }

  private static func tensors(_ arrays: [String: MLXArray]) -> DraftTensorEvidence {
    var digest = SHA256(), packed = 0
    for name in arrays.keys.sorted() {
      let array = arrays[name]!
      if array.dtype == .uint32 {
        packed += array.nbytes
        digest.update(data: Data((name + "\0" + String(describing: array.shape) + "\0").utf8))
        digest.update(data: array.asData(access: .copy).data)
      }
    }
    return .init(arrays: arrays.count, bytes: arrays.values.reduce(0) { $0 + $1.nbytes },
      packedBytes: packed, packedSHA256: digest.finalize().map { String(format: "%02x", $0) }.joined())
  }
}
