// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import AVFoundation
import Foundation
import Testing
@testable import OrvletEngine

struct NativeQwenASRTests {
  @Test func parsesDetectedLanguagesAndRejectsChatOrControlTokens() throws {
    let value = try NativeQwenASRModel.parse("language Spanish<asr_text>Buenos días.")
    #expect(value.text == "Buenos días.")
    #expect(value.language == "es")
    #expect(try NativeQwenASRModel.parse("language Unknown<asr_text>Words").language == "und")
    #expect(try NativeQwenASRModel.parse("<|nospeech|>").text == "")
    for invalid in ["Plain chat answer", "language <asr_text>Words", "language English<asr_text><|audio_end|>",
      "language English<asr_text>x<asr_text>y", "language <English><asr_text>x"] {
      #expect(throws: CoreFailure.self) { try NativeQwenASRModel.parse(invalid) }
    }
  }

  @Test func windowsCoverAudioExactlyWithoutTinyRemainders() {
    for count in [1600, 1601, 479999, 480000, 480001, 480999, 960001, 9_600_000] {
      let spans = QwenASRAudio.windows(sampleCount: count)
      #expect(spans.first?.lowerBound == 0)
      #expect(spans.last?.upperBound == count)
      #expect(spans.reduce(0) { $0 + $1.count } == count)
      #expect(spans.allSatisfy { (1600...480000).contains($0.count) })
      for index in spans.indices.dropFirst() { #expect(spans[index - 1].upperBound == spans[index].lowerBound) }
    }
    #expect(QwenASRAudio.windows(sampleCount: 1599).isEmpty)
    #expect(QwenASRAudio.windows(sampleCount: Int.max).isEmpty)
  }

  @Test func directoryPairingRequiresOneExactPairAndNoSymlinkFolder() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let decoder = folder.appendingPathComponent("Qwen3-ASR-0.6B-Q8_0.gguf")
    let projector = folder.appendingPathComponent("mmproj-Qwen3-ASR-0.6B-Q8_0.gguf")
    try Data([1]).write(to: decoder)
    #expect(throws: CoreFailure.self) { try NativeQwenASRSelection.pair(in: folder) }
    try Data([2]).write(to: projector)
    let pair = try NativeQwenASRSelection.pair(in: folder)
    #expect(pair.decoder.resolvingSymlinksInPath() == decoder.resolvingSymlinksInPath())
    #expect(pair.projector.resolvingSymlinksInPath() == projector.resolvingSymlinksInPath())
    let link = folder.appendingPathComponent("shortcut")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: folder)
    #expect(throws: CoreFailure.self) { try NativeQwenASRSelection.pair(in: link) }
    try Data([3]).write(to: folder.appendingPathComponent("another.gguf"))
    try Data([4]).write(to: folder.appendingPathComponent("mmproj-another.gguf"))
    #expect(throws: CoreFailure.self) { try NativeQwenASRSelection.pair(in: folder) }
    #expect(throws: CoreFailure.self) { try NativeQwenASRSelection.pair(in: URL(string: "https://example.com/model")!) }
  }

  @Test func projectorMustMatchSpeechGeometryAndCannotBeVision() throws {
    let decoder = artifact(audio: false)
    let projector = artifact(audio: true)
    let bytes = try NativeQwenASRSelection.validatePair(decoder: decoder, projector: projector)
    #expect(bytes == 8192 * 28 * 8 * 256 * 2)
    let patches: [[String: UInt64]] = [["clip.has_vision_encoder": 1], ["clip.audio.projection_dim": 2048],
      ["clip.audio.num_mel_bins": 80], ["clip.audio.attention.head_count": 0]]
    for patch in patches {
      #expect(throws: CoreFailure.self) {
        try NativeQwenASRSelection.validatePair(decoder: decoder, projector: artifact(audio: true, numbers: patch))
      }
    }
    #expect(throws: CoreFailure.self) {
      try NativeQwenASRSelection.validatePair(decoder: decoder, projector: decoder)
    }
  }

  @Test func audioResamplingIsBoundedCancellableAndRejectsMalformedData() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let audio = folder.appendingPathComponent("tone.wav")
    let format = try #require(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000,
      channels: 2, interleaved: false))
    let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 48000))
    buffer.frameLength = 48000
    for channel in 0..<2 {
      for index in 0..<48000 {
        buffer.floatChannelData![channel][index] = Float(sin(Double(index) * .pi / 60) * 0.2)
      }
    }
    let output = try AVAudioFile(forWriting: audio, settings: format.settings)
    try output.write(from: buffer)
    output.close()
    let samples = try QwenASRAudio.read(file: audio)
    #expect(abs(samples.count - 16000) <= 2)
    #expect(samples.allSatisfy { $0.isFinite })
    #expect(samples.contains { abs($0) > 0.1 })
    #expect(throws: CancellationError.self) { try QwenASRAudio.read(file: audio, cancelled: { true }) }
    #expect(throws: LocalAPIInputError.self) { try QwenASRAudio.read(file: URL(string: "https://example.com/a.wav")!) }
    let invalid = folder.appendingPathComponent("invalid.wav")
    try Data("not audio".utf8).write(to: invalid)
    #expect(throws: (any Error).self) { try QwenASRAudio.read(file: invalid) }
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_QWEN_ASR_MODEL_DIR"] != nil))
  func realModelRecognizesKnownSpeechAndReusesWeights() async throws {
    let environment = ProcessInfo.processInfo.environment
    let folder = URL(fileURLWithPath: try #require(environment["ORVLET_QWEN_ASR_MODEL_DIR"]))
    let audio = URL(fileURLWithPath: try #require(environment["ORVLET_QWEN_ASR_AUDIO"]))
    let expected = try #require(environment["ORVLET_QWEN_ASR_EXPECTED"])
    let selected = try await NativeQwenASRSelection.inspect(directory: folder)
    let model = try await NativeQwenASRModel.load(selection: selected, governor: EngineGovernor())
    let result = try await model.transcribe(file: audio)
    #expect(result.text.localizedCaseInsensitiveContains(expected))
    #expect(result.duration > 0 && result.language != "und")
    let repeated = try await model.transcribe(file: audio)
    #expect(repeated == result)
    print("Qwen3-ASR decoder SHA256: \(selected.decoderSHA256)")
    print("Qwen3-ASR projector SHA256: \(selected.projectorSHA256)")
    print("Qwen3-ASR observed transcript: \(result.text)")
  }

  private func temporaryFolder() throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-qwen-asr-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
    return folder
  }

  private func artifact(audio: Bool, numbers: [String: UInt64] = [:]) -> GGUFArtifactSet {
    let path = audio ? "/fixture/projector.gguf" : "/fixture/decoder.gguf"
    let strings = audio ? ["general.architecture": "clip", "general.type": "mmproj", "clip.audio.projector_type": "qwen3a"]
      : ["general.architecture": "qwen3vl", "general.type": "model", "tokenizer.chat_template": "fixture"]
    let base: [String: UInt64] = audio ? ["clip.has_audio_encoder": 1, "clip.audio.embedding_length": 896,
      "clip.audio.attention.head_count": 14, "clip.audio.block_count": 18,
      "clip.audio.feed_forward_length": 3584, "clip.audio.projection_dim": 1024, "clip.audio.num_mel_bins": 128]
      : ["qwen3vl.embedding_length": 1024, "qwen3vl.block_count": 28, "qwen3vl.attention.head_count": 16,
        "qwen3vl.attention.head_count_kv": 8, "qwen3vl.attention.key_length": 128,
        "qwen3vl.attention.value_length": 128, "qwen3vl.context_length": 32768]
    return GGUFArtifactSet(urls: [URL(fileURLWithPath: path)],
      files: [.init(name: path, path: path, size: 100, inode: audio ? 2 : 1, modified: .distantPast)],
      strings: strings, numbers: base.merging(numbers) { _, value in value }, recurrentMask: nil,
      tensorNames: [audio ? "audio.weight" : "blk.0.attn_norm.weight"], tensorBytes: 4)
  }
}
