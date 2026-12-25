// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation

/// `orvlet-engine quantize --input <f16.gguf> --output <file.gguf> --type q2_k|q3_k_m|q4_k_m|q5_k_m|q6_k|q8_0 [--threads N]`
/// (specs/train-and-export.md, "Export"): quantizes a GGUF with the llama.cpp the engine links, so a
/// quantize-only export needs no Python. Runs without the HTTP server or control channel, writes to
/// `<output>.partial` and renames it into place, and prints one JSON receipt on stdout.
enum EngineQuantizeCommand {
  static let types: [String: Int32] = [
    "q8_0": Int32(LAB_GGUF_QUANTIZE_Q8_0), "q4_k_m": Int32(LAB_GGUF_QUANTIZE_Q4_K_M), "q2_k": Int32(LAB_GGUF_QUANTIZE_Q2_K),
    "q3_k_m": Int32(LAB_GGUF_QUANTIZE_Q3_K_M), "q5_k_m": Int32(LAB_GGUF_QUANTIZE_Q5_K_M), "q6_k": Int32(LAB_GGUF_QUANTIZE_Q6_K),
  ]
  static let typeList = "q2_k, q3_k_m, q4_k_m, q5_k_m, q6_k or q8_0"

  struct Options: Equatable {
    var input: String
    var output: String
    var type: String
    var threads: Int32 = 0
    /// Row 2805: an importance matrix file (llama.cpp .dat or GGUF) and `pattern=type` overrides.
    var imatrix: String? = nil
    var tensorTypes: [(pattern: String, type: String)] = []
    /// Row 2803: let a source that is already quantized (not F16/F32) be quantized again.
    var allowRequantize = false

    static func == (lhs: Options, rhs: Options) -> Bool {
      lhs.input == rhs.input && lhs.output == rhs.output && lhs.type == rhs.type && lhs.threads == rhs.threads && lhs.imatrix == rhs.imatrix && lhs.allowRequantize == rhs.allowRequantize
        && lhs.tensorTypes.map { "\($0.pattern)=\($0.type)" } == rhs.tensorTypes.map { "\($0.pattern)=\($0.type)" }
    }
  }

  /// ggml type names a `--tensor-type` override may name (the ones the engine's quantizer and loader handle).
  static let overrideTypes: Set<String> = ["f16", "bf16", "q4_0", "q4_1", "q5_0", "q5_1", "q8_0", "q2_k", "q3_k", "q4_k", "q5_k", "q6_k", "iq4_nl", "iq4_xs"]

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var overrides: [(pattern: String, type: String)] = []
    var allowRequantize = false
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      if flag == "--allow-requantize" { allowRequantize = true; index += 1; continue }
      guard ["--input", "--output", "--type", "--threads", "--imatrix", "--tensor-type"].contains(flag), index + 1 < arguments.count else {
        throw CoreFailure(code: "invalid_input", message: "Usage: orvlet-engine quantize --input <file.gguf> --output <file.gguf> --type q2_k|q3_k_m|q4_k_m|q5_k_m|q6_k|q8_0 [--threads N] [--allow-requantize] [--imatrix <file>] [--tensor-type <regex>=<type>]...")
      }
      if flag == "--tensor-type" {
        let parts = arguments[index + 1].split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2, !parts[0].isEmpty, overrides.count < 512, parts[0].utf8.count <= 256,
          overrideTypes.contains(parts[1].lowercased()) else {
          throw CoreFailure(code: "invalid_input", message: "--tensor-type is <regex>=<type> with a type from \(overrideTypes.sorted().joined(separator: ", ")); at most 512.")
        }
        overrides.append((parts[0], parts[1].lowercased()))
      } else {
        guard values[flag] == nil else { throw CoreFailure(code: "invalid_input", message: "\(flag) is given once.") }
        values[flag] = arguments[index + 1]
      }
      index += 2
    }
    guard let input = values["--input"], let output = values["--output"], let type = values["--type"]?.lowercased() else {
      throw CoreFailure(code: "invalid_input", message: "quantize needs --input, --output and --type.")
    }
    guard types[type] != nil else { throw CoreFailure(code: "invalid_input", message: "--type must be \(typeList).") }
    guard input.hasPrefix("/"), output.hasPrefix("/"), output.lowercased().hasSuffix(".gguf") else {
      throw CoreFailure(code: "invalid_input", message: "--input and --output must be absolute paths; the output ends in .gguf.")
    }
    var options = Options(input: input, output: output, type: type)
    options.tensorTypes = overrides
    options.allowRequantize = allowRequantize
    if let imatrix = values["--imatrix"] {
      guard imatrix.hasPrefix("/") else { throw CoreFailure(code: "invalid_input", message: "--imatrix must be an absolute path.") }
      options.imatrix = imatrix
    }
    if let threads = values["--threads"] {
      guard let count = Int32(threads), (1...256).contains(count) else {
        throw CoreFailure(code: "invalid_input", message: "--threads must be from 1 to 256.")
      }
      options.threads = count
    }
    return options
  }

  /// Checks the input is a GGUF file and the output does not exist yet.
  static func check(_ options: Options) throws {
    let fileManager = FileManager.default
    guard let handle = FileHandle(forReadingAtPath: options.input) else {
      throw CoreFailure(code: "model_not_found", message: "\(options.input) could not be read.")
    }
    defer { try? handle.close() }
    guard (try? handle.read(upToCount: 4)) == Data("GGUF".utf8) else {
      throw CoreFailure(code: "invalid_input", message: "\(options.input) is not a GGUF file.")
    }
    if let imatrix = options.imatrix {
      var isDirectory: ObjCBool = false
      guard fileManager.fileExists(atPath: imatrix, isDirectory: &isDirectory), !isDirectory.boolValue else {
        throw CoreFailure(code: "model_not_found", message: "\(imatrix) could not be read.")
      }
    }
    guard !fileManager.fileExists(atPath: options.output) else {
      throw CoreFailure(code: "invalid_input", message: "\(options.output) already exists; choose another name.")
    }
    guard URL(fileURLWithPath: options.input).standardizedFileURL != URL(fileURLWithPath: options.output).standardizedFileURL else {
      throw CoreFailure(code: "invalid_input", message: "The output must be another file than the input.")
    }
  }

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    let started = Date()
    do {
      let options = try parse(arguments)
      try check(options)
      let partial = options.output + ".partial"
      try? FileManager.default.removeItem(atPath: partial)
      var error = [CChar](repeating: 0, count: 1024)
      var status: Int32 = -1
      // The override patterns and types must stay alive for the call.
      let patterns = options.tensorTypes.map { strdup($0.pattern) }
      let names = options.tensorTypes.map { strdup($0.type) }
      defer { patterns.forEach { free($0) }; names.forEach { free($0) } }
      var overrides = zip(patterns, names).map { lab_gguf_tensor_override(pattern: UnsafePointer($0), type: UnsafePointer($1)) }
      status = overrides.withUnsafeMutableBufferPointer { buffer in
        lab_gguf_quantize_requantize(options.input, partial, types[options.type]!, options.threads, options.imatrix,
          buffer.baseAddress, buffer.count, options.allowRequantize ? 1 : 0, &error, error.count)
      }
      guard status == 0 else {
        try? FileManager.default.removeItem(atPath: partial)
        throw CoreFailure(code: "failed", message: String(decoding: error.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self))
      }
      try FileManager.default.moveItem(atPath: partial, toPath: options.output)
      let size = { (path: String) in ((try? FileManager.default.attributesOfItem(atPath: URL(fileURLWithPath: path).resolvingSymlinksInPath().path))?[.size] as? NSNumber)?.int64Value ?? 0 }
      let receipt: [String: Any] = [
        "object": "orvlet.quantize", "type": options.type, "input": options.input, "output": options.output,
        "inputBytes": size(options.input), "outputBytes": size(options.output),
        "milliseconds": Int((Date().timeIntervalSince(started) * 1000).rounded()),
        "imatrix": options.imatrix ?? NSNull(), "tensorTypes": options.tensorTypes.map { "\($0.pattern)=\($0.type)" },
        "allowRequantize": options.allowRequantize,
      ]
      let data = try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys, .withoutEscapingSlashes])
      write(String(decoding: data, as: UTF8.self))
      return 0
    } catch {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] quantize: \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }
}
