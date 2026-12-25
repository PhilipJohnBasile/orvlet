// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import AVFoundation
import Foundation
import MLX
import MLXLMCommon

/// Limits and input preparation for raw-audio chat (specs/orvlet-engine-audio-input.md).
/// The reference Gemma 4 Unified frontend consumes mono 16 kHz waveform samples, grouped into
/// zero-padded Float32 frames. It does not consume a transcript or a mel spectrogram.
enum EngineAudioInput {
  static let maximumAudioBytes = 24 << 20
  static let maximumAudioParts = 1
  static let maximumSeconds: Double = 60
  static let sampleRate = 16_000
  static let maximumSourceSampleRate = 48_000
  static let minimumSourceSampleRate = 8_000
  static let maximumChannels: AVAudioChannelCount = 2
  static let maximumAudioSequenceTokens = 750
  static let maximumSamplesPerToken = 4096

  private static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }

  /// Parses the OpenAI Chat Completions `input_audio` value. The payload is inline base64 only.
  static func openAI(_ value: Any?) throws -> LocalAudioInput {
    guard let object = value as? [String: Any], Set(object.keys) == Set(["data", "format"]),
      let encoded = object["data"] as? String, let rawFormat = object["format"] as? String
    else {
      throw invalid("input_audio needs only a base64 data string and a wav or mp3 format.")
    }
    guard let format = LocalAudioInput.Format(rawValue: rawFormat.lowercased()) else {
      throw invalid("Audio format must be wav or mp3.")
    }
    let maximumEncodedBytes = ((maximumAudioBytes + 2) / 3) * 4
    guard encoded.utf8.count <= maximumEncodedBytes + 1024 else {
      throw invalid("An audio file exceeds 24 MiB.")
    }
    guard
      let data = Data(base64Encoded: encoded)
        ?? Data(base64Encoded: encoded.filter { !$0.isWhitespace })
    else {
      throw invalid("The audio data is not valid base64.")
    }
    guard !data.isEmpty, data.count <= maximumAudioBytes else {
      throw invalid("An audio file exceeds 24 MiB or is empty.")
    }
    return LocalAudioInput(data: data, format: format, encodedBytes: encoded.utf8.count)
  }

  /// The single model-specific plan for a validated upload. Config values come from the loaded
  /// checkpoint's `config.json` and processor configuration, never a family-name guess.
  static func plan(
    modelConfiguration: [String: Any], processorConfiguration: [String: Any],
    duration: Double
  ) throws -> LocalAudioInput.Plan {
    if modelConfiguration["model_type"] as? String == "gemma4" {
      return try conformerPlan(
        modelConfiguration: modelConfiguration, processorConfiguration: processorConfiguration,
        duration: duration)
    }
    guard modelConfiguration["model_type"] as? String == "gemma4_unified",
      let audioConfiguration = modelConfiguration["audio_config"] as? [String: Any],
      !audioConfiguration.isEmpty
    else {
      throw CoreFailure(
        code: "unavailable_capability", message: "The loaded model does not support audio input.")
    }
    let audioModelType = audioConfiguration["model_type"] as? String

    let samplesPerToken = audioConfiguration["audio_samples_per_token"] as? Int ?? 640
    let embedDimension = audioConfiguration["audio_embed_dim"] as? Int ?? 640
    let modelAudioTokenID = modelConfiguration["audio_token_id"] as? Int ?? 258_881
    let beginAudioTokenID = modelConfiguration["boa_token_id"] as? Int ?? 256_000
    let endAudioTokenID =
      (modelConfiguration["eoa_token_id"] as? Int)
      ?? (modelConfiguration["eoa_token_index"] as? Int) ?? 258_883
    let processorAudioTokenID =
      processorConfiguration["audio_token_id"] as? Int ?? modelAudioTokenID
    let audioSequenceLength = processorConfiguration["audio_seq_length"] as? Int ?? 750
    let modelAudioSequenceLength =
      modelConfiguration["audio_soft_tokens_per_image"] as? Int ?? audioSequenceLength
    let millisecondsPerToken = processorConfiguration["audio_ms_per_token"] as? Int ?? 40
    let modelMillisecondsPerToken =
      modelConfiguration["audio_ms_per_token"] as? Int ?? millisecondsPerToken

    let millisecondsSamples = samplesPerToken.multipliedReportingOverflow(by: 1000)
    let configuredSamples = sampleRate.multipliedReportingOverflow(by: millisecondsPerToken)
    let sequenceSamples = audioSequenceLength.multipliedReportingOverflow(by: millisecondsPerToken)
    guard samplesPerToken > 0, samplesPerToken <= maximumSamplesPerToken,
      audioModelType == nil || audioModelType == "gemma4_unified_audio",
      embedDimension == samplesPerToken, !millisecondsSamples.overflow, !configuredSamples.overflow,
      !sequenceSamples.overflow,
      millisecondsPerToken > 0, millisecondsSamples.partialValue == configuredSamples.partialValue,
      modelMillisecondsPerToken == millisecondsPerToken,
      audioSequenceLength > 0, audioSequenceLength <= maximumAudioSequenceTokens,
      modelAudioSequenceLength == audioSequenceLength,
      processorAudioTokenID == modelAudioTokenID,
      modelAudioTokenID >= 0, beginAudioTokenID >= 0, endAudioTokenID >= 0,
      beginAudioTokenID != modelAudioTokenID, endAudioTokenID != modelAudioTokenID,
      beginAudioTokenID != endAudioTokenID
    else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "The loaded model's audio configuration is inconsistent with its processor.")
    }
    guard duration.isFinite, duration > 0 else {
      throw invalid("Audio duration must be finite and greater than zero.")
    }
    let maximumDuration = min(maximumSeconds, Double(sequenceSamples.partialValue) / 1000)
    guard duration <= maximumDuration else {
      throw invalid(
        "Audio exceeds the loaded model's limit of \(maximumDuration.formatted(.number.precision(.fractionLength(0...3)))) seconds."
      )
    }
    let sampleCount = (duration * Double(sampleRate)).rounded(.up)
    guard sampleCount.isFinite, sampleCount <= Double(Int.max) else {
      throw invalid("Audio duration exceeds the loaded model's supported range.")
    }
    let plannedSamples = Int(sampleCount)
    let roundedSampleCount = plannedSamples.addingReportingOverflow(samplesPerToken - 1)
    guard !roundedSampleCount.overflow else {
      throw invalid("Audio duration exceeds the loaded model's supported range.")
    }
    let plannedAudioTokens = roundedSampleCount.partialValue / samplesPerToken
    guard plannedAudioTokens > 0, plannedAudioTokens <= audioSequenceLength else {
      throw invalid("Audio exceeds the loaded model's audio-token sequence limit.")
    }
    return LocalAudioInput.Plan(
      audioTokenID: modelAudioTokenID, beginAudioTokenID: beginAudioTokenID,
      endAudioTokenID: endAudioTokenID, sampleRate: sampleRate, samplesPerToken: samplesPerToken,
      maximumAudioTokens: audioSequenceLength, plannedAudioTokens: plannedAudioTokens)
  }

  /// Whether a model configuration declares the Gemma 4 conformer audio tower the pinned MLX
  /// model loads (`model_type: gemma4` with a `gemma4_audio` `audio_config` of two subsampling
  /// convolutions over 128 mel bins).
  static func hasConformerAudio(_ modelConfiguration: [String: Any]) -> Bool {
    guard modelConfiguration["model_type"] as? String == "gemma4",
      let audio = modelConfiguration["audio_config"] as? [String: Any],
      audio["model_type"] as? String == "gemma4_audio"
    else { return false }
    let channels = audio["subsampling_conv_channels"] as? [Int] ?? [128, 32]
    return channels.count == 2 && channels.allSatisfy { $0 > 0 }
  }

  /// The plan for the Gemma 4 conformer tower (specs/orvlet-engine-audio-input.md, "Gemma 4
  /// conformer audio"): log-mel features whose token count is the tower's own subsampled length.
  static func conformerPlan(
    modelConfiguration: [String: Any], processorConfiguration: [String: Any], duration: Double
  ) throws -> LocalAudioInput.Plan {
    guard hasConformerAudio(modelConfiguration) else {
      throw CoreFailure(
        code: "unavailable_capability", message: "The loaded model does not support audio input.")
    }
    let extractor = processorConfiguration["feature_extractor"] as? [String: Any] ?? [:]
    let audioTokenID = modelConfiguration["audio_token_id"] as? Int ?? 258_881
    let beginAudioTokenID = modelConfiguration["boa_token_id"] as? Int ?? 256_000
    let endAudioTokenID =
      (modelConfiguration["eoa_token_id"] as? Int)
      ?? (modelConfiguration["eoa_token_index"] as? Int) ?? 258_883
    let audioSequenceLength = processorConfiguration["audio_seq_length"] as? Int ?? 750
    guard (extractor["feature_extractor_type"] as? String).map({ $0 == "Gemma4AudioFeatureExtractor" }) ?? true,
      (extractor["sampling_rate"] as? Int ?? sampleRate) == sampleRate,
      (extractor["num_mel_filters"] as? Int ?? Gemma4AudioFeatures.melBins) == Gemma4AudioFeatures.melBins,
      (extractor["fft_length"] as? Int ?? Gemma4AudioFeatures.fftLength) == Gemma4AudioFeatures.fftLength,
      (extractor["hop_length"] as? Int ?? Gemma4AudioFeatures.hopLength) == Gemma4AudioFeatures.hopLength,
      audioSequenceLength > 0, audioSequenceLength <= maximumAudioSequenceTokens,
      audioTokenID >= 0, beginAudioTokenID >= 0, endAudioTokenID >= 0,
      Set([audioTokenID, beginAudioTokenID, endAudioTokenID]).count == 3
    else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "The loaded model's audio configuration is inconsistent with its processor.")
    }
    guard duration.isFinite, duration > 0 else {
      throw invalid("Audio duration must be finite and greater than zero.")
    }
    let maximumDuration = min(maximumSeconds, Double(Gemma4AudioFeatures.maximumSamples) / Double(sampleRate))
    guard duration <= maximumDuration else {
      throw invalid(
        "Audio exceeds the loaded model's limit of \(maximumDuration.formatted(.number.precision(.fractionLength(0...3)))) seconds."
      )
    }
    // One hop of slack covers resampler rounding; admission never undercounts.
    let samples = Int((duration * Double(sampleRate)).rounded(.up)) + Gemma4AudioFeatures.hopLength
    let plannedAudioTokens = min(
      audioSequenceLength,
      Gemma4AudioFeatures.tokenCount(melFrames: Gemma4AudioFeatures.melFrameCount(samples: samples)))
    guard plannedAudioTokens > 0 else {
      throw invalid("The audio is too short for the model's audio front end.")
    }
    // 40 ms per soft token bounds the decoded PCM working set (`samplesPerToken`).
    return LocalAudioInput.Plan(
      audioTokenID: audioTokenID, beginAudioTokenID: beginAudioTokenID,
      endAudioTokenID: endAudioTokenID, sampleRate: sampleRate,
      samplesPerToken: Gemma4AudioFeatures.hopLength * 4,
      maximumAudioTokens: audioSequenceLength, plannedAudioTokens: plannedAudioTokens,
      frontend: .logMel)
  }

  /// Checks the largest bounded PCM array before allocating or multiplying its model dimensions.
  static func maximumSampleCount(audioTokens: Int, samplesPerToken: Int) throws -> Int {
    guard audioTokens > 0, audioTokens <= maximumAudioSequenceTokens,
      samplesPerToken > 0, samplesPerToken <= maximumSamplesPerToken
    else {
      throw invalid("The loaded model's audio sample dimensions are outside the supported range.")
    }
    let product = audioTokens.multipliedReportingOverflow(by: samplesPerToken)
    guard !product.overflow else {
      throw invalid("The loaded model's audio sample dimensions overflow the supported range.")
    }
    return product.partialValue
  }

  /// Attaches audio tensors and expands exactly one opaque marker in the prompt prepared by MLX.
  /// Image and video tensors from the pinned processor are preserved unchanged.
  static func preparedInput(
    _ input: LMInput, audio: LocalAudioInput, tokenizer: any Tokenizer,
    temporaryDirectory: URL = FileManager.default.temporaryDirectory
  ) throws -> LMInput {
    guard input.audio == nil else {
      throw CoreFailure(
        code: "unavailable_capability",
        message:
          "The loaded processor already prepared audio; the Orvlet adapter refuses to inject a second audio sequence."
      )
    }
    guard let plan = audio.plan else {
      throw CoreFailure(
        code: "invalid_input",
        message: "Audio reached the model without a validated audio plan; it was refused.")
    }
    var markerTokens = tokenizer.encode(text: audio.placeholder, addSpecialTokens: false)
    guard !markerTokens.isEmpty else {
      throw CoreFailure(
        code: "provider_failure", message: "The private audio marker did not tokenize.")
    }
    let samples = try audio.decodeMono16k(plan: plan, temporaryDirectory: temporaryDirectory)
    let features: MLXArray
    let audioTokenCount: Int
    switch plan.frontend {
    case .waveform:
      let framed = try framedSamples(samples, samplesPerToken: plan.samplesPerToken)
      features = MLXArray(framed.flatMap { $0 }, [framed.count, plan.samplesPerToken])
      audioTokenCount = framed.count
    case .logMel:
      // The reference extractor keeps at most 30 s; longer audio was refused at planning.
      features = try Gemma4AudioFeatures.logMel(samples)
      audioTokenCount = Gemma4AudioFeatures.tokenCount(melFrames: features.dim(0))
    }
    guard audioTokenCount > 0, audioTokenCount <= plan.plannedAudioTokens,
      audioTokenCount <= plan.maximumAudioTokens
    else {
      throw LocalAPIInputError.invalid(
        "Decoded audio exceeds the model's admitted audio-token sequence.")
    }
    var originalTokens = input.text.tokens.asArray(Int.self)
    var maskValues = input.text.mask.map { $0.asType(.bool).asArray(Bool.self) }
    if let values = maskValues, values.count != originalTokens.count {
      throw CoreFailure(code: "provider_failure", message: "The prepared audio prompt has an inconsistent text mask.")
    }
    if occurrences(of: markerTokens, in: originalTokens).count != 1 {
      // The template's text merged with the marker's padding; re-tokenize around the marker.
      let rewritten = try rewriteMarker(originalTokens, marker: audio.placeholder, tokenizer: tokenizer)
      if let values = maskValues {
        let window = rewritten.window
        maskValues = Array(values[..<window.lowerBound])
          + Array(repeating: values[window.lowerBound], count: rewritten.replacementCount)
          + Array(values[window.upperBound...])
      }
      originalTokens = rewritten.tokens
      markerTokens = rewritten.markerTokens
    }
    let expandedTokens = try expandPromptTokens(
      originalTokens, markerTokens: markerTokens,
      audioTokenCount: audioTokenCount, plan: plan)
    let markerStarts = occurrences(of: markerTokens, in: originalTokens)
    let start = markerStarts[0]
    let replacement =
      [plan.beginAudioTokenID]
      + Array(repeating: plan.audioTokenID, count: audioTokenCount)
      + [plan.endAudioTokenID]

    var expandedMask: MLXArray?
    if let maskValues {
      guard maskValues.count == originalTokens.count else {
        throw CoreFailure(
          code: "provider_failure",
          message: "The prepared audio prompt has an inconsistent text mask.")
      }
      let markerMask = maskValues[start]
      var values = Array(maskValues[..<start])
      values.append(contentsOf: repeatElement(markerMask, count: replacement.count))
      values.append(contentsOf: maskValues[(start + markerTokens.count)...])
      expandedMask = MLXArray(values).expandedDimensions(axis: 0)
    }
    let frames = features.dim(0)
    let validMask = MLXArray(Array(repeating: true, count: frames), [1, frames])
    return LMInput(
      text: .init(tokens: MLXArray(expandedTokens).expandedDimensions(axis: 0), mask: expandedMask),
      image: input.image, video: input.video,
      audio: .init(features: features.expandedDimensions(axis: 0), mask: validMask))
  }

  /// Finds the one token span whose decoded text holds the marker (without its newline padding) and
  /// re-tokenizes it as prefix text, the marker, and suffix text (specs/orvlet-engine-audio-input.md).
  /// Used when a byte-pair tokenizer merged the marker's padding with the template's own text.
  static func rewriteMarker(_ tokens: [Int], marker: String, tokenizer: any Tokenizer) throws
    -> (tokens: [Int], markerTokens: [Int], window: Range<Int>, replacementCount: Int)
  {
    let core = marker.trimmingCharacters(in: .whitespacesAndNewlines)
    let failure = CoreFailure(
      code: "provider_failure", message: "The prepared prompt did not preserve exactly one private audio marker.")
    guard !core.isEmpty else { throw failure }
    // Character offsets of each token's own decoding locate the marker approximately.
    var starts: [Int] = []
    var text = ""
    var length = 0
    for token in tokens {
      starts.append(length)
      let piece = tokenizer.decode(tokenIds: [token], skipSpecialTokens: false)
      text += piece
      length += piece.count
    }
    let found = text.ranges(of: core)
    guard found.count == 1, let range = found.first else { throw failure }
    let lower = text.distance(from: text.startIndex, to: range.lowerBound)
    let upper = text.distance(from: text.startIndex, to: range.upperBound)
    var first = max(0, (starts.lastIndex { $0 <= lower }) ?? 0)
    var end = min(tokens.count, (starts.firstIndex { $0 >= upper }) ?? tokens.count)
    // Joint decoding is the authority; widen a little when per-token offsets drifted.
    for _ in 0..<8 {
      let windowText = tokenizer.decode(tokenIds: Array(tokens[first..<end]), skipSpecialTokens: false)
      let inside = windowText.ranges(of: core)
      if inside.count == 1, let markerRange = inside.first {
        let prefix = String(windowText[..<markerRange.lowerBound])
        let suffix = String(windowText[markerRange.upperBound...])
        let markerTokens = tokenizer.encode(text: core, addSpecialTokens: false)
        let replacement = (prefix.isEmpty ? [] : tokenizer.encode(text: prefix, addSpecialTokens: false))
          + markerTokens + (suffix.isEmpty ? [] : tokenizer.encode(text: suffix, addSpecialTokens: false))
        let rewritten = Array(tokens[..<first]) + replacement + Array(tokens[end...])
        guard !markerTokens.isEmpty, occurrences(of: markerTokens, in: rewritten).count == 1 else { throw failure }
        return (rewritten, markerTokens, first..<end, replacement.count)
      }
      first = max(0, first - 1)
      end = min(tokens.count, end + 1)
    }
    throw failure
  }

  /// Mono Float32 PCM of `source` at `sampleRate`, draining the converter until it reports the end of
  /// the input. macOS 27 answers a single-buffer conversion with `.haveData` (the frames are already in
  /// the output) rather than `.inputRanDry`, so the status alone does not say the input is done.
  static func convertedSamples(_ source: AVAudioPCMBuffer, sampleRate: Double, maximumSamples: Int) throws -> [Float] {
    guard let outputFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false),
      let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: 16_384),
      let converter = AVAudioConverter(from: source.format, to: outputFormat)
    else {
      throw LocalAPIInputError.invalid("The audio decoder could not convert the file to mono 16 kHz PCM.")
    }
    converter.sampleRateConverterQuality = AVAudioQuality.max.rawValue
    // Mix every input channel into mono; without it a stereo upload keeps only a channel map.
    converter.downmix = true
    var suppliedSource = false
    var samples: [Float] = []
    // Each pass fills at most 16,384 frames; the bound ends a converter that stops making progress.
    for _ in 0...(maximumSamples / 16_384 + 2) {
      output.frameLength = 0
      var conversionError: NSError?
      let status = converter.convert(to: output, error: &conversionError) { _, inputStatus in
        if suppliedSource {
          inputStatus.pointee = .endOfStream
          return nil
        }
        suppliedSource = true
        inputStatus.pointee = .haveData
        return source
      }
      guard conversionError == nil, status != .error else {
        throw LocalAPIInputError.invalid("The audio file could not be decoded and resampled to mono 16 kHz PCM.")
      }
      if output.frameLength > 0, let channel = output.floatChannelData?.pointee {
        samples.append(contentsOf: UnsafeBufferPointer(start: channel, count: Int(output.frameLength)))
        guard samples.count <= maximumSamples else {
          throw LocalAPIInputError.invalid("The decoded audio exceeds the bounded PCM working set.")
        }
      }
      if status == .endOfStream || status == .inputRanDry || output.frameLength == 0 { return samples }
    }
    throw LocalAPIInputError.invalid("The audio file could not be decoded and resampled to mono 16 kHz PCM.")
  }

  /// Reference-compatible frames: each token has `samplesPerToken` raw samples, with a zero-padded
  /// final frame. Every frame is valid because padding belongs to that final frame.
  static func framedSamples(_ samples: [Float], samplesPerToken: Int) throws -> [[Float]] {
    let maximumSamples = try maximumSampleCount(
      audioTokens: maximumAudioSequenceTokens, samplesPerToken: samplesPerToken)
    guard !samples.isEmpty, samples.count <= maximumSamples, samples.allSatisfy(\.isFinite) else {
      throw invalid("Decoded audio samples or model frame size are invalid.")
    }
    let roundedSampleCount = samples.count.addingReportingOverflow(samplesPerToken - 1)
    guard !roundedSampleCount.overflow else {
      throw invalid("Decoded audio exceeds the supported frame range.")
    }
    let count = roundedSampleCount.partialValue / samplesPerToken
    var frames = [[Float]]()
    frames.reserveCapacity(count)
    var start = 0
    while start < samples.count {
      let end = start + min(samplesPerToken, samples.count - start)
      var frame = Array(samples[start..<end])
      if frame.count < samplesPerToken {
        frame.append(contentsOf: repeatElement(0, count: samplesPerToken - frame.count))
      }
      frames.append(frame)
      start = end
    }
    return frames
  }

  /// Replaces the marker after the chat template has rendered, leaving surrounding prompt tokens
  /// and ordering intact. Kept pure so fixture tests can compare the IDs independently of an MLX run.
  static func expandPromptTokens(
    _ tokens: [Int], markerTokens: [Int], audioTokenCount: Int,
    plan: LocalAudioInput.Plan
  ) throws -> [Int] {
    let starts = occurrences(of: markerTokens, in: tokens)
    guard !markerTokens.isEmpty, starts.count == 1, audioTokenCount > 0,
      audioTokenCount <= plan.maximumAudioTokens, audioTokenCount <= plan.plannedAudioTokens
    else {
      throw CoreFailure(
        code: "provider_failure",
        message: "The prepared prompt did not preserve exactly one private audio marker.")
    }
    let start = starts[0]
    let replacement =
      [plan.beginAudioTokenID]
      + Array(repeating: plan.audioTokenID, count: audioTokenCount)
      + [plan.endAudioTokenID]
    return Array(tokens[..<start]) + replacement + Array(tokens[(start + markerTokens.count)...])
  }

  private static func occurrences(of needle: [Int], in haystack: [Int]) -> [Int] {
    guard needle.count <= haystack.count else { return [] }
    return (0...(haystack.count - needle.count)).filter { start in
      haystack[start..<(start + needle.count)].elementsEqual(needle)
    }
  }

  fileprivate static func withTemporaryFile<T>(
    data: Data, format: LocalAudioInput.Format,
    directory: URL, body: (URL) throws -> T
  ) throws -> T {
    let url = directory.appendingPathComponent(
      "orvlet-engine-audio-\(UUID().uuidString).\(format.rawValue)")
    guard
      FileManager.default.createFile(
        atPath: url.path, contents: data, attributes: [.posixPermissions: 0o600])
    else {
      throw CoreFailure(
        code: "provider_failure",
        message: "The audio upload could not be written to a private temporary file.")
    }
    do {
      let result = try body(url)
      do { try FileManager.default.removeItem(at: url) } catch {
        throw CoreFailure(
          code: "provider_failure", message: "The temporary audio upload could not be removed.")
      }
      return result
    } catch {
      do { try FileManager.default.removeItem(at: url) } catch {
        throw CoreFailure(
          code: "provider_failure", message: "The temporary audio upload could not be removed.")
      }
      throw error
    }
  }
}

/// A parsed OpenAI inline upload. It owns only in-memory request bytes; private temporary files are
/// scoped to validation or PCM conversion and are removed before this request object is released.
public final class LocalAudioInput: @unchecked Sendable, Equatable {
  enum Format: String, Sendable { case wav, mp3 }

  struct Plan: Sendable, Equatable {
    /// How decoded PCM becomes the model's audio features.
    enum Frontend: Sendable, Equatable {
      /// Gemma 4 Unified: fixed-size raw waveform frames, one per audio token.
      case waveform
      /// The Gemma 4 conformer tower: 128-bin log-mel frames, four per audio token.
      case logMel
    }
    let audioTokenID: Int
    let beginAudioTokenID: Int
    let endAudioTokenID: Int
    let sampleRate: Int
    let samplesPerToken: Int
    let maximumAudioTokens: Int
    let plannedAudioTokens: Int
    var frontend: Frontend = .waveform
    var admissionTokens: Int { plannedAudioTokens + 2 }
  }

  struct AudioMetadata: Sendable {
    let sourceSampleRate: Double
    let channels: AVAudioChannelCount
    let frames: AVAudioFramePosition
    let duration: Double
  }

  let data: Data
  let format: Format
  let encodedBytes: Int
  /// Inserted at the original `input_audio` position by the request parser. It contains no payload.
  public let placeholder: String
  private let lock = NSLock()
  private var storedPlan: Plan?
  private var storedMetadata: AudioMetadata?

  init(data: Data, format: Format, encodedBytes: Int) {
    self.data = data
    self.format = format
    self.encodedBytes = encodedBytes
    placeholder = "\n[[ORVLET_AUDIO_\(UUID().uuidString)]]\n"
  }

  var plan: Plan? { lock.withLock { storedPlan } }

  /// Validates the encoded file and binds this upload to the current model's checked plan.
  @discardableResult
  func validateAndPlan(
    modelConfiguration: [String: Any], processorConfiguration: [String: Any],
    temporaryDirectory: URL = FileManager.default.temporaryDirectory
  ) throws -> Plan {
    let metadata = try EngineAudioInput.withTemporaryFile(
      data: data, format: format, directory: temporaryDirectory
    ) { url in
      let file = try Self.audioFile(at: url)
      let audioFormat = file.processingFormat
      let sampleRate = audioFormat.sampleRate
      let channels = audioFormat.channelCount
      let frames = file.length
      let duration = sampleRate > 0 ? Double(frames) / sampleRate : .nan
      guard sampleRate.isFinite,
        (Double(
          EngineAudioInput.minimumSourceSampleRate)...Double(
            EngineAudioInput.maximumSourceSampleRate)).contains(sampleRate),
        (1...EngineAudioInput.maximumChannels).contains(channels), frames > 0,
        duration.isFinite, duration > 0
      else {
        throw LocalAPIInputError.invalid(
          "The audio file has an unsupported sample rate, channel count or duration.")
      }
      return AudioMetadata(
        sourceSampleRate: sampleRate, channels: channels, frames: frames, duration: duration)
    }
    let plan = try EngineAudioInput.plan(
      modelConfiguration: modelConfiguration,
      processorConfiguration: processorConfiguration, duration: metadata.duration)
    let lock = self.lock
    lock.lock()
    storedMetadata = metadata
    storedPlan = plan
    lock.unlock()
    return plan
  }

  func decodeMono16k(plan: Plan, temporaryDirectory: URL = FileManager.default.temporaryDirectory)
    throws -> [Float]
  {
    let metadata = lock.withLock { storedMetadata }
    guard let metadata, self.plan == plan else {
      throw CoreFailure(
        code: "invalid_input",
        message: "Audio reached preprocessing without its validated model plan.")
    }
    let maximumSourceFrames = Int64(
      ceil(metadata.duration * Double(EngineAudioInput.maximumSourceSampleRate)))
    guard metadata.frames <= maximumSourceFrames else {
      throw LocalAPIInputError.invalid("The audio file exceeds the bounded PCM working set.")
    }
    return try EngineAudioInput.withTemporaryFile(
      data: data, format: format, directory: temporaryDirectory
    ) { url in
      let file = try Self.audioFile(at: url)
      let sourceFormat = file.processingFormat
      guard sourceFormat.sampleRate == metadata.sourceSampleRate,
        sourceFormat.channelCount == metadata.channels,
        file.length == metadata.frames, file.length <= AVAudioFramePosition(UInt32.max)
      else {
        throw LocalAPIInputError.invalid("The audio file changed while it was being prepared.")
      }
      guard
        let source = AVAudioPCMBuffer(
          pcmFormat: sourceFormat, frameCapacity: AVAudioFrameCount(file.length))
      else {
        throw LocalAPIInputError.invalid(
          "The audio PCM buffer could not be allocated within the model limit.")
      }
      try file.read(into: source, frameCount: AVAudioFrameCount(file.length))
      let maximumSamples = try EngineAudioInput.maximumSampleCount(
        audioTokens: plan.maximumAudioTokens, samplesPerToken: plan.samplesPerToken)
      let estimateValue = ceil(
        Double(file.length) * Double(plan.sampleRate) / sourceFormat.sampleRate)
      guard estimateValue.isFinite, estimateValue <= Double(Int.max) else {
        throw LocalAPIInputError.invalid(
          "The decoded audio exceeds the loaded model's sample range.")
      }
      let estimate = Int(estimateValue)
      guard estimate > 0, estimate <= maximumSamples else {
        throw LocalAPIInputError.invalid(
          "Audio exceeds the loaded model's audio-token sequence limit.")
      }
      let paddedEstimate = estimate.addingReportingOverflow(1024)
      guard !paddedEstimate.overflow, paddedEstimate.partialValue <= Int(UInt32.max) else {
        throw LocalAPIInputError.invalid("The decoded audio exceeds the bounded PCM working set.")
      }
      let samples = try EngineAudioInput.convertedSamples(
        source, sampleRate: Double(plan.sampleRate), maximumSamples: paddedEstimate.partialValue)
      guard !samples.isEmpty, samples.allSatisfy(\.isFinite) else {
        throw LocalAPIInputError.invalid("The decoded audio contains invalid samples.")
      }
      return samples
    }
  }

  private static func audioFile(at url: URL) throws -> AVAudioFile {
    do { return try AVAudioFile(forReading: url) } catch {
      throw LocalAPIInputError.invalid("The audio file is not a decodable wav or mp3 recording.")
    }
  }

  public static func == (lhs: LocalAudioInput, rhs: LocalAudioInput) -> Bool {
    lhs.placeholder == rhs.placeholder
  }
}
