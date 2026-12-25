// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import MLX
import Testing
@testable import OrvletEngine

/// Real-checkpoint acceptance for parity row 1414 (specs/orvlet-engine-flux2-klein-row1414.md). It
/// runs a locally present FLUX.2 Klein diffusers folder through the production image route; it never
/// downloads weights. Skipped unless ORVLET_ENGINE_TEST_FLUX2_KLEIN_MODELS and _MODEL are set.
@Suite(.serialized) struct Flux2KleinRealGenerationRow1414Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)

  /// Read-only discovery and admission of a real Klein snapshot in a Hugging Face cache. Skipped
  /// unless ORVLET_ENGINE_TEST_FLUX2_KLEIN_HUB_HOME (a home holding .cache/huggingface/hub) and
  /// ORVLET_ENGINE_TEST_FLUX2_KLEIN_HUB_REPOSITORY (for example black-forest-labs/FLUX.2-klein-9B) are
  /// set; ORVLET_ENGINE_TEST_FLUX2_KLEIN_HUB_CAPACITY (`4B` or `9B`) pins the validated size.
  @Test func discoversAndAdmitsARealKleinSnapshotInTheHubCache() throws {
    let environment = ProcessInfo.processInfo.environment
    guard let home = environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_HUB_HOME"],
      let repository = environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_HUB_REPOSITORY"] else {
      print("[klein discovery] skipped: no ORVLET_ENGINE_TEST_FLUX2_KLEIN_HUB_HOME/REPOSITORY")
      return
    }
    let entries = ImageModelFiles.discover(home: URL(fileURLWithPath: home, isDirectory: true), orvletModels: nil)
    var entry = try #require(entries.first { $0.id == repository }, "The Hugging Face cache snapshot must be discovered.")
    ImageModelFiles.assess(&entry)
    #expect(entry.kind == "image", "admission: \(entry.readiness)")
    #expect(entry.capabilities == ["image"])
    let inspection = ImageModelFiles.inspect(entry.location)
    #expect(inspection.family == .flux2Klein, "inspection: \(inspection.reason)")
    // Only the diffusers component weights are loaded; a repository-root single-file checkpoint is not.
    #expect(inspection.weightFiles.allSatisfy { $0.deletingLastPathComponent().lastPathComponent != entry.location.lastPathComponent })
    let index = try #require(HubModelFiles.json(entry.location.appendingPathComponent("model_index.json")))
    let architecture = try Flux2KleinArchitectureRow1414(
      transformer: try #require(HubModelFiles.json(entry.location.appendingPathComponent("transformer/config.json"))),
      textEncoder: try #require(HubModelFiles.json(entry.location.appendingPathComponent("text_encoder/config.json"))),
      isDistilled: index["is_distilled"] as? Bool ?? false)
    if let capacity = environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_HUB_CAPACITY"] {
      #expect(architecture.capacity == (capacity == "9B" ? .klein9B : .klein4B), "capacity \(architecture.capacity)")
    }
    print("[klein discovery] \(entry.id): kind \(entry.kind), family \(inspection.family?.rawValue ?? "none"), "
      + "capacity \(architecture.capacity), distilled \(architecture.isDistilled), \(inspection.weightFiles.count) weight files, "
      + "\(inspection.weightsBytes) weight bytes, path \(entry.path)")
  }

  @Test func generatesRealKleinImagesMeasuresMemoryAndCancels() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let modelsDirectory = environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_MODELS"],
      let model = environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_MODEL"] else {
      print("[klein real] skipped: no ORVLET_ENGINE_TEST_FLUX2_KLEIN_MODELS/MODEL")
      return
    }
    try #require(MLX.Device.defaultDevice().deviceType == .gpu, "The Klein acceptance run must use MLX GPU/Metal.")
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-klein-row1414-\(UUID().uuidString)", isDirectory: true)
    let emptyHome = state.appendingPathComponent("home", isDirectory: true)
    try FileManager.default.createDirectory(at: emptyHome, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }

    var options = EngineOptions()
    options.home = emptyHome.path
    options.modelsDirectory = modelsDirectory
    options.imageModel = model
    options.stateDirectory = state.path
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    let images = EngineImageHost(governor: governor, host: host, options: options)
    await host.attachImages(images)

    let listing = try #require(await images.imageModelListing())
    try #require(listing.id == model, "The selected image model must match the requested checkpoint id.")
    try #require(listing.family == .flux2Klein, "The configured real checkpoint must be FLUX.2 Klein.")
    let size = environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_SIZE"] ?? "1024x1024"
    let stepsOverride = Int(environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_STEPS"] ?? "")
    let shapeRequest = try ImageGenerationRequest(
      body: JSONSerialization.data(withJSONObject: ["prompt": "Klein acceptance dimensions", "size": size]))
    let width = try #require(shapeRequest.width), height = try #require(shapeRequest.height)
    let canonicalSize = "\(width)x\(height)"
    let output = environment["ORVLET_ENGINE_TEST_FLUX2_KLEIN_OUTPUT"].map { URL(fileURLWithPath: $0, isDirectory: true) }
    if let output { try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true) }

    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, imageResponder: images)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    var residentBeforeWarmGeneration: Int?
    var report: [String: Any] = ["model": model, "size": canonicalSize, "family": listing.family.rawValue]
    var requests: [[String: Any]] = []

    for (index, prompt) in [
      "a red fox standing in fresh snow, golden hour, detailed photograph",
      "a lighthouse on a rocky coast at dusk, watercolor",
    ].enumerated() {
      var fields: [String: Any] = ["prompt": prompt, "size": size, "seed": 1234]
      if let stepsOverride { fields["steps"] = stepsOverride }
      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token,
        body: JSONSerialization.data(withJSONObject: fields), contentType: "application/json")
      #expect(reply.status == 200, "\(String(decoding: reply.body.prefix(500), as: UTF8.self))")
      let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      #expect(json["model"] as? String == model)
      #expect(json["size"] as? String == canonicalSize)
      let steps = try #require(json["steps"] as? Int)
      if let stepsOverride { #expect(steps == stepsOverride) }
      let first = try #require((json["data"] as? [[String: Any]])?.first)
      #expect(first["seed"] as? Int == 1234)
      let png = try #require(Data(base64Encoded: first["b64_json"] as? String ?? ""))
      let source = try #require(CGImageSourceCreateWithData(png as CFData, nil))
      let decoded = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
      #expect(decoded.width == width && decoded.height == height)
      let variation = try pixelStandardDeviation(decoded)
      #expect(variation > 10, "A real generation must not be a flat or blank image (σ \(variation)).")
      let timings = json["timings"] as? [String: Any] ?? [:]
      var entry: [String: Any] = ["prompt": prompt, "steps": steps, "png_bytes": png.count, "pixel_stddev": variation,
        "generation_seconds": timings["generation_seconds"] ?? NSNull(), "load_seconds": timings["load_seconds"] ?? NSNull()]
      print("[klein real] request \(index + 1): \(model) \(canonicalSize), \(steps) steps, σ \(variation), "
        + "generation \(timings["generation_seconds"] ?? "?") s, load \(timings["load_seconds"] ?? "none") s")

      if index == 0 {
        Stream.gpu.synchronize()
        Memory.clearCache()
        let resident = MLX.Memory.activeMemory
        try #require(resident > 0, "The Klein weights must remain resident before the warm request.")
        residentBeforeWarmGeneration = resident
        MLX.Memory.peakMemory = 0
      } else if let baseline = residentBeforeWarmGeneration {
        Stream.gpu.synchronize()
        let peak = max(MLX.Memory.peakMemory, baseline)
        let working = UInt64(peak - baseline)
        let allowance = ImageMemoryPolicy.working(family: .flux2Klein, width: width, height: height)
        print("[klein real] resident \(baseline), peak \(peak), working \(working), allowance \(allowance) bytes")
        entry["resident_bytes"] = baseline
        entry["peak_bytes"] = peak
        entry["working_bytes"] = working
        entry["working_allowance_bytes"] = allowance
        #expect(working <= allowance, "The Klein admission allowance must cover measured working memory.")
      }
      if let output {
        let file = output.appendingPathComponent("klein-real-\(index + 1)-\(canonicalSize)-\(steps)steps.png")
        try png.write(to: file)
        entry["file"] = file.lastPathComponent
      }
      requests.append(entry)
    }
    report["requests"] = requests

    // Cancellation at a denoising-step boundary: the task stops, nothing is returned, and the
    // resident pipeline still serves the next request.
    let cancelRequest = try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: [
      "prompt": "a cat made of clouds", "size": size, "seed": 7, "steps": 4,
    ]))
    let firstStep = AsyncStream<Void>.makeStream()
    let task = Task {
      try await images.generate(cancelRequest) { event in
        if case .progress(_, _, let progress) = event, progress.phase == "denoising", progress.step == 1 {
          firstStep.continuation.yield()
        }
      }
    }
    for await _ in firstStep.stream { break }
    let cancelledAt = Date()
    task.cancel()
    let cancelled: Bool
    do {
      _ = try await task.value
      cancelled = false
    } catch is CancellationError {
      cancelled = true
    } catch {
      cancelled = (error as? CoreFailure)?.code == "cancelled"
      print("[klein real] cancellation surfaced as \(error)")
    }
    let cancelSeconds = Date().timeIntervalSince(cancelledAt)
    #expect(cancelled, "Cancelling after the first denoising step must stop the generation.")
    print("[klein real] cancelled after step 1 in \(cancelSeconds) s")
    let after = try await images.generate(try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: [
      "prompt": "a small green teapot", "size": size, "seed": 9,
    ]))) { _ in }
    #expect(after.images.count == 1 && after.loadSeconds == nil, "The resident pipeline serves the request after a cancel.")
    report["cancel"] = ["cancelled": cancelled, "seconds_to_stop": cancelSeconds, "next_request_reloaded": after.loadSeconds != nil]

    if let output {
      let data = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
      try data.write(to: output.appendingPathComponent("klein-real-report.json"))
    }
    await host.shutdown()
  }

  private func pixelStandardDeviation(_ image: CGImage) throws -> Double {
    let width = image.width, height = image.height
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
      context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
      return true
    }
    try #require(drawn)
    var sum = 0.0, squares = 0.0, count = 0.0
    for index in stride(from: 0, to: pixels.count, by: 4) {
      for channel in 0 ..< 3 {
        let value = Double(pixels[index + channel])
        sum += value; squares += value * value; count += 1
      }
    }
    let mean = sum / count
    return (squares / count - mean * mean).squareRoot()
  }
}
