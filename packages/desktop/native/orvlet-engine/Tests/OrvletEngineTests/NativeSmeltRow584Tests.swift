// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Smelt partial-expert loading (specs/vmlx-model-conversions.md, "Smelt partial-expert loading").
// The selection and refusal tests need no model. The real test runs only when
// ORVLET_ENGINE_TEST_SMELT_MODEL names a local OLMoE or Qwen3 MoE MLX folder; it compares a full
// load with 50% and 25% loads of the same checkpoint through the real HTTP route.

import Foundation
import Testing

@testable import OrvletEngine

@Suite(.serialized) struct NativeSmeltRow584Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "6", count: 64)

  @Test func subsetsAreDeterministicByRouterNorm() {
    #expect(NativeSmelt.subset(rowNorms: [0.1, 0.9, 0.5, 0.9, 0.2, 0.7], count: 3) == [1, 3, 5])
    #expect(NativeSmelt.subset(rowNorms: [1, 1, 1, 1], count: 2) == [0, 1], "ties keep the lower index")
    #expect(NativeSmelt.resident(experts: 64, share: 25) == 16)
    #expect(NativeSmelt.resident(experts: 128, share: 50) == 64)
  }

  @Test func profileIsCheckedAgainstTheConfigurationBeforeLoading() throws {
    let olmoe: [String: Any] = ["model_type": "olmoe", "num_experts": 64, "num_experts_per_tok": 8]
    #expect(try NativeSmelt.validate(configuration: olmoe, share: 25) == (64, 8))
    #expect(throws: CoreFailure.self) { try NativeSmelt.validate(configuration: olmoe, share: 30) }
    #expect(throws: CoreFailure.self) {
      try NativeSmelt.validate(configuration: ["model_type": "llama", "num_experts": 8, "num_experts_per_tok": 2], share: 50)
    }
    #expect(throws: CoreFailure.self, "fewer resident experts than each token uses") {
      try NativeSmelt.validate(configuration: ["model_type": "olmoe", "num_experts": 8, "num_experts_per_tok": 4], share: 25)
    }
    #expect(throws: CoreFailure.self) {
      try NativeSmelt.validate(configuration: ["model_type": "qwen3_moe", "num_experts": 128, "num_experts_per_tok": 8,
        "mlp_only_layers": [0]], share: 50)
    }
    var decoded = try JSONDecoder().decode(NativeLoadProfile.self, from: Data(#"{"expertShare":50}"#.utf8))
    #expect(decoded.expertShare == 50)
    decoded = try JSONDecoder().decode(NativeLoadProfile.self, from: Data(#"{}"#.utf8))
    #expect(decoded.expertShare == nil, "settings saved before the option keep the full-expert default")
  }

  @Test func aRealMixtureOfExpertsModelLoadsFullAndPartial() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_SMELT_MODEL"] else {
      print("skipped: set ORVLET_ENGINE_TEST_SMELT_MODEL to a local OLMoE or Qwen3 MoE MLX folder")
      return
    }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-smelt-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let linked = root.appendingPathComponent("models/moe", isDirectory: true)
    try FileManager.default.createDirectory(at: linked, withIntermediateDirectories: true)
    for file in try FileManager.default.contentsOfDirectory(atPath: folder) where !file.hasPrefix(".") {
      try FileManager.default.createSymbolicLink(at: linked.appendingPathComponent(file),
        withDestinationURL: URL(fileURLWithPath: folder).appendingPathComponent(file))
    }
    var options = EngineOptions()
    options.home = root.path
    options.modelsDirectory = root.appendingPathComponent("models").path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    _ = await host.models(refresh: true)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let id = "orvlet/moe"
    let questions = ["What is the capital of France? Answer with one word.", "What color is the sky on a clear day? Answer with one word."]
    func answers() async throws -> [String] {
      var result: [String] = []
      for question in questions {
        let body: [String: Any] = ["model": id, "temperature": 0, "max_tokens": 16, "messages": [["role": "user", "content": question]]]
        let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
          body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
        let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
        #expect(reply.status == 200, "\(json)")
        result.append((((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? "")
      }
      return result
    }

    let full = try await host.load(id)
    #expect(full.model?.smelt == nil)
    let fullAnswers = try await answers()
    let fullBytes = full.model?.weightsBytes ?? 0
    print("[smelt] full: weights \(fullBytes) answers \(fullAnswers)")
    #expect(fullAnswers[0].contains("Paris"))

    var results: [Int: [String]] = [:]
    for share in [50, 25] {
      var profile = NativeLoadProfile()
      profile.expertShare = share
      let status = try await host.load(id, profile: profile)
      let report = try #require(status.model?.smelt, "the partial load reports its experts")
      print("[smelt] \(share)%: \(report) memory \(status.memory.mlxActiveBytes)")
      #expect(report.share == share)
      #expect(report.residentExperts == report.totalExperts * share / 100)
      #expect(report.sparseLayers > 0 && report.droppedBytes > 0)
      #expect(report.firstLayerExperts.count == report.residentExperts)
      results[share] = try await answers()
      print("[smelt] \(share)% answers \(results[share]!)")
      #expect(results[share]!.allSatisfy { !$0.isEmpty })
    }
    // The same profile twice selects the same experts; a full load afterwards restores every expert.
    var profile = NativeLoadProfile()
    profile.expertShare = 50
    let again = try await host.load(id, profile: profile)
    print("[smelt] 50% again: \(String(describing: again.model?.smelt))")
    let restored = try await host.load(id)
    #expect(restored.model?.smelt == nil)
    #expect(try await answers() == fullAnswers, "a full reload answers as the first full load")
    await host.shutdown()
  }
}
