// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation

/// `orvlet-engine tensor-ranks --model <file.gguf> --imatrix <matrix.gguf> --output <ranking.json>
///   [--base-type q4_k] [--upgrade-type q6_k] [--budget-bytes N] [--threads N]`
/// (specs/orvlet-engine-imatrix-quantization-row-2805.md, "Calibrating on your own traces"): ranks every block weight matrix by
/// the importance-weighted error an upgrade from the base to the upgrade type would remove per extra byte, selects the top
/// tensors that fit the byte budget, and writes each tensor's rank, errors, sizes, chosen type and exact-match pattern. No
/// control channel, no network; one JSON receipt goes to stdout and the report to `--output`.
enum EngineTensorRanksCommand {
  static let usage = "Usage: orvlet-engine tensor-ranks --model <file.gguf> --imatrix <matrix.gguf> --output <ranking.json> [--base-type q4_k] [--upgrade-type q6_k] [--budget-bytes N | --budget-percent N] [--threads N]"

  struct Options: Equatable {
    var model: String
    var imatrix: String
    var output: String
    var baseType = "q4_k"
    var upgradeType = "q6_k"
    /// Extra bytes the selected upgrades may add; 0 keeps the base size.
    var budgetBytes: Int64 = 0
    /// Extra bytes as a percentage of the base quantization; used when `budgetBytes` is 0.
    var budgetPercent: Int32 = 0
    var threads: Int32 = 0
  }

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      guard ["--model", "--imatrix", "--output", "--base-type", "--upgrade-type", "--budget-bytes", "--budget-percent", "--threads"].contains(flag),
        index + 1 < arguments.count else {
        throw CoreFailure(code: "invalid_input", message: usage)
      }
      guard values[flag] == nil else { throw CoreFailure(code: "invalid_input", message: "\(flag) is given once.") }
      values[flag] = arguments[index + 1]
      index += 2
    }
    guard let model = values["--model"], let imatrix = values["--imatrix"], let output = values["--output"] else {
      throw CoreFailure(code: "invalid_input", message: usage)
    }
    guard model.hasPrefix("/"), imatrix.hasPrefix("/"), output.hasPrefix("/"), output.lowercased().hasSuffix(".json") else {
      throw CoreFailure(code: "invalid_input", message: "--model, --imatrix and --output must be absolute paths; the output ends in .json.")
    }
    var options = Options(model: model, imatrix: imatrix, output: output)
    if let base = values["--base-type"] { options.baseType = base.lowercased() }
    if let upgrade = values["--upgrade-type"] { options.upgradeType = upgrade.lowercased() }
    guard ["q2_k", "q3_k", "q4_k", "q5_k", "q6_k", "q8_0"].contains(options.baseType),
      ["q3_k", "q4_k", "q5_k", "q6_k", "q8_0"].contains(options.upgradeType), options.baseType != options.upgradeType else {
      throw CoreFailure(code: "invalid_input", message: "--base-type and --upgrade-type are k-quant names (q2_k…q8_0) and must differ.")
    }
    if let raw = values["--budget-bytes"] {
      guard let bytes = Int64(raw), bytes >= 0, bytes < (1 << 40) else {
        throw CoreFailure(code: "invalid_input", message: "--budget-bytes is a non-negative byte count.")
      }
      options.budgetBytes = bytes
    }
    if let raw = values["--budget-percent"] {
      guard let percent = Int32(raw), (0...50).contains(percent) else {
        throw CoreFailure(code: "invalid_input", message: "--budget-percent is from 0 to 50.")
      }
      options.budgetPercent = percent
    }
    if let raw = values["--threads"] {
      guard let threads = Int32(raw), (1...256).contains(threads) else {
        throw CoreFailure(code: "invalid_input", message: "--threads must be from 1 to 256.")
      }
      options.threads = threads
    }
    return options
  }

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    let started = Date()
    do {
      let options = try parse(arguments)
      let fileManager = FileManager.default
      for path in [options.model, options.imatrix] where !fileManager.fileExists(atPath: path) {
        throw CoreFailure(code: "model_not_found", message: "\(path) could not be read.")
      }
      guard !fileManager.fileExists(atPath: options.output) else {
        throw CoreFailure(code: "invalid_input", message: "\(options.output) already exists; choose another name.")
      }
      var error = [CChar](repeating: 0, count: 1024)
      guard lab_gguf_tensor_rank(options.model, options.imatrix, options.output, options.baseType, options.upgradeType,
        options.budgetBytes, options.budgetPercent, options.threads, &error, error.count) == 0 else {
        throw CoreFailure(code: "failed", message: String(decoding: error.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self))
      }
      guard let data = try? Data(contentsOf: URL(fileURLWithPath: options.output)),
        var report = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw CoreFailure(code: "failed", message: "The ranking report could not be read back.")
      }
      report["milliseconds"] = Int((Date().timeIntervalSince(started) * 1000).rounded())
      write(String(decoding: try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self))
      return 0
    } catch {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] tensor-ranks: \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }
}
