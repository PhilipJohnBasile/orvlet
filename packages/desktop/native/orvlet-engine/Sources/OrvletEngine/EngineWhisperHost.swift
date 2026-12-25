// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Owns the user-chosen Whisper checkpoint and Silero VAD model while they are loaded, and runs
// Whisper inside the engine's model turn (specs/voice-silero-whisper-v153-row1124.md).

import AVFoundation
import Foundation
import MLX

/// The exclusive model turn Whisper takes so it never evaluates MLX next to a chat model.
protocol EngineSpeechModelTurns: Sendable {
  func beginSpeechModelTurn() async throws
  func endSpeechModelTurn(counted: Bool) async
  func runSileroPrediction<T: Sendable>(plan: CoreMLComputePlanReportRow1122?,
    _ body: @escaping @Sendable () throws -> T) async throws -> T
}

extension EngineSpeechModelTurns {
  func runSileroPrediction<T: Sendable>(plan: CoreMLComputePlanReportRow1122?,
    _ body: @escaping @Sendable () throws -> T) async throws -> T {
    try await beginSpeechModelTurn()
    do {
      let value = try body()
      await endSpeechModelTurn(counted: false)
      return value
    } catch {
      await endSpeechModelTurn(counted: false)
      throw error
    }
  }
}

extension EngineModelHost: EngineSpeechModelTurns {
  func beginSpeechModelTurn() async throws { try await beginImageTurn() }
  func endSpeechModelTurn(counted: Bool) async { endImageTurn(counted: counted) }
}

/// Transcription and realtime sessions reach Whisper and Silero through this.
protocol LocalWhisperResponding: Sendable {
  func whisperModel(path: String) async throws -> WhisperModel
  func vadModel(path: String) async throws -> SileroVADModel
  /// Runs MLX work on the loaded model inside the model turn.
  func run<T: Sendable>(_ body: @escaping @Sendable () throws -> T) async throws -> T
  func transcribe(file: URL, model: String, language: String?) async throws -> LocalTranscript
  /// Forced alignment of a supplied transcript (specs/local-transcript-alignment.md, "Whisper forced alignment").
  func align(file: URL, model: String, transcript: String, language: String?) async throws -> SpeechTranscriptAlignmentResult
}

actor EngineWhisperHost: LocalWhisperResponding {
  /// Working memory reserved next to the weights while Whisper is loaded.
  static let scratchBytes: UInt64 = 256 << 20
  /// A loaded checkpoint and VAD model are released after this long without use.
  static let defaultIdleSeconds: Double = 300

  private let governor: EngineGovernor?
  private let turns: (any EngineSpeechModelTurns)?
  private let idleSeconds: Double
  private var whisper: WhisperModel?
  private var vad: SileroVADModel?
  private var idleTask: Task<Void, Never>?
  /// Serializes MLX work even when no engine host is attached (tests).
  private var busy = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  init(governor: EngineGovernor? = nil, turns: (any EngineSpeechModelTurns)? = nil,
    idleSeconds: Double = EngineWhisperHost.defaultIdleSeconds) {
    self.governor = governor
    self.turns = turns
    self.idleSeconds = idleSeconds
  }

  /// Whether the host holds a checkpoint (a running realtime session may still hold one it released).
  var hasLoadedWhisper: Bool { whisper != nil }

  private func acquire() async {
    idleTask?.cancel(); idleTask = nil
    if busy { await withCheckedContinuation { waiters.append($0) } } else { busy = true }
  }

  private func release() {
    if waiters.isEmpty { busy = false; scheduleIdleRelease() } else { waiters.removeFirst().resume() }
  }

  /// Drops the host's references after `idleSeconds` without work. The weights' memory reservation
  /// belongs to the model object, so it ends when its last user (a realtime session) lets go too.
  private func scheduleIdleRelease() {
    idleTask?.cancel()
    guard whisper != nil || vad != nil else { idleTask = nil; return }
    let seconds = idleSeconds
    idleTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled else { return }
      await self?.releaseIfIdle()
    }
  }

  private func releaseIfIdle() {
    guard !busy, waiters.isEmpty else { return }
    if whisper != nil {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] released an idle Whisper checkpoint\n".utf8))
    }
    whisper = nil
    vad = nil
    idleTask = nil
    Stream.gpu.synchronize()
    EngineMLXMemoryPool.shared.clearIfUnused()
  }

  func run<T: Sendable>(_ body: @escaping @Sendable () throws -> T) async throws -> T {
    await acquire()
    defer { release() }
    try Task.checkCancellation()
    try await turns?.beginSpeechModelTurn()
    do {
      let value = try await Task.detached(priority: .userInitiated) {
        try Device.withDefaultDevice(.gpu) { try body() }
      }.valueCancellingOnCancel()
      await turns?.endSpeechModelTurn(counted: true)
      return value
    } catch {
      await turns?.endSpeechModelTurn(counted: false)
      throw error
    }
  }

  func whisperModel(path: String) async throws -> WhisperModel {
    guard let directory = WhisperCheckpoint.directory(fromModel: path) else {
      throw speechModelRefusal("Name the Whisper checkpoint by its absolute folder path.")
    }
    let resolved = directory.resolvingSymlinksInPath()
    if let whisper, whisper.directory == resolved, whisper.identity == WhisperCheckpoint.identity(of: resolved) {
      scheduleIdleRelease()
      return whisper
    }
    // The previous checkpoint's reservation ends with its object, after any session using it ends.
    whisper = nil
    let checkpoint = try await Task.detached(priority: .userInitiated) {
      try WhisperCheckpoint(directory: resolved)
    }.valueCancellingOnCancel()
    let lease = try governor?.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: UInt64(checkpoint.weightBytes), scratchBytes: Self.scratchBytes + checkpoint.projectionWorkingBytes),
      job: UUID().uuidString)
    let box = NativeUncheckedBox(value: checkpoint)
    let model = try await run { try WhisperModel(box.value) }
    model.memoryLease = lease
    // Another request may have loaded the same checkpoint while this one waited for its turn.
    if let whisper, whisper.directory == model.directory, whisper.identity == model.identity { return whisper }
    whisper = model
    scheduleIdleRelease()
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] loaded a Whisper checkpoint (\(checkpoint.geometry.audioLayers) encoder layers)\n".utf8))
    return model
  }

  func vadModel(path: String) async throws -> SileroVADModel {
    guard let url = SileroVADModel.location(fromPath: path) else {
      throw speechModelRefusal("Name the Silero VAD model by the absolute path of its .mlmodelc folder.")
    }
    let resolved = url.resolvingSymlinksInPath()
    if let vad, vad.url == resolved, vad.identity == SileroVADModel.identity(of: resolved) { return vad }
    let model = try await SileroVADModel(url: resolved, turns: turns)
    vad = model
    scheduleIdleRelease()
    return model
  }

  /// Whisper's language code for a BCP-47 tag: its primary subtag, lowercased (`en-US` → `en`).
  static func languageCode(_ language: String?) -> String? {
    language.map { $0.split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map(String.init)?.lowercased() ?? $0 }
  }

  func transcribe(file: URL, model path: String, language: String?) async throws -> LocalTranscript {
    let model = try await whisperModel(path: path)
    let (samples, duration) = try WhisperAudio.decodeMono16k(file: file)
    try Task.checkCancellation()
    let code = Self.languageCode(language)
    let result = try await run {
      try model.transcribe(samples: samples, language: code, cancelled: { Task.isCancelled })
    }
    return LocalTranscript(text: result.text, duration: duration, language: result.language ?? code ?? "")
  }

  func align(file: URL, model path: String, transcript: String, language: String?) async throws -> SpeechTranscriptAlignmentResult {
    let model = try await whisperModel(path: path)
    let directory = model.directory
    let tokenizer = try await Task.detached(priority: .userInitiated) {
      NativeUncheckedBox(value: try WhisperForcedAlignment.tokenizer(directory: directory))
    }.valueCancellingOnCancel()
    let (samples, duration) = try WhisperAudio.decodeMono16k(file: file)
    try Task.checkCancellation()
    let code = language.map { $0.split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map(String.init)?.lowercased() ?? $0 }
    return try await run {
      try model.align(samples: samples, duration: duration, transcript: transcript, language: code,
        tokenizer: tokenizer.value, cancelled: { Task.isCancelled })
    }
  }
}

enum WhisperAudio {
  /// Native frames read per step: a quarter second, at most 65,536 frames.
  static func chunkFrames(sampleRate: Double) -> AVAudioFrameCount {
    AVAudioFrameCount(min(65_536, max(1_024, sampleRate / 4)))
  }

  /// Decodes an uploaded file to 16 kHz mono Float32 within the transcription bounds. The file is read
  /// and converted in chunks, so a compressed high-rate, many-channel upload never expands to its
  /// whole native-rate PCM in memory (8 channels × 65,536 frames × 4 bytes = 2 MiB per chunk); the
  /// 16 kHz output is bounded by the file's duration (at most ten minutes, about 38 MB).
  static func decodeMono16k(file: URL) throws -> (samples: [Float], duration: Double) {
    let (audio, duration) = try AppleSpeechTranscriber.inspect(file)
    let source = audio.processingFormat
    let frames = chunkFrames(sampleRate: source.sampleRate)
    guard let input = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: frames),
      let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false),
      let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: 16_384),
      let converter = AVAudioConverter(from: source, to: target)
    else { throw LocalAPIInputError.invalid("The audio could not be converted to 16 kHz mono.") }
    converter.sampleRateConverterQuality = AVAudioQuality.max.rawValue
    // Mix every input channel into mono; without it a multichannel layout can map to silence.
    converter.downmix = true
    let maximumSamples = Int(ceil(duration * 16_000)) + 16_384
    var samples: [Float] = []
    samples.reserveCapacity(maximumSamples)
    var ended = false
    var readFailed = false
    let passes = maximumSamples / 16_384 + Int(audio.length / AVAudioFramePosition(frames)) + 4
    for _ in 0...passes {
      output.frameLength = 0
      var conversionError: NSError?
      let status = converter.convert(to: output, error: &conversionError) { _, state in
        if ended || audio.framePosition >= audio.length { ended = true; state.pointee = .endOfStream; return nil }
        input.frameLength = 0
        let count = AVAudioFrameCount(min(AVAudioFramePosition(frames), audio.length - audio.framePosition))
        do { try audio.read(into: input, frameCount: count) } catch { readFailed = true }
        if readFailed || input.frameLength == 0 { ended = true; state.pointee = .endOfStream; return nil }
        state.pointee = .haveData
        return input
      }
      guard !readFailed else { throw LocalAPIInputError.invalid("macOS could not read this audio file.") }
      guard conversionError == nil, status != .error else {
        throw LocalAPIInputError.invalid("macOS could not convert this audio file to 16 kHz mono.")
      }
      if output.frameLength > 0, let channel = output.floatChannelData?.pointee {
        samples.append(contentsOf: UnsafeBufferPointer(start: channel, count: Int(output.frameLength)))
        guard samples.count <= maximumSamples else {
          throw LocalAPIInputError.invalid("The decoded audio is longer than the file says.")
        }
      }
      if status == .endOfStream || (ended && output.frameLength == 0) { return (samples, duration) }
    }
    throw LocalAPIInputError.invalid("The audio could not be converted to 16 kHz mono.")
  }
}
