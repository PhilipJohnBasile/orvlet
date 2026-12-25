// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Dispatch
import Foundation

/// The `quant-regression` (row 1965) and `divergence-canary` (row 1966) command entry points:
/// both drive the ordinary load path with one resident model at a time and print a JSON receipt.
enum EngineRegressionCommands {
  struct Failure: Error, Sendable {
    let message: String
    let status: Int32
  }

  static func run(_ kind: String, _ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await execute(kind, arguments) { text in handle.write(Data((text + "\n").utf8)) }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  static func execute(_ kind: String, _ arguments: [String], write: @Sendable (String) -> Void) async -> Int32 {
    do {
      let parsed = try parse(kind, arguments)
      var options = EngineOptions()
      options.home = parsed.home
      options.modelsDirectory = parsed.modelsDirectory
      options.stateDirectory = parsed.stateDirectory
      options.idleUnloadSeconds = 0
      let governor = EngineGovernor()
      let host = EngineModelHost(governor: governor, options: options)
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
      switch kind {
      case "quant-regression":
        var reasoning = EngineQuantRegressionSuite.reasoningItems
        var source = "built-in"
        if let path = parsed.reasoningJSONL {
          reasoning = try EngineQuantRegressionSuite.reasoningItems(jsonl: String(decoding: try Data(contentsOf: URL(fileURLWithPath: path)), as: UTF8.self))
          source = "local-jsonl"
        }
        var receipt = try await host.quantRegressionSuite(baselineID: try require(parsed.baseline, "--baseline names the BF16 or 8-bit model"),
          quantizedID: try require(parsed.quantized, "--quantized names the quantized model"),
          reasoningItems: reasoning, maxTokens: parsed.maxTokens)
        receipt.reasoningSource = source
        if let output = parsed.output {
          try encoder.encode(receipt).write(to: URL(fileURLWithPath: output), options: .atomic)
          receipt.receiptPath = output
        }
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
        await host.shutdown()
        return 0
      case "divergence-canary":
        let transcript = try await recordedTranscript(parsed)
        var receipt = try await host.divergenceCanary(
          baseline: .init(label: "baseline", modelID: try require(parsed.baseline, "--baseline names the BF16 or 8-bit model"),
            kvPrecision: parsed.baselineKVPrecision, contextTokens: parsed.contextTokens),
          candidate: .init(label: "candidate", modelID: try require(parsed.quantized, "--quantized names the quantized model"),
            kvPrecision: parsed.candidateKVPrecision, contextTokens: parsed.contextTokens),
          transcript: transcript, maxTokens: parsed.maxTokens)
        if let output = parsed.output {
          try encoder.encode(receipt).write(to: URL(fileURLWithPath: output), options: .atomic)
          receipt.receiptPath = output
        }
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
        await host.shutdown()
        return 0
      case "kv-needle":
        let receipt = try await host.qualifyInt8KV(
          try require(parsed.model, "--model names the checkpoint to test"),
          contextTokens: parsed.contextTokens ?? NativeInt8KVQualification.needleContextTokens)
        if let output = parsed.output {
          try encoder.encode(receipt).write(to: URL(fileURLWithPath: output), options: .atomic)
        }
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
        await host.shutdown()
        return receipt.passed ? 0 : 1
      default:
        throw Failure(message: "Unknown regression command \(kind).", status: 2)
      }
    } catch let failure as Failure {
      try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine \(kind): \(failure.message)\n".utf8))
      return failure.status
    } catch {
      try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine \(kind): \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }

  struct Parsed {
    var home: String?
    var modelsDirectory: String?
    var stateDirectory: String?
    var model: String?
    var baseline: String?
    var quantized: String?
    var contextTokens: Int?
    var maxTokens = 96
    var reasoningJSONL: String?
    var transcriptPath: String?
    var transcriptTokens = 8_192
    var transcriptSeed: UInt64 = 1966
    var baselineKVPrecision: KVCachePrecision = .float16
    var candidateKVPrecision: KVCachePrecision = .float16
    var output: String?
  }

  static func parse(_ kind: String, _ arguments: [String]) throws -> Parsed {
    var parsed = Parsed()
    var index = 0
    func value() throws -> String {
      index += 1
      guard index < arguments.count else { throw Failure(message: "\(arguments[index - 1]) needs a value.", status: 2) }
      return arguments[index]
    }
    func number() throws -> Int {
      let text = try value()
      guard let number = Int(text) else { throw Failure(message: "\(arguments[index - 1]) needs a number, not \(text).", status: 2) }
      return number
    }
    while index < arguments.count {
      switch arguments[index] {
      case "--home": parsed.home = try value()
      case "--models-dir": parsed.modelsDirectory = try value()
      case "--state-dir": parsed.stateDirectory = try value()
      case "--model": parsed.model = try value()
      case "--baseline": parsed.baseline = try value()
      case "--quantized": parsed.quantized = try value()
      case "--context": parsed.contextTokens = try number()
      case "--max-tokens": parsed.maxTokens = try number()
      case "--reasoning-jsonl": parsed.reasoningJSONL = try value()
      case "--transcript": parsed.transcriptPath = try value()
      case "--transcript-tokens": parsed.transcriptTokens = try number()
      case "--seed":
        let text = try value()
        guard let seed = UInt64(text) else { throw Failure(message: "--seed needs a non-negative integer, not \(text).", status: 2) }
        parsed.transcriptSeed = seed
      case "--baseline-kv-bits", "--candidate-kv-bits":
        let flag = arguments[index]
        let bits = try number()
        guard let precision = KVCachePrecision.allCases.first(where: { $0.bits == bits }) else {
          throw Failure(message: "\(flag) must be 16, 8 or 4.", status: 2)
        }
        if flag == "--baseline-kv-bits" { parsed.baselineKVPrecision = precision } else { parsed.candidateKVPrecision = precision }
      case "--output": parsed.output = try value()
      default:
        throw Failure(message: "Unknown option \(arguments[index]).", status: 2)
      }
      index += 1
    }
    if kind == "kv-needle" {
      if parsed.model == nil { throw Failure(message: "Name the checkpoint with --model.", status: 2) }
    } else if kind == "quant-regression" {
      guard parsed.baseline != nil, parsed.quantized != nil else {
        throw Failure(message: "Name both --baseline and --quantized models.", status: 2)
      }
    } else {
      guard parsed.baseline != nil, parsed.quantized != nil else {
        throw Failure(message: "Name both --baseline and --quantized models.", status: 2)
      }
    }
    return parsed
  }

  /// The replayed transcript: a recorded JSON file when named, otherwise a deterministic one at
  /// the requested token target measured with the baseline model's own tokenizer.
  static func recordedTranscript(_ parsed: Parsed) async throws -> EngineToolCallDivergenceCanary.Transcript {
    if let path = parsed.transcriptPath {
      let data = try Data(contentsOf: URL(fileURLWithPath: path))
      return try JSONDecoder().decode(EngineToolCallDivergenceCanary.Transcript.self, from: data)
    }
    var options = EngineOptions()
    options.home = parsed.home
    options.modelsDirectory = parsed.modelsDirectory
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(), options: options)
    defer { Task { await host.shutdown() } }
    let catalog = await host.models()
    guard let entry = catalog.first(where: { $0.id == parsed.baseline || $0.id.hasPrefix((parsed.baseline ?? "") + "/") }),
      let tokenizer = try? await NativeMLXTokenizerLoader().load(from: URL(fileURLWithPath: entry.path)) as? NativeMLXTokenizer else {
      throw Failure(message: "The baseline model's tokenizer could not be loaded to size the transcript.", status: 1)
    }
    return EngineToolCallDivergenceCanary.transcript(seed: parsed.transcriptSeed, targetTokens: parsed.transcriptTokens,
      tokenCount: { tokenizer.encode(text: $0, addSpecialTokens: false).count })
  }

  static func require(_ value: String?, _ message: String) throws -> String {
    guard let value else { throw Failure(message: message, status: 2) }
    return value
  }

  static func fail(_ message: String, status: Int32) -> Never {
    try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: \(message)\n".utf8))
    exit(status)
  }
}
