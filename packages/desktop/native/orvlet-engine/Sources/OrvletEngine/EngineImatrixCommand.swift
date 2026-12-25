// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation

/// `orvlet-engine imatrix --model <file.gguf> --text <calibration.txt> --output <imatrix.gguf> [--context N] [--chunks N] [--threads N]`
/// (specs/orvlet-engine-imatrix-quantization-row-2805.md): runs the user's calibration text through a GGUF with the llama.cpp
/// the engine links and writes the importance matrix `quantize --imatrix` reads. No control channel, no network; the output is
/// written to `<output>.partial` and renamed, and one JSON receipt goes to stdout.
enum EngineImatrixCommand {
  struct Options: Equatable {
    var model: String
    var text: String
    var output: String
    var context: Int32 = 512
    var chunks: Int32 = 0
    var threads: Int32 = 0
    /// `--perplexity`: score `text` under `model` instead of writing an importance matrix (`output` is then not needed).
    var perplexity = false
    /// `--traces <file.jsonl>` in place of `--text`: the user's own conversations, rendered with the model's chat template.
    var traces: String?
  }

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var perplexity = false
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      if flag == "--perplexity" { perplexity = true; index += 1; continue }
      guard ["--model", "--text", "--traces", "--output", "--context", "--chunks", "--threads"].contains(flag), index + 1 < arguments.count else {
        throw CoreFailure(code: "invalid_input", message: "Usage: orvlet-engine imatrix --model <file.gguf> --text <calibration.txt> --output <imatrix.gguf> [--context N] [--chunks N] [--threads N]")
      }
      values[flag] = arguments[index + 1]
      index += 2
    }
    guard values["--text"] == nil || values["--traces"] == nil else {
      throw CoreFailure(code: "invalid_input", message: "Name --text or --traces, not both.")
    }
    guard let model = values["--model"], let text = values["--text"] ?? values["--traces"], perplexity || values["--output"] != nil else {
      throw CoreFailure(code: "invalid_input", message: "imatrix needs --model, --text (or --traces) and --output (or --perplexity with --model and --text).")
    }
    let output = values["--output"] ?? ""
    guard [model, text].allSatisfy({ $0.hasPrefix("/") }), perplexity || (output.hasPrefix("/") && output.lowercased().hasSuffix(".gguf")) else {
      throw CoreFailure(code: "invalid_input", message: "--model, --text and --output must be absolute paths; the output ends in .gguf.")
    }
    var options = Options(model: model, text: text, output: output)
    options.perplexity = perplexity
    options.traces = values["--traces"]
    func number(_ flag: String, _ range: ClosedRange<Int32>) throws -> Int32? {
      guard let raw = values[flag] else { return nil }
      guard let value = Int32(raw), range.contains(value) else {
        throw CoreFailure(code: "invalid_input", message: "\(flag) must be from \(range.lowerBound) to \(range.upperBound).")
      }
      return value
    }
    options.context = try number("--context", 32...32768) ?? options.context
    options.chunks = try number("--chunks", 1...100_000) ?? 0
    options.threads = try number("--threads", 1...256) ?? 0
    return options
  }

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    let started = Date()
    do {
      var options = try parse(arguments)
      let fileManager = FileManager.default
      var traceInfo: EngineTraceCorpus.Rendered?
      var renderedText: String?
      defer { if let renderedText { try? fileManager.removeItem(atPath: renderedText) } }
      if let traces = options.traces {
        guard let jsonl = try? String(contentsOfFile: traces, encoding: .utf8) else {
          throw CoreFailure(code: "invalid_input", message: "\(traces) could not be read.")
        }
        let rendered = EngineTraceCorpus.render(jsonl: jsonl, template: EngineTraceCorpus.template(modelPath: options.model))
        guard rendered.conversations > 0 else {
          throw CoreFailure(code: "invalid_input", message: "\(traces) holds no usable conversation: each line needs a messages list with at least one assistant turn.")
        }
        let path = (options.perplexity ? NSTemporaryDirectory() + "orvlet-traces-\(UUID().uuidString)" : options.output) + ".traces.txt"
        try rendered.text.write(toFile: path, atomically: true, encoding: .utf8)
        renderedText = path
        options.text = path
        traceInfo = rendered
      }
      guard fileManager.fileExists(atPath: options.model) else {
        throw CoreFailure(code: "model_not_found", message: "\(options.model) could not be read.")
      }
      guard fileManager.fileExists(atPath: options.text) else {
        throw CoreFailure(code: "invalid_input", message: "\(options.text) could not be read.")
      }
      if options.perplexity {
        var error = [CChar](repeating: 0, count: 1024)
        var value = 0.0
        var used: Int32 = 0
        guard lab_gguf_perplexity(options.model, options.text, options.context, options.chunks, options.threads, &value, &used, &error, error.count) == 0 else {
          throw CoreFailure(code: "failed", message: String(decoding: error.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self))
        }
        var receipt: [String: Any] = ["object": "orvlet.perplexity", "model": options.model, "text": options.traces ?? options.text,
          "context": Int(options.context), "chunks": Int(used), "perplexity": value,
          "milliseconds": Int((Date().timeIntervalSince(started) * 1000).rounded())]
        if let traceInfo { receipt["traces"] = ["conversations": traceInfo.conversations, "skipped": traceInfo.skipped, "format": traceInfo.format] }
        write(String(decoding: try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self))
        return 0
      }
      guard !fileManager.fileExists(atPath: options.output) else {
        throw CoreFailure(code: "invalid_input", message: "\(options.output) already exists; choose another name.")
      }
      let partial = options.output + ".partial"
      try? fileManager.removeItem(atPath: partial)
      var error = [CChar](repeating: 0, count: 1024)
      guard lab_gguf_imatrix(options.model, options.text, partial, options.context, options.chunks, options.threads, &error, error.count) == 0 else {
        try? fileManager.removeItem(atPath: partial)
        throw CoreFailure(code: "failed", message: String(decoding: error.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self))
      }
      try fileManager.moveItem(atPath: partial, toPath: options.output)
      let bytes = ((try? fileManager.attributesOfItem(atPath: options.output))?[.size] as? NSNumber)?.int64Value ?? 0
      var receipt: [String: Any] = [
        "object": "orvlet.imatrix", "model": options.model, "text": options.traces ?? options.text, "output": options.output,
        "context": Int(options.context), "outputBytes": bytes,
        "milliseconds": Int((Date().timeIntervalSince(started) * 1000).rounded()),
      ]
      if let traceInfo { receipt["traces"] = ["conversations": traceInfo.conversations, "skipped": traceInfo.skipped, "format": traceInfo.format] }
      write(String(decoding: try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self))
      return 0
    } catch {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] imatrix: \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }
}
