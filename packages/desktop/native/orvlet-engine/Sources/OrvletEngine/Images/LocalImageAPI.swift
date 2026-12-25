// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The HTTP side of `POST /v1/images/generations` (specs/orvlet-engine-images.md, "API"). The router
// in LocalModelServer.swift has already checked the loopback Host, the token and the absence of an
// Origin, and bounded the body.

import Foundation

extension LocalModelServer {
  func serveImages(_ client: Int32, body: Data, trace: LocalAPIRequestTrace) async {
    let request: ImageGenerationRequest
    do { request = try ImageGenerationRequest(body: body) } catch {
      replyImageError(client, error: error, trace: trace); return
    }
    guard let imageResponder else {
      replyImageError(client, error: CoreFailure(code: "unavailable_capability", message: "This engine cannot generate images."),
        trace: trace)
      return
    }
    // Checks that need no turn are answered with a status before a stream starts.
    guard let configured = await imageResponder.configuredImageModel() else {
      replyImageError(client, error: CoreFailure(code: "unavailable_capability",
        message: "No image model is chosen. Choose one in Orvlet: Settings → Model library → Use for images."), trace: trace)
      return
    }
    if let named = request.model, named != configured {
      replyImageError(client, error: CoreFailure(code: "model_not_found",
        message: "This engine generates images with '\(configured)', the model chosen in Orvlet's settings, not '\(named)'."),
        trace: trace)
      return
    }
    trace.model = configured
    let created = Int(Date().timeIntervalSince1970)
    guard request.stream else {
      do {
        let result = try await imageResponder.generate(request) { _ in }
        try Task.checkCancellation()
        trace.json(client, status: 200, Self.imageResponse(result, request: request, created: created))
      } catch { replyImageError(client, error: error, trace: trace) }
      return
    }
    guard HTTPReply.beginEventStream(client) else { trace.outcome = .cancelled; return }
    trace.status = 200
    let writer = ImageEventWriter(client: client)
    do {
      let result = try await imageResponder.generate(request) { event in writer.send(event) }
      try Task.checkCancellation()
      var payload = Self.imageResponse(result, request: request, created: created)
      payload["type"] = "image_generation.completed"
      trace.outcome = writer.write(payload, name: "image_generation.completed") && HTTPReply.endEventStream(client, includeDone: false)
        ? .completed : .cancelled
    } catch {
      let status = Self.status(for: error)
      trace.errorCode = Self.errorCode(for: error)
      trace.outcome = Task.isCancelled || error is CancellationError ? .cancelled : status < 500 ? .rejected : .failed
      _ = writer.write(["type": "error", "error": ["message": Self.message(for: error), "code": Self.errorCode(for: error),
        "status": status]], name: "error")
      HTTPReply.endEventStream(client, includeDone: false)
    }
  }

  static func imageResponse(_ result: ImageGenerationResult, request: ImageGenerationRequest, created: Int) -> [String: Any] {
    let data: [[String: Any]] = result.images.map { image in
      var entry: [String: Any] = ["seed": image.seed]
      if let file = image.file {
        entry["url"] = file.absoluteString
        entry["path"] = file.path
      } else {
        entry["b64_json"] = image.png.base64EncodedString()
      }
      return entry
    }
    var response: [String: Any] = [
      "created": created, "data": data, "model": result.model, "output_format": "png",
      "size": "\(result.width)x\(result.height)", "steps": result.steps,
      "timings": ["generation_seconds": result.seconds, "load_seconds": result.loadSeconds.map { $0 as Any } ?? NSNull()],
    ]
    if let guidance = result.guidanceScale { response["guidance_scale"] = Double(guidance) }
    if let compute = result.computePrecision { response["compute_precision"] = compute.json }
    if let control = result.control {
      response["control"] = ["model": control.model, "type": control.type.rawValue, "scale": Double(control.scale)]
    }
    return response
  }

  private func replyImageError(_ client: Int32, error: Error, trace: LocalAPIRequestTrace) {
    let status = Self.status(for: error)
    // `code` lets a client tell an unsupported setting (`unavailable_capability`) from a malformed
    // request (`invalid_input`), a model that is not on this Mac (`model_not_found`) and the rest.
    let details: [String: Any] = ["message": Self.message(for: error), "type": status < 500 ? "invalid_request_error" : "server_error",
      "code": status == 404 ? "model_not_found" : Self.errorCode(for: error)]
    trace.errorCode = Self.errorCode(for: error)
    trace.json(client, status: status, ["error": details],
      headers: status == 503 ? ["Retry-After": String(Self.retryAfterSeconds(for: error))] : [:])
    if Task.isCancelled || error is CancellationError { trace.outcome = .cancelled }
  }
}

/// Serializes server-sent events from the generation thread and the request task.
final class ImageEventWriter: @unchecked Sendable {
  private let client: Int32
  private let lock = NSLock()
  private var open = true

  init(client: Int32) { self.client = client }

  func send(_ event: ImageGenerationEvent) {
    switch event {
    case .loading(let model):
      _ = write(["type": "image_generation.loading", "model": model], name: "image_generation.loading")
    case .progress(let image, let images, let progress):
      _ = write([
        "type": "image_generation.progress", "phase": progress.phase, "step": progress.step, "steps": progress.steps,
        "image_index": image, "images": images,
      ], name: "image_generation.progress")
    }
  }

  func write(_ payload: [String: Any], name: String) -> Bool {
    lock.withLock {
      guard open else { return false }
      open = HTTPReply.event(client, payload: payload, name: name)
      return open
    }
  }
}
