// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// The real-model acceptance of `POST /v1/3d/generations` (specs/orvlet-engine-row567-3d-generation.md,
/// "Verification"): a local chat model already on this Mac answers through the engine's own model
/// host and HTTP route, and the GLB it produces is read back by an independent structural check here
/// (the serializer is not reused). Runs only with `ORVLET_ENGINE_TEST_3D_HOME` (a home whose Hugging
/// Face cache holds the model) and `ORVLET_ENGINE_TEST_3D_MODEL` (an id prefix, for example
/// `mlx-community/Qwen3-8B-4bit`); `ORVLET_ENGINE_TEST_3D_OUTPUT` keeps a copy of each GLB.
@Suite(.serialized) struct Row5673DRealModelAcceptanceTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)

  @Test func aLocalChatModelProducesReadableGLBScenesThroughTheHTTPRoute() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let home = environment["ORVLET_ENGINE_TEST_3D_HOME"], let prefix = environment["ORVLET_ENGINE_TEST_3D_MODEL"] else {
      print("[3d real] skipped: set ORVLET_ENGINE_TEST_3D_HOME and ORVLET_ENGINE_TEST_3D_MODEL")
      return
    }
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row567-real-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = home
    options.stateDirectory = state.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models().first { $0.kind == "chat" && $0.id.hasPrefix(prefix) },
      "no chat model with the prefix \(prefix) in \(home)")
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, stateDirectory: state.path)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let prompts = [
      ("lantern", "A camping lantern standing on a small wooden crate"),
      ("snowman", "A snowman with a carrot nose and a top hat"),
    ]
    for (name, prompt) in prompts {
      let body = try JSONSerialization.data(withJSONObject: ["model": entry.id, "prompt": prompt, "response_format": "url"])
      let started = Date()
      let reply = try await http(port, "POST", path: "/v1/3d/generations", token: Self.token, body: body,
        contentType: "application/json")
      let wall = Date().timeIntervalSince(started)
      #expect(reply.status == 200, "\(String(decoding: reply.body.prefix(600), as: UTF8.self))")
      guard reply.status == 200 else { continue }
      let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      #expect(json["format"] as? String == "glb")
      #expect(json["model"] as? String == entry.id)
      let asset = try #require((json["data"] as? [[String: Any]])?.first)
      let path = try #require(asset["path"] as? String)
      #expect(path.hasPrefix(state.path + "/scenes3d/scene-") && path.hasSuffix(".glb"))
      let attributes = try FileManager.default.attributesOfItem(atPath: path)
      #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
      let glb = try Data(contentsOf: URL(fileURLWithPath: path))
      let summary = try Self.readGLB(glb)
      print("[3d real] \(name): model \(entry.id), \(summary.meshes) meshes, \(summary.vertices) vertices, "
        + "\(glb.count) bytes, wall \(String(format: "%.2f", wall)) s, timings \(json["timings"] ?? "none"), "
        + "names \(summary.names)")
      if let output = environment["ORVLET_ENGINE_TEST_3D_OUTPUT"] {
        let file = URL(fileURLWithPath: output).appendingPathComponent("real-\(name).glb")
        try? FileManager.default.removeItem(at: file)
        try glb.write(to: file)
        print("[3d real] saved \(file.path)")
      }
    }
    await host.shutdown()
  }

  struct GLBSummary { let meshes: Int; let vertices: Int; let names: [String] }

  /// Reads the container and glTF JSON directly from the bytes: header, chunk types and alignment,
  /// buffer length, accessor bounds inside buffer views, and no external URIs.
  static func readGLB(_ data: Data) throws -> GLBSummary {
    func u32(_ offset: Int) throws -> Int {
      guard offset >= 0, offset + 4 <= data.count else { throw CoreFailure(code: "bad_glb", message: "truncated at \(offset)") }
      return Int(data[data.startIndex + offset ..< data.startIndex + offset + 4].withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self)) })
    }
    #expect(data.prefix(4) == Data("glTF".utf8))
    #expect(try u32(4) == 2)
    #expect(try u32(8) == data.count)
    let jsonLength = try u32(12)
    #expect(try u32(16) == 0x4E4F_534A)
    #expect(jsonLength % 4 == 0)
    let jsonBytes = data.subdata(in: data.startIndex + 20 ..< data.startIndex + 20 + jsonLength)
    let binHeader = 20 + jsonLength
    let binLength = try u32(binHeader)
    #expect(try u32(binHeader + 4) == 0x004E_4942)
    #expect(binLength % 4 == 0)
    #expect(binHeader + 8 + binLength == data.count)
    let gltf = try #require(try JSONSerialization.jsonObject(with: jsonBytes) as? [String: Any])
    #expect((gltf["asset"] as? [String: Any])?["version"] as? String == "2.0")
    #expect((gltf["scenes"] as? [Any])?.count == 1)
    let buffers = try #require(gltf["buffers"] as? [[String: Any]])
    #expect(buffers.count == 1 && buffers[0]["uri"] == nil && (buffers[0]["byteLength"] as? Int ?? -1) <= binLength)
    #expect(gltf["images"] == nil && gltf["extensionsUsed"] == nil)
    let views = try #require(gltf["bufferViews"] as? [[String: Any]])
    for view in views {
      let offset = view["byteOffset"] as? Int ?? 0
      let length = try #require(view["byteLength"] as? Int)
      #expect(offset >= 0 && offset + length <= binLength)
    }
    let accessors = try #require(gltf["accessors"] as? [[String: Any]])
    let meshes = try #require(gltf["meshes"] as? [[String: Any]])
    let nodes = try #require(gltf["nodes"] as? [[String: Any]])
    #expect(!meshes.isEmpty && meshes.count == nodes.count && meshes.count <= 24)
    var vertices = 0
    for mesh in meshes {
      for primitive in try #require(mesh["primitives"] as? [[String: Any]]) {
        let attributes = try #require(primitive["attributes"] as? [String: Int])
        let position = try #require(attributes["POSITION"])
        #expect(position >= 0 && position < accessors.count)
        vertices += accessors[position]["count"] as? Int ?? 0
        if let indices = primitive["indices"] as? Int { #expect(indices >= 0 && indices < accessors.count) }
      }
    }
    #expect(vertices > 0)
    return GLBSummary(meshes: meshes.count, vertices: vertices, names: nodes.compactMap { $0["name"] as? String })
  }
}
