// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// 2- and 3-bit quantization (specs/train-and-export.md, row 1327): the MLX quantizer on Qwen3-0.6B
/// (requantized from its 4-bit weights) and the GGUF k-quants on a 16-bit GGUF. Inputs are read-only
/// links into the Hugging Face cache; outputs go to a temporary folder that is removed afterwards.
@Suite(.serialized) struct LowBitQuantizeModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  static let f16GGUF = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GGUF_F16"]

  private func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-lowbit-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  @Test func argumentsAreCheckedBeforeAnythingIsWritten() throws {
    let options = try EngineMLXQuantizeCommand.parse(["--input", "/a/in", "--output", "/a/out", "--bits", "3"])
    #expect(options.bits == 3 && options.groupSize == 64)
    #expect(try EngineMLXQuantizeCommand.parse(["--input", "/a", "--output", "/b", "--bits", "2", "--group-size", "32"]).groupSize == 32)
    for bad in [["--input", "/a", "--output", "/b", "--bits", "1"], ["--input", "/a", "--output", "/b", "--bits", "7"],
      ["--input", "/a", "--output", "/b", "--bits", "3", "--group-size", "48"], ["--input", "a", "--output", "/b", "--bits", "3"],
      ["--input", "/a", "--output", "/b"], ["--input", "/a", "--output", "/b", "--bits", "3", "--overwrite", "yes"]] {
      #expect(throws: CoreFailure.self, "\(bad)") { try EngineMLXQuantizeCommand.parse(bad) }
    }
    for type in ["q2_k", "Q3_K_M", "q5_k_m", "q6_k"] {
      #expect(try EngineQuantizeCommand.parse(["--input", "/a/in.gguf", "--output", "/a/out.gguf", "--type", type]).type == type.lowercased())
    }
    #expect(throws: CoreFailure.self) { try EngineQuantizeCommand.parse(["--input", "/a/in.gguf", "--output", "/a/out.gguf", "--type", "iq1_s"]) }
  }

  @Test func mlxTwoAndThreeBitModelsAreWrittenLoadedAndAnswer() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var probeOptions = EngineOptions()
    probeOptions.home = home
    let probe = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: probeOptions)
    guard let source = await probe.models().first(where: { $0.kind == "chat" && $0.id.hasPrefix("mlx-community/Qwen3-0.6B-4bit") }) else {
      print("skipped: Qwen3-0.6B-4bit is not in the test home"); return
    }
    await probe.shutdown()
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let models = root.appendingPathComponent("models", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)

    for bits in [8, 4, 3, 2] {
      let output = models.appendingPathComponent("qwen3-\(bits)bit").path
      let printed = Printed()
      let status = await EngineMLXQuantizeCommand.run(["--input", source.path, "--output", output, "--bits", String(bits),
        "--group-size", bits <= 3 ? "32" : "64"]) { printed.add($0) }
      #expect(status == 0)
      let receipt = try #require(printed.all.first.flatMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
      print("quantize-mlx \(bits)-bit: \(receipt)")
      #expect(receipt["requantized"] as? Bool == true && (receipt["quantizedLayers"] as? Int ?? 0) > 100)
      let config = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: output).appendingPathComponent("config.json"))) as? [String: Any]
      #expect((config?["quantization"] as? [String: Any])?["bits"] as? Int == bits)
      #expect(FileManager.default.fileExists(atPath: output + "/tokenizer.json") && !FileManager.default.fileExists(atPath: output + ".partial"))
    }
    // An existing output is refused before anything is written.
    let again = await EngineMLXQuantizeCommand.run(["--input", source.path, "--output", models.appendingPathComponent("qwen3-3bit").path, "--bits", "3"]) { _ in }
    #expect(again == 1)

    var options = EngineOptions()
    options.home = home
    options.modelsDirectory = models.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "What is the capital of France? Answer in one word. /no_think")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 16, temperature: 0)
    for bits in [8, 4, 3, 2] {
      let id = "orvlet/qwen3-\(bits)bit"
      let entry = try #require(await host.models(refresh: true).first { $0.id == id }, "\(id) is in the library")
      let status = try await host.load(id, profile: NativeLoadProfile(context: .tokens(2048)))
      let answer = try await host.complete(model: id, request: request).text
      print("quantize-mlx \(bits)-bit: \(entry.sizeBytes) bytes on disk, weights \(status.model?.weightsBytes ?? 0), answer \(answer.debugDescription)")
      #expect(!answer.isEmpty, "the \(bits)-bit model generates text")
      // A 0.6B model requantized from 4 bits keeps its answer at 8 and 4 bits; at 3 and 2 bits it loses
      // it (printed above; specs/train-and-export.md records the observation). A 16-bit source is better.
      if bits >= 4 { #expect(answer.lowercased().contains("paris"), "\(bits)-bit: \(answer)") }
    }
    await host.shutdown()
  }

  @Test func mlxVisionModelsAreRefused() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var options = EngineOptions()
    options.home = home
    let probe = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let vision = await probe.models().first(where: { $0.id.hasPrefix("mlx-community/SmolVLM2") }) else {
      print("skipped: SmolVLM2 is not in the test home"); return
    }
    await probe.shutdown()
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let output = root.appendingPathComponent("smol-3bit").path
    #expect(await EngineMLXQuantizeCommand.run(["--input", vision.path, "--output", output, "--bits", "3"]) { _ in } == 1)
    #expect(!FileManager.default.fileExists(atPath: output) && !FileManager.default.fileExists(atPath: output + ".partial"))
  }

  @Test func ggufTwoAndThreeBitKQuantsKeepEmbeddingsClose() async throws {
    guard let input = Self.f16GGUF else { print("skipped: set ORVLET_ENGINE_TEST_GGUF_F16 to a 16-bit GGUF"); return }
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let governor = EngineGovernor(observeSystem: false)
    let reference = try await NativeGGUFEncoder.load(URL(fileURLWithPath: input), core: governor)
    let text = "Quantization stores each weight in fewer bits."
    let expected = try #require(try await reference.sentenceVector(text)?.vector)
    for type in ["q3_k_m", "q2_k"] {
      let output = root.appendingPathComponent("bge-\(type).gguf").path
      let printed = Printed()
      #expect(EngineQuantizeCommand.run(["--input", input, "--output", output, "--type", type]) { printed.add($0) } == 0)
      let encoder = try await NativeGGUFEncoder.load(URL(fileURLWithPath: output), core: governor)
      let vector = try #require(try await encoder.sentenceVector(text)?.vector)
      let dot = zip(vector, expected).reduce(0) { $0 + $1.0 * $1.1 }
      let norms = sqrt(vector.reduce(0) { $0 + $1 * $1 }) * sqrt(expected.reduce(0) { $0 + $1 * $1 })
      let cosine = dot / norms
      print("quantize \(type): \(printed.all.first ?? "") cosine to f16 \(cosine)")
      #expect(cosine > 0.9, "\(type) keeps the embedding close (cosine \(cosine))")
    }
  }
}

/// Lines a command printed.
final class Printed: @unchecked Sendable {
  private let lock = NSLock()
  private var lines: [String] = []
  func add(_ line: String) { lock.withLock { lines.append(line) } }
  var all: [String] { lock.withLock { lines } }
}
