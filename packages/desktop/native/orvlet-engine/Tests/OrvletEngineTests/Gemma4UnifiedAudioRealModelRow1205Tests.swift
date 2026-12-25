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

@Suite(.serialized) struct Gemma4UnifiedAudioRealModelRow1205Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "8", count: 64)

  private func speech(_ text: String) throws -> Data {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row1205-\(UUID().uuidString).wav")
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
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row1205-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let models = root.appendingPathComponent("models", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    let name = "gemma4-unified-real"
    // An APFS clone (copy-on-write, no extra disk) rather than a symlink: the model loader opens the
    // folder itself and a symlinked folder from another volume layout is not what this test measures.
    let clone = Process()
    clone.executableURL = URL(fileURLWithPath: "/bin/cp")
    clone.arguments = ["-c", "-R", folder, models.appendingPathComponent(name).path]
    try clone.run()
    clone.waitUntilExit()
    #expect(clone.terminationStatus == 0)
    var options = EngineOptions()
    options.home = root.path
    options.modelsDirectory = models.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = "orvlet/\(name)"
    let listed = await host.models(refresh: true)
    print("[row1205] library: \(listed.map { "\($0.id) \($0.kind) \($0.capabilities ?? []) \($0.readiness)" })")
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
      print("[row1205] usage \(reply.json["usage"] ?? "none"); answer: \(answer)")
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
    print("[row1205] no audio answer: \(text(none))")
    #expect(!text(none).lowercased().contains("tangerine"))

    // Audio with an image: the model must use both (the image is red, the audio says tangerine; a second
    // pair swaps both so a remembered or guessed answer cannot pass).
    func imageAndAudio(red: CGFloat, green: CGFloat, blue: CGFloat, word: String) async throws -> String {
      let image = visionTestImage(width: 384, height: 384, red: red, green: green, blue: blue, text: nil)
      let reply = try await post(port, ["model": id, "temperature": 0, "max_tokens": 64, "messages": [["role": "user", "content": [
        ["type": "image_url", "image_url": ["url": visionDataURL(image)]], audioPart(try speech("The code word is \(word).")),
        ["type": "text", "text": "The image is one solid color and the audio says a code word. Answer exactly in the form: color: <the color name>; code word: <the spoken word>"]]]]])
      #expect(reply.status == 200, "\(reply.json)")
      let answer = text(reply).lowercased()
      print("[row1205] image+audio (\(word)) answer: \(answer)")
      return answer
    }
    let redTangerine = try await imageAndAudio(red: 0.9, green: 0.05, blue: 0.05, word: "tangerine")
    #expect(redTangerine.contains("red") && redTangerine.contains("tangerine"), Comment(rawValue: redTangerine))
    let blueWalrus = try await imageAndAudio(red: 0.05, green: 0.05, blue: 0.9, word: "walrus")
    #expect(blueWalrus.contains("blue") && blueWalrus.contains("walrus") && !blueWalrus.contains("tangerine"), Comment(rawValue: blueWalrus))

    // Audio with video is refused, not dropped.
    let clip = try await videoTestClip(seconds: 2, fps: 4)
    let withVideo = try await post(port, ["model": id, "max_tokens": 8, "messages": [["role": "user", "content": [
      ["type": "video_url", "video_url": ["url": videoDataURL(clip)]], audioPart(try speech("Hello.")),
      ["type": "text", "text": "Describe."]]]]])
    print("[row1205] audio+video status \(withVideo.status): \(withVideo.json)")
    #expect(withVideo.status == 400)

    // Cancellation: a long audio-grounded generation ends promptly on disconnect and the model keeps serving.
    let longWav = try speech("The code word is tangerine. " + String(repeating: "Please keep listening to this sentence. ", count: 6))
    let longBody: [String: Any] = ["model": id, "temperature": 0.7, "max_tokens": 2000,
      "messages": [["role": "user", "content": [audioPart(longWav), ["type": "text", "text": "Write a very long story inspired by this audio."]]]]]
    let longData = try JSONSerialization.data(withJSONObject: longBody)
    let cancelled = Task { try await http(port, "POST", path: "/v1/chat/completions", token: Self.token, body: longData, contentType: "application/json") }
    try await Task.sleep(for: .seconds(4))
    let started = ContinuousClock.now
    cancelled.cancel()
    _ = await cancelled.result
    print("[row1205] cancellation returned in \(started.duration(to: .now))")
    #expect(started.duration(to: .now) < .seconds(5))
    let waiting = await host.status().requestsWaiting
    print("[row1205] requests waiting after cancel: \(waiting)")
    #expect(waiting == 0)
    let after = try await ask(try speech("The code word is mango."))
    #expect(after.lowercased().contains("mango"), "the model serves after a cancelled audio request: \(after)")
    await host.shutdown()
  }
}
