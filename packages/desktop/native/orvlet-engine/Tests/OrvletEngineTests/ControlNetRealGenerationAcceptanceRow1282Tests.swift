// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import MLX
import Testing
@testable import OrvletEngine

/// Real-checkpoint acceptance for parity row 1282 (specs/orvlet-engine-controlnet-row1282-v153.md):
/// Stable Diffusion with local canny, line-art and depth ControlNets through the production HTTP
/// route. Optional: it runs only when `ORVLET_ENGINE_TEST_CONTROLNET_MODELS` names an Orvlet models
/// folder that already holds the checkpoints; it never downloads anything.
@Suite(.serialized) struct ControlNetRealGenerationAcceptanceRow1282Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "8", count: 64)
  static let side = 512

  @Test func conditionsRealStableDiffusionOnEdgesLineArtAndDepth() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let modelsFolder = environment["ORVLET_ENGINE_TEST_CONTROLNET_MODELS"] else {
      print("[controlnet real] skipped: no ORVLET_ENGINE_TEST_CONTROLNET_MODELS")
      return
    }
    let baseModel = environment["ORVLET_ENGINE_TEST_CONTROLNET_BASE"] ?? "orvlet/stable-diffusion-v1-5--stable-diffusion-v1-5"
    let steps = Int(environment["ORVLET_ENGINE_TEST_CONTROLNET_STEPS"] ?? "") ?? 20
    let output = environment["ORVLET_ENGINE_TEST_CONTROLNET_OUTPUT"].map { URL(fileURLWithPath: $0, isDirectory: true) }
    if let output { try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true) }
    try #require(MLX.Device.defaultDevice().deviceType == .gpu, "The ControlNet acceptance run must use MLX GPU/Metal.")

    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-controlnet-row1282-\(UUID().uuidString)", isDirectory: true)
    let emptyHome = state.appendingPathComponent("home", isDirectory: true)
    try FileManager.default.createDirectory(at: emptyHome, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = emptyHome.path
    options.modelsDirectory = modelsFolder
    options.imageModel = baseModel
    options.stateDirectory = state.path
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    let images = EngineImageHost(governor: governor, host: host, options: options)
    await host.attachImages(images)

    let catalog = await host.models(refresh: true)
    let controls = catalog.filter { $0.kind == ImageControlNetFiles.capability }
    print("[controlnet real] catalog ControlNets: " + controls.map { "\($0.id) \($0.capabilities ?? [])" }.joined(separator: "; "))
    let listing = try #require(await images.imageModelListing())
    try #require(listing.family == .stableDiffusion)
    func control(_ mode: ImageControlMode) throws -> String {
      try #require(controls.first { $0.capabilities?.contains("image-control-\(mode.rawValue)") == true }?.id,
        "No local \(mode.rawValue) ControlNet in \(modelsFolder)")
    }
    let canny = try control(.canny), depth = try control(.depth), lineart = try control(.lineart)

    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, imageResponder: images)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    func post(_ fields: [String: Any]) async throws -> (status: Int, json: [String: Any], png: Data?) {
      let body = try JSONSerialization.data(withJSONObject: fields)
      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: body,
        contentType: "application/json")
      let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
      let png = ((json["data"] as? [[String: Any]])?.first?["b64_json"] as? String).flatMap { Data(base64Encoded: $0) }
      return (reply.status, json, png)
    }
    func save(_ png: Data?, _ name: String) throws {
      guard let output, let png else { return }
      try png.write(to: output.appendingPathComponent(name))
    }

    // Structure: a large ring and a tilted square. The reference photo-like image is gray shapes on
    // a textured background; the line art is white strokes on black; the depth map is near = white.
    let reference = try Self.render { context in
      context.setFillColor(CGColor(gray: 0.35, alpha: 1)); context.fill(CGRect(x: 0, y: 0, width: Self.side, height: Self.side))
      context.setFillColor(CGColor(gray: 0.85, alpha: 1)); context.fillEllipse(in: CGRect(x: 60, y: 160, width: 240, height: 240))
      context.setFillColor(CGColor(gray: 0.1, alpha: 1)); context.fillEllipse(in: CGRect(x: 120, y: 220, width: 120, height: 120))
      context.setFillColor(CGColor(gray: 0.95, alpha: 1)); context.fill(CGRect(x: 330, y: 60, width: 130, height: 300))
    }
    let lineArt = try Self.render { context in
      context.setFillColor(CGColor(gray: 0, alpha: 1)); context.fill(CGRect(x: 0, y: 0, width: Self.side, height: Self.side))
      context.setStrokeColor(CGColor(gray: 1, alpha: 1)); context.setLineWidth(4)
      context.strokeEllipse(in: CGRect(x: 60, y: 160, width: 240, height: 240))
      context.strokeEllipse(in: CGRect(x: 120, y: 220, width: 120, height: 120))
      context.stroke(CGRect(x: 330, y: 60, width: 130, height: 300))
    }
    let depthMap = try Self.render { context in
      context.setFillColor(CGColor(gray: 0.1, alpha: 1)); context.fill(CGRect(x: 0, y: 0, width: Self.side, height: Self.side))
      context.setFillColor(CGColor(gray: 0.9, alpha: 1)); context.fillEllipse(in: CGRect(x: 60, y: 160, width: 240, height: 240))
      context.setFillColor(CGColor(gray: 0.6, alpha: 1)); context.fill(CGRect(x: 330, y: 60, width: 130, height: 300))
    }
    try save(reference, "input-reference.png"); try save(lineArt, "input-lineart.png"); try save(depthMap, "input-depth.png")
    // Each condition is scored against the edges of its own control input; the unconditioned image
    // (same prompt and seed) is scored against the same target as the baseline.
    let targets: [String: [Bool]] = [
      "reference": try Self.edges(reference), "lineart": try Self.edges(lineArt), "depth": try Self.edges(depthMap),
    ]

    let prompt = "a photograph of a stone garden with a round fountain and a tall door, soft daylight, detailed"
    let base: [String: Any] = ["prompt": prompt, "size": "\(Self.side)x\(Self.side)", "seed": 4242, "steps": steps]

    // 1. Unconditioned baseline with the same seed: loads and warms the base model.
    let plain = try await post(base)
    #expect(plain.status == 200, "\(plain.json)")
    try save(plain.png, "out-unconditioned.png")
    let plainPNG = try #require(plain.png)
    var plainScores: [String: (precision: Double, recall: Double, f: Double)] = [:]
    for (name, target) in targets { plainScores[name] = try Self.adherence(plainPNG, target: target) }
    print("[controlnet real] unconditioned: \(plain.json["timings"] ?? [:]) edge scores \(plainScores)")

    // 2. Each condition, with the explicit model and (for canny) the automatic choice too.
    var results: [String: String] = [:]
    for (name, mode, model, image, targetName) in [
      ("canny", ImageControlMode.canny, canny as String?, reference, "reference"),
      ("canny-auto", .canny, nil, reference, "reference"),
      ("lineart", .lineart, lineart, lineArt, "lineart"),
      ("depth", .depth, depth, depthMap, "depth"),
    ] {
      var controlField: [String: Any] = ["type": mode.rawValue, "image": image.base64EncodedString()]
      if let model { controlField["model"] = model }
      var fields = base
      fields["control"] = controlField
      Stream.gpu.synchronize()
      Memory.clearCache()
      let baseline = MLX.Memory.activeMemory
      MLX.Memory.peakMemory = 0
      let reply = try await post(fields)
      Stream.gpu.synchronize()
      #expect(reply.status == 200, "\(name): \(reply.json)")
      let used = reply.json["control"] as? [String: Any]
      #expect(used?["type"] as? String == mode.rawValue)
      #expect(used?["model"] as? String == (model ?? canny))
      let png = try #require(reply.png, "\(name) returned no PNG")
      try save(png, "out-\(name).png")
      let score = try Self.adherence(png, target: try #require(targets[targetName]))
      let baselineScore = try #require(plainScores[targetName])
      results[name] = String(format: "F %.3f vs unconditioned %.3f (recall %.3f vs %.3f)", score.f, baselineScore.f,
        score.recall, baselineScore.recall)
      let observed = UInt64(max(MLX.Memory.peakMemory - baseline, 0))
      let allowance = ImageMemoryPolicy.working(family: .stableDiffusion, width: Self.side, height: Self.side)
        + ImageMemoryPolicy.controlWorking(width: Self.side, height: Self.side, pngBytes: UInt64(image.count))
      print("[controlnet real] \(name): \(reply.json["timings"] ?? [:]) control \(used ?? [:]) edge F \(score) "
        + "MLX active before \(baseline), peak above it \(observed), allowance \(allowance)")
      // The first conditioned request also loads its ControlNet (about 0.72 GB of float16 weights),
      // which the resident reservation covers; later ones measure generation working memory only.
      if name != "canny" { #expect(observed <= allowance, "\(name): measured working memory exceeds the admission allowance") }
      #expect(score.f > baselineScore.f * 1.5 && score.recall > 0.6,
        "\(name) must follow the control structure clearly better than the unconditioned image")
    }
    print("[controlnet real] edge F by condition: \(results.sorted { $0.key < $1.key })")

    // 3. Refusals happen before any generation and name the problem.
    let cannyAsDepth = try await post(base.merging(["control": ["type": "depth", "model": canny,
      "image": depthMap.base64EncodedString()]]) { $1 })
    #expect(cannyAsDepth.status == 400)
    print("[controlnet real] canny model with depth type: \(cannyAsDepth.status) \(cannyAsDepth.json)")
    let missing = try await post(base.merging(["control": ["type": "canny", "model": "orvlet/not-a-controlnet",
      "image": reference.base64EncodedString()]]) { $1 })
    #expect(missing.status == 404)
    let notPNG = try await post(base.merging(["control": ["type": "canny", "image": Data("not png".utf8).base64EncodedString()]]) { $1 })
    #expect(notPNG.status == 400)
    let withEdit = try await post(base.merging(["image": reference.base64EncodedString(),
      "control": ["type": "canny", "image": reference.base64EncodedString()]]) { $1 })
    #expect(withEdit.status == 400)
    print("[controlnet real] refusals: missing \(missing.status) \(missing.json), notPNG \(notPNG.status), withEdit \(withEdit.status)")

    // 4. Cancellation during denoising stops the conditioned generation; the next request works.
    var cancelFields = base
    cancelFields["steps"] = 50
    cancelFields["control"] = ["type": "canny", "image": reference.base64EncodedString()]
    let cancelRequest = try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: cancelFields))
    let progress = ProgressLog()
    let started = Date()
    let task = Task {
      try await images.generate(cancelRequest) { event in
        if case .progress(_, _, let step) = event, step.phase == "denoising" { progress.record(step.step) }
      }
    }
    while progress.last < 3, Date().timeIntervalSince(started) < 120 { try await Task.sleep(for: .milliseconds(20)) }
    task.cancel()
    let cancelledAt = progress.last
    await #expect(throws: (any Error).self) { _ = try await task.value }
    let stoppedAfter = Date().timeIntervalSince(started)
    print("[controlnet real] cancelled at step \(cancelledAt)/50; last step \(progress.last); returned after \(stoppedAfter) s")
    #expect(progress.last < 50)
    let after = try await post(base.merging(["steps": 4, "control": ["type": "depth",
      "image": depthMap.base64EncodedString()]]) { $1 })
    #expect(after.status == 200)
    print("[controlnet real] after cancellation: \(after.status) \(after.json["timings"] ?? [:])")
    await host.shutdown()
  }

  /// Row 2630: a depth map estimated on this Mac from an ordinary photo (the TypeScript depth hint)
  /// conditions real Stable Diffusion. The PNG is produced before the run by
  /// `scripts/estimate-depth-hint.mjs`; this test never downloads or invents a map.
  @Test func conditionsRealStableDiffusionOnAMapEstimatedFromAPhoto() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let modelsFolder = environment["ORVLET_ENGINE_TEST_CONTROLNET_MODELS"] else {
      print("[depth hint real] skipped: no ORVLET_ENGINE_TEST_CONTROLNET_MODELS")
      return
    }
    guard let estimatedPath = environment["ORVLET_ENGINE_TEST_ESTIMATED_DEPTH"] else {
      print("[depth hint real] skipped: no ORVLET_ENGINE_TEST_ESTIMATED_DEPTH")
      return
    }
    let estimated = try Data(contentsOf: URL(fileURLWithPath: estimatedPath))
    let baseModel = environment["ORVLET_ENGINE_TEST_CONTROLNET_BASE"] ?? "orvlet/stable-diffusion-v1-5--stable-diffusion-v1-5"
    let steps = Int(environment["ORVLET_ENGINE_TEST_CONTROLNET_STEPS"] ?? "") ?? 20
    let output = environment["ORVLET_ENGINE_TEST_CONTROLNET_OUTPUT"].map { URL(fileURLWithPath: $0, isDirectory: true) }
    if let output { try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true) }
    try #require(MLX.Device.defaultDevice().deviceType == .gpu, "The depth-hint acceptance run must use MLX GPU/Metal.")

    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-depth-hint-row2630-\(UUID().uuidString)", isDirectory: true)
    let emptyHome = state.appendingPathComponent("home", isDirectory: true)
    try FileManager.default.createDirectory(at: emptyHome, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = emptyHome.path
    options.modelsDirectory = modelsFolder
    options.imageModel = baseModel
    options.stateDirectory = state.path
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    let images = EngineImageHost(governor: governor, host: host, options: options)
    await host.attachImages(images)
    let catalog = await host.models(refresh: true)
    let depth = try #require(catalog.first { $0.capabilities?.contains("image-control-depth") == true }?.id,
      "No local depth ControlNet in \(modelsFolder)")
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, imageResponder: images)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    func post(_ fields: [String: Any]) async throws -> (status: Int, json: [String: Any], png: Data?) {
      let body = try JSONSerialization.data(withJSONObject: fields)
      let reply = try await http(port, "POST", path: "/v1/images/generations", token: Self.token, body: body,
        contentType: "application/json")
      let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
      let png = ((json["data"] as? [[String: Any]])?.first?["b64_json"] as? String).flatMap { Data(base64Encoded: $0) }
      return (reply.status, json, png)
    }

    let prompt = "a photograph of a room with a round table and a window, soft daylight, detailed"
    let base: [String: Any] = ["prompt": prompt, "size": "\(Self.side)x\(Self.side)", "seed": 2630, "steps": steps]
    if let output { try estimated.write(to: output.appendingPathComponent("input-depth-estimated.png")) }
    let target = try Self.edges(estimated)
    let plain = try await post(base)
    #expect(plain.status == 200, "\(plain.json)")
    let plainPNG = try #require(plain.png)
    if let output { try plainPNG.write(to: output.appendingPathComponent("out-depth-estimated-unconditioned.png")) }
    let baseline = try Self.adherence(plainPNG, target: target)
    let fields = base.merging(["control": ["type": "depth", "model": depth, "image": estimated.base64EncodedString()]]) { $1 }
    let reply = try await post(fields)
    #expect(reply.status == 200, "\(reply.json)")
    let png = try #require(reply.png)
    if let output { try png.write(to: output.appendingPathComponent("out-depth-estimated.png")) }
    let score = try Self.adherence(png, target: target)
    let used = reply.json["control"] as? [String: Any]
    print("[depth hint real] used \(used ?? [:]) edge F \(score) vs unconditioned \(baseline) "
      + "timings \(reply.json["timings"] ?? [:])")
    #expect(used?["type"] as? String == "depth")
    #expect(used?["model"] as? String == depth)
    #expect(score.f > baseline.f * 1.5 && score.recall > 0.6,
      "The image must follow the estimated depth map clearly better than the unconditioned image")
    await host.shutdown()
  }

  /// Edge agreement between a generated PNG and the reference's Canny edges: precision and recall
  /// with a 3-pixel tolerance, and their F-score.
  static func adherence(_ png: Data, target: [Bool]) throws -> (precision: Double, recall: Double, f: Double) {
    let generated = try edges(png)
    let radius = 3
    func near(_ map: [Bool], _ x: Int, _ y: Int) -> Bool {
      for dy in -radius ... radius {
        for dx in -radius ... radius {
          let nx = x + dx, ny = y + dy
          if nx >= 0, ny >= 0, nx < side, ny < side, map[ny * side + nx] { return true }
        }
      }
      return false
    }
    var hitG = 0, totalG = 0, hitT = 0, totalT = 0
    for y in 0 ..< side {
      for x in 0 ..< side {
        if generated[y * side + x] { totalG += 1; if near(target, x, y) { hitG += 1 } }
        if target[y * side + x] { totalT += 1; if near(generated, x, y) { hitT += 1 } }
      }
    }
    let precision = totalG == 0 ? 0 : Double(hitG) / Double(totalG)
    let recall = totalT == 0 ? 0 : Double(hitT) / Double(totalT)
    let f = precision + recall == 0 ? 0 : 2 * precision * recall / (precision + recall)
    return (precision, recall, f)
  }

  static func edges(_ png: Data) throws -> [Bool] {
    let map = try ImageControlCondition.prepare(png: png, width: side, height: side, mode: .canny)
    return stride(from: 0, to: map.rgb.count, by: 3).map { map.rgb[$0] > 0.5 }
  }

  static func render(_ draw: (CGContext) -> Void) throws -> Data {
    guard let context = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
      throw ImageControlCondition.invalid("Test drawing failed.")
    }
    draw(context)
    let result = NSMutableData()
    guard let image = context.makeImage(),
      let destination = CGImageDestinationCreateWithData(result, "public.png" as CFString, 1, nil) else {
      throw ImageControlCondition.invalid("Test PNG creation failed.")
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { throw ImageControlCondition.invalid("Test PNG encoding failed.") }
    return result as Data
  }
}

private final class ProgressLog: @unchecked Sendable {
  private let lock = NSLock()
  private var step = 0
  func record(_ value: Int) { lock.withLock { step = max(step, value) } }
  var last: Int { lock.withLock { step } }
}
