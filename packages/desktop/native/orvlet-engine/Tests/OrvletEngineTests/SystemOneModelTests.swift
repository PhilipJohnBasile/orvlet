// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct SystemOneModelTests {
  init() { MetalLibraryAnchor.register }
  @Test func overflowIsRefusedEvenWithGGUFContextShiftEnabled() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var options = EngineOptions(); options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let token = String(repeating: "4", count: 64)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start(); defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    for repository in ["mlx-community/Qwen3-0.6B-4bit", "bartowski/Llama-3.2-1B-Instruct-GGUF"] {
      let model = try #require(await host.models().first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id)
      var profile = NativeLoadProfile(context: .tokens(512))
      if repository.contains("GGUF") { profile.contextShift = true }
      _ = try await host.load(model, profile: profile)
      let questions: [String: Any] = ["ok": ["type": "noul", "instructions": "Is Paris the French capital?"]]
      func post(_ state: String) async throws -> (Int, String) {
        let reply = try await http(port, "POST", path: "/v1/systemone", token: token,
          body: try JSONSerialization.data(withJSONObject: ["model": model, "state": state, "questions": questions]), contentType: "application/json")
        return (reply.status, String(decoding: reply.body, as: UTF8.self))
      }
      let refused = try await post(String(repeating: "Paris is the capital of France. ", count: 200))
      #expect(refused.0 == 400, "\(refused.1)")
      #expect(refused.1.contains("not truncated") || refused.1.contains("was not discarded"), "\(refused.1)")
      #expect(!refused.1.contains("\"answers\""))
      let valid = try await post("Paris is the capital of France.")
      #expect(valid.0 == 200, "\(valid.1)")
      print("systemone strict context \(model): overflow400 with no answers; short follow-up200; configured shift \(profile.contextShift == true)")
    }
    await host.shutdown()
  }
  @Test func typedQuestionsUseActualMLXAndGGUFLogProbabilities() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var options = EngineOptions(); options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let token = String(repeating: "6", count: 64)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start(); defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    for repository in ["mlx-community/Qwen3-0.6B-4bit", "bartowski/Llama-3.2-1B-Instruct-GGUF"] {
      let model = try #require(await host.models().first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id)
      _ = try await host.load(model)
      let body: [String: Any] = ["model": model, "state": "Paris is the capital of France.", "questions": [
        "country": ["type": "choice", "instructions": "Which country has Paris as its capital?", "criteria": ["France": "France", "Italy": "Italy"]],
        "truth": ["type": "noul", "instructions": "Is Paris the capital of France?"],
        "support": ["type": "score", "instructions": "How strongly does the state support Paris being the French capital?", "criteria": ["unsupported", "supported"]]]]
      let response = try await http(port, "POST", path: "/v1/systemone", token: token, body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      #expect(response.status == 200, "\(String(decoding: response.body, as: UTF8.self))")
      let json = try #require(try JSONSerialization.jsonObject(with: response.body) as? [String: Any])
      let answers = try #require(json["answers"] as? [String: [String: Any]])
      for name in ["country", "support"] {
        let probabilities = try #require(answers[name]?["probabilities"] as? [String: Double])
        #expect(abs(probabilities.values.reduce(0, +) - 1) < 1e-8)
        #expect(abs((answers[name]?["confidence"] as? Double ?? -1) - SystemOneAPI.confidence(Array(probabilities.values))) < 1e-8)
      }
      let noul = try #require(answers["truth"]?["noul"] as? Double)
      #expect((0...1).contains(noul))
      let score = try #require(answers["support"]?["score"] as? Double)
      #expect((0...1).contains(score))
      let usage = try #require(json["usage"] as? [String: Int])
      #expect(usage["input_tokens", default: 0] > 0 && usage["output_tokens", default: 0] > 0)
      #expect((json["orvlet"] as? [String: Any])?["generations"] as? Int == 6)
      print("systemone \(model): \(String(decoding: response.body, as: UTF8.self))")
    }
    await host.shutdown()
  }

  @Test func imageQuestionsReadActualPixelsThroughNativeSystemOne() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_VISION_HOME"] else {
      print("skipped: System One image decisions require ORVLET_ENGINE_TEST_VISION_HOME")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let token = String(repeating: "9", count: 64)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    do {
      let entry = try #require(await host.models().first { $0.id == VisionModelTests.model })
      try #require(entry.capabilities?.contains("vision") == true)
      _ = try await host.load(entry.id)
      let port = UInt16(try #require(server.endpoint?.port))
      var results: [[String: Double]] = []
      for expected in ["red", "blue"] {
        let image = visionTestImage(width: 384, height: 384,
          red: expected == "red" ? 0.9 : 0.05, green: 0.1,
          blue: expected == "blue" ? 0.9 : 0.05, text: nil)
        let imageURL = visionDataURL(image)
        // The image is the only changing input; expected labels never enter the request state.
        let body = Data(("{\"model\":\"" + entry.id + "\",\"state\":\"The pixels are the color evidence.\","
          + "\"images\":[\"" + imageURL + "\"],\"questions\":{\"color\":{\"type\":\"choice\","
          + "\"instructions\":\"What is the background color of the image?\","
          + "\"criteria\":{\"red\":\"Red\",\"blue\":\"Blue\"}}}}").utf8)
        #expect(try SystemOneRequest(body: body).questions.first?.keys == ["red", "blue"])
        let reply = try await http(port, "POST", path: "/v1/systemone", token: token,
          body: body, contentType: "application/json")
        try #require(reply.status == 200, "The actual image decision route must succeed.")
        let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
        let answers = try #require(json["answers"] as? [String: [String: Any]])
        let answer = try #require(answers["color"])
        let probabilities = try #require(answer["probabilities"] as? [String: Double])
        #expect(Set(probabilities.keys) == Set(["red", "blue"]))
        #expect(probabilities.values.allSatisfy { $0.isFinite && (0...1).contains($0) })
        #expect(abs(probabilities.values.reduce(0, +) - 1) < 1e-8)
        #expect(answer["choice"] as? String == expected)
        #expect(abs((answer["confidence"] as? Double ?? -1)
          - SystemOneAPI.confidence(Array(probabilities.values))) < 1e-8)
        let metadata = try #require(json["orvlet"] as? [String: Any])
        #expect(metadata["image_count"] as? Int == 1)
        #expect(metadata["calibration"] as? String == "uncalibrated")
        #expect(metadata["method"] as? String == "exhaustive_constrained_sequence")
        #expect(metadata["generations"] as? Int == 2)
        let usage = try #require(json["usage"] as? [String: Int])
        #expect(usage["input_tokens", default: 0] > 0 && usage["output_tokens", default: 0] > 0)
        results.append(probabilities)
      }
      #expect(results.count == 2 && results[0] != results[1], "Changing pixels must change native scores.")
      let served = await host.status().requestsServed
      let mislabeled = "data:image/jpeg;base64," + visionTestImage(width: 16, height: 16, text: nil).base64EncodedString()
      let invalidBody: [String: Any] = ["model": entry.id, "state": "The pixels are the color evidence.",
        "images": [mislabeled], "questions": ["color": ["type": "choice",
          "instructions": "What is the background color?", "criteria": ["red": "Red", "blue": "Blue"]]]]
      let invalid = try await http(port, "POST", path: "/v1/systemone", token: token,
        body: try JSONSerialization.data(withJSONObject: invalidBody), contentType: "application/json")
      #expect(invalid.status == 400)
      #expect(await host.status().requestsServed == served, "Invalid pixels must not reach native generation.")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }

  @Test func textOnlyModelRefusesNativeSystemOneImagesBeforeGeneration() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: System One unsupported-image model needs ORVLET_ENGINE_TEST_MODEL_HOME")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let token = String(repeating: "a", count: 64)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    do {
      let entry = try #require(await host.models().first {
        $0.id == "mlx-community/Qwen3-0.6B-4bit" || $0.id.hasPrefix("mlx-community/Qwen3-0.6B-4bit/")
      })
      try #require(entry.capabilities?.contains("vision") != true)
      _ = try await host.load(entry.id)
      let engine = try #require(await host.engineForModel(entry.id))
      let before = await engine.status()
      let body: [String: Any] = ["model": entry.id, "state": "The pixels are the color evidence.",
        "images": [visionDataURL(visionTestImage(width: 16, height: 16, text: nil))],
        "questions": ["color": ["type": "choice", "instructions": "What is the background color?",
          "criteria": ["red": "Red", "blue": "Blue"]]]]
      let port = UInt16(try #require(server.endpoint?.port))
      let response = try await http(port, "POST", path: "/v1/systemone", token: token,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      #expect(response.status == 400)
      let json = try #require(try JSONSerialization.jsonObject(with: response.body) as? [String: Any])
      #expect(json["answers"] == nil && json["error"] != nil)
      let error = try #require(json["error"] as? [String: Any])
      #expect((error["message"] as? String)?.contains("does not support images") == true)
      let after = await engine.status()
      #expect(after.responses == before.responses, "A refused image request must not complete a native generation.")
      #expect(after.modelIdentity == before.modelIdentity && after.loads == before.loads)
      #expect(after.busy == false)
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
