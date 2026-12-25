// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Parity row 1501, v295 image case (specs/orvlet-engine-images.md, "Options of the chosen model"):
/// the catalog reports what each image model accepts, read from its configuration before loading,
/// and the route refuses what a family cannot do as `unavailable_capability`, not as a malformed
/// request. The env-gated case compares the options read from files with the loaded pipeline.
@Suite(.serialized) struct ImageModelOptionsRow1501Tests {
  static let sd15UNet = #"""
    {"_class_name":"UNet2DConditionModel","attention_head_dim":8,"block_out_channels":[320,640,1280,1280],
     "cross_attention_dim":768,"down_block_types":["CrossAttnDownBlock2D","CrossAttnDownBlock2D","CrossAttnDownBlock2D","DownBlock2D"],
     "in_channels":4,"layers_per_block":2,"norm_num_groups":32,"out_channels":4,"sample_size":64,
     "up_block_types":["UpBlock2D","CrossAttnUpBlock2D","CrossAttnUpBlock2D","CrossAttnUpBlock2D"]}
    """#
  static let vae = #"{"_class_name":"AutoencoderKL","block_out_channels":[128,256,512,512],"latent_channels":4,"out_channels":3}"#

  func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-image-options-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  /// A diffusers folder with real-shaped configurations and placeholder weights.
  func pipeline(in models: URL, name: String, pipeline: String, configs: [String: String], weights: [String]) throws -> URL {
    let root = models.appendingPathComponent(name, isDirectory: true)
    let manager = FileManager.default
    try manager.createDirectory(at: root, withIntermediateDirectories: true)
    try #"{"_class_name": "\#(pipeline)"}"#.write(to: root.appendingPathComponent("model_index.json"), atomically: true, encoding: .utf8)
    for (component, json) in configs {
      try manager.createDirectory(at: root.appendingPathComponent(component), withIntermediateDirectories: true)
      try json.write(to: root.appendingPathComponent("\(component)/config.json"), atomically: true, encoding: .utf8)
    }
    for component in weights {
      let name = component.hasPrefix("text_encoder") ? "model.safetensors" : "diffusion_pytorch_model.safetensors"
      try Data(repeating: 1, count: 1024).write(to: root.appendingPathComponent("\(component)/\(name)"))
    }
    try manager.createDirectory(at: root.appendingPathComponent("tokenizer"), withIntermediateDirectories: true)
    try "{}".write(to: root.appendingPathComponent("tokenizer/vocab.json"), atomically: true, encoding: .utf8)
    try "#version\n".write(to: root.appendingPathComponent("tokenizer/merges.txt"), atomically: true, encoding: .utf8)
    try manager.createDirectory(at: root.appendingPathComponent("tokenizer_2"), withIntermediateDirectories: true)
    try "{}".write(to: root.appendingPathComponent("tokenizer_2/tokenizer.json"), atomically: true, encoding: .utf8)
    return root
  }

  @Test func catalogReportsEachFamilysSizesCountsEditsAndSettings() async throws {
    let home = try folder(), models = try folder()
    defer { try? FileManager.default.removeItem(at: home); try? FileManager.default.removeItem(at: models) }
    _ = try pipeline(in: models, name: "sd15", pipeline: "StableDiffusionPipeline",
      configs: ["unet": Self.sd15UNet, "vae": Self.vae, "text_encoder": "{}", "scheduler": "{}"],
      weights: ["unet", "vae", "text_encoder"])
    _ = try pipeline(in: models, name: "sd-decode-only", pipeline: "StableDiffusionPipeline",
      configs: ["unet": Self.sd15UNet, "text_encoder": "{}", "scheduler": "{}",
        "vae": #"{"block_out_channels":[128,256,512,512],"use_quant_conv":false}"#],
      weights: ["unet", "vae", "text_encoder"])
    _ = try pipeline(in: models, name: "schnell", pipeline: "FluxPipeline",
      configs: ["transformer": "{}", "vae": #"{"block_out_channels":[128,256,512,512],"latent_channels":16}"#,
        "text_encoder": "{}", "text_encoder_2": "{}", "scheduler": "{}"],
      weights: ["transformer", "vae", "text_encoder", "text_encoder_2"])
    _ = try pipeline(in: models, name: "dev", pipeline: "FluxPipeline",
      configs: ["transformer": #"{"guidance_embeds": true}"#, "vae": #"{"block_out_channels":[128,256,512,512],"latent_channels":16}"#,
        "text_encoder": "{}", "text_encoder_2": "{}", "scheduler": "{}"],
      weights: ["transformer", "vae", "text_encoder", "text_encoder_2"])
    _ = try pipeline(in: models, name: "unreadable-vae", pipeline: "FluxPipeline",
      configs: ["transformer": "{}", "vae": "{}", "text_encoder": "{}", "text_encoder_2": "{}", "scheduler": "{}"],
      weights: ["transformer", "vae", "text_encoder", "text_encoder_2"])

    let entries = await ModelDiscovery.assess(ModelDiscovery.discover(home: home, orvletModels: models))
    let byID = Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0) })

    let sd = try #require(byID["orvlet/sd15"]?.imageOptions)
    #expect(sd.family == "stable-diffusion" && sd.nativeWidth == 512 && sd.nativeHeight == 512 && sd.sizeMultiple == 64)
    #expect(sd.minSide == 256 && sd.maxSide == 4096 && sd.maxPixels == 4096 * 4096 && sd.maxImages == 4)
    #expect(sd.defaultSteps == 25 && sd.maxSteps == 100 && sd.guidance && sd.negativePrompt && sd.control)
    #expect(sd.editing && sd.editingReason == nil)

    let decodeOnly = try #require(byID["orvlet/sd-decode-only"]?.imageOptions)
    #expect(!decodeOnly.editing && decodeOnly.editingReason?.contains("decode-only") == true)

    let schnell = try #require(byID["orvlet/schnell"]?.imageOptions)
    #expect(schnell.family == "flux" && schnell.nativeWidth == 1024 && schnell.sizeMultiple == 16)
    #expect(schnell.defaultSteps == 4 && schnell.maxSteps == 50 && !schnell.guidance && !schnell.negativePrompt)
    #expect(!schnell.editing && schnell.editingReason?.contains("text only") == true && !schnell.control)

    let dev = try #require(byID["orvlet/dev"]?.imageOptions)
    #expect(dev.guidance && dev.defaultSteps == 28)

    // A configuration the engine cannot read reports no options; the entry stays listed.
    #expect(byID["orvlet/unreadable-vae"]?.kind == "image" && byID["orvlet/unreadable-vae"]?.imageOptions == nil)

    // The options travel in the catalog JSON Main receives.
    let json = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(byID["orvlet/sd15"])) as? [String: Any])
    let encoded = try #require(json["imageOptions"] as? [String: Any])
    #expect(encoded["sizeMultiple"] as? Int == 64 && encoded["editing"] as? Bool == true)
  }

  /// Row 2653: the family trained on structured JSON prompts reports the shape of its prompt; the
  /// other families keep the free-text prompt.
  @Test func flux2KleinReportsItsJsonCaptionSchema() throws {
    let caption = try #require(ImageModelOptions.caption(for: .flux2Klein))
    #expect(caption.format == "json" && caption.schema.type == "object" && caption.maxCharacters == 3800)
    let properties = try #require(caption.schema.properties)
    #expect(Set(properties.keys) == ["scene", "objects", "layout", "style"])
    #expect(properties["objects"]?.maxItems == 8 && properties["objects"]?.items?.type == "object")
    #expect(properties["layout"]?.properties?["framing"]?.values == ["close-up", "medium shot", "wide shot"])
    #expect(caption.schema.required == ["scene", "style"])

    // The options travel in the catalog JSON under the key the shared parser reads.
    let data = try JSONEncoder().encode(ImageModelOptions.caption(for: .flux2Klein))
    let object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(object["format"] as? String == "json" && object["maxCharacters"] as? Int == 3800)
    let schema = try #require(object["schema"] as? [String: Any])
    #expect(schema["type"] as? String == "object")
    let style = try #require((schema["properties"] as? [String: Any])?["style"] as? [String: Any])
    #expect((style["required"] as? [String]) == ["medium", "lighting"])

    #expect(ImageModelOptions.caption(for: .flux) == nil && ImageModelOptions.caption(for: .stableDiffusion) == nil)
  }

  @Test func familyRefusalsAreUnsupportedCapabilitiesNotMalformedRequests() throws {
    let source = try ImageMaskInpaintingRow1283ReviewerTests.png(base: [10, 20, 30])
    let edit = try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: [
      "prompt": "fill", "image": source.base64EncodedString(),
    ]))
    let flux = FakePipeline(guidance: false)
    do {
      _ = try edit.job(for: flux, seed: 1)
      Issue.record("an edit on FLUX must be refused")
    } catch {
      let failure = try #require(error as? CoreFailure)
      #expect(failure.code == "unavailable_capability" && failure.message.contains("does not support image-to-image"))
      #expect(LocalModelServer.status(for: failure) == 400 && LocalModelServer.errorCode(for: failure) == "unavailable_capability")
    }
    let guided = try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: ["prompt": "x", "guidance_scale": 3]))
    #expect(throws: CoreFailure.self) { try guided.job(for: flux, seed: 1) }
    // A malformed request stays invalid_input.
    do {
      _ = try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: ["prompt": "x", "size": "100x100"]))
      Issue.record("a size below 256 must be refused")
    } catch {
      #expect(LocalModelServer.errorCode(for: error) == "invalid_input")
    }
  }

  /// Real folders (read only): `ORVLET_ENGINE_TEST_IMAGE_OPTIONS_FOLDERS`, colon-separated. Each
  /// pipeline is loaded and its limits compared with the options read from its files.
  @Test func optionsReadFromFilesMatchTheLoadedPipeline() async throws {
    guard let list = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_IMAGE_OPTIONS_FOLDERS"] else {
      print("[image options] skipped: no ORVLET_ENGINE_TEST_IMAGE_OPTIONS_FOLDERS")
      return
    }
    MetalLibraryAnchor.register
    for path in list.split(separator: ":").map(String.init) {
      let folder = URL(fileURLWithPath: path, isDirectory: true)
      let family = try #require(ImageModelFiles.inspect(folder).family, "\(path) is not a supported image pipeline")
      let read = try #require(ImageModelOptions.read(folder: folder, family: family))
      let loaded = ImageModelOptions.of(try await ImagePipelineLoader.load(folder, family: family))
      var comparable = read
      comparable.editingReason = nil
      #expect(comparable == loaded, "\(path): read \(read) loaded \(loaded)")
      print("[image options] \(path): \(String(decoding: try JSONEncoder().encode(read), as: UTF8.self))")
      MLX.GPU.clearCache()
    }
  }
}
