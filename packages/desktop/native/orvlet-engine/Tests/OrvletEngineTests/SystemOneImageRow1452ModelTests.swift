// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1452's memory and in-flight cancellation gates with the real cached vision fixture
/// (specs/orvlet-system-one.md, "Native image decision context"). Labelled-pixel decisions and the
/// text-model refusal live in `SystemOneModelTests`.
@Suite(.serialized) struct SystemOneImageRow1452ModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "b", count: 64)

  private func body(model: String, questions: Int, red: Bool) throws -> Data {
    let image = visionDataURL(visionTestImage(width: 384, height: 384,
      red: red ? 0.9 : 0.05, green: 0.1, blue: red ? 0.05 : 0.9, text: nil))
    var named: [String: Any] = [:]
    for index in 1...questions {
      named["color\(index)"] = ["type": "choice", "instructions": "What is the background color of the image?",
        "criteria": ["red": "Red", "blue": "Blue"]]
    }
    return try JSONSerialization.data(withJSONObject: [
      "model": model, "state": "The pixels are the color evidence.", "images": [image], "questions": named,
    ])
  }

  private func waitIdle(_ engine: NativeMLXEngine) async throws {
    for _ in 0..<600 {
      if await !engine.status().busy { return }
      try await Task.sleep(nanoseconds: 50_000_000)
    }
    Issue.record("The engine did not become idle.")
  }

  @Test func imageDecisionsRespectTheApprovedMemoryCapAndStopOnDisconnect() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_VISION_HOME"] else {
      print("skipped: row 1452 memory/cancellation gates need ORVLET_ENGINE_TEST_VISION_HOME")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { nil })
    let host = EngineModelHost(governor: governor, options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    do {
      let entry = try #require(await host.models().first { $0.id == VisionModelTests.model },
        "\(VisionModelTests.model) must be in the supplied vision home")
      try #require(entry.capabilities?.contains("vision") == true)
      _ = try await host.load(entry.id)
      let engine = try #require(await host.engineForModel(entry.id))
      let port = UInt16(try #require(server.endpoint?.port))
      let resident = governor.reservedBytes

      // Memory: an approved cap below one image turn's admission refuses before any native generation.
      governor.configureWiredLimit(bytes: resident + (1 << 20))
      let before = await engine.status()
      var refusedRequest = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/systemone")!)
      refusedRequest.httpMethod = "POST"
      refusedRequest.timeoutInterval = 120
      refusedRequest.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
      refusedRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
      refusedRequest.httpBody = try body(model: entry.id, questions: 1, red: true)
      let refusedSession = URLSession(configuration: .ephemeral)
      let (refusedBody, refusedResponse) = try await refusedSession.data(for: refusedRequest)
      refusedSession.finishTasksAndInvalidate()
      let refusedHTTP = try #require(refusedResponse as? HTTPURLResponse)
      let refusedText = String(decoding: refusedBody, as: UTF8.self)
      #expect(refusedHTTP.statusCode == 503, "\(refusedText)")
      #expect(!refusedText.contains("\"answers\""))
      // The reason is the governor's memory refusal, not a busy engine or another 503: its
      // resource-pressure Retry-After (30, where a busy engine says 2) and its shortfall sentence.
      let refusedError = try #require((try JSONSerialization.jsonObject(with: refusedBody) as? [String: Any])?["error"]
        as? [String: Any], "\(refusedText)")
      let refusedMessage = refusedError["message"] as? String ?? ""
      #expect(refusedHTTP.value(forHTTPHeaderField: "Retry-After") == "30", "\(refusedText)")
      #expect(refusedError["type"] as? String == "server_error")
      #expect(refusedMessage.hasPrefix("This needs ") && refusedMessage.contains(" of memory, and ")
        && refusedMessage.contains(" budget is free."), "not the memory refusal: \(refusedMessage)")
      #expect(LocalModelServer.retryAfterSeconds(for: CoreFailure(code: "busy_service", message: "")) != 30,
        "Retry-After 30 identifies resource pressure only")
      print("[1452] memory refusal: \(refusedMessage)")
      let afterRefusal = await engine.status()
      #expect(afterRefusal.responses == before.responses, "a refused image decision completes no generation")
      #expect(afterRefusal.loads == before.loads && afterRefusal.modelIdentity == before.modelIdentity)
      #expect(governor.reservedBytes == resident, "the refused request holds nothing")
      governor.configureWiredLimit(bytes: nil)

      // The same request inside the budget answers from the pixels and releases every turn lease.
      let accepted = try await http(port, "POST", path: "/v1/systemone", token: Self.token,
        body: try body(model: entry.id, questions: 1, red: true), contentType: "application/json")
      try #require(accepted.status == 200, "\(String(decoding: accepted.body, as: UTF8.self))")
      let json = try #require(try JSONSerialization.jsonObject(with: accepted.body) as? [String: Any])
      let answer = try #require((json["answers"] as? [String: [String: Any]])?["color1"])
      #expect(answer["choice"] as? String == "red")
      #expect(governor.reservedBytes == resident, "image turn reservations end with the request")
      let afterAccepted = await engine.status()
      print("[1452] cap refusal 503 with \(afterRefusal.responses - before.responses) generations; accepted \(answer["probabilities"] ?? "nil"); generations \(afterAccepted.responses - afterRefusal.responses)")

      // Cancellation: 24 image questions (48 candidate generations); the client leaves mid-request.
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/systemone")!)
      request.httpMethod = "POST"
      request.timeoutInterval = 300
      request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try body(model: entry.id, questions: 24, red: false)
      let session = URLSession(configuration: .ephemeral)
      let started = await engine.status().responses
      let pending = Task { try? await session.data(for: request) }
      var observed = started
      for _ in 0..<400 {
        observed = await engine.status().responses
        if observed >= started + 2 { break }
        try await Task.sleep(nanoseconds: 25_000_000)
      }
      #expect(observed >= started + 2, "the long image decision started native generation")
      session.invalidateAndCancel()
      pending.cancel()
      let reply = await pending.value
      #expect(reply == nil || (reply?.1 as? HTTPURLResponse)?.statusCode != 200, "no success body after the disconnect")
      try await waitIdle(engine)
      let stopped = await engine.status().responses
      try await Task.sleep(nanoseconds: 1_000_000_000)
      let settled = await engine.status().responses
      #expect(settled == stopped, "no candidate generation continues after the disconnect")
      #expect(stopped - started < 48, "the disconnect stopped the remaining candidates: \(stopped - started) of 48")
      #expect(governor.reservedBytes == resident, "cancellation released every image turn reservation")

      // The engine still serves the next image decision correctly.
      let next = try await http(port, "POST", path: "/v1/systemone", token: Self.token,
        body: try body(model: entry.id, questions: 1, red: false), contentType: "application/json")
      try #require(next.status == 200, "\(String(decoding: next.body, as: UTF8.self))")
      let nextJSON = try #require(try JSONSerialization.jsonObject(with: next.body) as? [String: Any])
      #expect(((nextJSON["answers"] as? [String: [String: Any]])?["color1"])?["choice"] as? String == "blue")
      print("[1452] cancelled after \(stopped - started) of 48 candidate generations; reservation \(governor.reservedBytes) == resident \(resident); follow-up blue")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
