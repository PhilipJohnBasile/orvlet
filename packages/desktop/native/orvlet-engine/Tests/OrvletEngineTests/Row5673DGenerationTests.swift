// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct Row5673DGenerationTests {
  static let sceneJSON = #"{"title":"Lantern","objects":[{"name":"body","primitive":"cylinder","position":[0,0,0],"scale":[1,1,1],"color":"orange"},{"name":"cap","primitive":"sphere","position":[0,0.6,0],"scale":[0.2,0.2,0.2],"color":"yellow"},{"name":"base","primitive":"box","position":[0,-0.6,0],"scale":[1,0.2,1],"color":"brown"}]}"#

  static func request(_ fields: [String: Any]) throws -> Row5673DGenerationRequest {
    try Row5673DGenerationRequest(body: JSONSerialization.data(withJSONObject: fields))
  }

  static func refusal(_ fields: [String: Any]) -> String? {
    do { _ = try request(fields); return nil } catch { return LocalModelServer.message(for: error) }
  }

  static func temporaryFolder() throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row567-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }

  private func post(_ port: UInt16, token: String?, body: Data, origin: String? = nil,
    modelLoad: String? = nil) async throws -> (status: Int, body: Data) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/3d/generations")!)
    request.httpMethod = "POST"
    request.httpBody = body
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    if let origin { request.setValue(origin, forHTTPHeaderField: "Origin") }
    if let modelLoad { request.setValue(modelLoad, forHTTPHeaderField: "X-Orvlet-Model-Load") }
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, data)
  }

  @Test func validatesModelPromptAndResponseFormat() throws {
    let minimal = try Self.request(["model": "local/qwen", "prompt": "A lantern"])
    #expect(minimal.model == "local/qwen" && minimal.prompt == "A lantern" && minimal.responseFormat == .b64JSON)
    #expect(try Self.request(["model": "m", "prompt": "x", "response_format": "url"]).responseFormat == .url)
    #expect(Self.refusal(["prompt": "x"])?.contains("model") == true)
    #expect(Self.refusal(["model": "m", "prompt": "   "])?.contains("prompt") == true)
    #expect(Self.refusal(["model": "m", "prompt": String(repeating: "x", count: 4001)])?.contains("4,000") == true)
    #expect(Self.refusal(["model": "m", "prompt": "x", "path": "/tmp/scene.glb"])?.contains("path") == true)
    #expect(Self.refusal(["model": "m", "prompt": "x", "response_format": "text"])?.contains("response_format") == true)
    #expect(Self.refusal(["model": "\u{0000}", "prompt": "x"])?.contains("model") == true)
    let big = Data(repeating: 0x20, count: 16 * 1024 + 1)
    #expect(throws: (any Error).self) { try Row5673DGenerationRequest(body: big) }
  }

  @Test func generationSchemaCompilesForConstrainedDecodingAndRangesStayEnforced() throws {
    // The schema is used as the token-level grammar, so it must be inside the supported subset.
    _ = try LocalResponseFormat.jsonSchema(schema: Row5673DScene.schema).compiled()
    #expect(LocalResponseFormat.jsonSchema(schema: Row5673DScene.schema).validate(text: Self.sceneJSON))
    let outside = Self.sceneJSON.replacingOccurrences(of: #""position":[0,0.6,0]"#, with: #""position":[0,10.5,0]"#)
    #expect(outside != Self.sceneJSON)
    #expect(throws: (any Error).self) { try Row5673DScene.decode(outside) }
    let tiny = Self.sceneJSON.replacingOccurrences(of: #""scale":[0.2,0.2,0.2]"#, with: #""scale":[0.05,0.2,0.2]"#)
    #expect(tiny != Self.sceneJSON)
    #expect(throws: (any Error).self) { try Row5673DScene.decode(tiny) }
  }

  @Test func generationRouteInheritsModelTurnPriority() {
    #expect(EngineRequestPriority.readsPriority(method: "POST", path: "/v1/3d/generations"))
    #expect(EngineRequestPriority.readsPriority(method: "POST", path: "/v1/3d/generations/"))
    #expect(!EngineRequestPriority.readsPriority(method: "GET", path: "/v1/3d/generations"))
  }

  @Test func independentlyValidatesModelSceneAndRejectsUnsafeValues() throws {
    let scene = try Row5673DScene.decode(Self.sceneJSON)
    #expect(scene.title == "Lantern" && scene.objects.count == 3)
    #expect(LocalResponseFormat.jsonSchema(schema: Row5673DScene.schema).validate(text: Self.sceneJSON))
    let outsideBounds = Self.sceneJSON.replacingOccurrences(of: "\"position\":[0,0,0]", with: "\"position\":[100,0,0]")
    #expect(throws: CoreFailure.self) { try Row5673DScene.decode(outsideBounds) }
    let extraKey = Self.sceneJSON.replacingOccurrences(of: "\"name\":\"body\"", with: "\"name\":\"body\",\"script\":\"run\"")
    #expect(throws: CoreFailure.self) { try Row5673DScene.decode(extraKey) }
    #expect(throws: CoreFailure.self) { try Row5673DScene.decode("not JSON") }
  }

  @Test func serializesEveryPrimitiveToAlignedSelfContainedGLB() throws {
    let scene = try Row5673DScene.decode(Self.sceneJSON)
    let glb = try Row5673DGLB.encode(scene)
    #expect(glb.count <= Row5673DScene.maximumGLBBytes)
    #expect(glb.count % 4 == 0)
    #expect(glb.prefix(4) == Data([0x67, 0x6c, 0x54, 0x46]))
    #expect(glb.uint32(at: 4) == 2)
    #expect(try #require(glb.uint32(at: 8)) == glb.count)
    let jsonLength = try #require(glb.uint32(at: 12))
    #expect(glb.uint32(at: 16) == 0x4E4F_534A)
    let jsonStart = 20, jsonEnd = jsonStart + Int(jsonLength)
    let document = try #require(try JSONSerialization.jsonObject(with: glb.subdata(in: jsonStart ..< jsonEnd)) as? [String: Any])
    #expect((document["asset"] as? [String: String])?["version"] == "2.0")
    #expect((document["nodes"] as? [[String: Any]])?.count == 3)
    let meshes = try #require(document["meshes"] as? [[String: Any]])
    #expect(meshes.count == 3)
    #expect((document["materials"] as? [[String: Any]])?.count == 3)
    #expect(document["images"] == nil && document["extensions"] == nil)
    let binHeader = jsonEnd
    let binaryLength = try #require(glb.uint32(at: binHeader))
    #expect(glb.uint32(at: binHeader + 4) == 0x004E_4942)
    #expect(binHeader + 8 + Int(binaryLength) == glb.count)
    #expect((document["bufferViews"] as? [[String: Any]])?.allSatisfy { ($0["byteOffset"] as? Int ?? 0) % 4 == 0 } == true)
    let accessors = try #require(document["accessors"] as? [[String: Any]])
    let triangleIndexCounts = try meshes.map { mesh -> Int in
      let primitive = try #require((mesh["primitives"] as? [[String: Any]])?.first)
      let accessorIndex = try #require(primitive["indices"] as? Int)
      return try #require(accessors[accessorIndex]["count"] as? Int)
    }
    #expect(triangleIndexCounts == [192, 576, 36])
  }

  @Test func generationCallsTheNamedLocalResponderOnceAndReturnsTheBuiltAsset() async throws {
    let record = GenerationRecord()
    let body = Data(#"{"model":"local/qwen","prompt":"A brass lantern"}"#.utf8)
    let request = try Row5673DGenerationRequest(body: body)
    let result = try await Row5673DAPI.generate(request: request, stateDirectory: nil) { model, inference in
      await record.save(model: model, inference: inference)
      return LocalChatCompletion(text: Self.sceneJSON, promptTokens: 12, outputTokens: 20)
    }
    let observed = await record.read()
    #expect(observed.0 == "local/qwen")
    let inference = try #require(observed.1)
    #expect(inference.responseFormat == .jsonSchema(schema: Row5673DScene.schema))
    #expect(inference.tools.isEmpty && inference.temperature == 0 && inference.maxTokens == 4096)
    #expect(result.model == "local/qwen" && result.file == nil)
    #expect(result.glb.prefix(4) == Data([0x67, 0x6c, 0x54, 0x46]))
    #expect((result.response["data"] as? [[String: String]])?.first?["b64_json"] == result.glb.base64EncodedString())
  }

  @Test func refusesURLOutputWithoutAnEngineStateDirectoryBeforeInference() async throws {
    let record = GenerationRecord()
    let request = try Self.request(["model": "local/qwen", "prompt": "A brass lantern", "response_format": "url"])
    await #expect(throws: LocalAPIInputError.self) {
      _ = try await Row5673DAPI.generate(request: request, stateDirectory: nil) { model, inference in
        await record.save(model: model, inference: inference)
        return LocalChatCompletion(text: Self.sceneJSON, promptTokens: 12, outputTokens: 20)
      }
    }
    #expect(await record.read().1 == nil)
  }

  @Test func preservesGatewayModelLoadRestrictions() async throws {
    let record = GenerationRecord()
    let request = try Self.request(["model": "local/qwen", "prompt": "A brass lantern"])
    _ = try await Row5673DAPI.generate(request: request, stateDirectory: nil, allowsModelLoad: false) { model, inference in
      await record.save(model: model, inference: inference)
      return LocalChatCompletion(text: Self.sceneJSON, promptTokens: 12, outputTokens: 20)
    }
    let inference = try #require(await record.read().1)
    #expect(inference.allowsModelLoad == false)
  }

  @Test func urlOutputIsPrivateConfinedAndNeverFollowsTheOutputFolderLink() throws {
    let state = try Self.temporaryFolder()
    defer { try? FileManager.default.removeItem(at: state) }
    let scene = try Row5673DScene.decode(Self.sceneJSON)
    let store = try #require(Row5673DOutputStore(stateDirectory: state.path))
    let file = try store.write(Row5673DGLB.encode(scene), now: Date(timeIntervalSince1970: 0))
    #expect(file.deletingLastPathComponent().standardizedFileURL == state.appendingPathComponent("scenes3d").standardizedFileURL)
    #expect(file.lastPathComponent.hasPrefix("scene-19700101-000000-") && file.pathExtension == "glb")
    var directoryStatus = stat(), fileStatus = stat()
    #expect(stat(file.deletingLastPathComponent().path, &directoryStatus) == 0)
    #expect(stat(file.path, &fileStatus) == 0)
    #expect((directoryStatus.st_mode & 0o777) == 0o700)
    #expect((fileStatus.st_mode & 0o777) == 0o600)
    #expect(try Data(contentsOf: file).prefix(4) == Data([0x67, 0x6c, 0x54, 0x46]))

    let outside = try Self.temporaryFolder()
    defer { try? FileManager.default.removeItem(at: outside) }
    let linkedState = try Self.temporaryFolder()
    defer { try? FileManager.default.removeItem(at: linkedState) }
    try FileManager.default.createSymbolicLink(at: linkedState.appendingPathComponent("scenes3d"), withDestinationURL: outside)
    let linkedStore = try #require(Row5673DOutputStore(stateDirectory: linkedState.path))
    #expect(throws: CoreFailure.self) { try linkedStore.write(Row5673DGLB.encode(scene)) }
    #expect(try FileManager.default.contentsOfDirectory(atPath: outside.path).isEmpty)
  }

  @Test func urlOutputStopsAtTwoHundredFilesWithoutPruning() async throws {
    let state = try Self.temporaryFolder()
    defer { try? FileManager.default.removeItem(at: state) }
    let store = try #require(Row5673DOutputStore(stateDirectory: state.path))
    let scene = try Row5673DScene.decode(Self.sceneJSON)
    let glb = try Row5673DGLB.encode(scene)
    var original: URL?
    for index in 0 ..< Row5673DOutputStore.maximumFiles {
      let file = try store.write(glb, now: Date(timeIntervalSince1970: Double(index)))
      if index == 0 { original = file }
    }
    let successes = await withTaskGroup(of: Bool.self, returning: Int.self) { group in
      for _ in 0 ..< 8 { group.addTask { (try? store.write(glb)) != nil } }
      var count = 0
      for await success in group where success { count += 1 }
      return count
    }
    #expect(successes == 0)
    #expect(original.map { FileManager.default.fileExists(atPath: $0.path) } == true)
    let files = try FileManager.default.contentsOfDirectory(atPath: state.appendingPathComponent("scenes3d").path)
    #expect(files.filter { $0.hasPrefix("scene-") && $0.hasSuffix(".glb") }.count == Row5673DOutputStore.maximumFiles)
  }

  @Test func authenticatedHTTPRouteGeneratesInlineAndConfinedAssets() async throws {
    let state = try Self.temporaryFolder()
    defer { try? FileManager.default.removeItem(at: state) }
    let token = String(repeating: "8", count: 64)
    let record = GenerationRecord()
    let server = LocalModelServer(responder: Row5673DTestResponder(record: record), port: 0, accessToken: token, stateDirectory: state.path)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let body = Data(#"{"model":"fixture-model","prompt":"A lantern"}"#.utf8)
    #expect(try await post(port, token: nil, body: body).status == 401)
    #expect(try await post(port, token: token, body: body, origin: "https://example.com").status == 403)
    let inline = try await post(port, token: token, body: body, modelLoad: "never")
    #expect(inline.status == 200)
    let routed = await record.read()
    #expect(routed.1?.allowsModelLoad == false)
    let inlineJSON = try #require(try JSONSerialization.jsonObject(with: inline.body) as? [String: Any])
    #expect(inlineJSON["format"] as? String == "glb" && inlineJSON["model"] as? String == "fixture-model")
    let inlineAsset = try #require((inlineJSON["data"] as? [[String: String]])?.first)
    let inlineB64 = try #require(inlineAsset["b64_json"])
    let inlineGLB = try #require(Data(base64Encoded: inlineB64))
    #expect(inlineGLB.prefix(4) == Data([0x67, 0x6c, 0x54, 0x46]))

    let urlBody = Data(#"{"model":"fixture-model","prompt":"A lantern","response_format":"url"}"#.utf8)
    let linked = try await post(port, token: token, body: urlBody)
    #expect(linked.status == 200)
    let linkedJSON = try #require(try JSONSerialization.jsonObject(with: linked.body) as? [String: Any])
    let linkedAsset = try #require((linkedJSON["data"] as? [[String: String]])?.first)
    let path = try #require(linkedAsset["path"])
    #expect(path.hasPrefix(state.path + "/scenes3d/scene-") && path.hasSuffix(".glb"))
    #expect(try Data(contentsOf: URL(fileURLWithPath: path)).prefix(4) == Data([0x67, 0x6c, 0x54, 0x46]))

    let models = try await http(port, path: "/v1/models", token: token)
    #expect(models.status == 200 && String(decoding: models.body, as: UTF8.self).contains("3d_generation"))

    // Row 2690: the response carries a standard 3D output item and the saved scene is exportable through /v1/assets.
    let output = try #require(linkedJSON["output"] as? [String: Any])
    #expect(output["type"] as? String == "model-3d" && output["mime"] as? String == "model/gltf-binary")
    let assetURL = try #require(output["url"] as? String)
    #expect(try await http(port, path: "/v1/assets", token: nil).status == 401)
    let listing = try await http(port, path: "/v1/assets", token: token)
    let listed = try #require(try JSONSerialization.jsonObject(with: listing.body) as? [String: Any])
    let entries = try #require(listed["data"] as? [[String: Any]])
    #expect(entries.contains { $0["url"] as? String == assetURL && $0["type"] as? String == "model-3d" })
    let download = try await http(port, path: assetURL, token: token)
    #expect(download.status == 200 && download.body.prefix(4) == Data([0x67, 0x6c, 0x54, 0x46]))
    #expect(try await http(port, path: "/v1/assets/scenes3d/..%2F..%2Fsecret", token: token).status == 400)
    #expect(try await http(port, path: "/v1/assets/scenes3d/scene-nothing.glb", token: token).status == 404)
    #expect(try await http(port, path: "/v1/assets/other/scene-x.glb", token: token).status == 400)
  }
}

private actor GenerationRecord {
  private var model = ""
  private var inference: LocalInferenceRequest?

  func save(model: String, inference: LocalInferenceRequest) {
    self.model = model; self.inference = inference
  }

  func read() -> (String, LocalInferenceRequest?) { (model, inference) }
}

private struct Row5673DTestResponder: LocalModelResponding {
  let record: GenerationRecord

  init(record: GenerationRecord) { self.record = record }

  func modelIdentifiers() async -> [String] { ["fixture-model"] }

  func complete(model _: String, messages _: [LocalChatMessage], maxTokens _: Int?, temperature _: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: Row5673DGenerationTests.sceneJSON, promptTokens: 8, outputTokens: 12)
  }

  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    await record.save(model: model, inference: request)
    return LocalChatCompletion(text: Row5673DGenerationTests.sceneJSON, promptTokens: 8, outputTokens: 12)
  }

  func stream(model _: String, messages _: [LocalChatMessage], maxTokens _: Int?, temperature _: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "Streaming is not used by 3D generation.")
  }
}

private extension Data {
  func uint32(at offset: Int) -> Int? {
    guard offset >= 0, offset + 4 <= count else { return nil }
    let value = self[offset ..< offset + 4].withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }
    return Int(UInt32(littleEndian: value))
  }
}
