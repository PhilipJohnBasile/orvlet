// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import MLX
import Testing
@testable import OrvletEngine

/// Owner-only original CLIP graph qualification. Optional fixture bindings must be explicit.
/// This test is not a product zero-shot endpoint or app/lifecycle/Metal-attribution acceptance.
@Suite(.serialized) struct HF2000CLIPOriginalRuntimeTests {
  init() { MetalLibraryAnchor.register }
  static var fixturePath: String? { ProcessInfo.processInfo.environment["ORVLET_CLIP_FIXTURE_MANIFEST"] }

  struct Tensor: Decodable { let key: String; let shape: [Int]; let dtype: String; let rawSHA256: String }
  struct Text: Decodable {
    let name: String; let text: String; let input_ids: [Int]; let attention_mask: [Int]
    let untruncated_input_ids: [Int]; let truncated: Bool; let poolPosition: Int
    let projection: Tensor; let normalized: Tensor; let preProjectionPool: Tensor
  }
  struct TaskReference: Decodable {
    let labels: [String]; let labelInputIDs: [[Int]]; let labelAttentionMask: [[Int]]
    let topLabelIndex: Int; let logits: Tensor; let probabilities: Tensor
    let textEmbeddings: Tensor; let imageEmbedding: Tensor
  }
  struct Image: Decodable {
    let name: String; let path: String; let inputSHA256: String; let size: [Int]
    let pixels: Tensor; let projection: Tensor; let normalized: Tensor; let lastHidden: Tensor
    let originalTask: TaskReference
  }
  struct Fixture: Decodable {
    let rank: Int; let repository: String; let revision: String
    let referencePath: String; let referenceSHA256: String
    let inputManifestPath: String; let inputManifestSHA256: String
    let conversionReceiptPath: String; let conversionReceiptSHA256: String
    let modelRoot: String; let modelSHA256: String
    let referenceArraysPath: String; let referenceArraysSHA256: String
    let neuralAbsoluteTolerance: Double; let pixelAbsoluteTolerance: Double
    let modelFilesSHA256: [String: String]; let frozenInputPins: [String: String]
    let textCases: [Text]; let imageCases: [Image]; let arrayCount: Int
    let allBeforeAfterPinsUnchanged: Bool; let modelExecution: Bool; let acceptanceClaim: Bool
  }
  struct FixtureFailure: Error { let message: String }
  static func require(_ condition: Bool, _ message: String) throws {
    guard condition else { throw FixtureFailure(message: message) }
  }
  static func sha(_ url: URL) throws -> String {
    let stream = try FileHandle(forReadingFrom: url); defer { try? stream.close() }
    var hash = SHA256()
    while let bytes = try stream.read(upToCount: 4 << 20), !bytes.isEmpty { hash.update(data: bytes) }
    return hash.finalize().map { String(format: "%02x", $0) }.joined()
  }
  static func assessment(_ actual: [Float], shape: [Int], expected: [Float], expectedShape: [Int], tolerance: Double) -> [String: Any] {
    func elementCount(_ dimensions: [Int]) -> Int? {
      var count = 1
      for dimension in dimensions {
        guard dimension > 0 else { return nil }
        let next = count.multipliedReportingOverflow(by: dimension)
        guard !next.overflow else { return nil }
        count = next.partialValue
      }
      return count
    }
    let finite = actual.allSatisfy(\.isFinite) && expected.allSatisfy(\.isFinite)
    let shapeEqual = shape == expectedShape
    let countEqual = actual.count == expected.count && elementCount(shape) == actual.count
      && elementCount(expectedShape) == expected.count
    let difference = finite && shapeEqual && countEqual
      ? zip(actual, expected).map { abs(Double($0) - Double($1)) }.max() : nil
    let passed = tolerance.isFinite && tolerance >= 0 && finite && shapeEqual && countEqual
      && difference != nil && difference! <= tolerance
    return ["actualShape": shape, "expectedShape": expectedShape, "finite": finite, "countEqual": countEqual,
      "maximumAbsoluteDifference": difference.map { $0 as Any } ?? NSNull(),
      "absoluteTolerance": tolerance.isFinite ? tolerance as Any : "invalidFloat", "passed": passed]
  }
  static func normalize(_ value: MLXArray) -> MLXArray {
    value / sqrt(sum(value * value, axis: -1, keepDims: true))
  }

  @Test(.enabled(if: Self.fixturePath != nil, "Requires owner-supplied exact original CLIP fixture bindings."))
  func originalTokensPixelsProjectionsAndTrainedScaleTask() async throws {
    let env = ProcessInfo.processInfo.environment
    let manifest = URL(fileURLWithPath: try #require(Self.fixturePath))
    let expectedSHA = try #require(env["ORVLET_CLIP_FIXTURE_MANIFEST_SHA256"])
    try Self.require(try Self.sha(manifest) == expectedSHA, "Fixture manifest hash differs.")
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: manifest))
    try Self.require(fixture.rank == 13 && fixture.repository == "openai/clip-vit-base-patch32"
      && fixture.revision == "3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268", "Frozen checkpoint identity differs.")
    try Self.require(fixture.neuralAbsoluteTolerance == 0.001 && fixture.pixelAbsoluteTolerance == 0,
      "Frozen bounds cannot be changed by fixture data.")
    try Self.require(fixture.allBeforeAfterPinsUnchanged && !fixture.modelExecution && !fixture.acceptanceClaim,
      "Fixture derivation flags differ.")
    try Self.require(fixture.textCases.count == 11 && fixture.imageCases.count == 12, "Frozen case counts differ.")
    let source = URL(fileURLWithPath: try #require(env["ORVLET_CLIP_NATIVE_SOURCE"]))
    let sourceSHA = try #require(env["ORVLET_CLIP_NATIVE_SOURCE_SHA256"])
    let testSHA = try #require(env["ORVLET_CLIP_TEST_SOURCE_SHA256"])
    try Self.require(try Self.sha(source) == sourceSHA && Self.sha(URL(fileURLWithPath: #filePath)) == testSHA,
      "Native source or qualification test hash differs.")
    var pins = fixture.frozenInputPins
    pins[manifest.path] = expectedSHA; pins[source.path] = sourceSHA; pins[#filePath] = testSHA
    pins[fixture.referencePath] = fixture.referenceSHA256
    pins[fixture.inputManifestPath] = fixture.inputManifestSHA256
    pins[fixture.conversionReceiptPath] = fixture.conversionReceiptSHA256
    pins[fixture.referenceArraysPath] = fixture.referenceArraysSHA256
    let modelRoot = URL(fileURLWithPath: fixture.modelRoot)
    try Self.require(fixture.modelFilesSHA256["model.safetensors"] == fixture.modelSHA256, "Converted model binding differs.")
    for (name, hash) in fixture.modelFilesSHA256 {
      try Self.require(!name.contains("/") && name != "." && name != "..", "Invalid model filename.")
      pins[modelRoot.appendingPathComponent(name).path] = hash
    }
    for (path, hash) in pins { try Self.require(try Self.sha(URL(fileURLWithPath: path)) == hash, "Before hash differs: \(path)") }
    let output = URL(fileURLWithPath: try #require(env["ORVLET_CLIP_OUTPUT_DIRECTORY"])).resolvingSymlinksInPath()
    try Self.require(output.path.hasPrefix("/private/tmp/") && !FileManager.default.fileExists(atPath: output.path),
      "Native output must be a fresh private temporary directory.")
    let deviceName = try #require(env["ORVLET_CLIP_DEVICE"])
    try Self.require(["cpu", "gpu"].contains(deviceName), "Explicit CPU/GPU device binding required.")
    try Self.require(env["MLX_ENABLE_TF32"] == "0", "Original F32 qualification requires explicit MLX_ENABLE_TF32=0.")
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: false)
    var actualArrays: [String: MLXArray] = [:], metrics: [[String: Any]] = [], failures: [String] = []
    var runtimeCompleted = false
    let started = Date()
    func compare(_ name: String, _ actual: MLXArray, _ expected: MLXArray, tolerance: Double) {
      eval(actual, expected); actualArrays[name] = actual
      let a = actual.asType(.float32).asArray(Float.self), b = expected.asType(.float32).asArray(Float.self)
      var assessment = Self.assessment(a, shape: actual.shape, expected: b, expectedShape: expected.shape, tolerance: tolerance)
      assessment["name"] = name
      metrics.append(assessment)
      let passed = assessment["passed"] as? Bool == true
      if !passed { failures.append("\(name): numerical, finiteness, shape or count gate failed.") }
    }
    func retain() throws {
      let arraysPath = output.appendingPathComponent("actual.safetensors")
      if !actualArrays.isEmpty { try MLX.save(arrays: actualArrays, url: arraysPath) }
      let arraysHash: Any = actualArrays.isEmpty ? NSNull() as Any : try Self.sha(arraysPath) as Any
      let receipt: [String: Any] = ["schemaVersion": 1, "rank": fixture.rank, "repository": fixture.repository,
        "revision": fixture.revision, "device": deviceName, "fixtureManifestSHA256": expectedSHA,
        "nativeSourceSHA256": sourceSHA, "testSourceSHA256": testSHA,
        "startedUTC": ISO8601DateFormatter().string(from: started), "elapsedSeconds": Date().timeIntervalSince(started),
        "runtimeCompleted": runtimeCompleted, "passed": runtimeCompleted && failures.isEmpty, "failures": failures,
        "metrics": metrics, "actualArraysSHA256": arraysHash,
        "rawInvalidFloatRetention": "All actual arrays, including NaN/Inf, remain in Safetensors; JSON uses null for invalid metrics.",
        "scope": "Original graph diagnostic only. No product classification route, app, lifecycle or per-request GPU attribution claim."]
      try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
        .write(to: output.appendingPathComponent("receipt.json"), options: .withoutOverwriting)
    }
    do {
      let refs = try MLX.loadArrays(url: URL(fileURLWithPath: fixture.referenceArraysPath))
      try Self.require(refs.count == fixture.arrayCount, "Reference array inventory differs.")
      func reference(_ descriptor: Tensor) throws -> MLXArray {
        let array = try #require(refs[descriptor.key])
        try Self.require(descriptor.dtype == "F32" && array.dtype == .float32 && array.shape == descriptor.shape,
          "Reference dtype/shape differs: \(descriptor.key)")
        try Self.require(array.asArray(Float.self).allSatisfy(\.isFinite), "Nonfinite original reference.")
        return array
      }
      try await Device.withDefaultDevice(deviceName == "gpu" ? Device.gpu : Device.cpu) {
        let selection = try await NativeCLIPEmbeddingSelection.inspect(modelRoot)
        let governor = EngineGovernor(observeSystem: false)
        let loaded = try await NativeCLIPEmbeddingModel.load(selection, core: governor)
        let scratch = try governor.reserveModelMemory(.init(scratchBytes: selection.scratchBytes), job: "original-clip-qualification")
        let tokenizer = try CLIPTokenizer(directory: modelRoot, maxLength: selection.configuration.text.maxPositions)
        try loaded.lock.withLock {
          try selection.validate()
          var labelVectors: [MLXArray] = []
          for (index, text) in fixture.textCases.enumerated() {
            do {
              try Self.require(text.input_ids.count <= selection.configuration.text.maxPositions
                && text.attention_mask == Array(repeating: 1, count: text.input_ids.count), "Original text shape/mask differs.")
              let full = try tokenizer.encodeUnbounded(text.text)
              let padded = tokenizer.encode(text.text), truncated = Array(padded.prefix(text.input_ids.count))
              actualArrays["tokens__" + text.name] = MLXArray(full.map(Int32.init))
              if full != text.untruncated_input_ids || truncated != text.input_ids {
                failures.append("tokens__\(text.name): original token IDs differ; neural graph still tested using frozen original IDs.")
              }
              let input = MLXArray(text.input_ids.map(Int32.init)).reshaped(1, text.input_ids.count)
              let projected = try loaded.model.textVector(input)
              compare("text_projected__" + text.name, projected, try reference(text.projection), tolerance: 0.001)
              compare("text_normalized__" + text.name, Self.normalize(projected), try reference(text.normalized), tolerance: 0.001)
              var hidden = loaded.model.textModel.embeddings.tokenEmbedding(input)
                + loaded.model.textModel.embeddings.positionEmbedding(MLXArray(0..<input.dim(1)))[.newAxis]
              let positions = MLXArray(0..<input.dim(1))
              let causal = MLX.which(positions.expandedDimensions(axis: 0) .> positions.expandedDimensions(axis: 1),
                MLXArray(-Float.infinity), MLXArray(Float(0))).asType(hidden.dtype)
              for layer in loaded.model.textModel.encoder.layers { hidden = layer(hidden, mask: causal) }
              hidden = loaded.model.textModel.finalLayerNorm(hidden)
              let pool = try selection.configuration.textPooling.position(in: text.input_ids)
              compare("text_pool__" + text.name, hidden[0..., pool, 0...], try reference(text.preProjectionPool), tolerance: 0.001)
              if index < 5 { labelVectors.append(projected) }
            } catch { failures.append("text__\(text.name): \(error)") }
          }
          compare("logit_scale", loaded.model.logitScale, try #require(refs["logit_scale"]), tolerance: 0.001)
          compare("exp_logit_scale", exp(loaded.model.logitScale), try #require(refs["exp_logit_scale"]), tolerance: 0.001)
          for image in fixture.imageCases {
            do {
              let labels = Array(fixture.textCases.prefix(5))
              try Self.require(image.originalTask.labels == labels.map(\.text)
                && image.originalTask.labelInputIDs.count == labels.count
                && image.originalTask.labelAttentionMask.count == labels.count,
                "Frozen task label inventory differs.")
              let labelWidth = labels.map { $0.input_ids.count }.max() ?? 0
              for (index, label) in labels.enumerated() {
                let padding = labelWidth - label.input_ids.count
                try Self.require(image.originalTask.labelInputIDs[index]
                  == label.input_ids + Array(repeating: 49407, count: padding)
                  && image.originalTask.labelAttentionMask[index]
                  == label.attention_mask + Array(repeating: 0, count: padding),
                  "Frozen task tokens or original EOS right-padding differ.")
              }
              let originalPixels = try reference(image.pixels).transposed(0, 2, 3, 1)
              let originalProjection = loaded.model.imageVector(originalPixels)
              compare("image_original_pixels_projected__" + image.name, originalProjection, try reference(image.projection), tolerance: 0.001)
              compare("image_original_pixels_normalized__" + image.name, Self.normalize(originalProjection), try reference(image.normalized), tolerance: 0.001)
              var hidden = loaded.model.visionModel.preLayerNorm(loaded.model.visionModel.embeddings(originalPixels))
              let fullMask = MLXArray.zeros([hidden.dim(1), hidden.dim(1)])
              for layer in loaded.model.visionModel.encoder.layers { hidden = layer(hidden, mask: fullMask) }
              compare("image_hidden__" + image.name, hidden, try reference(image.lastHidden), tolerance: 0.001)
              let imageBytes = try Data(contentsOf: URL(fileURLWithPath: image.path))
              let configuration = selection.configuration
              let values = try NativeCLIPImagePreprocessor.normalizedPixels(data: imageBytes,
                width: image.size[0], height: image.size[1], size: configuration.imageSize,
                mean: configuration.imageMean, std: configuration.imageStd,
                maximumPixels: EngineImageLimits.maximumSourcePixels, maximumSide: EngineImageLimits.maximumSide)
              let nativePixels = MLXArray(values).reshaped(1, configuration.imageSize, configuration.imageSize, 3)
              compare("pixels__" + image.name, nativePixels, originalPixels, tolerance: 0)
              let nativeProjection = loaded.model.imageVector(nativePixels)
              compare("image_native_pixels_projected__" + image.name, nativeProjection, try reference(image.projection), tolerance: 0.001)
              compare("image_native_pixels_normalized__" + image.name, Self.normalize(nativeProjection), try reference(image.normalized), tolerance: 0.001)
              if labelVectors.count == 5 {
                let textVectors = Self.normalize(MLX.concatenated(labelVectors, axis: 0))
                let normalizedImage = Self.normalize(nativeProjection)
                let originalPixelLogits = matmul(Self.normalize(originalProjection), textVectors.transposed()) * exp(loaded.model.logitScale)
                compare("task_original_pixels_logits__" + image.name, originalPixelLogits, try reference(image.originalTask.logits), tolerance: 0.001)
                compare("task_original_pixels_probabilities__" + image.name, softmax(originalPixelLogits, axis: -1), try reference(image.originalTask.probabilities), tolerance: 0.001)
                let logits = matmul(normalizedImage, textVectors.transposed()) * exp(loaded.model.logitScale)
                compare("task_text_normalized__" + image.name, textVectors, try reference(image.originalTask.textEmbeddings), tolerance: 0.001)
                compare("task_image_normalized__" + image.name, normalizedImage, try reference(image.originalTask.imageEmbedding), tolerance: 0.001)
                compare("task_logits__" + image.name, logits, try reference(image.originalTask.logits), tolerance: 0.001)
                compare("task_probabilities__" + image.name, softmax(logits, axis: -1), try reference(image.originalTask.probabilities), tolerance: 0.001)
                let top = argMax(logits, axis: -1).item(Int.self)
                metrics.append(["name": "task_top_label__" + image.name, "actual": top,
                  "expected": image.originalTask.topLabelIndex, "passed": top == image.originalTask.topLabelIndex])
                if top != image.originalTask.topLabelIndex { failures.append("task_top_label__\(image.name): original top label differs.") }
              } else { failures.append("task__\(image.name): a label projection was unavailable.") }
            } catch { failures.append("image__\(image.name): \(error)") }
          }
          try selection.validate()
        }
        // Exercise the real adapter after releasing its lock, including the validated raw-image path.
        for image in fixture.imageCases {
          do {
            let url = URL(fileURLWithPath: image.path)
            let bytes = try Data(contentsOf: url)
            let mediaType = url.pathExtension.lowercased() == "png" ? "image/png" : "image/jpeg"
            let input = try EngineImageInput.base64(bytes.base64EncodedString(), mediaType: mediaType,
              detail: .auto, budget: EngineImageBudget())
            let result = try await loaded.multimodalVector(.init(id: image.name, content: .image(input)), maximumTextWindows: 1)
            compare("adapter_image_normalized__" + image.name,
              MLXArray(result.vector.map { Float($0) }).reshaped(1, loaded.dimensions),
              try reference(image.normalized), tolerance: 0.001)
          } catch { failures.append("adapter_image__\(image.name): \(error)") }
        }
        withExtendedLifetime((loaded, scratch)) {}
      }
      for (path, hash) in pins {
        if try Self.sha(URL(fileURLWithPath: path)) != hash { failures.append("After hash differs: \(path)") }
      }
      runtimeCompleted = true
    } catch { failures.append("Runtime or immutable binding failure: \(error)") }
    try retain()
    #expect(runtimeCompleted && failures.isEmpty, "Original CLIP failures retained at \(output.path): \(failures)")
  }
}
