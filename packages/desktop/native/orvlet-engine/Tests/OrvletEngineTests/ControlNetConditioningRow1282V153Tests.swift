// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import MLX
import Testing

@testable import OrvletEngine

/// Row 1282: control images are bounded, decoded and prepared locally before native inference.
@Suite(.serialized) struct ControlNetConditioningRow1282V153Tests {
  init() { MetalLibraryAnchor.register }

  /// lllyasviel/control_v11p_sd15_canny's config.json (revision 115a470d), verbatim keys.
  static var sd15ControlNetConfig: [String: Any] { [
    "_class_name": "ControlNetModel", "act_fn": "silu", "attention_head_dim": 8,
    "block_out_channels": [320, 640, 1280, 1280], "class_embed_type": NSNull(),
    "conditioning_embedding_out_channels": [16, 32, 96, 256], "controlnet_conditioning_channel_order": "rgb",
    "cross_attention_dim": 768,
    "down_block_types": ["CrossAttnDownBlock2D", "CrossAttnDownBlock2D", "CrossAttnDownBlock2D", "DownBlock2D"],
    "downsample_padding": 1, "flip_sin_to_cos": true, "freq_shift": 0, "in_channels": 4, "layers_per_block": 2,
    "mid_block_scale_factor": 1, "norm_eps": 1e-05, "norm_num_groups": 32, "num_class_embeds": NSNull(),
    "only_cross_attention": false, "projection_class_embeddings_input_dim": NSNull(),
    "resnet_time_scale_shift": "default", "upcast_attention": false, "use_linear_projection": false,
  ] }

  static var sd15UNetConfig: [String: Any] { [
    "in_channels": 4, "out_channels": 4, "block_out_channels": [320, 640, 1280, 1280], "layers_per_block": 2,
    "down_block_types": ["CrossAttnDownBlock2D", "CrossAttnDownBlock2D", "CrossAttnDownBlock2D", "DownBlock2D"],
    "up_block_types": ["UpBlock2D", "CrossAttnUpBlock2D", "CrossAttnUpBlock2D", "CrossAttnUpBlock2D"],
    "cross_attention_dim": 768, "attention_head_dim": 8, "sample_size": 64,
  ] }

  @Test func sd15ControlNetConfigurationMatchesOnlyTheSameUNetLayout() throws {
    let configuration = try StableDiffusionControlNetConfiguration(json: Self.sd15ControlNetConfig)
    #expect(configuration.conditioningEmbeddingChannels == [16, 32, 96, 256])
    #expect(configuration.baseDescription == "Stable Diffusion 1.x")
    #expect(configuration.matches(try StableDiffusionUNetConfiguration(json: Self.sd15UNetConfig)))
    // segmind/tiny-sd drops blocks: its skip connections no longer line up.
    var tiny = Self.sd15UNetConfig
    tiny["block_out_channels"] = [320, 640, 1280]
    tiny["down_block_types"] = ["CrossAttnDownBlock2D", "CrossAttnDownBlock2D", "DownBlock2D"]
    tiny["up_block_types"] = ["UpBlock2D", "CrossAttnUpBlock2D", "CrossAttnUpBlock2D"]
    tiny["layers_per_block"] = 1
    #expect(!configuration.matches(try StableDiffusionUNetConfiguration(json: tiny)))
    var sd2 = Self.sd15UNetConfig
    sd2["cross_attention_dim"] = 1024
    #expect(!configuration.matches(try StableDiffusionUNetConfiguration(json: sd2)))

    var bgr = Self.sd15ControlNetConfig
    bgr["controlnet_conditioning_channel_order"] = "bgr"
    #expect(throws: CoreFailure.self) { try StableDiffusionControlNetConfiguration(json: bgr) }
    var notControl = Self.sd15ControlNetConfig
    notControl["_class_name"] = "UNet2DConditionModel"
    #expect(throws: CoreFailure.self) { try StableDiffusionControlNetConfiguration(json: notControl) }
  }

  @Test func conditionComesFromTheModelNameOrAnExplicitKey() {
    #expect(ImageControlNetFiles.mode(configuration: [:], names: ["lllyasviel/control_v11p_sd15_canny"]) == .canny)
    #expect(ImageControlNetFiles.mode(configuration: [:], names: ["orvlet/lllyasviel--control_v11f1p_sd15_depth"]) == .depth)
    #expect(ImageControlNetFiles.mode(configuration: [:], names: ["control_v11p_sd15_lineart"]) == .lineart)
    #expect(ImageControlNetFiles.mode(configuration: [:], names: ["my-line-art-net"]) == .lineart)
    #expect(ImageControlNetFiles.mode(configuration: [:], names: ["control_v11p_sd15_openpose"]) == .pose)
    #expect(ImageControlNetFiles.mode(configuration: [:], names: ["lllyasviel--control_v11p_sd15_openpose"]) == .pose)
    #expect(ImageControlNetFiles.mode(configuration: ["orvlet_condition": "pose"], names: ["anything"]) == .pose)
    // Unknown or ambiguous names are refused instead of guessed.
    #expect(ImageControlNetFiles.mode(configuration: [:], names: ["control_v11p_sd15_seg"]) == nil)
    #expect(ImageControlNetFiles.mode(configuration: [:], names: ["canny-and-depth"]) == nil)
    #expect(ImageControlNetFiles.mode(configuration: ["orvlet_condition": "depth"], names: ["canny"]) == .depth)
    #expect(ImageControlNetFiles.mode(configuration: ["orvlet_condition": "segmentation"], names: ["canny"]) == nil)
  }

  @Test func controlNetFolderIsCatalogedAsImageControlWithItsCondition() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("control_v11p_sd15_canny-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try JSONSerialization.data(withJSONObject: Self.sd15ControlNetConfig)
      .write(to: folder.appendingPathComponent("config.json"))
    #expect(ImageModelFiles.pipelineClass(folder) == "ControlNetModel")
    var entry = EngineCatalogEntry(id: "orvlet/" + folder.lastPathComponent, name: folder.lastPathComponent, source: "orvlet",
      format: "diffusers", path: folder.path, sizeBytes: 0, quantization: nil)
    ImageModelFiles.assess(&entry)
    #expect(entry.kind == "unsupported")  // no weights yet
    // The diffusers fp16 variant name is accepted (safetensors header only; never a pickle).
    let header = Data(#"{"__metadata__":{}}"#.utf8)
    var file = withUnsafeBytes(of: UInt64(header.count).littleEndian) { Data($0) }
    file.append(header)
    try file.write(to: folder.appendingPathComponent("diffusion_pytorch_model.fp16.safetensors"))
    ImageModelFiles.assess(&entry)
    #expect(entry.kind == "image-control")
    #expect(entry.capabilities == ["image-control", "image-control-canny"])
    #expect(entry.readiness.contains("canny ControlNet for Stable Diffusion 1.x"))
  }

  @Test func requestControlFieldIsStrict() throws {
    let png = try Self.png(width: 8, height: 8) { _, _ in (0, 0, 0, 255) }.base64EncodedString()
    func body(_ control: String, extra: String = "") -> Data {
      Data(#"{"prompt":"a house","control":\#(control)\#(extra)}"#.utf8)
    }
    let parsed = try ImageGenerationRequest(body: body(#"{"type":"canny","image":"\#(png)","scale":0.5}"#))
    #expect(parsed.control?.mode == .canny && parsed.control?.scale == 0.5 && parsed.control?.model == nil)
    let named = try ImageGenerationRequest(body: body(#"{"type":"depth","image":"\#(png)","model":"orvlet/x"}"#))
    #expect(named.control?.model == "orvlet/x" && named.control?.scale == 1)
    for invalid in [
      body(#"{"type":"segmentation","image":"\#(png)"}"#),
      body(#"{"type":"canny"}"#),
      body(#"{"type":"canny","image":"\#(png)","scale":2.5}"#),
      body(#"{"type":"canny","image":"\#(png)","path":"/etc/passwd"}"#),
      body(#"{"type":"canny","image":"\#(png)","model":""}"#),
      body(#"{"type":"canny","image":"\#(png)"}"#, extra: #","image":"\#(png)""#),
    ] {
      #expect(throws: (any Error).self) { try ImageGenerationRequest(body: invalid) }
    }
  }

  #if arch(arm64)
    /// The real pipeline with tiny random weights: residuals reach every skip and the mid block.
    @Test func controlResidualsDriveTheRealStableDiffusionPipeline() throws {
      let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-controlnet-\(UUID().uuidString)")
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: folder) }
      let pipeline = try ImageEditingRouteTests.tinyRandomPipeline(tokenizerFolder: folder)
      let network = StableDiffusionControlNet(try StableDiffusionControlNetConfiguration(json: [
        "_class_name": "ControlNetModel", "in_channels": 4, "block_out_channels": [32, 64], "layers_per_block": 1,
        "down_block_types": ["CrossAttnDownBlock2D", "DownBlock2D"], "cross_attention_dim": 32, "attention_head_dim": 8,
        "conditioning_embedding_out_channels": [8, 16],
      ]))
      #expect(network.controlDownBlocks.count == 1 + 2 + 1)  // conv_in, block 0 (resnet + downsample), block 1
      let edges = try ImageControlCondition.prepare(
        png: try Self.png(width: 32, height: 32) { x, _ in x < 16 ? (0, 0, 0, 255) : (255, 255, 255, 255) },
        width: 32, height: 32, mode: .canny)
      let job = ImageJob(prompt: "a red apple", negativePrompt: nil, width: 32, height: 32, steps: 2, seed: 7,
        guidanceScale: 2)
      let noise = MLXRandom.normal([1, 16, 16, 4], key: MLXRandom.key(7))
      let plain = try pipeline.generate(job, initialNoise: noise) { _ in }
      let off = try pipeline.generate(job, initialNoise: noise,
        control: ImageControlRuntime(network: network, pixels: edges, scale: 0)) { _ in }
      let on = try pipeline.generate(job, initialNoise: noise,
        control: ImageControlRuntime(network: network, pixels: edges, scale: 1)) { _ in }
      #expect(off == plain)
      #expect(on != plain)
      // After a conditioned call the pipeline is unconditioned again.
      #expect(try pipeline.generate(job, initialNoise: noise) { _ in } == plain)

      let wrongSize = try ImageControlCondition.prepare(
        png: try Self.png(width: 8, height: 8) { _, _ in (0, 0, 0, 255) }, width: 64, height: 64, mode: .depth)
      #expect(throws: (any Error).self) {
        try pipeline.generate(job, initialNoise: noise,
          control: ImageControlRuntime(network: network, pixels: wrongSize, scale: 1)) { _ in }
      }
      let mismatched = StableDiffusionControlNet(try StableDiffusionControlNetConfiguration(json: [
        "_class_name": "ControlNetModel", "in_channels": 4, "block_out_channels": [32, 64], "layers_per_block": 2,
        "down_block_types": ["CrossAttnDownBlock2D", "DownBlock2D"], "cross_attention_dim": 32, "attention_head_dim": 8,
        "conditioning_embedding_out_channels": [8, 16],
      ]))
      #expect(throws: CoreFailure.self) {
        try pipeline.generate(job, initialNoise: noise,
          control: ImageControlRuntime(network: mismatched, pixels: edges, scale: 1)) { _ in }
      }
    }

    @Test func cancellationStopsAConditionedGenerationBetweenSteps() async throws {
      let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-controlnet-\(UUID().uuidString)")
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: folder) }
      let pipeline = UncheckedTestPipeline(try ImageEditingRouteTests.tinyRandomPipeline(tokenizerFolder: folder))
      let network = UncheckedTestNetwork(StableDiffusionControlNet(try StableDiffusionControlNetConfiguration(json: [
        "_class_name": "ControlNetModel", "in_channels": 4, "block_out_channels": [32, 64], "layers_per_block": 1,
        "down_block_types": ["CrossAttnDownBlock2D", "DownBlock2D"], "cross_attention_dim": 32, "attention_head_dim": 8,
        "conditioning_embedding_out_channels": [8, 16],
      ])))
      let edges = try ImageControlCondition.prepare(
        png: try Self.png(width: 32, height: 32) { x, _ in x < 16 ? (0, 0, 0, 255) : (255, 255, 255, 255) },
        width: 32, height: 32, mode: .canny)
      let job = ImageJob(prompt: "a red apple", negativePrompt: nil, width: 32, height: 32, steps: 50, seed: 7,
        guidanceScale: 2)
      let steps = StepCounter()
      let task = Task.detached {
        try pipeline.value.generate(job, initialNoise: nil,
          control: ImageControlRuntime(network: network.value, pixels: edges, scale: 1)) { progress in
          if progress.phase == "denoising" { steps.increment() }
          if progress.step == 2 { withUnsafeCurrentTask { $0?.cancel() } }
        }
      }
      await #expect(throws: CancellationError.self) { _ = try await task.value }
      #expect(steps.value < 50)
    }
  #endif
  @Test func cannyProducesAThinEdgeMapFromAReferenceImage() throws {
    let png = try Self.png(width: 32, height: 32) { x, _ in
      x < 16 ? (0, 0, 0, 255) : (255, 255, 255, 255)
    }
    let pixels = try ImageControlCondition.prepare(png: png, width: 32, height: 32, mode: .canny)
    let edgePixels = stride(from: 0, to: pixels.rgb.count, by: 3).filter { pixels.rgb[$0] == 1 }
      .count
    #expect(pixels.width == 32 && pixels.height == 32)
    #expect(edgePixels > 0 && edgePixels < 32 * 32)
    #expect(pixels.rgb.allSatisfy { $0 == 0 || $0 == 1 })
  }

  @Test func lineArtAndDepthMapsKeepTheirIntendedSemantics() throws {
    let red = try Self.png(width: 8, height: 8) { _, _ in (255, 0, 0, 255) }
    let lineArt = try ImageControlCondition.prepare(png: red, width: 8, height: 8, mode: .lineart)
    #expect(lineArt.rgb[0] == 1 && lineArt.rgb[1] == 0 && lineArt.rgb[2] == 0)

    // A pose skeleton keeps its colours: the limb colours are what the OpenPose ControlNet reads.
    let pose = try ImageControlCondition.prepare(png: red, width: 8, height: 8, mode: .pose)
    #expect(pose.rgb[0] == 1 && pose.rgb[1] == 0 && pose.rgb[2] == 0)

    let depth = try ImageControlCondition.prepare(png: red, width: 8, height: 8, mode: .depth)
    #expect(abs(depth.rgb[0] - 0.2126) < 0.001)
    #expect(depth.rgb[0] == depth.rgb[1] && depth.rgb[1] == depth.rgb[2])

    // The decoder already composites premultiplied RGBA over black. Alpha must not be applied twice.
    let translucentRed = try Self.png(width: 8, height: 8) { _, _ in (128, 0, 0, 128) }
    let translucent = try ImageControlCondition.prepare(
      png: translucentRed, width: 8, height: 8, mode: .lineart)
    #expect(abs(translucent.rgb[0] - 128.0 / 255) < 0.01)
  }

  @Test func resizesWithinOutputBoundsAndRejectsInvalidInputs() throws {
    let png = try Self.png(width: 16, height: 8) { _, _ in (32, 64, 128, 255) }
    let resized = try ImageControlCondition.prepare(png: png, width: 64, height: 32, mode: .depth)
    #expect(resized.width == 64 && resized.height == 32 && resized.rgb.count == 64 * 32 * 3)

    #expect(throws: (any Error).self) {
      try ImageControlCondition.prepare(
        png: Data("not a png".utf8), width: 64, height: 64, mode: .canny)
    }
    #expect(throws: (any Error).self) {
      try ImageControlCondition.prepare(
        png: Data(repeating: 0, count: ImageControlCondition.maximumPNGBytes + 1),
        width: 64, height: 64, mode: .depth)
    }
    #expect(throws: (any Error).self) {
      try ImageControlCondition.prepare(png: png, width: 4096, height: 64, mode: .lineart)
    }
  }

  private static func png(
    width: Int, height: Int,
    pixel: (Int, Int) -> (UInt8, UInt8, UInt8, UInt8)
  ) throws -> Data {
    var rgba = [UInt8](repeating: 0, count: width * height * 4)
    for y in 0..<height {
      for x in 0..<width {
        let value = pixel(x, y)
        let offset = (y * width + x) * 4
        rgba[offset] = value.0
        rgba[offset + 1] = value.1
        rgba[offset + 2] = value.2
        rgba[offset + 3] = value.3
      }
    }
    let image = rgba.withUnsafeMutableBytes { storage -> CGImage? in
      guard
        let context = CGContext(
          data: storage.baseAddress, width: width, height: height, bitsPerComponent: 8,
          bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
      else { return nil }
      return context.makeImage()
    }
    let result = NSMutableData()
    guard let image,
      let destination = CGImageDestinationCreateWithData(result, "public.png" as CFString, 1, nil)
    else {
      throw ImageControlCondition.invalid("Test PNG creation failed.")
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else {
      throw ImageControlCondition.invalid("Test PNG encoding failed.")
    }
    return result as Data
  }
}

private struct UncheckedTestPipeline: @unchecked Sendable {
  let value: StableDiffusionImagePipeline
  init(_ value: StableDiffusionImagePipeline) { self.value = value }
}

private struct UncheckedTestNetwork: @unchecked Sendable {
  let value: StableDiffusionControlNet
  init(_ value: StableDiffusionControlNet) { self.value = value }
}

private final class StepCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  func increment() { lock.withLock { count += 1 } }
  var value: Int { lock.withLock { count } }
}
