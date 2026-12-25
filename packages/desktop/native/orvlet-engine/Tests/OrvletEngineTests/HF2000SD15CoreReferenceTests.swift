// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Opt-in original SD1.5 core comparison. The original optional safety checker is excluded.
import CryptoKit
import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

private final class SD15CoreTestBundle: NSObject {}

// BEGIN DATA-ONLY COMPARATOR
private func sd15CoreComparison(actual: [Float], expected: [Float], actualShape: [Int],
  expectedShape: [Int], actualIsFloat32: Bool) -> [String: Any] {
  let shapeMatches = actualShape == expectedShape && actual.count == expected.count
  let finite = actual.allSatisfy(\.isFinite) && expected.allSatisfy(\.isFinite)
  var result: [String: Any] = ["shapeMatches": shapeMatches, "allFinite": finite,
    "actualIsFloat32": actualIsFloat32, "elementCount": actual.count, "passed": false]
  guard shapeMatches && finite && actualIsFloat32 && !expected.isEmpty else { return result }
  let errors = zip(actual, expected).map { abs($0 - $1) }
  result["maximumAbsoluteError"] = Double(errors.max() ?? 0)
  result["violations"] = errors.filter { !$0.isFinite || $0 > Float(0.001) }.count
  result["passed"] = result["violations"] as? Int == 0
  return result
}
// END DATA-ONLY COMPARATOR

@Suite(.serialized) struct HF2000SD15CoreReferenceTests {
  init() { MetalLibraryAnchor.register }
  private struct ArrayBinding: Decodable {
    let key: String; let shape: [Int]; let dtype: String
    let elements: Int; let payloadSHA256: String
  }
  private struct FixtureManifest: Decodable {
    let passed: Bool; let rank: Int; let repository: String; let revision: String
    let CPURecoveryReceiptSHA256: String; let originalCPUProcessExitCode: Int
    let originalFinalReportFailureRetained: Bool
    let fixturePackFile: String; let fixturePackSHA256: String; let fixturePackBytes: Int
    let tensorCount: Int; let allPayloadsEqualToOriginalCPUAfterOnlyLayoutPermutationOrExactI64ToI32: Bool
    let frozenAbsoluteFloat32Bound: Double; let relativeBound: Double
    let nativeExecutionPerformed: Bool; let sourceBindings: [String: String]
    let artifactPins: [String: String]; let frozenInputsSHA256: String; let tensorIdentitySHA256: String
    let textPrompts: [String]; let timesteps: [Int]; let bindings: [ArrayBinding]
    let safetyCheckerEnabled: Bool; let defaultOriginalPipelineAccepted: Bool
  }
  private struct OwnerBindings: Decodable {
    let sourceRoot: String; let executablePath: String; let executableSHA256: String
    let testSourcePath: String; let testSourceSHA256: String
  }
  private func sha(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
  private func fileSHA(_ url: URL) throws -> String {
    let file = try FileHandle(forReadingFrom: url); defer { try? file.close() }
    var hash = SHA256()
    while let data = try file.read(upToCount: 1 << 20), !data.isEmpty { hash.update(data: data) }
    return hash.finalize().map { String(format: "%02x", $0) }.joined()
  }
  private func floatBytes(_ values: [Float]) -> Data {
    var data = Data(capacity: values.count * 4)
    for value in values { var bits = value.bitPattern.littleEndian; withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) } }
    return data
  }
  private func intBytes(_ values: [Int32]) -> Data {
    var data = Data(capacity: values.count * 4)
    for value in values { var bits = value.littleEndian; withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) } }
    return data
  }
  private func receiptValue(_ value: Any) -> Any {
    if let number = value as? Double, !number.isFinite { return ["invalidFloat": String(describing: number)] }
    if let number = value as? Float, !number.isFinite { return ["invalidFloat": String(describing: number)] }
    if let dictionary = value as? [String: Any] { return dictionary.mapValues(receiptValue) }
    if let array = value as? [Any] { return array.map(receiptValue) }
    return value
  }
  private func memory() -> [String: Int] {
    let snapshot = Memory.snapshot()
    return ["activeBytes": snapshot.activeMemory, "cacheBytes": snapshot.cacheMemory, "peakBytes": snapshot.peakMemory]
  }

  @Test func comparatorRefusesInvalidResults() {
    #expect(sd15CoreComparison(actual: [0], expected: [0], actualShape: [1], expectedShape: [1], actualIsFloat32: true)["passed"] as? Bool == true)
    for actual in [[Float.nan], [Float.infinity], [-Float.infinity], [Float(0.0011)]] {
      #expect(sd15CoreComparison(actual: actual, expected: [0], actualShape: [1], expectedShape: [1], actualIsFloat32: true)["passed"] as? Bool == false)
    }
    #expect(sd15CoreComparison(actual: [0], expected: [0], actualShape: [1], expectedShape: [2], actualIsFloat32: true)["passed"] as? Bool == false)
    #expect(sd15CoreComparison(actual: [], expected: [], actualShape: [0], expectedShape: [0], actualIsFloat32: true)["passed"] as? Bool == false)
    #expect(sd15CoreComparison(actual: [0], expected: [0], actualShape: [1], expectedShape: [1], actualIsFloat32: false)["passed"] as? Bool == false)
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_SD15_CORE_PACKET"] != nil))
  func originalTextUNetAndCoreGeneration() throws {
    let environment = ProcessInfo.processInfo.environment
    guard environment["MLX_ENABLE_TF32"] == "0",
      let packet = environment["ORVLET_ENGINE_TEST_SD15_CORE_PACKET"],
      let output = environment["ORVLET_ENGINE_TEST_SD15_CORE_OUTPUT"],
      let ownerPath = environment["ORVLET_ENGINE_TEST_SD15_CORE_OWNER_BINDINGS"] else {
      throw CoreFailure(code: "test", message: "Set the frozen core packet, fresh output, owner bindings and MLX_ENABLE_TF32=0")
    }
    let root = URL(fileURLWithPath: packet); let destination = URL(fileURLWithPath: output)
    guard !FileManager.default.fileExists(atPath: output) else {
      throw CoreFailure(code: "test", message: "Preserve earlier core outputs; use a fresh folder")
    }
    try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
    var report: [String: Any] = ["schemaVersion": 1, "passed": false, "rank": 245,
      "repository": "stable-diffusion-v1-5/stable-diffusion-v1-5",
      "revision": "451f4fe16113bff5a5d2269ed5ad43b0592e9a14", "absoluteFloat32Bound": 0.001,
      "relativeBound": 0, "scope": "Original F32 core components and production denoise/decode; optional safety checker excluded",
      "intermediateScope": "Source-equivalent native coupled PNDM loop records every boundary; unchanged production denoise separately returns its final result",
      "originalCPUProcessExitCode": 1, "originalFinalReportingFailureRetained": true,
      "originalCPUReportRecoveredWithoutInference": true, "originalCPUTimeAndPeakMemoryAvailable": false,
      "requestAssociatedGPUTraceClaim": false, "installedAppAcceptanceClaim": false,
      "defaultOriginalPipelineAcceptance": false, "imageQualityAcceptance": false]
    var observations: [[String: Any]] = []; var before: [String: String] = [:]
    var expected: [String: String] = [:]; var urls: [String: URL] = [:]
    let started = ProcessInfo.processInfo.systemUptime
    defer {
      report["checks"] = observations; report["elapsedSeconds"] = ProcessInfo.processInfo.systemUptime - started
      report["memoryAfter"] = memory()
      var after: [String: String] = [:]
      for key in urls.keys.sorted() {
        do { after[key] = try fileSHA(urls[key]!) } catch { after[key] = "UNREADABLE" }
      }
      report["artifactBindingsAfter"] = after
      report["artifactBindingsBeforeEqualAfter"] = before == after && before == expected && !expected.isEmpty
      if before != after || before != expected || expected.isEmpty { report["passed"] = false }
      do {
        let data = try JSONSerialization.data(withJSONObject: receiptValue(report), options: [.prettyPrinted, .sortedKeys])
        try data.write(to: destination.appendingPathComponent("receipt.json"), options: .withoutOverwriting)
      } catch { Issue.record("Cannot retain original core receipt: \(error)") }
      #expect(report["passed"] as? Bool == true, "See retained original core arrays and each independent comparison")
    }
    do {
      let manifestURL = root.appendingPathComponent("native-fixtures-manifest-02.json")
      guard try fileSHA(manifestURL) == "714967b7bbc1780f8d482d86c327acaf354ab1ee8b9a669039bc9999039cd191" else {
        throw CoreFailure(code: "test", message: "Frozen original core manifest changed")
      }
      let manifest = try JSONDecoder().decode(FixtureManifest.self, from: Data(contentsOf: manifestURL))
      guard manifest.passed, manifest.rank == 245,
        manifest.repository == "stable-diffusion-v1-5/stable-diffusion-v1-5",
        manifest.revision == "451f4fe16113bff5a5d2269ed5ad43b0592e9a14",
        manifest.originalCPUProcessExitCode == 1, manifest.originalFinalReportFailureRetained,
        manifest.tensorCount == 47, manifest.bindings.count == 47,
        manifest.fixturePackFile == "native-fixtures-01.safetensors", manifest.fixturePackBytes == 9_315_368,
        manifest.allPayloadsEqualToOriginalCPUAfterOnlyLayoutPermutationOrExactI64ToI32,
        manifest.frozenAbsoluteFloat32Bound == 0.001, manifest.relativeBound == 0,
        !manifest.nativeExecutionPerformed, !manifest.safetyCheckerEnabled, !manifest.defaultOriginalPipelineAccepted,
        manifest.textPrompts.count == 4, manifest.textPrompts[3].isEmpty,
        manifest.timesteps == [751, 501, 501, 251, 1] else {
        throw CoreFailure(code: "test", message: "Original core fixture declaration differs")
      }
      let ownerURL = URL(fileURLWithPath: ownerPath)
      let owner = try JSONDecoder().decode(OwnerBindings.self, from: Data(contentsOf: ownerURL))
      let testExecutable = try #require(Bundle(for: SD15CoreTestBundle.self).executableURL)
      report["actualTestExecutable"] = testExecutable.path
      guard testExecutable.resolvingSymlinksInPath().path
          == URL(fileURLWithPath: owner.executablePath).resolvingSymlinksInPath().path,
        URL(fileURLWithPath: owner.testSourcePath).lastPathComponent == "HF2000SD15CoreReferenceTests.swift",
        owner.executableSHA256.count == 64, owner.testSourceSHA256.count == 64 else {
        throw CoreFailure(code: "test", message: "Owner binary or test source identity differs")
      }
      expected = manifest.artifactPins
      expected["native-fixtures-manifest-02.json"] = "714967b7bbc1780f8d482d86c327acaf354ab1ee8b9a669039bc9999039cd191"
      expected[manifest.fixturePackFile] = manifest.fixturePackSHA256
      expected["cpu-recovery-receipt-01.json"] = manifest.CPURecoveryReceiptSHA256
      expected["cpu-reference-01/frozen-inputs.json"] = manifest.frozenInputsSHA256
      expected["cpu-reference-01/tensor-identity.json"] = manifest.tensorIdentitySHA256
      for key in expected.keys { urls[key] = root.appendingPathComponent(key) }
      for (key, hash) in manifest.sourceBindings {
        expected["source/" + key] = hash; urls["source/" + key] = URL(fileURLWithPath: owner.sourceRoot).appendingPathComponent(key)
      }
      expected["ownerBindings"] = try fileSHA(ownerURL); urls["ownerBindings"] = ownerURL
      expected["testSource"] = owner.testSourceSHA256; urls["testSource"] = URL(fileURLWithPath: owner.testSourcePath)
      expected["executable"] = owner.executableSHA256; urls["executable"] = URL(fileURLWithPath: owner.executablePath)
      for key in urls.keys.sorted() { before[key] = try fileSHA(urls[key]!) }
      report["artifactBindingsBefore"] = before
      guard before == expected else { throw CoreFailure(code: "test", message: "Original core artifact, source or executable changed") }
      report["memoryBefore"] = memory()
      try Device.withDefaultDevice(.gpu) {
        let refs = try loadArrays(url: root.appendingPathComponent(manifest.fixturePackFile))
        guard Set(refs.keys) == Set(manifest.bindings.map(\.key)) else {
          throw CoreFailure(code: "test", message: "Original core fixture keys differ")
        }
        var referenceValues: [String: [Float]] = [:]
        for binding in manifest.bindings {
          guard let value = refs[binding.key], value.shape == binding.shape else {
            throw CoreFailure(code: "test", message: "Original core fixture geometry differs")
          }
          let data: Data
          if binding.dtype == "F32", value.dtype == .float32 {
            let values = value.asArray(Float.self)
            guard values.allSatisfy(\.isFinite) else { throw CoreFailure(code: "test", message: "Nonfinite original fixture") }
            referenceValues[binding.key] = values; data = floatBytes(values)
          } else if binding.dtype == "I32", value.dtype == .int32 {
            data = intBytes(value.asArray(Int32.self))
          } else { throw CoreFailure(code: "test", message: "Original core fixture dtype differs") }
          guard value.size == binding.elements, sha(data) == binding.payloadSHA256 else {
            throw CoreFailure(code: "test", message: "Original core fixture payload differs")
          }
        }
        let pipeline = try StableDiffusionImagePipeline(folder: root.appendingPathComponent("original"), precision: .float32)
        guard pipeline.sampler == .pndm, pipeline.tokenizer.startOfText == 49406,
          pipeline.tokenizer.endOfText == 49407, pipeline.tokenizer.padding == 49407,
          pipeline.clip.parameters().flattened().count == 196,
          pipeline.unet.parameters().flattened().count == 686,
          pipeline.vae.parameters().flattened().count == 248,
          ([pipeline.clip, pipeline.unet, pipeline.vae] as [Module]).allSatisfy({ $0.parameters().flattened().allSatisfy { $0.1.dtype == .float32 } }) else {
          throw CoreFailure(code: "test", message: "Original learned graph, precision or tokenizer differs")
        }
        func compare(_ actual: MLXArray, key: String, name: String? = nil) throws {
          guard let ref = refs[key], let values = referenceValues[key] else {
            throw CoreFailure(code: "test", message: "Missing original comparison array")
          }
          eval(actual)
          let floats = actual.asType(.float32).asArray(Float.self); let label = name ?? key
          let filename = label + ".f32"; let data = floatBytes(floats)
          try data.write(to: destination.appendingPathComponent(filename), options: .withoutOverwriting)
          var check = sd15CoreComparison(actual: floats, expected: values,
            actualShape: actual.shape, expectedShape: ref.shape, actualIsFloat32: actual.dtype == .float32)
          check["name"] = label; check["referenceKey"] = key; check["actualShape"] = actual.shape
          check["actualFile"] = filename; check["actualSHA256"] = sha(data); check["memory"] = memory()
          observations.append(check)
        }
        var contexts: [MLXArray] = []
        for (index, prompt) in manifest.textPrompts.enumerated() {
          let key = "text-\(index)"; let ids = pipeline.tokenizer.encode(prompt).map(Int32.init)
          let expectedIDs = refs[key + "-ids"]!.asArray(Int32.self)
          observations.append(["name": key + "-tokenIDs", "passed": ids == expectedIDs,
            "actualInputIDs": ids, "expectedInputIDs": expectedIDs])
          let result = pipeline.clip(MLXArray(ids).reshaped(1, -1), endOfText: pipeline.tokenizer.endOfText)
          contexts.append(result.hidden)
          try compare(result.hidden, key: key + "-hidden"); try compare(result.pooled, key: key + "-pooled")
        }
        for (name, timestep, index) in [("small8x8-single-timestep961", 961, 0), ("nonsquare16x24-single-timestep501", 501, 1)] {
          let time = MLXArray([Float(timestep)])
          let features = diffusionTimestepEmbedding(time, dimensions: 320, flipSinToCos: true, downscaleFreqShift: 0)
          try compare(features, key: name + "-time-features")
          try compare(pipeline.unet.timeEmbedding(features), key: name + "-time-embedding")
          try compare(pipeline.unet(refs[name + "-input"]!, timestep: time, context: contexts[index]), key: name + "-epsilon")
        }
        let schedule = try HF2000PNDMSchedule(steps: 4, configuration: pipeline.schedulerConfiguration)
        guard schedule.timesteps == manifest.timesteps else { throw CoreFailure(code: "test", message: "Original core schedule differs") }
        let pairedContext = concatenated([contexts[3], contexts[0]], axis: 0)
        var latents = refs["full-initial-noise"]!; var history: [MLXArray] = []; var startup: MLXArray?
        for (counter, timestep) in schedule.timesteps.enumerated() {
          let paired = pipeline.unet(concatenated([latents, latents], axis: 0),
            timestep: MLXArray([Float(timestep), Float(timestep)]), context: pairedContext).asType(.float32)
          try compare(paired, key: "full-\(counter)-epsilon-paired", name: "coupled-\(counter)-epsilon-paired")
          let parts = split(paired, parts: 2, axis: 0); let epsilon = parts[0] + Float(7.5) * (parts[1] - parts[0])
          try compare(epsilon, key: "full-\(counter)-epsilon-guided", name: "coupled-\(counter)-epsilon-guided")
          let update = try schedule.update(counter: counter, timestep: timestep, retainedPredictions: history.count)
          if update.appendPrediction { history = Array(history.suffix(update.retainPreviousPredictions)); history.append(epsilon) }
          if update.saveStartupSample { startup = latents }
          var sample = latents
          if update.restoreStartupSample {
            guard let saved = startup else { throw CoreFailure(code: "test", message: "Native coupled startup missing") }
            sample = saved; startup = nil
          }
          let n = history.count; let mixed: MLXArray
          switch update.mixture {
          case .first: mixed = epsilon
          case .startupAverage: mixed = (epsilon + history[n - 1]) / 2
          case .adamsBashforth2: mixed = (3 * history[n - 1] - history[n - 2]) / 2
          case .adamsBashforth3: mixed = (23 * history[n - 1] - 16 * history[n - 2] + 5 * history[n - 3]) / 12
          case .adamsBashforth4:
            mixed = (1 / Float(24)) * (55 * history[n - 1] - 59 * history[n - 2] + 37 * history[n - 3] - 9 * history[n - 4])
          }
          latents = update.sampleCoefficient * sample - (update.deltaAlpha * mixed) / update.epsilonDenominator
          try compare(latents, key: "full-\(counter)-latents", name: "coupled-\(counter)-latents")
        }
        let job = ImageJob(prompt: manifest.textPrompts[0], negativePrompt: "", width: 512, height: 512,
          steps: 4, seed: 161803, guidanceScale: 7.5)
        var progress: [[String: Any]] = []
        let final = try pipeline.denoise(context: contexts[0], unconditional: contexts[3],
          noise: refs["full-initial-noise"]!, job: job) {
          progress.append(["phase": $0.phase, "step": $0.step, "steps": $0.steps, "memory": memory()])
        }
        try compare(final, key: "full-4-latents", name: "production-final-latents")
        observations.append(["name": "production-actual-call-progress", "passed": progress.count == 5
          && progress.enumerated().allSatisfy { $0.element["step"] as? Int == $0.offset + 1 && $0.element["steps"] as? Int == 5 },
          "observedProgress": progress])
        var z = (final / pipeline.vae.configuration.scalingFactor + pipeline.vae.configuration.shiftFactor).asType(.float32)
        if let post = pipeline.vae.postQuantConv { z = post(z) }
        let raw = pipeline.vae.decoder(z).asType(.float32)
        try compare(raw, key: "full-decoder-raw", name: "production-raw-decoder")
        let pixels = clip(raw / 2 + 0.5, min: 0, max: 1)
        try compare(pixels, key: "full-pixels-clamped01", name: "production-pixels")
        let nativeBytes = ImagePipelineLoader.bytes(pixels[0]); let refPixels = referenceValues["full-pixels-clamped01"]!
        // Byte rounding is diagnostic. The predeclared floating pixel bound is unchanged.
        let expectedBytes = refPixels.map { UInt8(min(255, max(0, ($0 * Float(255)).rounded(.toNearestOrEven)))) }
        let byteData = Data(nativeBytes); try byteData.write(to: destination.appendingPathComponent("production-rgb.u8"), options: .withoutOverwriting)
        report["byteDiagnostic"] = ["elementCount": nativeBytes.count, "lengthMatches": nativeBytes.count == expectedBytes.count,
          "differentBytes": zip(nativeBytes, expectedBytes).filter { $0 != $1 }.count,
          "maximumByteError": zip(nativeBytes, expectedBytes).map { abs(Int($0) - Int($1)) }.max() ?? 0,
          "actualFile": "production-rgb.u8", "actualSHA256": sha(byteData), "acceptanceThresholdInvented": false]
      }
      guard observations.count == 37, observations.allSatisfy({ $0["passed"] as? Bool == true }) else {
        throw CoreFailure(code: "test", message: "Original core comparison failed; all completed stages retained without tolerance changes")
      }
      report["passed"] = true
    } catch { report["failure"] = String(describing: error); throw error }
  }
}
