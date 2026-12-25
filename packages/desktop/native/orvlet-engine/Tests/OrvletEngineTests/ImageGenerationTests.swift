// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

/// Image generation (specs/orvlet-engine-images.md): request validation and size limits, the memory
/// policy, output confinement, schedules, discovery, and the HTTP route with a stand-in pipeline.
/// Real pipelines are checked in ImageParityTests and, with a model on disk, below
/// (`ORVLET_ENGINE_TEST_IMAGE_HOME`).
@Suite(.serialized) struct ImageGenerationTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)

  static func request(_ fields: [String: Any]) throws -> ImageGenerationRequest {
    try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: fields))
  }

  static func refusal(_ fields: [String: Any]) -> String? {
    do { _ = try request(fields); return nil } catch { return LocalModelServer.message(for: error) }
  }

  @Test func imageLoRARequestShapeIsStrictAndDoesNotReadFiles() throws {
    let selections: [[String: Any]] = [["path": "/tmp/not-created.safetensors", "scale": -0.25]]
    let request = try Self.request(["prompt": "flower", "loras": selections, "guidance_scale": 0])
    #expect(request.loras == [.init(path: "/tmp/not-created.safetensors", scale: -0.25)])
    #expect(request.guidanceScale == 0)
    #expect(try Self.request(["prompt": "flower"]).loras.isEmpty)
    let invalid: [Any] = [NSNull(), "bad", [["path": "relative.safetensors", "scale": 1]],
      [["path": "/tmp/a.safetensors", "scale": true]], [["path": "/tmp/a.safetensors", "scale": 5]],
      [["path": "/tmp/a\0.safetensors", "scale": 1]],
      [["path": "/tmp/a.safetensors", "scale": 1, "unexpected": 1]], selections + selections]
    for bad in invalid {
      #expect(Self.refusal(["prompt": "flower", "loras": bad]) != nil)
    }
    #expect(Self.refusal(["prompt": "flower", "loras": Array(repeating: selections[0], count: 5)]) != nil)
  }

  @Test func imageLoRAMemoryReservationIncludesMergeAndSaturatesOverflow() {
    #expect(ImageMemoryPolicy.loading(weightsBytes: 100, adapterBytes: 0) == 100)
    #expect(ImageMemoryPolicy.loading(weightsBytes: 100, adapterBytes: 20, largestFloat32WeightBytes: 32) == 436)
    #expect(ImageMemoryPolicy.loading(weightsBytes: 100, adapterBytes: 20) == UInt64.max)
    #expect(ImageMemoryPolicy.loading(weightsBytes: UInt64.max, adapterBytes: 1, largestFloat32WeightBytes: 32) == UInt64.max)
    #expect(ImageMemoryPolicy.loading(weightsBytes: 100, adapterBytes: 1, largestFloat32WeightBytes: UInt64.max) == UInt64.max)
    let plan = ImageMemoryPolicy.plan(family: .flux, weightsBytes: 100, width: 256, height: 256, adapterBytes: 20, largestFloat32WeightBytes: 32)
    #expect(plan.residentBytes == 100 + ImageMemoryPolicy.overheadBytes)
    #expect(plan.loadingBytes == 436)
  }

  /// Actual loader → normalized denoiser weights → existing merger, using tiny safetensors.
  @Test func denoiserLoaderAppliesTheAdapterAndRefusesUnsupportedTargets() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let base = folder.appendingPathComponent("base")
    try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
    try MLX.save(arrays: ["linear.weight": MLXArray([Float(1.0), 2, 3, 4]).reshaped(2, 2)],
      url: base.appendingPathComponent("diffusion_pytorch_model.safetensors"))
    let adapter = folder.appendingPathComponent("style.safetensors")
    try MLX.save(arrays: ["linear.lora_A.weight": MLXArray([Float(1.0), 0]).reshaped(1, 2),
      "linear.lora_B.weight": MLXArray([Float(2.0), 4]).reshaped(2, 1)], url: adapter)
    let loras = try DiffusionLoRAsV153.resolve([.init(path: adapter.path, scale: 0.5)])
    let module = ImageLoRALinearFixture()
    try ImagePipelineLoader.loadWeights(module, directory: base, dtype: .float32, loras: loras, family: .flux)
    #expect(module.linear.weight.asArray(Float.self) == [2, 2, 5, 4])
    #expect(throws: (any Error).self) {
      try ImagePipelineLoader.loadWeights(ImageLoRALinearFixture(), directory: base, dtype: .float32, loras: loras)
    }
    try MLX.save(arrays: ["unmatched.lora_A.weight": MLXArray([Float(1.0), 0]).reshaped(1, 2),
      "unmatched.lora_B.weight": MLXArray([Float(2.0), 4]).reshaped(2, 1)], url: adapter)
    #expect(throws: (any Error).self) {
      try ImagePipelineLoader.loadWeights(ImageLoRALinearFixture(), directory: base, dtype: .float32,
        loras: try DiffusionLoRAsV153.resolve([.init(path: adapter.path, scale: 1)]), family: .flux)
    }
  }

  @Test func actualImageOwnerReusesOnlyExactVariantsAndRefusesChangedAdapters() async throws {
    let home = try temporaryFolder(), state = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: home); try? FileManager.default.removeItem(at: state) }
    let model = try Self.fakePipelineFolder(home: home, repository: "acme/tiny-flux")
    try MLX.save(arrays: ["linear.weight": MLXArray([Float(1.0), 2, 3, 4]).reshaped(2, 2)],
      url: model.appendingPathComponent("transformer/diffusion_pytorch_model.safetensors"))
    let adapter = home.appendingPathComponent("style.safetensors")
    try Data([1, 2, 3]).write(to: adapter)
    var options = EngineOptions(); options.home = home.path; options.imageModel = "acme/tiny-flux"; options.stateDirectory = state.path
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    let loads = ImageLoRALoadRecorder()
    let images = EngineImageHost(governor: governor, host: host, options: options) { _, _, loras in
      await loads.record(loras)
      return FakePipeline(guidance: true)
    }
    await host.attachImages(images)
    func request(_ scale: Float?) throws -> ImageGenerationRequest {
      var fields: [String: Any] = ["prompt": "flower", "seed": 7, "steps": 1, "size": "256x256"]
      if let scale { fields["loras"] = [["path": adapter.path, "scale": scale]] }
      return try Self.request(fields)
    }
    _ = try await images.generate(request(0.5), onEvent: { _ in })
    _ = try await images.generate(request(0.5), onEvent: { _ in })
    #expect(await loads.scales() == [[0.5]])
    _ = try await images.generate(request(-1), onEvent: { _ in })
    #expect(await loads.scales() == [[0.5], [-1]])
    _ = try await images.generate(request(nil), onEvent: { _ in })
    #expect(await loads.scales() == [[0.5], [-1], []])
    _ = try await images.generate(request(0), onEvent: { _ in })
    try Data([1, 2, 3, 4]).write(to: adapter)
    do {
      _ = try await images.generate(request(0), onEvent: { _ in })
      Issue.record("changed adapter was silently reloaded")
    } catch let error as CoreFailure { #expect(error.code == "provider_changed") }
    #expect(await images.loadedModelID() == nil)
    #expect(await loads.scales() == [[0.5], [-1], [], [0]])
    await host.shutdown()
  }

  // MARK: Request validation and size limits

  @Test func acceptsTheOpenAIShapeAndEngineFields() throws {
    let parsed = try Self.request(["model": "m", "prompt": "a fox", "n": 2, "size": "512x768", "steps": 4, "seed": 42,
      "response_format": "b64_json", "stream": true, "output_format": "png", "quality": "auto"])
    #expect(parsed.model == "m" && parsed.prompt == "a fox" && parsed.count == 2)
    #expect(parsed.width == 512 && parsed.height == 768 && parsed.steps == 4 && parsed.seed == 42)
    #expect(parsed.responseFormat == "b64_json" && parsed.stream)
    let minimal = try Self.request(["prompt": "x"])
    #expect(minimal.model == nil && minimal.count == 1 && minimal.width == nil && minimal.steps == nil)
    #expect(minimal.responseFormat == "b64_json" && !minimal.stream)
    #expect(try Self.request(["prompt": "x", "size": "auto"]).width == nil)
  }

  @Test func refusesWhatTheEngineCannotHonor() throws {
    #expect(Self.refusal([:])?.contains("prompt") == true)
    #expect(Self.refusal(["prompt": "   "])?.contains("prompt") == true)
    #expect(Self.refusal(["prompt": String(repeating: "a", count: 4001)])?.contains("4000") == true)
    #expect(Self.refusal(["prompt": "x", "user": "someone"])?.contains("user") == true)
    #expect(Self.refusal(["prompt": "x", "n": 0]) != nil)
    #expect(Self.refusal(["prompt": "x", "n": 5]) != nil)
    #expect(Self.refusal(["prompt": "x", "n": true]) != nil)
    #expect(Self.refusal(["prompt": "x", "steps": 0]) != nil)
    #expect(Self.refusal(["prompt": "x", "steps": 101]) != nil)
    #expect(Self.refusal(["prompt": "x", "steps": 2.5]) != nil)
    #expect(Self.refusal(["prompt": "x", "seed": -1]) != nil)
    #expect(Self.refusal(["prompt": "x", "seed": 4_294_967_296]) != nil)
    #expect(Self.refusal(["prompt": "x", "guidance_scale": 31]) != nil)
    #expect(Self.refusal(["prompt": "x", "response_format": "file"]) != nil)
    #expect(Self.refusal(["prompt": "x", "stream": "yes"]) != nil)
    #expect(Self.refusal(["prompt": "x", "output_format": "jpeg"])?.contains("PNG") == true)
    #expect(Self.refusal(["prompt": "x", "quality": "hd"]) != nil)
    #expect(Self.refusal(["prompt": "x", "style": "vivid"]) != nil)
    #expect(Self.refusal(["prompt": "x", "model": ""]) != nil)
    let big = Data(repeating: 0x20, count: ImageGenerationRequest.maximumBodyBytes + 1)
    #expect(throws: (any Error).self) { try ImageGenerationRequest(body: big) }
  }

  @Test func enforcesSizeLimits() throws {
    for bad in ["512", "512x", "x512", "512*512", "abcx512", "-512x512", "512x512x512", "\u{FF15}\u{FF11}\u{FF12}x512"] {
      #expect(Self.refusal(["prompt": "x", "size": bad])?.contains("WIDTHxHEIGHT") == true, "\(bad)")
    }
    #expect(Self.refusal(["prompt": "x", "size": "128x512"])?.contains("256") == true)
    #expect(Self.refusal(["prompt": "x", "size": "512x8192"])?.contains("4096") == true)
    #expect(Self.refusal(["prompt": "x", "size": "516x512"])?.contains("multiple of 8") == true)
    #expect(Self.refusal(["prompt": "x", "size": 512]) != nil)
    #expect(try Self.request(["prompt": "x", "size": "2048x2048"]).width == 2048)
    #expect(try Self.request(["prompt": "x", "size": "4096x4096"]).width == 4096)
    #expect(try Self.request(["prompt": "x", "size": "256X1024"]).height == 1024)
  }

  @Test func referenceImagesCapTheRequestAtFourMegapixels() throws {
    let source = try Self.png(width: 1024, height: 1024)
    let editable = FakePipeline(guidance: false, editing: true)
    let job = try Self.request(["prompt": "x", "image": source, "strength": 0.6]).job(for: editable, seed: 1)
    #expect(job.width == 1024 && job.height == 1024, "an edit without size matches its first reference")
    #expect(try Self.request(["prompt": "x", "image": source, "size": "2048x2048"]).job(for: editable, seed: 1).width == 2048)
    #expect(throws: (any Error).self) {
      _ = try Self.request(["prompt": "x", "image": source, "size": "3072x2048"]).job(for: editable, seed: 1)
    }
  }

  static func png(width: Int, height: Int) throws -> String {
    let space = CGColorSpaceCreateDeviceRGB()
    let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
      bytesPerRow: width * 4, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    context.setFillColor(CGColor(red: 0.2, green: 0.4, blue: 0.6, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let image = try #require(context.makeImage())
    let data = NSMutableData()
    let destination = try #require(CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil))
    CGImageDestinationAddImage(destination, image, nil)
    #expect(CGImageDestinationFinalize(destination))
    return (data as Data).base64EncodedString()
  }

  @Test func familyLimitsAndDefaultsApplyPerPipeline() throws {
    let schnell = FakePipeline(guidance: false)
    let job = try Self.request(["prompt": "x"]).job(for: schnell, seed: 9)
    #expect(job.width == 256 && job.height == 256 && job.steps == 4 && job.seed == 9 && job.guidanceScale == nil)
    #expect(throws: (any Error).self) { try Self.request(["prompt": "x", "size": "264x256"]).job(for: schnell, seed: 0) }
    #expect(throws: (any Error).self) { try Self.request(["prompt": "x", "guidance_scale": 3]).job(for: schnell, seed: 0) }
    #expect(throws: (any Error).self) { try Self.request(["prompt": "x", "negative_prompt": "blur"]).job(for: schnell, seed: 0) }
    #expect(throws: (any Error).self) { try Self.request(["prompt": "x", "steps": 60]).job(for: schnell, seed: 0) }
    let guided = try Self.request(["prompt": "x", "guidance_scale": 2]).job(for: FakePipeline(guidance: true), seed: 0)
    #expect(guided.guidanceScale == 2)
  }

  @Test func imageEditingCapabilityIsRejectedForDecodeOnlyVAEsBeforeLoading() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let vae = folder.appendingPathComponent("vae", isDirectory: true)
    try FileManager.default.createDirectory(at: vae, withIntermediateDirectories: true)
    let config = vae.appendingPathComponent("config.json")
    try #"{"block_out_channels":[32,64,128,256],"use_quant_conv":false}"#.write(to: config, atomically: true, encoding: .utf8)
    #expect(!ImageModelFiles.vaeSupportsImageEncoding(at: folder))
    try #"{"block_out_channels":[32,64,128,256]}"#.write(to: config, atomically: true, encoding: .utf8)
    #expect(ImageModelFiles.vaeSupportsImageEncoding(at: folder), "the config default matches AutoencoderKLConfiguration")
  }

  // MARK: Memory policy

  @Test func memoryPolicyNeverEvictsTheChatModel() {
    let gb: UInt64 = 1_000_000_000
    let plan = ImageMemoryPolicy.plan(family: .flux, weightsBytes: 34 * gb, width: 1024, height: 1024)
    #expect(plan.residentBytes == 34 * gb + ImageMemoryPolicy.overheadBytes)
    #expect(plan.loadingBytes == 34 * gb)
    #expect(plan.workingBytes == ImageMemoryPolicy.baseWorkingBytes + 1024 * 1024 * 8 * 1024)
    #expect(ImageMemoryPolicy.working(family: .stableDiffusion, width: 512, height: 512) < plan.workingBytes)
    let baseline = ImageMemoryPolicy.working(family: .stableDiffusion, width: 512, height: 512)
    let editing = ImageMemoryPolicy.working(family: .stableDiffusion, width: 512, height: 512,
      sourceImageBytes: 120, maskImageBytes: 80, editsSource: true, hasMask: true)
    #expect(editing == baseline + 200 + 512 * 512 * 29)

    let chat = ImageMemoryPolicy.ChatModel(name: "Qwen3-8B-4bit", bytes: 5 * gb)
    #expect(ImageMemoryPolicy.refusal(requiredBytes: 10 * gb, availableBytes: 20 * gb, budgetBytes: 100 * gb,
      chatModel: chat, criticalPressure: false, imageModel: "FLUX") == nil)
    let critical = ImageMemoryPolicy.refusal(requiredBytes: 1, availableBytes: 20 * gb, budgetBytes: 100 * gb,
      chatModel: nil, criticalPressure: true, imageModel: "FLUX")
    #expect(critical?.code == "resource_pressure" && critical?.message.contains("critical") == true)
    let tooLarge = ImageMemoryPolicy.refusal(requiredBytes: 120 * gb, availableBytes: 20 * gb, budgetBytes: 100 * gb,
      chatModel: chat, criticalPressure: false, imageModel: "FLUX")
    #expect(tooLarge?.code == "unavailable_capability" && tooLarge?.message.contains("smaller image model") == true)
    // Fits only without the chat model: refused, the chat model is named and kept.
    let blocked = ImageMemoryPolicy.refusal(requiredBytes: 22 * gb, availableBytes: 20 * gb, budgetBytes: 100 * gb,
      chatModel: chat, criticalPressure: false, imageModel: "FLUX")
    #expect(blocked?.code == "resource_pressure")
    #expect(blocked?.message.contains("Qwen3-8B-4bit") == true && blocked?.message.contains("never unloads") == true)
    #expect(LocalModelServer.status(for: blocked!) == 503)
    let crowded = ImageMemoryPolicy.refusal(requiredBytes: 40 * gb, availableBytes: 20 * gb, budgetBytes: 100 * gb,
      chatModel: chat, criticalPressure: false, imageModel: "FLUX")
    #expect(crowded?.message.contains("Close other apps") == true)
  }

  // MARK: Output confinement

  @Test func outputsStayInTheEnginesImagesFolder() throws {
    let state = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: state) }
    let store = try #require(ImageOutputStore(stateDirectory: state.path))
    let file = try store.write(Data([1, 2, 3]))
    #expect(file.deletingLastPathComponent().resolvingSymlinksInPath().path
      == state.appendingPathComponent("images").resolvingSymlinksInPath().path)
    #expect(file.lastPathComponent.hasPrefix("image-") && file.pathExtension == "png")
    let folderMode = try FileManager.default.attributesOfItem(atPath: state.appendingPathComponent("images").path)[.posixPermissions] as? Int
    let fileMode = try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? Int
    #expect(folderMode == 0o700 && fileMode == 0o600)
    #expect(ImageOutputStore(stateDirectory: nil) == nil && ImageOutputStore(stateDirectory: "") == nil)

    // A link in place of the folder is refused and nothing is written through it.
    let linked = try temporaryFolder(), outside = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: linked); try? FileManager.default.removeItem(at: outside) }
    try FileManager.default.createSymbolicLink(at: linked.appendingPathComponent("images"), withDestinationURL: outside)
    #expect(throws: (any Error).self) { try ImageOutputStore(stateDirectory: linked.path)!.write(Data([1])) }
    #expect(try FileManager.default.contentsOfDirectory(atPath: outside.path).isEmpty)
    // A file in place of the folder is refused.
    let blocked = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: blocked) }
    try Data().write(to: blocked.appendingPathComponent("images"))
    #expect(throws: (any Error).self) { try ImageOutputStore(stateDirectory: blocked.path)!.write(Data([1])) }
  }

  @Test func outputsArePrunedToTheNewest() throws {
    let state = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: state) }
    let store = try #require(ImageOutputStore(stateDirectory: state.path))
    let folder = try store.prepare()
    try Data([9]).write(to: folder.appendingPathComponent("notes.txt"))
    for index in 0 ..< ImageOutputStore.keptFiles + 3 {
      _ = try store.write(Data([UInt8(index % 255)]), now: Date(timeIntervalSince1970: TimeInterval(index)))
    }
    let names = try FileManager.default.contentsOfDirectory(atPath: folder.path)
    #expect(names.filter { $0.hasPrefix("image-") }.count == ImageOutputStore.keptFiles)
    #expect(names.contains("notes.txt"))
  }

  // MARK: Schedules

  @Test func schedulesMatchDiffusers() throws {
    // Values from diffusers 0.40 (FlowMatchEulerDiscreteScheduler, DPMSolverMultistepScheduler).
    #expect(FlowMatchSchedule(steps: 4, imageTokens: 4096, configuration: ["shift": 1.0]).sigmas == [1, 0.75, 0.5, 0.25, 0])
    let shifted = FlowMatchSchedule(steps: 4, imageTokens: 4096, configuration: ["use_dynamic_shifting": true])
    for (a, b) in zip(shifted.sigmas, [1.0, 0.9045307636260986, 0.7595109343528748, 0.5128441452980042, 0.0]) {
      #expect(abs(Double(a) - b) < 1e-6)
    }
    let dpm = try DPMSolverSchedule(steps: 20, configuration: [:])
    #expect(dpm.timesteps == [999, 949, 899, 849, 799, 749, 699, 649, 599, 549, 500, 450, 400, 350, 300, 250, 200, 150, 100, 50])
    let four = try DPMSolverSchedule(steps: 4, configuration: [:])
    for (a, b) in zip(four.sigmas, [14.614647, 4.081731, 1.6182797, 0.69579947, 0]) { #expect(abs(a - b) < 1e-4) }
    #expect(!four.usesSecondOrder(index: 0) && four.usesSecondOrder(index: 1) && !four.usesSecondOrder(index: 3))
    #expect(four.coefficients(index: 3, secondOrder: false) == (0, 1, 0))
    #expect(throws: (any Error).self) { try DPMSolverSchedule(steps: 4, configuration: ["prediction_type": "v_prediction"]) }
  }

  // MARK: Discovery

  @Test func findsDiffusersPipelinesAndExplainsTheOthers() async throws {
    let home = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: home) }
    let flux = try Self.fakePipelineFolder(home: home, repository: "acme/tiny-flux")
    _ = flux
    let pickled = try Self.fakePipelineFolder(home: home, repository: "acme/pickled", weights: "diffusion_pytorch_model.bin")
    _ = pickled
    let partial = try Self.fakePipelineFolder(home: home, repository: "acme/partial")
    try FileManager.default.removeItem(at: partial.appendingPathComponent("tokenizer_2"))
    // A cache entry with only refs/main (a download that never started) is not listed.
    let empty = home.appendingPathComponent(".cache/huggingface/hub/models--black-forest-labs--FLUX.1-schnell/refs")
    try FileManager.default.createDirectory(at: empty, withIntermediateDirectories: true)
    try "741f7c3ce8b383c54771c7003378a50191e9efe9".write(to: empty.appendingPathComponent("main"), atomically: true, encoding: .utf8)

    let entries = await ModelDiscovery.assess(ModelDiscovery.discover(home: home, orvletModels: nil))
    let byID = Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0) })
    #expect(byID["acme/tiny-flux"]?.kind == "image" && byID["acme/tiny-flux"]?.format == "diffusers")
    #expect(byID["acme/tiny-flux"]?.capabilities == ["image"])
    #expect(byID["acme/pickled"]?.kind == "unsupported" && byID["acme/pickled"]?.readiness.contains("pickle") == true)
    #expect(byID["acme/partial"]?.kind == "unsupported" && byID["acme/partial"]?.readiness.contains("tokenizer_2") == true)
    #expect(byID["black-forest-labs/FLUX.1-schnell"] == nil)
  }

  // MARK: HTTP

  @Test func servesImagesWithTheSameLoopbackRules() async throws {
    try await withImageServer(imageModel: "acme/tiny-flux") { port, host, images, state in
      // Token and Origin rules are unchanged.
      let body = try JSONSerialization.data(withJSONObject: ["prompt": "a fox", "size": "256x256", "seed": 5])
      #expect(try await http(port, "POST", path: "/v1/images/generations", token: nil, body: body).status == 401)
      #expect(try rawExchange(port: port, request: Data(("POST /v1/images/generations HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n"
        + "Authorization: Bearer \(Self.token)\r\nOrigin: https://example.com\r\nContent-Length: 2\r\n\r\n{}").utf8)).hasPrefix("HTTP/1.1 403"))

      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: body,
        contentType: "application/json")
      #expect(reply.status == 200)
      let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      let data = try #require(json["data"] as? [[String: Any]])
      #expect(data.count == 1 && (data[0]["seed"] as? Int) == 5 && json["model"] as? String == "acme/tiny-flux")
      let png = try #require(Data(base64Encoded: data[0]["b64_json"] as? String ?? ""))
      let source = try #require(CGImageSourceCreateWithData(png as CFData, nil))
      let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
      #expect(image.width == 256 && image.height == 256)
      #expect(await images.loadedModelID() == "acme/tiny-flux")
      #expect(await host.status().imageModel == "acme/tiny-flux")

      // Another model is refused and the loaded one stays: API requests never swap models.
      let other = try JSONSerialization.data(withJSONObject: ["prompt": "a fox", "model": "acme/other"])
      #expect(try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: other).status == 404)
      #expect(await images.loadedModelID() == "acme/tiny-flux")

      // url: written only to the engine's images folder.
      let url = try JSONSerialization.data(withJSONObject: ["prompt": "a fox", "size": "256x256", "response_format": "url", "n": 2])
      let saved = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: url)
      let savedJSON = try #require(try JSONSerialization.jsonObject(with: saved.body) as? [String: Any])
      let paths = (savedJSON["data"] as? [[String: Any]] ?? []).compactMap { $0["path"] as? String }
      #expect(paths.count == 2)
      for path in paths {
        #expect(URL(fileURLWithPath: path).deletingLastPathComponent().resolvingSymlinksInPath().path
          == state.appendingPathComponent("images").resolvingSymlinksInPath().path)
      }

      // Streaming: progress for each step, then the result.
      let streamed = try JSONSerialization.data(withJSONObject: ["prompt": "a fox", "size": "256x256", "stream": true, "steps": 3])
      let events = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: streamed)
      let text = String(decoding: events.body, as: UTF8.self)
      #expect(events.type?.hasPrefix("text/event-stream") == true)
      #expect(text.components(separatedBy: "event: image_generation.progress").count - 1 >= 4)
      #expect(text.contains("\"step\":3") && text.contains("event: image_generation.completed"))

      // /v1/models names the image model.
      let models = try await http(port, path: "/v1/models", token: Self.token)
      #expect(String(decoding: models.body, as: UTF8.self).contains("\"images\""))
    }
  }

  @Test func refusesImagesUntilAModelIsChosen() async throws {
    try await withImageServer(imageModel: nil) { port, _, _, _ in
      let body = try JSONSerialization.data(withJSONObject: ["prompt": "a fox"])
      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: body)
      #expect(reply.status == 400)
      #expect(String(decoding: reply.body, as: UTF8.self).contains("Use for images"))
    }
    try await withImageServer(imageModel: "acme/missing") { port, _, _, _ in
      let body = try JSONSerialization.data(withJSONObject: ["prompt": "a fox"])
      #expect(try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: body).status == 404)
    }
  }

  @Test func releasesTheImageModelWhenTheChoiceChanges() async throws {
    try await withImageServer(imageModel: "acme/tiny-flux") { port, host, images, _ in
      let body = try JSONSerialization.data(withJSONObject: ["prompt": "a fox", "size": "256x256"])
      #expect(try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: body).status == 200)
      #expect(await images.loadedModelID() == "acme/tiny-flux")
      var options = EngineOptions()
      options.imageModel = nil
      try await host.configure(options)
      #expect(await images.loadedModelID() == nil)
    }
  }

  // MARK: A real model (optional)

  /// With `ORVLET_ENGINE_TEST_IMAGE_HOME` (a home whose Hugging Face cache holds a supported model)
  /// and `ORVLET_ENGINE_TEST_IMAGE_MODEL` (its id): one real generation through the HTTP route,
  /// with time and peak memory printed and the PNG saved to `ORVLET_ENGINE_TEST_IMAGE_OUTPUT`.
  @Test func generatesWithARealModel() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let home = environment["ORVLET_ENGINE_TEST_IMAGE_HOME"], let model = environment["ORVLET_ENGINE_TEST_IMAGE_MODEL"] else {
      print("[image real] skipped: no ORVLET_ENGINE_TEST_IMAGE_HOME/MODEL")
      return
    }
    let size = environment["ORVLET_ENGINE_TEST_IMAGE_SIZE"] ?? "512x512"
    let steps = Int(environment["ORVLET_ENGINE_TEST_IMAGE_STEPS"] ?? "") ?? 4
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
    MLX.Memory.peakMemory = 0
    let footprintBefore = EngineModelHost.processFootprint() ?? 0
    for (index, prompt) in ["a red fox standing in fresh snow, golden hour, detailed photograph",
      "a lighthouse on a rocky coast at dusk, watercolor"].enumerated() {
      let body = try JSONSerialization.data(withJSONObject: ["prompt": prompt, "size": size, "steps": steps, "seed": 1234])
      let started = Date()
      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: body)
      let wall = Date().timeIntervalSince(started)
      #expect(reply.status == 200, "\(String(decoding: reply.body.prefix(500), as: UTF8.self))")
      let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      let timings = json["timings"] as? [String: Any] ?? [:]
      print("[image real] request \(index + 1): \(model) \(size) \(steps) steps: wall \(String(format: "%.2f", wall)) s, "
        + "generation \(timings["generation_seconds"] ?? "?") s, load \(timings["load_seconds"] ?? "none") s")
      let png = try #require(Data(base64Encoded: (json["data"] as? [[String: Any]])?.first?["b64_json"] as? String ?? ""))
      if let output = environment["ORVLET_ENGINE_TEST_IMAGE_OUTPUT"] {
        let file = URL(fileURLWithPath: output).appendingPathComponent("real-\(index + 1)-\(size)-\(steps)steps.png")
        try png.write(to: file)
        print("[image real] saved \(file.path) (\(png.count) bytes)")
      }
    }
    print("[image real] MLX peak memory \(MLX.Memory.peakMemory) bytes; process footprint before \(footprintBefore), "
      + "after \(EngineModelHost.processFootprint() ?? 0) bytes")
    await host.shutdown()
  }

  // MARK: Helpers

  func temporaryFolder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-image-tests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  /// A diffusers-layout FLUX folder in a fake Hugging Face cache (files are placeholders).
  static func fakePipelineFolder(home: URL, repository: String, weights: String = "diffusion_pytorch_model.safetensors") throws -> URL {
    let commit = "0123456789abcdef0123456789abcdef01234567"
    let model = home.appendingPathComponent(".cache/huggingface/hub/models--" + repository.replacingOccurrences(of: "/", with: "--"))
    let snapshot = model.appendingPathComponent("snapshots/\(commit)")
    let manager = FileManager.default
    try manager.createDirectory(at: model.appendingPathComponent("refs"), withIntermediateDirectories: true)
    try commit.write(to: model.appendingPathComponent("refs/main"), atomically: true, encoding: .utf8)
    try manager.createDirectory(at: snapshot, withIntermediateDirectories: true)
    try #"{"_class_name": "FluxPipeline"}"#.write(to: snapshot.appendingPathComponent("model_index.json"), atomically: true, encoding: .utf8)
    for component in ["transformer", "text_encoder", "text_encoder_2", "vae", "tokenizer", "tokenizer_2", "scheduler"] {
      let folder = snapshot.appendingPathComponent(component)
      try manager.createDirectory(at: folder, withIntermediateDirectories: true)
      try "{}".write(to: folder.appendingPathComponent("config.json"), atomically: true, encoding: .utf8)
    }
    for component in ["transformer", "vae"] {
      try Data(repeating: 1, count: 1024).write(to: snapshot.appendingPathComponent("\(component)/\(weights)"))
    }
    for component in ["text_encoder", "text_encoder_2"] {
      try Data(repeating: 1, count: 1024).write(to: snapshot.appendingPathComponent("\(component)/model.safetensors"))
    }
    try "{}".write(to: snapshot.appendingPathComponent("tokenizer/vocab.json"), atomically: true, encoding: .utf8)
    try "#version\n".write(to: snapshot.appendingPathComponent("tokenizer/merges.txt"), atomically: true, encoding: .utf8)
    try "{}".write(to: snapshot.appendingPathComponent("tokenizer_2/tokenizer.json"), atomically: true, encoding: .utf8)
    return snapshot
  }

  func withImageServer(imageModel: String?,
    _ body: (UInt16, EngineModelHost, EngineImageHost, URL) async throws -> Void) async throws {
    let home = try temporaryFolder(), state = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: home); try? FileManager.default.removeItem(at: state) }
    _ = try Self.fakePipelineFolder(home: home, repository: "acme/tiny-flux")
    var options = EngineOptions()
    options.home = home.path
    options.imageModel = imageModel
    options.stateDirectory = state.path
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    let images = EngineImageHost(governor: governor, host: host, options: options) { _, _, _ in FakePipeline(guidance: false) }
    await host.attachImages(images)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, imageResponder: images)
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)), host, images, state)
    await host.shutdown()
  }
}

/// A stand-in pipeline: a gradient, with a progress event per step.
final class FakePipeline: ImagePipeline {
  let guidance: Bool
  let editing: Bool
  init(guidance: Bool, editing: Bool = false) { self.guidance = guidance; self.editing = editing }
  var family: ImageModelFamily { .flux }
  var defaultSteps: Int { 4 }
  var maximumSteps: Int { 50 }
  var sizeMultiple: Int { 16 }
  var defaultSide: Int { 256 }
  var supportsImageEditing: Bool { editing }
  var defaultGuidance: Float? { guidance ? 3.5 : nil }
  var acceptsGuidance: Bool { guidance }
  var acceptsNegativePrompt: Bool { false }

  func generate(_ job: ImageJob, initialNoise: MLXArray?, progress: (ImageProgress) -> Void) throws -> [UInt8] {
    progress(.init(phase: "encoding", step: 0, steps: job.steps))
    for step in 1 ... job.steps { progress(.init(phase: "denoising", step: step, steps: job.steps)) }
    progress(.init(phase: "decoding", step: job.steps, steps: job.steps))
    var pixels = [UInt8](repeating: 0, count: job.width * job.height * 3)
    for y in 0 ..< job.height {
      for x in 0 ..< job.width {
        let offset = (y * job.width + x) * 3
        pixels[offset] = UInt8(x % 256); pixels[offset + 1] = UInt8(y % 256); pixels[offset + 2] = UInt8(job.seed % 256)
      }
    }
    return pixels
  }
}


final class ImageLoRALinearFixture: Module {
  let linear = Linear(2, 2, bias: false)
}

private actor ImageLoRALoadRecorder {
  private var values: [[Float]] = []
  func record(_ loras: [ResolvedDiffusionLoRAV153]) { values.append(loras.map(\.scale)) }
  func scales() -> [[Float]] { values }
}
