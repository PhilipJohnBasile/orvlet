// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A GGUF file's `general.sampling.*` metadata as model-card sampling defaults (row 2459;
/// specs/orvlet-engine-lfm3-gguf-row2459.md, "Embedded sampling defaults"). Synthetic metadata, no model.
@Suite struct GGUFSamplingDefaultsRow2459Tests {
  enum Entry {
    case string(String), strings([String]), floats([Float]), int32(Int32), uint32(UInt32), float(Float), double(Double), bool(Bool)
  }

  /// A GGUF v3 metadata section with no tensors.
  static func gguf(_ entries: [(String, Entry)]) -> Data {
    var data = Data("GGUF".utf8)
    func little<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
    func text(_ value: String) { little(UInt64(value.utf8.count)); data.append(contentsOf: Array(value.utf8)) }
    little(UInt32(3)); little(UInt64(0)); little(UInt64(entries.count))
    for (key, entry) in entries {
      text(key)
      switch entry {
      case .string(let value): little(UInt32(8)); text(value)
      case .strings(let values): little(UInt32(9)); little(UInt32(8)); little(UInt64(values.count)); values.forEach(text)
      case .floats(let values): little(UInt32(9)); little(UInt32(6)); little(UInt64(values.count)); values.forEach { little($0.bitPattern) }
      case .int32(let value): little(UInt32(5)); little(value)
      case .uint32(let value): little(UInt32(4)); little(value)
      case .float(let value): little(UInt32(6)); little(value.bitPattern)
      case .double(let value): little(UInt32(12)); little(value.bitPattern)
      case .bool(let value): little(UInt32(7)); little(UInt8(value ? 1 : 0))
      }
    }
    return data
  }

  /// The keys LFM3-1.7B publishes, between the kinds of entries a real file has around them.
  static let lfm3: [(String, Entry)] = [
    ("general.architecture", .string("lfm3")),
    ("general.sampling.top_k", .int32(50)),
    ("general.sampling.temp", .float(0.1)),
    ("general.sampling.penalty_repeat", .float(1.1)),
    ("general.name", .string("LFM3 1.7B")),
    ("tokenizer.ggml.tokens", .strings(["<|startoftext|>", "a", "", "héllo"])),
    ("tokenizer.ggml.scores", .floats([0, -1, -2, -3])),
    ("tokenizer.ggml.add_bos_token", .bool(true)),
    ("general.file_type", .uint32(7)),
  ]

  static let empty = LocalInferenceRequest(messages: [.init(role: .user, content: "hello")], tools: [], toolChoice: .none, parallelTools: true)

  @Test func theSamplingKeysAreReadFromBetweenOtherMetadata() throws {
    let numbers = try #require(GGUFSamplingDefaults.numbers(in: Self.gguf(Self.lfm3)))
    #expect(numbers == ["top_k": 50, "temp": Double(Float(0.1)), "penalty_repeat": Double(Float(1.1))])
    let card = try #require(GGUFSamplingDefaults.defaults(from: numbers))
    #expect(card.topK == 50 && card.temperature == Double(Float(0.1)) && card.repetitionPenalty == Double(Float(1.1)))
    #expect(card.topP == nil && card.minP == nil && card.maxTokens == nil && card.alwaysReasons == false)
    // The float the bridge hands llama.cpp is the file's own 32-bit value.
    #expect(Float(card.repetitionPenalty!) == Float(1.1))
  }

  @Test func everyNumericTypeIsReadAndKeysTheEngineDoesNotApplyAreLeftOut() throws {
    let numbers = try #require(GGUFSamplingDefaults.numbers(in: Self.gguf([
      ("general.sampling.sequence", .string("penalties;top_k;temperature")),
      ("general.sampling.top_p", .double(0.9)),
      ("general.sampling.min_p", .float(0.05)),
      ("general.sampling.penalty_last_n", .int32(-1)),
      ("general.sampling.mirostat", .uint32(2)),
    ])))
    #expect(numbers["sequence"] == nil, "a string value is not a number")
    #expect(numbers["penalty_last_n"] == -1 && numbers["mirostat"] == 2)
    let card = try #require(GGUFSamplingDefaults.defaults(from: numbers))
    #expect(card == EngineCheckpointDefaults(topP: 0.9, minP: Double(Float(0.05))))
  }

  @Test func outOfRangeValuesAndFilesWithoutSamplingKeysGiveNoDefaults() throws {
    let wild = try #require(GGUFSamplingDefaults.numbers(in: Self.gguf([
      ("general.sampling.temp", .float(9)), ("general.sampling.top_k", .int32(0)), ("general.sampling.top_p", .float(1.5)),
      ("general.sampling.penalty_repeat", .float(.nan)), ("general.sampling.min_p", .float(-0.1)),
    ])))
    #expect(GGUFSamplingDefaults.defaults(from: wild) == nil)
    #expect(GGUFSamplingDefaults.defaults(from: try #require(GGUFSamplingDefaults.numbers(in: Self.gguf([("general.architecture", .string("llama"))])))) == nil)
    #expect(GGUFSamplingDefaults.defaults(from: ["penalty_last_n": 64]) == nil, "a key the engine does not apply is not a default")
  }

  @Test func truncatedOrForeignDataIsRefusedNotGuessed() {
    let whole = Self.gguf(Self.lfm3)
    #expect(GGUFSamplingDefaults.numbers(in: Data()) == nil)
    #expect(GGUFSamplingDefaults.numbers(in: Data("GGML".utf8) + whole.dropFirst(4)) == nil)
    for cut in [3, 11, 23, 40, whole.count / 2, whole.count - 1] { #expect(GGUFSamplingDefaults.numbers(in: whole.prefix(cut)) == nil, "cut at \(cut)") }
    var version = whole; version[4] = 9
    #expect(GGUFSamplingDefaults.numbers(in: version) == nil)
  }

  @Test func theRequestAndThePresetWinAndARawCompletionIsNotTheCardsBusiness() async throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("sampling-\(UUID().uuidString).gguf")
    try Self.gguf(Self.lfm3 + [("general.sampling.min_p", .float(0.05))]).write(to: file)
    defer { try? FileManager.default.removeItem(at: file) }
    let card = try #require(await GGUFSamplingDefaults.load(file: file))
    // A temperature-0 request keeps its temperature and gets the file's penalty: llama.cpp's reading of the same request.
    var greedy = Self.empty
    greedy.temperature = 0
    let applied = card.applying(to: greedy)
    #expect(applied.temperature == 0 && applied.sampling.repetitionPenalty == Double(Float(1.1)) && applied.sampling.topK == 50)
    #expect(applied.sampling.minP == Double(Float(0.05)))
    // An explicit value (1 turns the penalty off) is never replaced.
    var explicit = greedy
    explicit.sampling.repetitionPenalty = 1
    explicit.sampling.minP = 0
    explicit.sampling.topK = 1
    let kept = card.applying(to: explicit)
    #expect(kept.sampling.repetitionPenalty == 1 && kept.sampling.minP == 0 && kept.sampling.topK == 1)
    // An omitted temperature takes the file's.
    #expect(card.applying(to: Self.empty).temperature == Double(Float(0.1)))
    // The report names the file as the source of each value, min_p included when the file has one.
    let report = card.explain(request: greedy, afterPreset: greedy)
    func entry(_ name: String) -> EngineCheckpointDefaults.SourcedValue? { report.first { $0.name == name } }
    #expect(entry("temperature")?.source == "request" && entry("repetition_penalty")?.source == "model card")
    #expect(entry("min_p")?.source == "model card" && entry("top_k")?.value == 50)
    #expect(EngineCheckpointDefaults(temperature: 0.5).explain(request: greedy, afterPreset: greedy).contains { $0.name == "min_p" } == false)
    // A missing file has no defaults.
    #expect(await GGUFSamplingDefaults.load(file: file.appendingPathExtension("missing")) == nil)
  }
}
