// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Opt-in comparison against complete, frozen original-model CPU references.
import CryptoKit
import Foundation
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct HF2000WhisperOriginalOracleTests {
  init() { MetalLibraryAnchor.register }

  private struct ArrayRecord: Decodable {
    let file: String
    let sha256: String
    let shape: [Int]
    let elementCount: Int
    let byteCount: Int
    let allFinite: Bool
  }
  private struct Case: Decodable {
    let name: String
    let wav: String
    let wavSHA256: String
    let arrays: [String: ArrayRecord]
    let promptInputIds: [Int]
    let controlledCachedInputIds: [Int]
    let greedyTokens: [Int]
    let outerTranscriptText: String
    let noSpeechProbability: Double
    let averageLogProbability: Double
  }
  private struct Reference: Decodable {
    let passed: Bool
    let cases: [Case]
  }

  private func sha(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  private func values(_ data: Data) throws -> [Float] {
    guard data.count % 4 == 0 else { throw CoreFailure(code: "test", message: "Invalid F32 byte count") }
    return stride(from: 0, to: data.count, by: 4).map { offset in
      data.withUnsafeBytes { Float(bitPattern: UInt32(littleEndian: $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self))) }
    }
  }

  private func receiptValue(_ value: Any) -> Any {
    if let number = value as? Double, !number.isFinite { return ["invalidFloat": String(describing: number)] }
    if let dictionary = value as? [String: Any] { return dictionary.mapValues(receiptValue) }
    if let array = value as? [Any] { return array.map(receiptValue) }
    return value
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_WHISPER_ORIGINAL_REFERENCE"] != nil))
  func originalFrontendEncoderAndCachedDecoder() throws {
    let environment = ProcessInfo.processInfo.environment
    guard environment["MLX_ENABLE_TF32"] == "0" else {
      throw CoreFailure(code: "test", message: "Set MLX_ENABLE_TF32=0 before launch to match the engine's full-precision default")
    }
    guard let directory = environment["ORVLET_ENGINE_TEST_WHISPER_CT2"],
      let root = environment["ORVLET_ENGINE_TEST_WHISPER_ORIGINAL_REFERENCE"],
      let output = environment["ORVLET_ENGINE_TEST_WHISPER_ORIGINAL_OUTPUT"] else {
      throw CoreFailure(code: "test", message: "Set the original checkpoint, CPU reference and fresh output paths")
    }
    let rootURL = URL(fileURLWithPath: root)
    let outputURL = URL(fileURLWithPath: output)
    guard !FileManager.default.fileExists(atPath: output) else {
      throw CoreFailure(code: "test", message: "Preserve earlier output; use a fresh native output folder")
    }
    try FileManager.default.createDirectory(at: outputURL, withIntermediateDirectories: true)
    var report: [String: Any] = ["passed": false, "scope": "direct original native component comparison; no app/HTTP claim"]
    var observations: [[String: Any]] = []
    defer {
      report["checks"] = observations
      if let data = try? JSONSerialization.data(withJSONObject: receiptValue(report), options: [.prettyPrinted, .sortedKeys]) {
        try? data.write(to: outputURL.appendingPathComponent("receipt.json"))
      }
    }
    func array(_ item: Case, _ name: String) throws -> (MLXArray, [Float]) {
      guard let record = item.arrays[name], record.file == URL(fileURLWithPath: record.file).lastPathComponent,
        record.elementCount > 0, record.elementCount <= 10_000_000,
        !record.shape.isEmpty, record.shape.count <= 4,
        record.shape.allSatisfy({ $0 > 0 && $0 <= record.elementCount }),
        record.shape.reduce(1, { partial, dimension in
          partial <= record.elementCount / dimension ? partial * dimension : 0
        }) == record.elementCount,
        record.byteCount == record.elementCount * 4, record.allFinite else {
        throw CoreFailure(code: "test", message: "Invalid original array declaration")
      }
      let data = try Data(contentsOf: rootURL.appendingPathComponent(record.file))
      guard data.count == record.byteCount, sha(data) == record.sha256 else {
        throw CoreFailure(code: "test", message: "Original reference array hash/length differs")
      }
      let floats = try values(data)
      guard floats.allSatisfy(\.isFinite) else { throw CoreFailure(code: "test", message: "Original array is nonfinite") }
      return (MLXArray(floats, record.shape), floats)
    }
    func compare(_ actual: MLXArray, expected: [Float], shape: [Int], name: String,
      tolerance: (Float) -> Float) throws {
      let floats = actual.asType(.float32).asArray(Float.self)
      guard actual.shape == shape, floats.count == expected.count, floats.allSatisfy(\.isFinite) else {
        observations.append(["name": name, "passed": false, "failure": "shape/count/nonfinite"])
        throw CoreFailure(code: "test", message: "Native array invalid: \(name)")
      }
      let errors = zip(floats, expected).map { abs($0 - $1) }
      let violations = zip(errors, expected).filter { $0 >= tolerance($1) }.count
      var data = Data(capacity: floats.count * 4)
      for value in floats { var bits = value.bitPattern.littleEndian; withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) } }
      let file = name + ".f32"
      try data.write(to: outputURL.appendingPathComponent(file))
      observations.append(["name": name, "shape": shape, "elementCount": floats.count,
        "maximumAbsoluteError": Double(errors.max() ?? 0), "violations": violations,
        "passed": violations == 0, "actualFile": file, "actualSHA256": sha(data)])
    }
    do {
      let referenceBytes = try Data(contentsOf: rootURL.appendingPathComponent("reference.json"))
      let reference = try JSONDecoder().decode(Reference.self, from: referenceBytes)
      guard reference.passed, reference.cases.count == 2 else { throw CoreFailure(code: "test", message: "Original CPU reference incomplete") }
      report["originalReferenceSHA256"] = sha(referenceBytes)
      try Device.withDefaultDevice(.gpu) {
        let model = try WhisperModel(WhisperCheckpoint(directory: URL(fileURLWithPath: directory)))
        for item in reference.cases {
          let wav = try Data(contentsOf: URL(fileURLWithPath: item.wav))
          guard sha(wav) == item.wavSHA256 else { throw CoreFailure(code: "test", message: "Frozen WAV changed") }
          let decoded = try WhisperAudio.decodeMono16k(file: URL(fileURLWithPath: item.wav))
          let (_, samples) = try array(item, "samples")
          guard decoded.samples == samples else { throw CoreFailure(code: "test", message: "Native decoded PCM differs") }
          let (mel, melFloats) = try array(item, "mel")
          let nativeMel = WhisperFeatures.segment(decoded.samples, start: 0, mels: 80)
          try compare(nativeMel, expected: melFloats, shape: [3000, 80], name: item.name + "-frontend",
            tolerance: { $0 > 0.2 ? 0.002 : 0.03 })
          let (encoded, encoderFloats) = try array(item, "encoded")
          let nativeEncoded = model.encode(mel)
          try compare(nativeEncoded, expected: encoderFloats, shape: encoded.shape,
            name: item.name + "-encoder-from-original-mel", tolerance: { _ in 0.001 })
          try compare(model.encode(nativeMel), expected: encoderFloats, shape: encoded.shape,
            name: item.name + "-encoder-from-native-mel", tolerance: { _ in 0.001 })
          let (_, promptFloats) = try array(item, "promptLogits")
          let state = model.decoderState(encoded: encoded)
          let prompt = model.decode(item.promptInputIds, state: state)
          try compare(prompt, expected: promptFloats, shape: [4, 51865],
            name: item.name + "-decoder-from-original-encoder", tolerance: { _ in 0.001 })
          for (index, token) in item.controlledCachedInputIds.enumerated() {
            let (_, expected) = try array(item, "cachedLogits\(index)")
            try compare(model.decode([token], state: state), expected: expected, shape: [1, 51865],
              name: item.name + "-cached-decoder-\(index)", tolerance: { _ in 0.001 })
          }
          let segment = try model.transcribe(mel: mel, language: "en")
          let text = segment.isSilence ? "" : segment.text
          let exact = segment.tokens == item.greedyTokens && text == item.outerTranscriptText
          observations.append(["name": item.name + "-greedy-from-original-mel", "passed": exact,
            "tokens": segment.tokens, "text": text, "noSpeechProbability": segment.noSpeechProbability,
            "averageLogProbability": segment.averageLogProbability])
          let nativeSegment = try model.transcribe(mel: nativeMel, language: "en")
          let nativeText = nativeSegment.isSilence ? "" : nativeSegment.text
          observations.append(["name": item.name + "-greedy-from-native-mel",
            "passed": nativeSegment.tokens == item.greedyTokens && nativeText == item.outerTranscriptText,
            "tokens": nativeSegment.tokens, "text": nativeText,
            "noSpeechProbability": nativeSegment.noSpeechProbability,
            "averageLogProbability": nativeSegment.averageLogProbability])
        }
      }
      guard observations.allSatisfy({ $0["passed"] as? Bool == true }) else {
        throw CoreFailure(code: "test", message: "Original comparison failed; see retained component observations")
      }
      report["passed"] = true
    } catch {
      report["failure"] = String(describing: error)
      throw error
    }
  }
}
