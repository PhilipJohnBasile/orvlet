// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Audio understanding through the Gemma 4 conformer audio tower over the real HTTP path
// (specs/orvlet-engine-audio-input.md, "Gemma 4 conformer audio"). Runs only when
// ORVLET_ENGINE_TEST_GEMMA4_AUDIO_MODEL names an already downloaded `gemma4` MLX checkpoint whose
// audio_config is a `gemma4_audio` conformer (for example mlx-community/gemma-4-e2b-it-4bit);
// otherwise it says it skipped. When the folder lacks its chat template,
// ORVLET_ENGINE_TEST_GEMMA4_CHAT_TEMPLATE names the checkpoint's own `chat_template.jinja`.
// Speech is synthesized with macOS `say`; no microphone, camera or screen capture is opened.

import Foundation
import Testing

@testable import OrvletEngine

@Suite(.serialized) struct Gemma4ConformerAudioRealModelRow586Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)

  private func speech(_ text: String) throws -> Data {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row586c-\(UUID().uuidString).wav")
    defer { try? FileManager.default.removeItem(at: url) }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/say")
    process.arguments = ["-o", url.path, "--file-format=WAVE", "--data-format=LEI16@16000", text]
    try process.run()
    process.waitUntilExit()
    return try Data(contentsOf: url)
  }

  private func post(_ port: UInt16, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any]) {
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  private func text(_ reply: (status: Int, json: [String: Any])) -> String {
    (((reply.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
  }

  private func audioPart(_ wav: Data) -> [String: Any] {
    ["type": "input_audio", "input_audio": ["data": wav.base64EncodedString(), "format": "wav"]]
  }

  @Test func aConformerCheckpointAnswersFromSpokenAudio() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let folder = environment["ORVLET_ENGINE_TEST_GEMMA4_AUDIO_MODEL"] else {
      print("skipped: set ORVLET_ENGINE_TEST_GEMMA4_AUDIO_MODEL to run the conformer audio test")
      return
    }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row586c-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let name = "gemma4-conformer-real"
    let linked = root.appendingPathComponent("models/\(name)", isDirectory: true)
    try FileManager.default.createDirectory(at: linked, withIntermediateDirectories: true)
    // Symbolic links: the checkpoint itself is never copied or modified.
    let files = try FileManager.default.contentsOfDirectory(atPath: folder).filter { !$0.hasPrefix(".") }
    for file in files {
      try FileManager.default.createSymbolicLink(
        at: linked.appendingPathComponent(file), withDestinationURL: URL(fileURLWithPath: folder).appendingPathComponent(file))
    }
    if !files.contains("chat_template.jinja"), let template = environment["ORVLET_ENGINE_TEST_GEMMA4_CHAT_TEMPLATE"] {
      try FileManager.default.createSymbolicLink(
        at: linked.appendingPathComponent("chat_template.jinja"), withDestinationURL: URL(fileURLWithPath: template))
    }
    var options = EngineOptions()
    options.home = root.path
    options.modelsDirectory = root.appendingPathComponent("models").path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = "orvlet/\(name)"
    let listed = await host.models(refresh: true)
    print("[row586c] library: \(listed.map { "\($0.id) \($0.kind) \($0.capabilities ?? [])" })")
    let entry = try #require(listed.first { $0.id == id }, "the checkpoint is in the library")
    #expect(entry.capabilities?.contains("audio") == true)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let question = "What is the code word spoken in the audio? Answer with only that word."
    func ask(_ wav: Data) async throws -> String {
      let reply = try await post(port, ["model": id, "temperature": 0, "max_tokens": 16,
        "messages": [["role": "user", "content": [audioPart(wav), ["type": "text", "text": question]]]]])
      #expect(reply.status == 200, "\(reply.json)")
      print("[row586c] usage \(reply.json["usage"] ?? "none"); answer: \(text(reply))")
      return text(reply).lowercased()
    }

    let tangerine = try await ask(try speech("The code word is tangerine."))
    #expect(tangerine.contains("tangerine"), "grounded in the spoken word: \(tangerine)")
    let walrus = try await ask(try speech("The code word is walrus."))
    #expect(walrus.contains("walrus") && !walrus.contains("tangerine"), "negative control: \(walrus)")
    let none = try await post(port, ["model": id, "temperature": 0, "max_tokens": 16,
      "messages": [["role": "user", "content": question]]])
    print("[row586c] no audio answer: \(text(none))")
    #expect(!text(none).lowercased().contains("tangerine"))

    // Text, image and audio in one request: both media must be used.
    func imageAndAudio(red: CGFloat, green: CGFloat, blue: CGFloat, word: String) async throws -> String {
      let image = visionTestImage(width: 384, height: 384, red: red, green: green, blue: blue, text: nil)
      let reply = try await post(port, ["model": id, "temperature": 0, "max_tokens": 32, "messages": [["role": "user", "content": [
        ["type": "image_url", "image_url": ["url": visionDataURL(image)]], audioPart(try speech("The code word is \(word).")),
        ["type": "text", "text": "The image is one solid color and the audio says a code word. Answer exactly in the form: color: <the color name>; code word: <the spoken word>"]]]]])
      #expect(reply.status == 200, "\(reply.json)")
      print("[row586c] image+audio (\(word)) answer: \(text(reply))")
      return text(reply).lowercased()
    }
    let redTangerine = try await imageAndAudio(red: 0.9, green: 0.05, blue: 0.05, word: "tangerine")
    #expect(redTangerine.contains("red") && redTangerine.contains("tangerine"), Comment(rawValue: redTangerine))
    let blueWalrus = try await imageAndAudio(red: 0.05, green: 0.05, blue: 0.9, word: "walrus")
    #expect(blueWalrus.contains("blue") && blueWalrus.contains("walrus") && !blueWalrus.contains("tangerine"),
      Comment(rawValue: blueWalrus))
    await host.shutdown()
  }
}
