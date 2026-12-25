// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Audio understanding by a real Gemma 4 Unified checkpoint over the real HTTP path
// (specs/orvlet-engine-audio-input.md, "Verification boundary"). Runs only when
// ORVLET_ENGINE_TEST_GEMMA4_UNIFIED_MODEL names a folder holding an already downloaded
// `gemma4_unified` MLX checkpoint with an audio_config (for example
// lmstudio-community/gemma-4-12B-it-MLX-4bit); otherwise it says it skipped. Speech is synthesized
// with macOS `say` and fed as bytes; no microphone, camera or screen capture is opened.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct Gemma4UnifiedAudioRealModelRow586Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "8", count: 64)

  private func speech(_ text: String) throws -> Data {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row586-\(UUID().uuidString).wav")
    defer { try? FileManager.default.removeItem(at: url) }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/say")
    process.arguments = ["-o", url.path, "--file-format=WAVE", "--data-format=LEI16@16000", text]
    try process.run()
    process.waitUntilExit()
    return try Data(contentsOf: url)
  }

  private func post(_ port: UInt16, _ object: [String: Any], path: String = "/v1/chat/completions") async throws
    -> (status: Int, json: [String: Any]) {
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  private func text(_ reply: (status: Int, json: [String: Any])) -> String {
    (((reply.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
  }

  private func audioPart(_ wav: Data) -> [String: Any] {
    ["type": "input_audio", "input_audio": ["data": wav.base64EncodedString(), "format": "wav"]]
  }

  @Test func aRealUnifiedCheckpointAnswersFromSpokenAudio() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GEMMA4_UNIFIED_MODEL"] else {
      print("skipped: set ORVLET_ENGINE_TEST_GEMMA4_UNIFIED_MODEL to run the real audio test")
      return
    }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row586-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let models = root.appendingPathComponent("models", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    let name = "gemma4-unified-real"
    // A real folder of symbolic links to the checkpoint's files, so the checkpoint itself is never copied or modified.
    let linked = models.appendingPathComponent(name, isDirectory: true)
    try FileManager.default.createDirectory(at: linked, withIntermediateDirectories: true)
    for file in try FileManager.default.contentsOfDirectory(atPath: folder) where !file.hasPrefix(".") {
      try FileManager.default.createSymbolicLink(
        at: linked.appendingPathComponent(file), withDestinationURL: URL(fileURLWithPath: folder).appendingPathComponent(file))
    }
    var options = EngineOptions()
    options.home = root.path
    options.modelsDirectory = models.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = "orvlet/\(name)"
    let listed = await host.models(refresh: true)
    print("[row586] library: \(listed.map { "\($0.id) \($0.kind) \($0.capabilities ?? []) \($0.readiness)" })")
    let entry = try #require(listed.first { $0.id == id }, "the checkpoint is in the library")
    #expect(entry.capabilities?.contains("audio") == true)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let question = "What is the code word spoken in the audio? Answer with only that word."
    func ask(_ wav: Data, _ prompt: String = question, maxTokens: Int = 16) async throws -> String {
      let reply = try await post(port, ["model": id, "temperature": 0, "max_tokens": maxTokens,
        "messages": [["role": "user", "content": [audioPart(wav), ["type": "text", "text": prompt]]]]])
      #expect(reply.status == 200, "\(reply.json)")
      let answer = text(reply)
      print("[row586] usage \(reply.json["usage"] ?? "none"); answer: \(answer)")
      return answer
    }

    let tangerine = try await ask(try speech("The code word is tangerine."))
    #expect(tangerine.lowercased().contains("tangerine"), "grounded in the spoken word: \(tangerine)")
    // Negative control: different audio, different answer; the first word is not remembered or guessed.
    let walrus = try await ask(try speech("The code word is walrus."))
    #expect(walrus.lowercased().contains("walrus"), "\(walrus)")
    #expect(!walrus.lowercased().contains("tangerine"))
    // The same question without audio is not answerable as "tangerine".
    let none = try await post(port, ["model": id, "temperature": 0, "max_tokens": 16,
      "messages": [["role": "user", "content": question]]])
    print("[row586] no audio answer: \(text(none))")
    #expect(!text(none).lowercased().contains("tangerine"))

    // Audio with an image: the model must use both.
    let red = visionTestImage(width: 384, height: 384, red: 0.9, green: 0.05, blue: 0.05, text: nil)
    let both = try await post(port, ["model": id, "temperature": 0, "max_tokens": 32, "messages": [["role": "user", "content": [
      audioPart(try speech("The code word is tangerine.")), ["type": "image_url", "image_url": ["url": visionDataURL(red)]],
      ["type": "text", "text": "Two questions. First: what color is the image? Second: what code word is spoken in the audio? Answer exactly as: color: <color>; word: <word>."]]]]])
    let bothText = text(both).lowercased()
    print("[row586] image+audio answer: \(bothText)")
    #expect(both.status == 200)
    #expect(bothText.contains("red") && bothText.contains("tangerine"), "\(bothText)")

    // Audio with video is refused, not dropped.
    let clip = try await videoTestClip(seconds: 2, fps: 4)
    let withVideo = try await post(port, ["model": id, "max_tokens": 8, "messages": [["role": "user", "content": [
      ["type": "video_url", "video_url": ["url": videoDataURL(clip)]], audioPart(try speech("Hello.")),
      ["type": "text", "text": "Describe."]]]]])
    print("[row586] audio+video status \(withVideo.status): \(withVideo.json)")
    #expect(withVideo.status == 400)

    // Cancellation: a long audio-grounded generation ends promptly on disconnect and the model keeps serving.
    let longWav = try speech("The code word is tangerine. " + String(repeating: "Please keep listening to this sentence. ", count: 6))
    let cancelled = Task { () -> Int in try await post(port, ["model": id, "temperature": 0.7, "max_tokens": 2000,
      "messages": [["role": "user", "content": [audioPart(longWav), ["type": "text", "text": "Write a very long story inspired by this audio."]]]]]).status }
    try await Task.sleep(for: .seconds(4))
    let started = ContinuousClock.now
    cancelled.cancel()
    let outcome = await cancelled.result
    print("[row586] cancelled request outcome: \(outcome)")
    if case .success(let status) = outcome { Issue.record("the long request finished with status \(status) before it was cancelled") }
    print("[row586] cancellation returned in \(started.duration(to: .now))")
    #expect(started.duration(to: .now) < .seconds(5))
    for _ in 0..<40 where ((await host.status()).batching?.running ?? 0) > 0 { try await Task.sleep(for: .milliseconds(250)) }
    #expect(((await host.status()).batching?.running ?? 0) == 0, "the cancelled generation released its slot")
    let after = try await ask(try speech("The code word is mango."))
    #expect(after.lowercased().contains("mango"), "the model serves after a cancelled audio request: \(after)")
    await host.shutdown()
  }
}
