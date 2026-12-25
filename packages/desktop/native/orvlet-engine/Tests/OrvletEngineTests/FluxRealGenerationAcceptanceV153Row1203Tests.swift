// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import MLX
import Testing
@testable import OrvletEngine

/// Real-checkpoint acceptance for parity row 1203. Unlike ImageParityTests' tiny random-weight
/// fixture, this exercises a locally installed FLUX.1 pipeline through the production HTTP route.
/// See specs/orvlet-engine-flux-real-acceptance-v153-row1203.md.
@Suite(.serialized) struct FluxRealGenerationAcceptanceV153Row1203Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "9", count: 64)

  @Test func generatesRealFluxImagesOnMetalAndChecksWorkingMemory() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let home = environment["ORVLET_ENGINE_TEST_FLUX_HOME"],
      let model = environment["ORVLET_ENGINE_TEST_FLUX_MODEL"] else {
      print("[flux real] skipped: no ORVLET_ENGINE_TEST_FLUX_HOME/MODEL")
      return
    }

    try #require(MLX.Device.defaultDevice().deviceType == .gpu, "The FLUX acceptance run must use MLX GPU/Metal.")
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-flux-row1203-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }

    var options = EngineOptions()
    options.home = home
    options.imageModel = model
    options.stateDirectory = state.path
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    let images = EngineImageHost(governor: governor, host: host, options: options)
    await host.attachImages(images)

    let listing = try #require(await images.imageModelListing())
    try #require(listing.id == model, "The selected image model must match the requested checkpoint id.")
    try #require(listing.family == .flux, "The configured real checkpoint must be FLUX.1.")
    let size = environment["ORVLET_ENGINE_TEST_FLUX_SIZE"] ?? "1024x1024"
    let stepsOverride = Int(environment["ORVLET_ENGINE_TEST_FLUX_STEPS"] ?? "")
    let shapeData = try JSONSerialization.data(withJSONObject: ["prompt": "FLUX acceptance dimensions", "size": size])
    let shapeRequest = try ImageGenerationRequest(body: shapeData)
    let width = try #require(shapeRequest.width)
    let height = try #require(shapeRequest.height)
    let canonicalSize = "\(width)x\(height)"

    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, imageResponder: images)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let footprintBefore = EngineModelHost.processFootprint() ?? 0
    var residentBeforeWarmGeneration: Int?
    var generatedPNGs: [Data] = []

    for (index, prompt) in [
      "a red fox standing in fresh snow, golden hour, detailed photograph",
      "a lighthouse on a rocky coast at dusk, watercolor",
    ].enumerated() {
      var fields: [String: Any] = ["prompt": prompt, "size": size, "seed": 1234]
      if let stepsOverride { fields["steps"] = stepsOverride }
      let body = try JSONSerialization.data(withJSONObject: fields)
      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token,
        body: body, contentType: "application/json")
      #expect(reply.status == 200, "\(String(decoding: reply.body.prefix(500), as: UTF8.self))")
      let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      #expect(json["model"] as? String == model)
      #expect(json["size"] as? String == canonicalSize)
      #expect(json["output_format"] as? String == "png")
      let steps = try #require(json["steps"] as? Int)
      #expect(steps > 0)
      if let stepsOverride { #expect(steps == stepsOverride) }
      let outputs = try #require(json["data"] as? [[String: Any]])
      #expect(outputs.count == 1)
      let output = try #require(outputs.first)
      #expect(output["seed"] as? Int == 1234)
      let png = try #require(Data(base64Encoded: output["b64_json"] as? String ?? ""))
      let source = try #require(CGImageSourceCreateWithData(png as CFData, nil))
      let decoded = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
      #expect(decoded.width == width && decoded.height == height)
      // Row 541: a NaN-poisoned prompt embedding once made every output a solid-black PNG while
      // this acceptance still passed. The image must carry actual content (mean pixel clearly
      // above black) and the two prompts must not produce the same picture.
      generatedPNGs.append(png)
      let meanPixel = try #require(Self.meanAbsolutePixel(decoded), "The generated PNG must decode to sampleable pixels.")
      #expect(meanPixel > 8, "The generated image must not be blank (mean absolute pixel \(meanPixel)).")
      let timings = json["timings"] as? [String: Any] ?? [:]
      print("[flux real] request \(index + 1): \(model) \(canonicalSize), \(steps) steps, "
        + "generation \(timings["generation_seconds"] ?? "?") s, load \(timings["load_seconds"] ?? "none") s, PNG \(png.count) bytes")

      if index == 0 {
        Stream.gpu.synchronize()
        Memory.clearCache()
        let resident = MLX.Memory.activeMemory
        try #require(resident > 0, "The real FLUX weights must remain resident before the warm request.")
        residentBeforeWarmGeneration = resident
        MLX.Memory.peakMemory = 0
      } else if let baseline = residentBeforeWarmGeneration {
        Stream.gpu.synchronize()
        let peakActive = max(MLX.Memory.peakMemory, baseline)
        try #require(peakActive > baseline, "MLX must capture a nonzero generation workspace peak.")
        let observedWorkingBytes = UInt64(peakActive - baseline)
        let allowance = ImageMemoryPolicy.working(family: .flux, width: width, height: height)
        print("[flux real] MLX active before warm generation \(baseline), peak \(peakActive), "
          + "observed working \(observedWorkingBytes), admission allowance \(allowance) bytes")
        #expect(observedWorkingBytes <= allowance,
          "The FLUX admission allowance must cover measured MLX working memory for this size.")
      }

      if let outputDirectory = environment["ORVLET_ENGINE_TEST_FLUX_OUTPUT"] {
        let directory = URL(fileURLWithPath: outputDirectory, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent("flux-real-\(index + 1)-\(canonicalSize)-\(steps)steps.png")
        try png.write(to: file)
        print("[flux real] saved \(file.path)")
      }
    }

    #expect(generatedPNGs.count == 2 && generatedPNGs[0] != generatedPNGs[1],
      "Different prompts must produce different images (byte-identical outputs mean the prompt conditioning was lost).")
    print("[flux real] process footprint before \(footprintBefore), after \(EngineModelHost.processFootprint() ?? 0) bytes")
    await host.shutdown()
  }

  /// Mean absolute RGB sample (0...255) of a decoded image, or nil if it cannot be rendered.
  static func meanAbsolutePixel(_ image: CGImage) -> Double? {
    let width = image.width, height = image.height
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    guard let context = CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8,
      bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    var total = 0.0
    for index in stride(from: 0, to: pixels.count, by: 4) {
      total += Double(pixels[index]) + Double(pixels[index + 1]) + Double(pixels[index + 2])
    }
    return total / Double(width * height * 3)
  }
}
