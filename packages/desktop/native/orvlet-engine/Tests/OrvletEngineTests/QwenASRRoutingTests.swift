// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

private struct QwenRoutingChat: LocalModelResponding {
  func modelIdentifiers() async -> [String] { [] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "No chat model.")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "No chat model.")
  }
}

private actor QwenRoutingASR: LocalQwenASRResponding {
  private(set) var models: [String] = []
  private(set) var hints: [String?] = []
  private(set) var uploads: [URL] = []
  func transcribe(file: URL, model: String, language: String?) async throws -> LocalTranscript {
    hints.append(language)
    models.append(model)
    uploads.append(file)
    #expect(try Data(contentsOf: file) == Data([1, 2, 3]))
    return .init(text: "Native Qwen recognition.", duration: 2.5, language: "en")
  }
}

private actor BlockingQwenRoutingASR: LocalQwenASRResponding {
  private(set) var started = false
  func transcribe(file: URL, model: String, language: String?) async throws -> LocalTranscript {
    started = true
    try await Task.sleep(for: .seconds(30))
    return .init(text: "Finished.", duration: 1, language: "en")
  }
}

private actor SpeechQueueCancellationObservation {
  private(set) var cancelled = false
  func observedCancellation() { cancelled = true }
}

@Suite(.serialized) struct QwenASRRoutingTests {
  @Test func queuedCancellationCompletesWhileTheActiveSpeechJobStillRuns() async throws {
    let backend = BlockingQwenRoutingASR()
    let host = EngineSpeechHost(qwen: backend)
    let file = URL(fileURLWithPath: "/unused/test.wav")
    let first = Task { try await host.transcribe(file: file, model: "qwen3-asr:/models/test", language: nil) }
    let clock = ContinuousClock()
    let startDeadline = clock.now + .seconds(2)
    while !(await backend.started), clock.now < startDeadline { try await Task.sleep(for: .milliseconds(10)) }
    #expect(await backend.started)
    let observed = SpeechQueueCancellationObservation()
    let second = Task {
      do { _ = try await host.transcribe(file: file, model: "qwen3-asr:/models/test", language: nil) }
      catch is CancellationError { await observed.observedCancellation() }
      catch { Issue.record("Unexpected queued speech error: \(error)") }
    }
    try await Task.sleep(for: .milliseconds(20))
    second.cancel()
    let cancellationDeadline = clock.now + .seconds(1)
    while !(await observed.cancelled), clock.now < cancellationDeadline { try await Task.sleep(for: .milliseconds(10)) }
    let endedBeforeActive = await observed.cancelled
    first.cancel()
    _ = await first.result
    await second.value
    #expect(endedBeforeActive, "A cancelled queued upload must not wait for the active speech model.")
    #expect(await host.served == 0)
  }

  @Test func explicitSelectorRoutesThroughSpeechHostAndReleasesPrivateUpload() async throws {
    let qwen = QwenRoutingASR()
    let speech = EngineSpeechHost(transcriber: AppleSpeechTranscriber(authorization: { .denied }), qwen: qwen)
    let token = String(repeating: "a", count: 64)
    let server = LocalModelServer(responder: QwenRoutingChat(), port: 0, accessToken: token, transcriptionResponder: speech)
    try server.start()
    defer { try? server.stop() }
    let port = try #require(server.endpoint?.port)
    let selector = "qwen3-asr:/models/selected"
    var form = MultipartBody()
    form.field("model", selector)
    form.field("response_format", "verbose_json")
    form.file("recording.wav", Data([1, 2, 3]))
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/audio/transcriptions")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue(MultipartBody.contentType, forHTTPHeaderField: "Content-Type")
    request.httpBody = form.data
    let (data, response) = try await sessionData(for: request)
    #expect((response as? HTTPURLResponse)?.statusCode == 200)
    let result = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(result["text"] as? String == "Native Qwen recognition.")
    #expect(result["duration"] as? Double == 2.5)
    #expect(result["language"] as? String == "en")
    #expect(await qwen.models == [selector])
    for file in await qwen.uploads { #expect(!FileManager.default.fileExists(atPath: file.path)) }
    #expect(await speech.served == 1)

    request.setValue("never", forHTTPHeaderField: LANGateway.noLoadHeader)
    let (refusal, gateway) = try await sessionData(for: request)
    #expect((gateway as? HTTPURLResponse)?.statusCode == 400)
    #expect(String(decoding: refusal, as: UTF8.self).contains("local owner"))
    #expect(await qwen.models == [selector])
    request.setValue(nil, forHTTPHeaderField: LANGateway.noLoadHeader)

    var hinted = form
    hinted.field("language", "en-US")
    request.httpBody = hinted.data
    let (_, accepted) = try await sessionData(for: request)
    #expect((accepted as? HTTPURLResponse)?.statusCode == 200)
    #expect(await qwen.hints == [nil, "en-US"])

    form.field("language", "zz")
    request.httpBody = form.data
    let (languageError, languageResponse) = try await sessionData(for: request)
    #expect((languageResponse as? HTTPURLResponse)?.statusCode == 400)
    #expect(String(decoding: languageError, as: UTF8.self).contains("Unsupported Qwen3-ASR language hint"))
    #expect(await qwen.models == [selector, selector])

    form = MultipartBody()
    form.field("model", "qwen3-asr-unknown")
    form.file("recording.wav", Data([1, 2, 3]))
    request.httpBody = form.data
    let (_, unknown) = try await sessionData(for: request)
    #expect((unknown as? HTTPURLResponse)?.statusCode == 404)
    #expect(await qwen.models == [selector, selector])
  }

  @Test func gatewayAndLanguageHintsFailBeforeAnyCheckpointInspection() async throws {
    #expect(try EngineQwenASR.languageName("en-US") == "English")
    #expect(try EngineQwenASR.languageName(nil) == nil)
    #expect(try NativeQwenASRModel.parse("Hola", forcedLanguage: "Spanish").language == "es")
    #expect(try NativeQwenASRModel.parse("<|nospeech|>", forcedLanguage: "Spanish").text.isEmpty)
    let service = EngineQwenASR(governor: EngineGovernor())
    for caller in ["gateway", "key:example", "lan:example"] {
      await EngineCallerScope.$current.withValue(caller) {
        do {
          _ = try await service.transcribe(file: URL(fileURLWithPath: "/absent/audio.wav"),
            model: "qwen3-asr:/absent/checkpoint", language: nil)
          Issue.record("A gateway must not load a local checkpoint.")
        } catch {
          #expect((error as? CoreFailure)?.code == "invalid_input")
          #expect((error as? CoreFailure)?.message.contains("local owner") == true)
        }
      }
    }
    do {
      _ = try await service.transcribe(file: URL(fileURLWithPath: "/absent/audio.wav"),
        model: "qwen3-asr:/absent/checkpoint", language: "zz")
      Issue.record("A language hint must not be silently ignored.")
    } catch {
      #expect((error as? CoreFailure)?.message.contains("Unsupported Qwen3-ASR language hint") == true)
    }
  }

  @Test func selectorsValidatePathsAndBoundMultipartModelIdentifiers() throws {
    for invalid in ["qwen3-asr:", "qwen3-asr:relative", "qwen3-asr:/", "qwen3-asr:/a\u{0}b",
      "qwen3-asr:/" + String(repeating: "a", count: 1024)] {
      #expect(throws: CoreFailure.self) { try EngineQwenASR.directory(model: invalid) }
    }
    let selector = "qwen3-asr:/" + String(repeating: "a", count: 400)
    var form = MultipartBody()
    form.field("model", selector)
    form.file("recording.wav", Data([1]))
    #expect(try LocalTranscriptionRequest(body: form.data, contentType: MultipartBody.contentType).model == selector)
    #expect(EngineCallerScope.caller(headers: [LANGateway.noLoadHeader: "never"], secret: nil) == "gateway")
  }
}
