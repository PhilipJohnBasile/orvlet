// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 1627 kernel candidates: the explicit `fusedDecode` load option and its kernel sources
/// (specs/orvlet-engine-megakernel-decode-row-1582.md, "Load option and kernel sources").
/// The control-parameter and source-generation checks need no model. The real-load checks use
/// `ORVLET_ENGINE_TEST_QWEN3_DIR` (a 4-bit dense Qwen3 MLX folder) and, for the refusal of an
/// unsupported checkpoint, `ORVLET_ENGINE_TEST_QWEN3_BF16_DIR`; they print a skip line without them.
@Suite(.serialized) struct EngineFusedDecodeLoadRow1627Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "6", count: 64)

  private func params(_ json: String) throws -> EngineControl.Params {
    try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8))
  }

  @Test func loadParametersAcceptTuningAndRefuseOutOfRangeValues() throws {
    let empty = try EngineControl.loadProfile(params(#"{"fusedDecode":{}}"#))
    #expect(empty.fusedDecode == MegakernelDecode.Tuning())
    let tuned = try EngineControl.loadProfile(params(
      #"{"fusedDecode":{"headSimdgroups":4,"projectionSimdgroups":8,"projectionRows":1,"ffnSimdgroups":4,"ffnRows":2}}"#))
    #expect(tuned.fusedDecode == MegakernelDecode.Tuning(
      headSimdgroups: 4, projectionSimdgroups: 8, projectionRows: 1, ffnSimdgroups: 4, ffnRows: 2))
    #expect(try EngineControl.loadProfile(params("{}")).fusedDecode == nil)
    for bad in [#"{"headSimdgroups":3}"#, #"{"headSimdgroups":1}"#, #"{"projectionSimdgroups":32}"#,
      #"{"projectionRows":0}"#, #"{"ffnRows":9}"#, #"{"ffnSimdgroups":6}"#] {
      #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"fusedDecode":"# + bad + "}")) }
    }
    // A preset load names nothing else, fusedDecode included.
    #expect(throws: CoreFailure.self) {
      try EngineControl.validatePresetLoad(params(#"{"preset":"fast","fusedDecode":{}}"#))
    }
    // The tuning survives the saved-profile round trip.
    var profile = NativeLoadProfile()
    profile.fusedDecode = MegakernelDecode.Tuning(headSimdgroups: 16, projectionSimdgroups: 2, projectionRows: 4,
      ffnSimdgroups: 16, ffnRows: 1)
    let decoded = try JSONDecoder().decode(NativeLoadProfile.self, from: JSONEncoder().encode(profile))
    #expect(decoded == profile)
  }

  @Test func kernelSourcesAreDeterministicAndDifferByTuning() {
    let geometry = MegakernelDecode.Geometry(layers: 28, hidden: 1024, heads: 16, kvHeads: 8, headDim: 128,
      intermediate: 3072, rmsEps: 1e-6, ropeBase: 1_000_000, groupSize: 64, bits: 4)
    let a = MegakernelDecode.kernelSources(geometry: geometry, tuning: .init())
    let again = MegakernelDecode.kernelSources(geometry: geometry, tuning: .init())
    let b = MegakernelDecode.kernelSources(geometry: geometry,
      tuning: .init(headSimdgroups: 4, projectionSimdgroups: 8, projectionRows: 1, ffnSimdgroups: 4, ffnRows: 2))
    #expect(a.map(\.name) == ["orvlet_mk_norm_qkv_rope", "orvlet_mk_o_proj_add", "orvlet_mk_norm_gate_up_swiglu",
      "orvlet_mk_down_proj_add"])
    #expect(a == again)
    #expect(a.map(\.sha256) == again.map(\.sha256))
    for (left, right) in zip(a, b) { #expect(left.sha256 != right.sha256, "\(left.name) did not change with the tuning") }
    #expect(a.allSatisfy { $0.source.hasPrefix(MegakernelDecode.header) && $0.bytes == $0.source.utf8.count })
    #expect(a.allSatisfy { $0.sha256.count == 64 })
  }

  private struct Served {
    let host: EngineModelHost
    let server: LocalModelServer
    let port: UInt16
    let home: URL
    func stop() async {
      try? server.stop()
      await host.shutdown()
      try? FileManager.default.removeItem(at: home)
    }
  }

  /// A throwaway home; the checkpoints are Library folders read in place (a folder that is itself a
  /// model is listed as `library/<id>/_root`).
  private func serve() throws -> (Served, [String: String])? {
    guard let small = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN3_DIR"] else { return nil }
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("fused-1627-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    var ids: [String: String] = [:]
    var folders: [EngineLibraryFolder] = []
    for (name, path) in [("small", small), ("bf16", ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN3_BF16_DIR"])] {
      guard let path else { continue }
      folders.append(EngineLibraryFolder(id: "fused-\(name)", path: path))
      ids[name] = "library/fused-\(name)/_root"
    }
    var options = EngineOptions()
    options.home = home.path
    options.libraryFolders = folders
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    return (Served(host: host, server: server, port: UInt16(try #require(server.endpoint?.port)), home: home), ids)
  }

  private func ask(_ served: Served, _ model: String) async throws -> String {
    let body = try JSONSerialization.data(withJSONObject: [
      "model": model, "messages": [["role": "user", "content": "Name the three primary colors."]],
      "temperature": 0, "max_tokens": 24,
    ] as [String: Any])
    let reply = try await http(served.port, "POST", path: "/v1/chat/completions", token: Self.token, body: body,
      contentType: "application/json")
    #expect(reply.status == 200, "\(String(decoding: reply.body.prefix(400), as: UTF8.self))")
    let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
    return ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String ?? ""
  }

  @Test func explicitFusedDecodeInstallsReportsSourcesAndRefusesWhatItCannotApply() async throws {
    guard let (served, ids) = try serve(), let small = ids["small"] else {
      print("[fused-decode-1627] skipped: ORVLET_ENGINE_TEST_QWEN3_DIR is not set"); return
    }
    do {
      _ = await served.host.models(refresh: true)
      var profile = NativeLoadProfile()
      profile.fusedDecode = MegakernelDecode.Tuning()
      let status = try await served.host.load(small, profile: profile)
      let first = try #require(status.model?.fusedDecode, "fusedDecode was not reported after an explicit load")
      #expect(first.tuning == MegakernelDecode.Tuning())
      #expect(first.kernels.count == 4)
      let answer = try await ask(served, small)
      #expect(!answer.isEmpty)
      let after = try #require(await served.host.status().model?.fusedDecode)
      #expect(after.fusedForwards > 0, "no decode step used the fused kernels")
      let sources = try await served.host.fusedDecodeSources()
      #expect(sources.kernels.map(\.name) == first.kernels.map(\.name))
      #expect(sources.kernels.map(\.sha256) == first.kernels.map(\.sha256))
      for kernel in sources.kernels {
        #expect(MegakernelDecode.KernelSource(name: kernel.name, source: kernel.source).sha256 == kernel.sha256)
      }

      // Another tuning is another source for the same checkpoint, and the reload installs it.
      profile.fusedDecode = MegakernelDecode.Tuning(headSimdgroups: 4, projectionSimdgroups: 8, projectionRows: 1,
        ffnSimdgroups: 4, ffnRows: 2)
      let retuned = try #require(try await served.host.load(small, profile: profile).model?.fusedDecode)
      #expect(retuned.tuning == profile.fusedDecode)
      for (left, right) in zip(first.kernels, retuned.kernels) { #expect(left.sha256 != right.sha256) }
      #expect(!(try await ask(served, small)).isEmpty)

      // Without the option nothing is installed (the environment switch is unset in tests).
      let plain = try await served.host.load(small, profile: NativeLoadProfile())
      #expect(plain.model?.fusedDecode == nil)
      await #expect(throws: CoreFailure.self) { try await served.host.fusedDecodeSources() }

      // A shape it cannot apply to fails instead of loading unfused.
      var batched = NativeLoadProfile()
      batched.fusedDecode = MegakernelDecode.Tuning()
      batched.parallel = 2
      await #expect(throws: CoreFailure.self) { try await served.host.load(small, profile: batched) }
      var quantizedKV = NativeLoadProfile()
      quantizedKV.fusedDecode = MegakernelDecode.Tuning()
      quantizedKV.kvPrecision = .int8
      await #expect(throws: CoreFailure.self) { try await served.host.load(small, profile: quantizedKV) }
      if let bf16 = ids["bf16"] {
        var unsupported = NativeLoadProfile()
        unsupported.fusedDecode = MegakernelDecode.Tuning()
        await #expect(throws: CoreFailure.self) { try await served.host.load(bf16, profile: unsupported) }
      } else {
        print("[fused-decode-1627] unsupported-checkpoint refusal skipped: ORVLET_ENGINE_TEST_QWEN3_BF16_DIR is not set")
      }
    } catch {
      await served.stop()
      throw error
    }
    await served.stop()
  }
}
