// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation

/// `orvlet-engine compare --reference <reference.gguf> --candidate <candidate.gguf> (--text <held-out.txt> | --traces <held-out.jsonl>)
///   [--context N] [--chunks N] [--threads N]`
/// (specs/orvlet-engine-imatrix-quantization-row-2805.md, "Calibrating on your own traces"): loads both files and reports the mean
/// KL divergence of the reference from the candidate, each one's perplexity and next-token task score, and how often their top-1
/// tokens agree, on text neither calibration used. No control channel, no network; one JSON receipt goes to stdout.
enum EngineCompareCommand {
  static let usage = "Usage: orvlet-engine compare --reference <reference.gguf> --candidate <candidate.gguf> (--text <held-out.txt> | --traces <held-out.jsonl>) [--context N] [--chunks N] [--threads N]"

  struct Options: Equatable {
    var reference: String
    var candidate: String
    var text: String?
    var traces: String?
    var context: Int32 = 512
    var chunks: Int32 = 0
    var threads: Int32 = 0
  }

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      guard ["--reference", "--candidate", "--text", "--traces", "--context", "--chunks", "--threads"].contains(flag), index + 1 < arguments.count else {
        throw CoreFailure(code: "invalid_input", message: usage)
      }
      guard values[flag] == nil else { throw CoreFailure(code: "invalid_input", message: "\(flag) is given once.") }
      values[flag] = arguments[index + 1]
      index += 2
    }
    guard let reference = values["--reference"], let candidate = values["--candidate"] else {
      throw CoreFailure(code: "invalid_input", message: usage)
    }
    guard (values["--text"] == nil) != (values["--traces"] == nil) else {
      throw CoreFailure(code: "invalid_input", message: "Name one held-out file with --text or --traces.")
    }
    guard reference.hasPrefix("/"), candidate.hasPrefix("/") else {
      throw CoreFailure(code: "invalid_input", message: "--reference and --candidate must be absolute paths.")
    }
    var options = Options(reference: reference, candidate: candidate, text: values["--text"], traces: values["--traces"])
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
        let rendered = EngineTraceCorpus.render(jsonl: jsonl, template: EngineTraceCorpus.template(modelPath: options.reference))
        guard rendered.conversations > 0 else {
          throw CoreFailure(code: "invalid_input", message: "\(traces) holds no usable conversation: each line needs a messages list with at least one assistant turn.")
        }
        let path = NSTemporaryDirectory() + "orvlet-compare-\(UUID().uuidString).txt"
        try rendered.text.write(toFile: path, atomically: true, encoding: .utf8)
        renderedText = path
        options.text = path
        traceInfo = rendered
      }
      guard let text = options.text else { throw CoreFailure(code: "invalid_input", message: usage) }
      for path in [options.reference, options.candidate, text] where !fileManager.fileExists(atPath: path) {
        throw CoreFailure(code: "model_not_found", message: "\(path) could not be read.")
      }
      var kl = 0.0, referenceNLL = 0.0, candidateNLL = 0.0, referenceTask = 0.0, candidateTask = 0.0, agreement = 0.0
      var used: Int32 = 0
      var error = [CChar](repeating: 0, count: 1024)
      guard lab_gguf_compare(options.reference, options.candidate, text, options.context, options.chunks, options.threads,
        &kl, &referenceNLL, &candidateNLL, &referenceTask, &candidateTask, &agreement, &used, &error, error.count) == 0 else {
        throw CoreFailure(code: "failed", message: String(decoding: error.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self))
      }
      var receipt: [String: Any] = [
        "object": "orvlet.compare", "reference": options.reference, "candidate": options.candidate,
        "text": options.traces ?? text, "context": Int(options.context), "chunks": Int(used),
        "kl": kl, "referencePerplexity": exp(referenceNLL), "candidatePerplexity": exp(candidateNLL),
        "referenceTaskScore": referenceTask, "candidateTaskScore": candidateTask, "top1Agreement": agreement,
        "task": "next-token top-1 accuracy on held-out text",
        "milliseconds": Int((Date().timeIntervalSince(started) * 1000).rounded()),
      ]
      if let traceInfo { receipt["traces"] = ["conversations": traceInfo.conversations, "skipped": traceInfo.skipped, "format": traceInfo.format] }
      write(String(decoding: try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self))
      return 0
    } catch {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] compare: \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }
}
