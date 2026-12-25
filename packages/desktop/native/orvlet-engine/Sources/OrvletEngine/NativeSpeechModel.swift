// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import AVFoundation
import CLabGGUF
import CryptoKit
import Foundation

/// Original Orvlet adapter for the existing CLabGGUF audio ABI (specs/qwen-native-asr.md).
struct NativeQwenASRSelection: Sendable {
  let decoder: URL
  let projector: URL
  let decoderSHA256: String
  let projectorSHA256: String
  let weightsBytes: UInt64
  let cacheBytes: UInt64
  private let identities: [LocalMLXModel.FileIdentity]

  @concurrent static func inspect(directory: URL) async throws -> Self {
    let pair = try pair(in: directory)
    return try await inspect(decoder: pair.decoder, projector: pair.projector)
  }

  /// A folder may contain one quantization pair. Ambiguous folders require an explicit selection.
  static func pair(in directory: URL) throws -> (decoder: URL, projector: URL) {
    guard directory.isFileURL else { throw invalid("Choose a local Qwen3-ASR model folder.") }
    let info = try directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
    guard info.isDirectory == true, info.isSymbolicLink != true else {
      throw invalid("Choose a Qwen3-ASR model folder rather than a symlink or file.")
    }
    let entries = try FileManager.default.contentsOfDirectory(at: directory,
      includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles])
    guard entries.count <= 256 else { throw invalid("The Qwen3-ASR folder has too many entries.") }
    var files: [String: URL] = [:]
    for entry in entries where entry.pathExtension.lowercased() == "gguf" {
      if try entry.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true {
        files[entry.lastPathComponent] = entry
      }
    }
    let pairs = files.compactMap { name, decoder -> (decoder: URL, projector: URL)? in
      guard !name.hasPrefix("mmproj-"), let projector = files["mmproj-" + name] else { return nil }
      return (decoder, projector)
    }
    guard pairs.count == 1 else {
      throw invalid("The Qwen3-ASR folder must contain one decoder and its matching mmproj-<decoder filename> pair.")
    }
    return pairs[0]
  }

  @concurrent static func inspect(decoder: URL, projector: URL) async throws -> Self {
    guard decoder.isFileURL, projector.isFileURL,
      decoder.pathExtension.lowercased() == "gguf", projector.pathExtension.lowercased() == "gguf" else {
      throw invalid("Choose a local Qwen3-ASR GGUF decoder and audio projector.")
    }
    let text = try GGUFArtifactSet.inspect(decoder)
    let audio = try GGUFArtifactSet.inspect(projector)
    let cache = try validatePair(decoder: text, projector: audio)
    let identities = [text.files[0], audio.files[0]]
    let weightSum = identities[0].size.addingReportingOverflow(identities[1].size)
    guard !weightSum.overflow, weightSum.partialValue <= 8 * 1_073_741_824 else {
      throw invalid("The selected Qwen3-ASR pair exceeds the 8 GiB weight limit.")
    }
    let decoderHash = try await digest(decoder)
    let projectorHash = try await digest(projector)
    let selected = Self(decoder: decoder, projector: projector, decoderSHA256: decoderHash,
      projectorSHA256: projectorHash, weightsBytes: weightSum.partialValue,
      cacheBytes: cache, identities: identities)
    try selected.validateIdentity()
    return selected
  }

  static func validatePair(decoder: GGUFArtifactSet, projector: GGUFArtifactSet) throws -> UInt64 {
    guard decoder.urls.count == 1, projector.urls.count == 1,
      decoder.files[0].path != projector.files[0].path,
      decoder.strings["general.architecture"] == "qwen3vl",
      decoder.strings["general.type"] == "model",
      projector.strings["general.architecture"] == "clip",
      projector.strings["general.type"] == "mmproj",
      projector.strings["clip.audio.projector_type"] == "qwen3a",
      projector.numbers["clip.has_audio_encoder"] == 1,
      projector.numbers["clip.has_vision_encoder", default: 0] == 0,
      decoder.numbers["qwen3vl.n_deepstack_layers", default: 0] == 0,
      decoder.strings["tokenizer.chat_template"]?.isEmpty == false,
      decoder.tensorNames.contains("blk.0.attn_norm.weight"), !projector.tensorNames.isEmpty else {
      throw invalid("The selected files are not a complete Qwen3-ASR decoder and audio-only projector pair.")
    }
    func dimension(_ model: GGUFArtifactSet, _ name: String, _ maximum: UInt64) throws -> UInt64 {
      guard let number = model.numbers[name], (1...maximum).contains(number) else {
        throw invalid("Unsupported Qwen3-ASR dimension: " + name)
      }
      return number
    }
    let hidden = try dimension(decoder, "qwen3vl.embedding_length", 4096)
    let layers = try dimension(decoder, "qwen3vl.block_count", 64)
    let heads = try dimension(decoder, "qwen3vl.attention.head_count", 64)
    let kvHeads = try dimension(decoder, "qwen3vl.attention.head_count_kv", heads)
    let key = try dimension(decoder, "qwen3vl.attention.key_length", 256)
    let value = try dimension(decoder, "qwen3vl.attention.value_length", 256)
    let context = try dimension(decoder, "qwen3vl.context_length", 1_048_576)
    let encoderWidth = try dimension(projector, "clip.audio.embedding_length", 4096)
    let encoderHeads = try dimension(projector, "clip.audio.attention.head_count", 64)
    _ = try dimension(projector, "clip.audio.block_count", 64)
    _ = try dimension(projector, "clip.audio.feed_forward_length", 16384)
    // Qwen3-ASR 0.6B projects hidden=1024 into 16 heads of 128 dimensions.
    // Attention projection width is independent of the residual hidden width.
    guard key == value, heads.isMultiple(of: kvHeads),
      context >= 8192, encoderWidth.isMultiple(of: encoderHeads),
      projector.numbers["clip.audio.projection_dim"] == hidden,
      projector.numbers["clip.audio.num_mel_bins"] == 128 else {
      throw invalid("The Qwen3-ASR audio projector does not match the decoder geometry.")
    }
    return try LocalMLXModel.checkedProduct([8192, layers, kvHeads, key + value, 2])
  }

  func validateIdentity() throws {
    for (url, identity) in zip([decoder, projector], identities) {
      guard try LocalMLXModel.fileIdentity(url) == identity else {
        throw Self.invalid("A selected Qwen3-ASR file changed. Select and verify the pair again.")
      }
    }
  }

  private static func digest(_ url: URL) async throws -> String {
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    var hash = SHA256()
    while true {
      try Task.checkCancellation()
      guard let block = try file.read(upToCount: 2 * 1_048_576), !block.isEmpty else { break }
      hash.update(data: block)
      await Task.yield()
    }
    return hash.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}

actor NativeQwenASRModel {
  static let modelID = "qwen3-asr"
  let selection: NativeQwenASRSelection
  private let governor: EngineGovernor
  private let native: QwenASRHandle
  private var transcribing = false

  private init(selection: NativeQwenASRSelection, governor: EngineGovernor, native: QwenASRHandle) {
    self.selection = selection
    self.governor = governor
    self.native = native
  }

  static func load(selection: NativeQwenASRSelection, governor: EngineGovernor) async throws -> NativeQwenASRModel {
    try Task.checkCancellation()
    try selection.validateIdentity()
    let weights = try governor.reserveModelMemory(
      .init(weightsBytes: selection.weightsBytes, overheadBytes: 256 << 20), job: UUID().uuidString)
    let scratch = try governor.reserveModelMemory(
      .init(scratchBytes: selection.weightsBytes, overheadBytes: 256 << 20), job: UUID().uuidString)
    let control = try QwenASRControl()
    let operation = Task.detached(priority: .userInitiated) {
      defer { withExtendedLifetime(scratch) {} }
      var error = [CChar](repeating: 0, count: 2048)
      let pointer = selection.decoder.path.withCString { decoder in
        selection.projector.path.withCString { projector in
          lab_gguf_audio_load(decoder, projector, control.pointer, &error, error.count)
        }
      }
      guard let pointer else { throw QwenASRControl.nativeError(error) }
      let native = QwenASRHandle(pointer: pointer, reservation: weights, control: control)
      try selection.validateIdentity()
      return NativeQwenASRModel(selection: selection, governor: governor, native: native)
    }
    return try await withTaskCancellationHandler {
      do {
        let model = try await operation.value
        try Task.checkCancellation()
        return model
      } catch {
        control.cancel()
        _ = await operation.result
        try Task.checkCancellation()
        throw error
      }
    } onCancel: { control.cancel() }
  }

  func transcribe(file: URL, language: String? = nil, maximumTokens: Int = 2048) async throws -> LocalTranscript {
    guard !transcribing else { throw CoreFailure(code: "busy", message: "Qwen3-ASR is transcribing another recording.") }
    guard (1...2048).contains(maximumTokens) else {
      throw CoreFailure(code: "invalid_input", message: "Qwen3-ASR allows 1–2048 output tokens per audio window.")
    }
    try Task.checkCancellation()
    try selection.validateIdentity()
    let reservation = try governor.reserveModelMemory(
      .init(cacheBytes: selection.cacheBytes, scratchBytes: 2 << 30, overheadBytes: 256 << 20),
      job: UUID().uuidString)
    let control = try QwenASRControl()
    let native = native
    transcribing = true
    defer { transcribing = false }
    let operation = Task.detached(priority: .userInitiated) {
      defer { withExtendedLifetime((reservation, native)) {} }
      let samples = try QwenASRAudio.read(file: file, cancelled: { control.isCancelled })
      var pieces: [String] = []
      var languages = Set<String>()
      for window in QwenASRAudio.windows(sampleCount: samples.count) {
        if control.isCancelled { throw CancellationError() }
        if samples[window].allSatisfy({ $0 == 0 }) { continue }
        let output = QwenASROutput()
        var error = [CChar](repeating: 0, count: 2048)
        var usage = lab_gguf_usage()
        let status = samples.withUnsafeBufferPointer { pcm in
          lab_gguf_audio_transcribe(native.pointer, pcm.baseAddress!.advanced(by: window.lowerBound),
            window.count, language, Int32(maximumTokens), control.pointer, { bytes, count, opaque in
              guard let opaque, count <= 65_536, count == 0 || bytes != nil else { return false }
              let receiver = Unmanaged<QwenASROutput>.fromOpaque(opaque).takeUnretainedValue()
              receiver.data = count > 0 ? Data(bytes: bytes!, count: count) : Data()
              return true
            }, Unmanaged.passUnretained(output).toOpaque(), &usage, &error, error.count)
        }
        if control.isCancelled || status == 1 { throw CancellationError() }
        guard status == 0 else { throw QwenASRControl.nativeError(error) }
        guard let raw = String(data: output.data, encoding: .utf8) else {
          throw CoreFailure(code: "provider_failure", message: "Qwen3-ASR returned invalid UTF-8.")
        }
        let decoded = try Self.parse(raw, forcedLanguage: language)
        if !decoded.text.isEmpty {
          pieces.append(decoded.text)
          languages.insert(decoded.language)
        }
      }
      return LocalTranscript(text: pieces.joined(separator: " "), duration: Double(samples.count) / 16000,
        language: languages.count == 1 ? languages.first! : "und")
    }
    return try await withTaskCancellationHandler {
      do {
        let transcript = try await operation.value
        try Task.checkCancellation()
        try selection.validateIdentity()
        return transcript
      } catch {
        control.cancel()
        _ = await operation.result
        try Task.checkCancellation()
        throw error
      }
    } onCancel: { control.cancel() }
  }

  nonisolated static let codes = ["English": "en", "Chinese": "zh", "Cantonese": "yue", "French": "fr",
      "German": "de", "Spanish": "es", "Japanese": "ja", "Korean": "ko", "Arabic": "ar",
      "Russian": "ru", "Portuguese": "pt", "Italian": "it", "Turkish": "tr", "Hindi": "hi",
      "Dutch": "nl", "Polish": "pl", "Swedish": "sv", "Danish": "da", "Finnish": "fi",
      "Czech": "cs", "Greek": "el", "Hungarian": "hu", "Romanian": "ro", "Macedonian": "mk",
      "Vietnamese": "vi", "Thai": "th", "Indonesian": "id", "Malay": "ms", "Filipino": "fil",
      "Persian": "fa"]

  nonisolated static func parse(_ output: String, forcedLanguage: String? = nil) throws -> (text: String, language: String) {
    let output = output.trimmingCharacters(in: .whitespacesAndNewlines)
    if output == "<|nospeech|>" { return ("", "und") }
    let completion = forcedLanguage.map { "language \($0)<asr_text>" + output } ?? output
    let parts = completion.components(separatedBy: "<asr_text>")
    guard parts.count == 2, parts[0].hasPrefix("language ") else { throw malformedOutput() }
    let name = String(parts[0].dropFirst(9)).trimmingCharacters(in: .whitespacesAndNewlines)
    let text = parts[1].trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, name.utf8.count <= 128, !name.contains("<"), !name.contains(">"),
      !text.contains("<|"), !text.contains("|>"), !text.contains("<asr_") else { throw malformedOutput() }
    return (text, codes.first(where: { $0.key.caseInsensitiveCompare(name) == .orderedSame })?.value ?? "und")
  }

  nonisolated private static func malformedOutput() -> CoreFailure {
    CoreFailure(code: "provider_failure", message: "Qwen3-ASR returned an invalid transcript or unresolved control tokens.")
  }
}

enum QwenASRAudio {
  static func windows(sampleCount: Int) -> [Range<Int>] {
    guard sampleCount >= 1600, sampleCount <= 9_600_016 else { return [] }
    let count = (sampleCount + 479_999) / 480_000
    return (0..<count).map { index in
      (sampleCount * index / count)..<(sampleCount * (index + 1) / count)
    }
  }

  static func read(file: URL, cancelled: () -> Bool = { false }) throws -> [Float] {
    guard file.isFileURL else { throw LocalAPIInputError.invalid("Qwen3-ASR requires a local audio file.") }
    if cancelled() { throw CancellationError() }
    let identity = try LocalMLXModel.fileIdentity(file)
    guard identity.size <= 512 << 20 else { throw LocalAPIInputError.invalid("The audio file exceeds 512 MiB.") }
    let (source, _) = try AppleSpeechTranscriber.inspect(file)
    guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000,
      channels: 1, interleaved: false),
      let conversion = AVAudioConverter(from: source.processingFormat, to: format),
      let incoming = AVAudioPCMBuffer(pcmFormat: source.processingFormat, frameCapacity: 4096),
      let outgoing = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4096) else {
      throw LocalAPIInputError.invalid("The audio cannot be converted to 16 kHz mono PCM.")
    }
    var result: [Float] = []
    var stalled = 0
    var inputFailure: Error?
    while true {
      if cancelled() { throw CancellationError() }
      var failure: NSError?
      let status = conversion.convert(to: outgoing, error: &failure) { requested, state in
        guard source.framePosition < source.length else { state.pointee = .endOfStream; return nil }
        do {
          try source.read(into: incoming, frameCount: min(requested, incoming.frameCapacity))
          state.pointee = incoming.frameLength == 0 ? .endOfStream : .haveData
          return incoming.frameLength == 0 ? nil : incoming
        } catch {
          inputFailure = error
          state.pointee = .endOfStream
          return nil
        }
      }
      if let inputFailure { throw inputFailure }
      if let failure { throw failure }
      guard status != .error else { throw LocalAPIInputError.invalid("The audio conversion failed.") }
      let produced = Int(outgoing.frameLength)
      if produced > 0, let channel = outgoing.floatChannelData?[0] {
        guard result.count + produced <= 9_600_016 else {
          throw LocalAPIInputError.invalid("The decoded audio exceeds ten minutes.")
        }
        result.append(contentsOf: UnsafeBufferPointer(start: channel, count: produced))
        stalled = 0
      } else { stalled += 1 }
      if status == .endOfStream { break }
      guard stalled < 8 else { throw LocalAPIInputError.invalid("The audio decoder stopped producing samples.") }
    }
    guard !windows(sampleCount: result.count).isEmpty,
      result.allSatisfy({ $0.isFinite && abs($0) <= 16 }),
      try LocalMLXModel.fileIdentity(file) == identity else {
      throw LocalAPIInputError.invalid("The audio changed, is too short, or contains invalid PCM samples.")
    }
    return result
  }
}

private final class QwenASRHandle: @unchecked Sendable {
  let pointer: OpaquePointer
  let reservation: NativeMemoryLease
  let control: QwenASRControl
  init(pointer: OpaquePointer, reservation: NativeMemoryLease, control: QwenASRControl) {
    self.pointer = pointer
    self.reservation = reservation
    self.control = control
  }
  deinit { lab_gguf_audio_free(pointer) }
}

private final class QwenASRControl: @unchecked Sendable {
  let pointer: OpaquePointer
  private let lock = NSLock()
  private var cancelled = false
  var isCancelled: Bool { lock.withLock { cancelled } }
  init() throws {
    guard let pointer = lab_gguf_control_create() else {
      throw CoreFailure(code: "provider_failure", message: "Qwen3-ASR could not allocate its cancellation control.")
    }
    self.pointer = pointer
  }
  func cancel() {
    lock.withLock { cancelled = true }
    lab_gguf_control_cancel(pointer)
  }
  deinit { lab_gguf_control_free(pointer) }
  static func nativeError(_ bytes: [CChar]) -> CoreFailure {
    let message = String(decoding: bytes.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
    return CoreFailure(code: "provider_failure", message: message.isEmpty ? "Qwen3-ASR inference failed." : message)
  }
}

private final class QwenASROutput { var data = Data() }
