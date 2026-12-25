// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import MLX
import Testing
@testable import OrvletEngine

/// Image editing through `POST /v1/images/generations` (specs/orvlet-engine-image-editing.md):
/// the request reaches the Stable Diffusion pipeline with its source, mask and strength; FLUX,
/// decode-only VAEs and pickled weights are refused before anything loads; and the real Stable
/// Diffusion edit path (VAE encode, masked latent denoising, decode, compositing) runs with tiny
/// random weights. With `ORVLET_ENGINE_TEST_IMAGE_EDIT_HOME` (a home whose Hugging Face cache holds
/// a safetensors Stable Diffusion pipeline with a VAE encoder) and `ORVLET_ENGINE_TEST_IMAGE_EDIT_MODEL`
/// (its id), a real model edits through the same route.
@Suite(.serialized) struct ImageEditingRouteTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)
  static let side = ImageMaskInpaintingRow1283ReviewerTests.side
  static let sourceRGB = ImageMaskInpaintingRow1283ReviewerTests.sourceRGB
  static let whiteRect = CGRect(x: 64, y: 64, width: 128, height: 128)

  // MARK: Routing with a recording pipeline

  @Test func maskedEditReachesTheStableDiffusionPipelineThroughTheRoute() async throws {
    let recorder = EditJobRecorder()
    try await withServer(repository: "acme/tiny-sd", layout: .stableDiffusion(useQuantConv: nil), recorder: recorder) { port, images in
      let source = try ImageMaskInpaintingRow1283ReviewerTests.png(base: Self.sourceRGB)
      let mask = try ImageMaskInpaintingRow1283ReviewerTests.png(base: [0, 0, 0], whiteRect: Self.whiteRect)
      let body = try JSONSerialization.data(withJSONObject: [
        "prompt": "a red apple", "image": source.base64EncodedString(), "mask": mask.base64EncodedString(),
        "strength": 0.6, "steps": 4, "seed": 42,
      ])
      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: body,
        contentType: "application/json")
      #expect(reply.status == 200, "\(String(decoding: reply.body.prefix(400), as: UTF8.self))")
      let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      let data = try #require(json["data"] as? [[String: Any]])
      let png = try #require(Data(base64Encoded: data.first?["b64_json"] as? String ?? ""))
      let imageSource = try #require(CGImageSourceCreateWithData(png as CFData, nil))
      let image = try #require(CGImageSourceCreateImageAtIndex(imageSource, 0, nil))
      #expect(image.width == Self.side && image.height == Self.side, "the size defaults to the source's")
      #expect(await recorder.families() == [.stableDiffusion])
      let job = try #require(recorder.jobs().first)
      #expect(job.sourceImage?.data == source && job.maskImage?.data == mask)
      #expect(job.strength == 0.6 && job.steps == 4 && job.seed == 42)
      #expect(job.width == Self.side && job.height == Self.side)
      #expect(await images.loadedModelID() == "acme/tiny-sd")

      // Without a mask the whole image is edited and strength defaults to 0.75.
      let unmasked = try JSONSerialization.data(withJSONObject: ["prompt": "warmer", "image": source.base64EncodedString(), "steps": 4])
      #expect(try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: unmasked).status == 200)
      let second = try #require(recorder.jobs().last)
      #expect(second.maskImage == nil && second.strength == 0.75 && second.sourceImage?.data == source)
    }
  }

  @Test func fluxRefusesEditsBeforeLoadingAndStillGenerates() async throws {
    let recorder = EditJobRecorder()
    try await withServer(repository: "acme/tiny-flux", layout: .flux, recorder: recorder) { port, images in
      let source = try ImageMaskInpaintingRow1283ReviewerTests.png(base: Self.sourceRGB)
      let mask = try ImageMaskInpaintingRow1283ReviewerTests.png(base: [0, 0, 0], whiteRect: Self.whiteRect)
      let edit = try JSONSerialization.data(withJSONObject: [
        "prompt": "replace the middle", "image": source.base64EncodedString(), "mask": mask.base64EncodedString(),
      ])
      let refused = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: edit)
      let message = String(decoding: refused.body, as: UTF8.self)
      print("[image edit route] FLUX edit refusal: HTTP \(refused.status) \(message)")
      #expect(refused.status == 400)
      #expect(message.contains("supports text-to-image generation only"))
      #expect(message.contains("Choose a Stable Diffusion 1.x"))
      #expect(await recorder.families().isEmpty, "nothing loads for a refused edit")
      #expect(await images.loadedModelID() == nil)

      let generate = try JSONSerialization.data(withJSONObject: ["prompt": "a fox", "size": "256x256"])
      #expect(try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: generate).status == 200)
      #expect(await recorder.families() == [.flux])
      #expect(recorder.jobs().first?.sourceImage == nil)
    }
  }

  @Test func decodeOnlyVAEsAndPickledWeightsAreRefusedBeforeLoading() async throws {
    let source = try ImageMaskInpaintingRow1283ReviewerTests.png(base: Self.sourceRGB)
    let edit = try JSONSerialization.data(withJSONObject: ["prompt": "edit", "image": source.base64EncodedString()])
    let decodeOnly = EditJobRecorder()
    try await withServer(repository: "acme/decode-only", layout: .stableDiffusion(useQuantConv: false), recorder: decodeOnly) { port, _ in
      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: edit)
      let message = String(decoding: reply.body, as: UTF8.self)
      print("[image edit route] decode-only VAE refusal: HTTP \(reply.status) \(message)")
      #expect(reply.status == 400 && message.contains("decode-only VAE"))
      #expect(await decodeOnly.families().isEmpty)
    }
    let pickled = EditJobRecorder()
    try await withServer(repository: "acme/pickled-sd", layout: .stableDiffusion(useQuantConv: nil),
      weights: "diffusion_pytorch_model.bin", recorder: pickled) { port, _ in
      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: edit)
      let message = String(decoding: reply.body, as: UTF8.self)
      print("[image edit route] pickled weights refusal: HTTP \(reply.status) \(message)")
      #expect(reply.status == 400 && message.contains("pickle") && message.contains("safetensors"))
      #expect(await pickled.families().isEmpty)
    }
  }

  // MARK: The real Stable Diffusion edit path with tiny random weights

  @Test func randomWeightPipelineRunsTheRealMaskedEditPath() throws {
    let tokenizerFolder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: tokenizerFolder) }
    let pipeline = try Self.tinyRandomPipeline(tokenizerFolder: tokenizerFolder)
    #expect(pipeline.supportsImageEditing)
    let side = 64
    let source = try ImageMaskInpaintingRow1283ReviewerTests.png(side: side, base: Self.sourceRGB)
    let white = CGRect(x: 16, y: 16, width: 32, height: 32)
    let mask = try ImageMaskInpaintingRow1283ReviewerTests.png(side: side, base: [0, 0, 0], whiteRect: white)
    let sourceInput = ImageGenerationPNGInput(data: source, width: side, height: side)
    let maskInput = ImageGenerationPNGInput(data: mask, width: side, height: side)
    let sourcePixels = try Self.decodedRGB(source, side: side)
    var phases: [String] = []
    let job = ImageJob(prompt: "a red apple", negativePrompt: nil, width: side, height: side, steps: 4, seed: 42,
      guidanceScale: 7.5, sourceImage: sourceInput, maskImage: maskInput, strength: 0.8)
    let result = try pipeline.generate(job, initialNoise: nil) { phases.append($0.phase) }
    #expect(result.count == side * side * 3)
    #expect(phases.first == "encoding" && phases.last == "decoding")
    // strength 0.8 of 4 steps: 3 denoising steps start from the noised source latents.
    #expect(phases.filter { $0 == "denoising" }.count == 3)
    var changedInside = 0, insidePixels = 0, preservedOutside = true
    for y in 0 ..< side {
      for x in 0 ..< side {
        let offset = (y * side + x) * 3
        let same = result[offset ..< offset + 3].elementsEqual(sourcePixels[offset ..< offset + 3])
        if white.contains(CGPoint(x: x, y: y)) {
          insidePixels += 1
          if !same { changedInside += 1 }
        } else if !same {
          preservedOutside = false
        }
      }
    }
    #expect(preservedOutside, "black mask pixels keep the decoded source RGB exactly")
    #expect(changedInside > insidePixels / 2, "the white region is regenerated (\(changedInside) of \(insidePixels))")
    let again = try pipeline.generate(job, initialNoise: nil) { _ in }
    #expect(again == result, "the same seed reproduces the edit")

    // Without a mask, the whole image comes from the pipeline.
    var unmasked = job
    unmasked.maskImage = nil
    let whole = try pipeline.generate(unmasked, initialNoise: nil) { _ in }
    #expect(whole.count == side * side * 3 && whole != sourcePixels)
  }

  // MARK: A real model (opt-in)

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_IMAGE_EDIT_HOME"] != nil,
    "set ORVLET_ENGINE_TEST_IMAGE_EDIT_HOME and ORVLET_ENGINE_TEST_IMAGE_EDIT_MODEL to a local safetensors Stable Diffusion model"))
  func realModelEditsThroughTheRoute() async throws {
    let environment = ProcessInfo.processInfo.environment
    let home = try #require(environment["ORVLET_ENGINE_TEST_IMAGE_EDIT_HOME"])
    let model = try #require(environment["ORVLET_ENGINE_TEST_IMAGE_EDIT_MODEL"])
    let state = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = home
    options.imageModel = model
    options.stateDirectory = state.path
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    let images = EngineImageHost(governor: governor, host: host, options: options)
    await host.attachImages(images)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, imageResponder: images)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let source = try ImageMaskInpaintingRow1283ReviewerTests.png(base: Self.sourceRGB)
    let mask = try ImageMaskInpaintingRow1283ReviewerTests.png(base: [0, 0, 0], whiteRect: Self.whiteRect)
    let sourcePixels = try Self.decodedRGB(source, side: Self.side)
    let output = environment["ORVLET_ENGINE_TEST_IMAGE_OUTPUT"].map { URL(fileURLWithPath: $0) }
    if let output { try source.write(to: output.appendingPathComponent("edit-source.png")); try mask.write(to: output.appendingPathComponent("edit-mask.png")) }

    for (label, fields) in [
      ("masked", ["prompt": "a shiny red apple", "image": source.base64EncodedString(), "mask": mask.base64EncodedString(),
        "strength": 0.9, "steps": 8, "seed": 42] as [String: Any]),
      ("unmasked", ["prompt": "a shiny red apple", "image": source.base64EncodedString(), "strength": 0.9, "steps": 8, "seed": 42]),
    ] {
      let started = Date()
      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: fields))
      #expect(reply.status == 200, "\(String(decoding: reply.body.prefix(500), as: UTF8.self))")
      let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      let png = try #require(Data(base64Encoded: (json["data"] as? [[String: Any]])?.first?["b64_json"] as? String ?? ""))
      let pixels = try Self.decodedRGB(png, side: Self.side)
      var changedInside = 0, changedOutside = 0, changedTotal = 0
      for y in 0 ..< Self.side {
        for x in 0 ..< Self.side {
          let offset = (y * Self.side + x) * 3
          let same = pixels[offset ..< offset + 3].elementsEqual(sourcePixels[offset ..< offset + 3])
          if !same { changedTotal += 1 }
          if Self.whiteRect.contains(CGPoint(x: x, y: y)) { if !same { changedInside += 1 } } else if !same { changedOutside += 1 }
        }
      }
      let inside = Int(Self.whiteRect.width * Self.whiteRect.height)
      print("[image edit real] \(label) \(model): HTTP \(reply.status) in \(String(format: "%.2f", Date().timeIntervalSince(started))) s, "
        + "timings \(json["timings"] ?? "?"), changed inside \(changedInside)/\(inside), outside \(changedOutside), total \(changedTotal)")
      if let output {
        let file = output.appendingPathComponent("edit-\(label).png")
        try png.write(to: file)
        print("[image edit real] saved \(file.path) (\(png.count) bytes)")
      }
      if label == "masked" {
        #expect(changedOutside == 0, "black mask pixels keep the source exactly")
        #expect(changedInside > inside / 2, "the white region changes")
      } else {
        #expect(changedTotal > Self.side * Self.side / 2, "an unmasked edit changes the image")
      }
    }
    await host.shutdown()
  }

  // MARK: Helpers

  enum Layout { case flux, stableDiffusion(useQuantConv: Bool?) }

  func withServer(repository: String, layout: Layout, weights: String = "diffusion_pytorch_model.safetensors",
    recorder: EditJobRecorder, _ body: (UInt16, EngineImageHost) async throws -> Void) async throws {
    let home = try temporaryFolder(), state = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: home); try? FileManager.default.removeItem(at: state) }
    switch layout {
    case .flux:
      _ = try ImageGenerationTests.fakePipelineFolder(home: home, repository: repository, weights: weights)
    case .stableDiffusion(let useQuantConv):
      _ = try Self.fakeStableDiffusionFolder(home: home, repository: repository, weights: weights, useQuantConv: useQuantConv)
    }
    var options = EngineOptions()
    options.home = home.path
    options.imageModel = repository
    options.stateDirectory = state.path
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    let images = EngineImageHost(governor: governor, host: host, options: options) { _, family, _ in
      await recorder.loaded(family)
      return RecordingEditPipeline(family: family, recorder: recorder)
    }
    await host.attachImages(images)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, imageResponder: images)
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)), images)
    await host.shutdown()
  }

  /// A diffusers-layout Stable Diffusion folder in a fake Hugging Face cache (weights are placeholders).
  static func fakeStableDiffusionFolder(home: URL, repository: String, weights: String, useQuantConv: Bool?) throws -> URL {
    let commit = "89abcdef0123456789abcdef0123456789abcdef"
    let model = home.appendingPathComponent(".cache/huggingface/hub/models--" + repository.replacingOccurrences(of: "/", with: "--"))
    let snapshot = model.appendingPathComponent("snapshots/\(commit)")
    let manager = FileManager.default
    try manager.createDirectory(at: model.appendingPathComponent("refs"), withIntermediateDirectories: true)
    try commit.write(to: model.appendingPathComponent("refs/main"), atomically: true, encoding: .utf8)
    try manager.createDirectory(at: snapshot, withIntermediateDirectories: true)
    try #"{"_class_name": "StableDiffusionPipeline"}"#.write(to: snapshot.appendingPathComponent("model_index.json"), atomically: true, encoding: .utf8)
    for component in ["unet", "text_encoder", "vae", "tokenizer", "scheduler"] {
      try manager.createDirectory(at: snapshot.appendingPathComponent(component), withIntermediateDirectories: true)
    }
    for component in ["unet", "text_encoder"] {
      try "{}".write(to: snapshot.appendingPathComponent("\(component)/config.json"), atomically: true, encoding: .utf8)
    }
    let vaeConfig = useQuantConv.map { #"{"block_out_channels":[32,64],"use_quant_conv":\#($0)}"# } ?? #"{"block_out_channels":[32,64]}"#
    try vaeConfig.write(to: snapshot.appendingPathComponent("vae/config.json"), atomically: true, encoding: .utf8)
    try Data(repeating: 1, count: 1024).write(to: snapshot.appendingPathComponent("unet/\(weights)"))
    try Data(repeating: 1, count: 1024).write(to: snapshot.appendingPathComponent("vae/\(weights)"))
    let textWeights = weights.hasSuffix(".bin") ? "pytorch_model.bin" : "model.safetensors"
    try Data(repeating: 1, count: 1024).write(to: snapshot.appendingPathComponent("text_encoder/\(textWeights)"))
    try "{}".write(to: snapshot.appendingPathComponent("tokenizer/vocab.json"), atomically: true, encoding: .utf8)
    try "#version\n".write(to: snapshot.appendingPathComponent("tokenizer/merges.txt"), atomically: true, encoding: .utf8)
    return snapshot
  }

  /// The real Stable Diffusion pipeline with tiny random-weight components (no model files).
  static func tinyRandomPipeline(tokenizerFolder: URL) throws -> StableDiffusionImagePipeline {
    let vocabulary = ["<|startoftext|>": 0, "<|endoftext|>": 1, "a</w>": 2, "red</w>": 3, "apple</w>": 4, "!": 5, "x": 6, "y": 7]
    try JSONSerialization.data(withJSONObject: vocabulary).write(to: tokenizerFolder.appendingPathComponent("vocab.json"))
    try "#version: 0.2\n".write(to: tokenizerFolder.appendingPathComponent("merges.txt"), atomically: true, encoding: .utf8)
    let clip = CLIPTextEncoder(try CLIPTextConfiguration(json: [
      "vocab_size": 8, "hidden_size": 32, "intermediate_size": 64, "num_attention_heads": 4, "num_hidden_layers": 2,
      "max_position_embeddings": 16, "hidden_act": "quick_gelu",
    ]))
    let unet = StableDiffusionUNet(try StableDiffusionUNetConfiguration(json: [
      "in_channels": 4, "out_channels": 4, "block_out_channels": [32, 64], "layers_per_block": 1,
      "down_block_types": ["CrossAttnDownBlock2D", "DownBlock2D"], "up_block_types": ["UpBlock2D", "CrossAttnUpBlock2D"],
      "cross_attention_dim": 32, "attention_head_dim": 8, "sample_size": 32,
    ]))
    let vae = AutoencoderKL(try AutoencoderKLConfiguration(json: [
      "block_out_channels": [32, 64], "layers_per_block": 1, "latent_channels": 4,
    ]), supportsEncoding: true)
    let tokenizer = try CLIPTokenizer(directory: tokenizerFolder, maxLength: clip.configuration.maxPositions)
    return try StableDiffusionImagePipeline(unet: unet, clip: clip, vae: vae, tokenizer: tokenizer,
      schedulerConfiguration: ["prediction_type": "epsilon", "beta_schedule": "scaled_linear"])
  }

  static func decodedRGB(_ data: Data, side: Int) throws -> [UInt8] {
    let source = try #require(CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary))
    let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary))
    let colorSpace = try #require(CGColorSpace(name: CGColorSpace.sRGB))
    var rgba = [UInt8](repeating: 0, count: side * side * 4)
    let rendered = rgba.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(data: buffer.baseAddress, width: side, height: side, bitsPerComponent: 8,
        bytesPerRow: side * 4, space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue) else { return false }
      context.interpolationQuality = .none
      context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
      return true
    }
    #expect(rendered)
    return (0 ..< side * side).flatMap { [rgba[$0 * 4], rgba[$0 * 4 + 1], rgba[$0 * 4 + 2]] }
  }

  func temporaryFolder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-image-edit-tests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }
}

/// Records what reached the pipeline: the families loaded and each job.
actor EditJobRecorderState {
  var loadedFamilies: [ImageModelFamily] = []
  func append(_ family: ImageModelFamily) { loadedFamilies.append(family) }
}

final class EditJobRecorder: @unchecked Sendable {
  private let state = EditJobRecorderState()
  private let lock = NSLock()
  private var recorded: [ImageJob] = []
  func loaded(_ family: ImageModelFamily) async { await state.append(family) }
  func families() async -> [ImageModelFamily] { await state.loadedFamilies }
  func record(_ job: ImageJob) { lock.lock(); recorded.append(job); lock.unlock() }
  func jobs() -> [ImageJob] { lock.lock(); defer { lock.unlock() }; return recorded }
}

/// A stand-in pipeline of the loaded family that records each job and returns a gradient.
final class RecordingEditPipeline: ImagePipeline {
  let family: ImageModelFamily
  let recorder: EditJobRecorder
  init(family: ImageModelFamily, recorder: EditJobRecorder) { self.family = family; self.recorder = recorder }
  var defaultSteps: Int { 4 }
  var maximumSteps: Int { 50 }
  var sizeMultiple: Int { family == .flux ? 16 : 8 }
  var defaultSide: Int { 256 }
  var defaultGuidance: Float? { family == .stableDiffusion ? 7.5 : nil }
  var acceptsGuidance: Bool { family == .stableDiffusion }
  var acceptsNegativePrompt: Bool { family == .stableDiffusion }
  var supportsImageEditing: Bool { family == .stableDiffusion }

  func generate(_ job: ImageJob, initialNoise: MLXArray?, progress: (ImageProgress) -> Void) throws -> [UInt8] {
    recorder.record(job)
    progress(.init(phase: "encoding", step: 0, steps: job.steps))
    progress(.init(phase: "decoding", step: job.steps, steps: job.steps))
    return (0 ..< job.width * job.height).flatMap { [UInt8($0 % 256), UInt8(($0 / 256) % 256), 7] }
  }
}
