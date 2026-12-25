// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing

@testable import OrvletEngine

@Suite struct CoreMLProfilerTests {
  @Test func parsesDefaultAndExplicitSamplingSettings() throws {
    let defaults = try EngineCoreMLProfiler.Options.parse([
      "--model", "/tmp/demo.mlpackage", "--input", "/tmp/inputs.json",
    ])
    #expect(defaults.warmups == 2)
    #expect(defaults.runs == 5)
    #expect(defaults.output == nil)

    let explicit = try EngineCoreMLProfiler.Options.parse([
      "--model", "/tmp/demo.mlmodelc", "--input", "/tmp/inputs.json", "--warmups", "0", "--runs",
      "10",
      "--output", "/tmp/report.json",
    ])
    #expect(explicit.warmups == 0)
    #expect(explicit.runs == 10)
    #expect(explicit.output?.path == "/tmp/report.json")
  }

  @Test func refusesInvalidAndDestructiveOptions() throws {
    #expect(throws: CoreFailure.self) {
      try EngineCoreMLProfiler.Options.parse([
        "--model", "relative.mlmodel", "--input", "/tmp/inputs.json",
      ])
    }
    #expect(throws: CoreFailure.self) {
      try EngineCoreMLProfiler.Options.parse([
        "--model", "/tmp/demo.gguf", "--input", "/tmp/inputs.json",
      ])
    }
    #expect(throws: CoreFailure.self) {
      try EngineCoreMLProfiler.Options.parse([
        "--model", "/tmp/demo.mlmodel", "--input", "/tmp/inputs.json", "--runs", "0",
      ])
    }
    #expect(throws: CoreFailure.self) {
      try EngineCoreMLProfiler.Options.parse([
        "--model", "/tmp/demo.mlmodel", "--input", "/tmp/inputs.json", "--runs", "3", "--runs", "4",
      ])
    }
    #expect(throws: CoreFailure.self) {
      try EngineCoreMLProfiler.Options.parse([
        "--model", "/tmp/demo.mlmodel", "--input", "/tmp/inputs.json", "--output", "report.json",
      ])
    }
    #expect(throws: CoreFailure.self) {
      try EngineCoreMLProfiler.Options.parse([
        "--model", "/tmp/demo.mlmodel", "--input", "/tmp/inputs.json", "--output",
        "/tmp/inputs.json",
      ])
    }
  }

  @Test func measuresPercentilesFromWholePredictionSamples() {
    #expect(EngineCoreMLProfiler.percentile95([]) == nil)
    #expect(EngineCoreMLProfiler.percentile95([8]) == 8)
    #expect(EngineCoreMLProfiler.percentile95([4, 1, 5, 2, 3]) == 5)
    #expect(EngineBenchmark.median([4, 1, 5, 2, 3]) == 3)
  }

  @Test func inputFileMustHaveOnlyANamedFeaturesObject() throws {
    let path = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-coreml-input-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: path) }
    try Data(#"{"features":{"input":1}}"#.utf8).write(to: path)
    let document = try EngineCoreMLInputs(path: path)
    #expect(document.features["input"] as? Int == 1)

    try Data(#"{"features":{},"prompt":"must not be accepted"}"#.utf8).write(to: path)
    #expect(throws: CoreFailure.self) { try EngineCoreMLInputs(path: path) }
  }

  @Test func receiptFileNeverOverwritesAnExistingFile() throws {
    let path = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-coreml-receipt-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: path) }
    let original = Data("existing receipt".utf8)
    try original.write(to: path)

    #expect(throws: CoreFailure.self) {
      try EngineCoreMLProfileCommand.writeNewFile(Data("replacement".utf8), to: path)
    }
    #expect(try Data(contentsOf: path) == original)
  }

  @Test func receiptCallsRelativeCostRelativeAndPowerUnavailable() throws {
    let receipt = EngineCoreMLProfiler.Receipt(
      object: "orvlet.coreml.profile", version: "test", createdAt: "now",
      machine: .init(chip: "test", osVersion: "test"),
      model: .init(format: "Core ML", structure: "reported"),
      settings: .init(warmups: 2, runs: 3),
      configurations: [
        .init(
          computeUnits: .cpuAndNeuralEngine, status: "complete", planStatus: "available",
          operationCoverage: "complete",
          modelLoadMilliseconds: 1, predictionMilliseconds: [2, 3, 4],
          medianPredictionMilliseconds: 3,
          p95PredictionMilliseconds: 4,
          operations: [
            .init(
              id: "main/operation-0", kind: "matmul", supportedDevices: ["cpu", "neuralEngine"],
              preferredDevice: "neuralEngine", relativeCost: 0.5)
          ], unavailableReason: nil)
      ], power: .init(status: "unavailable", reason: "not exposed"))
    let json = String(decoding: try JSONEncoder().encode(receipt), as: UTF8.self)
    #expect(json.contains("relativeCost"))
    #expect(json.contains("neuralEngine"))
    #expect(json.contains("unavailable"))
    #expect(!json.contains("/tmp/inputs.json"))
    #expect(receipt.labels == .standard)
    #expect(receipt.labels?.relativeCost.hasPrefix("estimate:") == true)
    #expect(receipt.labels?.residency.hasPrefix("derived:") == true)
    #expect(receipt.labels?.predictionMilliseconds.hasPrefix("measured:") == true)
    #expect(receipt.labels?.comparison.contains("not reconciled") == true)
    #expect(json.contains(#""labels":"#))
  }

  // Row 1184: residency summary and run identity (specs/coreml-compute-plan-profiler.md).

  @Test func residencySumsOperationsAndCostPerPreferredDevice() {
    let operations: [EngineCoreMLProfiler.Operation] = [
      .init(id: "a", kind: "conv", supportedDevices: ["cpu", "gpu", "neuralEngine"], preferredDevice: "neuralEngine", relativeCost: 0.5),
      .init(id: "b", kind: "conv", supportedDevices: ["cpu", "gpu", "neuralEngine"], preferredDevice: "neuralEngine", relativeCost: 0.25),
      .init(id: "c", kind: "lstm", supportedDevices: ["cpu"], preferredDevice: "cpu", relativeCost: nil),
      .init(id: "d", kind: "const", supportedDevices: nil, preferredDevice: nil, relativeCost: 0.125),
    ]
    let residency = EngineCoreMLProfiler.residency(operations)
    #expect(residency == [
      .init(device: "cpu", operations: 1, relativeCost: nil),
      .init(device: "neuralEngine", operations: 2, relativeCost: 0.75),
      .init(device: "unreported", operations: 1, relativeCost: 0.125),
    ])
    #expect(EngineCoreMLProfiler.residency([]).isEmpty)
  }

  @Test func theModelDigestCoversEveryFileOfABundleAndChangesWithItsBytes() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("coreml-digest-\(UUID().uuidString).mlmodelc")
    try FileManager.default.createDirectory(at: root.appendingPathComponent("weights"), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    try Data("program".utf8).write(to: root.appendingPathComponent("model.mil"))
    try Data(repeating: 1, count: 9_000_000).write(to: root.appendingPathComponent("weights/weight.bin"))
    let first = try EngineCoreMLProfiler.modelDigest(root)
    #expect(first.count == 64)
    #expect(try first == EngineCoreMLProfiler.modelDigest(root))
    try Data("program!".utf8).write(to: root.appendingPathComponent("model.mil"))
    #expect(try EngineCoreMLProfiler.modelDigest(root) != first)
    try FileManager.default.moveItem(at: root.appendingPathComponent("model.mil"), to: root.appendingPathComponent("renamed.mil"))
    let renamed = try EngineCoreMLProfiler.modelDigest(root)
    try FileManager.default.moveItem(at: root.appendingPathComponent("renamed.mil"), to: root.appendingPathComponent("model.mil"))
    #expect(renamed != (try EngineCoreMLProfiler.modelDigest(root)), "file names are part of the digest")
    #expect(throws: CoreFailure.self) { _ = try EngineCoreMLProfiler.modelDigest(root.appendingPathComponent("missing")) }
  }

  @Test func aModelBundleWithoutItsCoreMLMarkerIsRefusedBeforeCoreMLOpensIt() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("coreml-layout-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let compiled = root.appendingPathComponent("broken.mlmodelc")
    try FileManager.default.createDirectory(at: compiled, withIntermediateDirectories: true)
    try Data("not a MIL program".utf8).write(to: compiled.appendingPathComponent("model.mil"))
    #expect(throws: CoreFailure.self) { try EngineCoreMLProfiler.requireModelLayout(compiled) }
    try Data().write(to: compiled.appendingPathComponent("coremldata.bin"))
    #expect(throws: CoreFailure.self) { try EngineCoreMLProfiler.requireModelLayout(compiled) }
    try Data([1]).write(to: compiled.appendingPathComponent("coremldata.bin"))
    try EngineCoreMLProfiler.requireModelLayout(compiled)

    let package = root.appendingPathComponent("broken.mlpackage")
    try FileManager.default.createDirectory(at: package, withIntermediateDirectories: true)
    #expect(throws: CoreFailure.self) { try EngineCoreMLProfiler.requireModelLayout(package) }
    let folderNamedModel = root.appendingPathComponent("folder.mlmodel")
    try FileManager.default.createDirectory(at: folderNamedModel, withIntermediateDirectories: true)
    #expect(throws: CoreFailure.self) { try EngineCoreMLProfiler.requireModelLayout(folderNamedModel) }
  }

  @Test func anMLProgramBundleWithoutItsProgramIsRefused() throws {
    let compiled = FileManager.default.temporaryDirectory.appendingPathComponent("coreml-nomil-\(UUID().uuidString).mlmodelc")
    try FileManager.default.createDirectory(at: compiled, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: compiled) }
    try Data([1]).write(to: compiled.appendingPathComponent("coremldata.bin"))
    try EngineCoreMLProfiler.requireModelLayout(compiled)  // no type evidence: left to Core ML
    try Data(#"[{"modelType":{"name":"MLModelType_mlProgram"}}]"#.utf8).write(to: compiled.appendingPathComponent("metadata.json"))
    #expect(throws: CoreFailure.self) { try EngineCoreMLProfiler.requireModelLayout(compiled) }
    try FileManager.default.removeItem(at: compiled.appendingPathComponent("metadata.json"))
    try FileManager.default.createDirectory(at: compiled.appendingPathComponent("weights"), withIntermediateDirectories: true)
    try Data([1]).write(to: compiled.appendingPathComponent("weights/weight.bin"))
    #expect(throws: CoreFailure.self) { try EngineCoreMLProfiler.requireModelLayout(compiled) }
    try Data("program".utf8).write(to: compiled.appendingPathComponent("model.mil"))
    try EngineCoreMLProfiler.requireModelLayout(compiled)
  }

  @Test func aPackageManifestMustNameAnExistingRootModel() throws {
    let package = FileManager.default.temporaryDirectory.appendingPathComponent("coreml-manifest-\(UUID().uuidString).mlpackage")
    try FileManager.default.createDirectory(at: package.appendingPathComponent("Data/com.apple.CoreML"), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: package) }
    let manifest = package.appendingPathComponent("Manifest.json")
    func refuses(_ json: String) throws {
      try Data(json.utf8).write(to: manifest)
      #expect(throws: CoreFailure.self, "\(json)") { try EngineCoreMLProfiler.requireModelLayout(package) }
    }
    let item = #""itemInfoEntries":{"A":{"path":"com.apple.CoreML/model.mlmodel"}},"rootModelIdentifier":"A""#
    try refuses("not json")
    try refuses("[]")
    try refuses("{\(item)}")  // no fileFormatVersion: Core ML aborts on this
    try refuses(#"{"fileFormatVersion":"1.0.0","itemInfoEntries":{}}"#)
    try refuses(#"{"fileFormatVersion":"1.0.0","itemInfoEntries":{"A":{"path":"../x"}},"rootModelIdentifier":"A"}"#)
    try refuses(#"{"fileFormatVersion":"1.0.0","# + item + "}")  // root model file missing
    try Data([8]).write(to: package.appendingPathComponent("Data/com.apple.CoreML/model.mlmodel"))
    try Data((#"{"fileFormatVersion":"1.0.0","# + item + "}").utf8).write(to: manifest)
    try EngineCoreMLProfiler.requireModelLayout(package)
  }

  @Test func coreMLErrorsAreKeptWithoutLocalPaths() {
    let model = URL(fileURLWithPath: "/tmp/models/demo.mlmodelc")
    let redact = EngineCoreMLProfiler.pathRedactor([model, URL(fileURLWithPath: "/tmp/in.json")])
    let error = NSError(domain: "com.apple.CoreML", code: 0, userInfo: [
      NSLocalizedDescriptionKey: "Failed at file:///private/tmp/models/demo.mlmodelc/ and /tmp/in.json: port trait Surface"])
    let message = redact(EngineCoreMLProfiler.coreMLMessage(error))
    #expect(message == "Failed at <local path>/ and <local path>: port trait Surface")
    let receipt = EngineCoreMLProfiler.Receipt(
      object: "orvlet.coreml.profile", version: "test", createdAt: "now",
      machine: .init(chip: "test", osVersion: "test"), model: .init(format: "Core ML", structure: "reported"),
      settings: .init(warmups: 0, runs: 1), configurations: [],
      prediction: .init(status: "unavailable", reason: "none completed"),
      power: .init(status: "unavailable", reason: "not exposed"))
    let json = String(decoding: (try? JSONEncoder().encode(receipt)) ?? Data(), as: UTF8.self)
    #expect(json.contains(#""prediction":{"reason":"none completed","status":"unavailable"}"#) || json.contains(#""prediction":{"status":"unavailable","reason":"none completed"}"#))
  }

  /// A real Core ML model on this Mac, only when `ORVLET_ENGINE_TEST_COREML_MODEL` and
  /// `ORVLET_ENGINE_TEST_COREML_INPUT` name it and its input JSON; otherwise it says it skipped.
  @Test func aRealModelReceiptTiesEveryPlacementToOneCapturedRun() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let model = environment["ORVLET_ENGINE_TEST_COREML_MODEL"], let input = environment["ORVLET_ENGINE_TEST_COREML_INPUT"] else {
      print("skipped: set ORVLET_ENGINE_TEST_COREML_MODEL and ORVLET_ENGINE_TEST_COREML_INPUT")
      return
    }
    let options = try EngineCoreMLProfiler.Options.parse(["--model", model, "--input", input, "--warmups", "1", "--runs", "3"])
    let receipt = try await EngineCoreMLProfiler.run(options: options)
    #expect(UUID(uuidString: receipt.runId ?? "") != nil && receipt.model.digest?.count == 64)
    #expect(receipt.power.status == "unavailable")
    #expect(receipt.labels == .standard)
    for configuration in receipt.configurations {
      let counted = (configuration.residency ?? []).reduce(0) { $0 + $1.operations }
      #expect(counted == configuration.operations.count && configuration.operationCount == configuration.operations.count)
      #expect(configuration.startedAt != nil && configuration.finishedAt != nil)
      #expect(configuration.minPredictionMilliseconds == configuration.predictionMilliseconds.min())
      #expect(configuration.maxPredictionMilliseconds == configuration.predictionMilliseconds.max())
      print("\(configuration.computeUnits.rawValue): \(configuration.status), median \(configuration.medianPredictionMilliseconds.map { String($0) } ?? "-") ms, residency \(configuration.residency ?? [])")
    }
    let cpuOnly = try #require(receipt.configurations.first { $0.computeUnits == .cpuOnly })
    #expect(cpuOnly.residency?.allSatisfy { $0.device == "cpu" || $0.device == "unreported" } == true,
      "a CPU-only plan places nothing on the GPU or Neural Engine")
  }
}
