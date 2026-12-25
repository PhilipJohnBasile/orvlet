// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// `orvlet-engine lowbit-report --model <folder> [--model <folder> ...] [--tokens <id,...>]`
/// (specs/low-bit-mlx-1bit-ternary-row-1971.md). Loads each MLX checkpoint through the engine's
/// ordinary inspect-and-load path, one resident model at a time, and prints one JSON receipt with
/// the admitted low-bit geometry, resident weight bytes, and a teacher-forced quality probe
/// (mean negative log-likelihood and perplexity on the same token ids). A variant whose top-1
/// predictions agree with the first (reference) variant is reported so a 1- or 2-bit pack can be
/// compared with the 4-bit sibling of the same weights.
enum EngineLowBitReportCommand {
  static let object = "orvlet.lowbit-report"
  static let usage = "Usage: orvlet-engine lowbit-report --model <folder> [--model <folder> ...] [--tokens <id,...>]"

  struct Options: Equatable {
    var models: [String] = []
    var tokens: [Int32] = []
  }

  struct Variant: Codable, Sendable {
    let folder: String
    let label: String
    let bits: [Int]
    let groupSizes: [Int]
    let quantizedLayers: Int
    let bitsPerWeight: Double
    let weightsBytes: Int64
    let activeBytesAfterLoad: Int64
    let peakBytes: Int64
    let meanNegativeLogLikelihood: Double
    let perplexity: Double
    let top1AgreementWithReference: Double?
  }

  struct Receipt: Codable, Sendable {
    let object: String
    let probeTokens: [Int32]
    let reference: String
    let variants: [Variant]
  }

  static func parse(_ arguments: [String]) throws -> Options {
    var options = Options()
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      guard flag == "--model" || flag == "--tokens", index + 1 < arguments.count else {
        throw CoreFailure(code: "invalid_input", message: usage)
      }
      let value = arguments[index + 1]
      if flag == "--model" {
        guard value.hasPrefix("/") else {
          throw CoreFailure(code: "invalid_input", message: "--model needs an absolute folder path.")
        }
        options.models.append(value)
      } else {
        let ids = value.split(separator: ",").map(String.init)
        guard ids.count >= 2, ids.count <= 512 else {
          throw CoreFailure(code: "invalid_input", message: "--tokens needs 2 to 512 comma-separated token ids.")
        }
        options.tokens = try ids.map { id in
          guard let value = Int32(id), value >= 0 else {
            throw CoreFailure(code: "invalid_input", message: "--tokens contains a token id that is not a non-negative integer.")
          }
          return value
        }
      }
      index += 2
    }
    guard !options.models.isEmpty else { throw CoreFailure(code: "invalid_input", message: usage) }
    if options.tokens.isEmpty {
      // One fixed, vocabulary-independent probe: a deterministic mix of small ids. Every admitted
      // model in one report must share a vocabulary; the loader refuses a mismatch by id range.
      options.tokens = (0 ..< 32).map { Int32(3 + ($0 * 37) % 200) }
    }
    return options
  }

  static func run(_ arguments: [String], write: @Sendable (String) -> Void) async -> Int32 {
    do {
      let options = try parse(arguments)
      guard let first = options.models.first else { throw CoreFailure(code: "invalid_input", message: usage) }
      var variants: [Variant] = []
      var referenceTop: [Int32] = []
      for (position, path) in options.models.enumerated() {
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        let selected = try await LocalMLXModel.inspect(directory)
        // The first variant is normally the 4-bit sibling, so a report admits every MLX affine
        // checkpoint: low-bit ones go through the strict header contract, higher-bit ones keep
        // their declared geometry as the comparison label.
        let summary = try NativeLowBitCheckpoint.validate(directory: selected.directory)
        let declared = summary.map { ($0.bits.sorted(), $0.groupSizes.sorted(), $0.layers.count) }
          ?? affineDeclaration(selected.directory)
        guard let (bits, groups, layers) = declared else {
          throw CoreFailure(code: "unsupported_format", message: "\(path) is not an MLX affine quantized checkpoint.")
        }
        guard let vocabulary = selected.vocabularySize, options.tokens.allSatisfy({ Int($0) < vocabulary }) else {
          throw CoreFailure(code: "invalid_input", message: "\(path) does not declare a vocabulary large enough for the probe ids.")
        }
        let container = try await EngineVisionLoader.load(selected, loader: selected.loader)
        let probe = try await container.perform { context -> (nll: Double, top: [Int32]) in
          let tokens = MLXArray(options.tokens)[.newAxis, 0...]
          let output = context.model(LMInput.Text(tokens: tokens), cache: try context.model.newCache(parameters: nil), state: nil)
          let logits = output.logits[0].asType(.float32)
          eval(logits)
          let logProbabilities = logSoftmax(logits, axis: -1)
          eval(logProbabilities)
          var loss = 0.0
          var top: [Int32] = []
          let rows = options.tokens.count - 1
          for row in 0 ..< rows {
            let scores = logProbabilities[row].asArray(Float.self)
            var best = 0
            for index in scores.indices where scores[index] > scores[best] { best = index }
            top.append(Int32(best))
            let chosen = Int(options.tokens[row + 1])
            guard chosen < scores.count, scores[chosen].isFinite else {
              throw CoreFailure(code: "invalid_input", message: "The probe token id \(chosen) is outside the model's vocabulary.")
            }
            loss += Double(-scores[chosen])
          }
          return (loss / Double(rows), top)
        }
        var agreement: Double? = nil
        if position > 0, !referenceTop.isEmpty, referenceTop.count == probe.top.count {
          let matches = zip(referenceTop, probe.top).filter { $0 == $1 }.count
          agreement = Double(matches) / Double(probe.top.count)
        }
        if position == 0 { referenceTop = probe.top }
        variants.append(Variant(
          folder: path, label: summary?.label ?? "\(bits.map(String.init).joined(separator: "/"))-bit affine",
          bits: bits, groupSizes: groups, quantizedLayers: layers,
          bitsPerWeight: summary?.bitsPerWeight ?? Double(bits.first ?? 0),
          weightsBytes: Int64(selected.weightsBytes), activeBytesAfterLoad: Int64(Memory.activeMemory),
          peakBytes: Int64(Memory.peakMemory), meanNegativeLogLikelihood: probe.nll, perplexity: exp(probe.nll),
          top1AgreementWithReference: agreement))
        // One resident model at a time: release this container before the next folder is loaded.
        withExtendedLifetime(container) {}
        Memory.clearCache()
      }
      let receipt = Receipt(object: object, probeTokens: options.tokens, reference: first, variants: variants)
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
      write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      return 0
    } catch let failure as CoreFailure {
      write("{\"object\":\"\(object)\",\"error\":\"\(failure.code)\",\"message\":\(quoted(failure.message))}")
      return 2
    } catch {
      write("{\"object\":\"\(object)\",\"error\":\"failed\",\"message\":\(quoted(error.localizedDescription))}")
      return 2
    }
  }

  /// The global affine geometry a 4- or 8-bit sibling declares, for the comparison label.
  private static func affineDeclaration(_ directory: URL) -> (bits: [Int], groups: [Int], layers: Int)? {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      let config = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let block = config["quantization"] as? [String: Any],
      let bits = block["bits"] as? Int
    else { return nil }
    return ([bits], [block["group_size"] as? Int ?? 64], 0)
  }

  private static func quoted(_ value: String) -> String {
    let data = try? JSONSerialization.data(withJSONObject: [value])
    let encoded = data.map { String(decoding: $0, as: UTF8.self) } ?? "[\"\"]"
    return String(encoded.dropFirst().dropLast())
  }
}
