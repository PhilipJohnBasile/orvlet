// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// `orvlet-engine bench --model <id> --flash-attention compare` (specs/metal-flash-attention-toggle.md):
/// loads the model once per flash-attention setting (off, on, auto) with otherwise identical load
/// settings, records the kernel each setting actually ran, checks the greedy answer to one fixed
/// prompt against the unfused `off` reference, and benchmarks speed and memory. A setting the runtime
/// refuses is recorded with its error, not skipped. The receipt holds numbers, settings and the
/// refusal text; it holds no prompt or answer.
enum EngineFlashAttentionComparison {
  struct Mode: Codable, Sendable, Equatable {
    let flashAttention: String
    let accepted: Bool
    var error: String? = nil
    var attentionKernel: NativeAttentionKernel? = nil
    /// The greedy answer to the fixed correctness prompt: its tokens and characters, and how many
    /// leading characters equal the reference answer's. `identicalToReference` is true when the whole
    /// answer matches. Text is compared because output token IDs are captured only on serial MLX.
    var outputTokens: Int? = nil
    var outputCharacters: Int? = nil
    var matchingPrefixCharacters: Int? = nil
    var identicalToReference: Bool? = nil
    var benchmark: EngineBenchmark.Summary? = nil
  }

  struct Receipt: Codable, Sendable, Equatable {
    var object = "orvlet.flash-attention-comparison"
    let version: String
    let createdAt: String
    let machine: EngineBenchmark.Receipt.Machine
    let model: String
    let format: String?
    let settings: EngineBenchmark.Receipt.RunSettings
    /// The setting the others are checked against: `off`, the unfused path, when it loads.
    let reference: String?
    let modes: [Mode]
  }

  static let order: [NativeFlashAttention] = [.off, .on, .auto]
  static let correctnessPrompt = "List the first twelve prime numbers, separated by commas, then name the largest one."

  /// Length of the common prefix of two sequences.
  static func matchingPrefix<Element: Equatable>(_ a: [Element], _ b: [Element]) -> Int {
    zip(a, b).prefix { $0 == $1 }.count
  }

  static func run(host: EngineModelHost, model: String, base: NativeLoadProfile,
    settings raw: EngineBenchmark.Settings) async throws -> Receipt {
    var settings = try raw.validated()
    settings.followUp = false
    var modes: [Mode] = []
    var referenceAnswer: [Character]?
    var reference: String?
    var format: String?
    for setting in order {
      var profile = base
      profile.flashAttention = setting == .auto ? nil : setting
      do {
        let status = try await host.load(model, profile: profile)
        format = format ?? status.model?.format
      } catch {
        modes.append(Mode(flashAttention: setting.rawValue, accepted: false, error: LocalModelServer.message(for: error)))
        continue
      }
      var mode = Mode(flashAttention: setting.rawValue, accepted: true)
      mode.attentionKernel = await host.status().model?.attentionKernel
      let measured = try await EngineBenchmark.measure(host: host, model: model,
        messages: [.init(role: .user, content: correctnessPrompt)], maxTokens: min(settings.maxTokens, 64))
      guard measured.run.cachedTokens == 0 else {
        throw CoreFailure(code: "provider_failure", message:
          "The correctness prompt reused a prompt cache from another setting; the comparison would not measure this kernel.")
      }
      let answer = Array(measured.text)
      mode.outputTokens = measured.run.outputTokens
      mode.outputCharacters = answer.count
      if let referenceAnswer {
        let prefix = matchingPrefix(answer, referenceAnswer)
        mode.matchingPrefixCharacters = prefix
        mode.identicalToReference = answer == referenceAnswer
      } else {
        referenceAnswer = answer; reference = setting.rawValue
        mode.matchingPrefixCharacters = answer.count; mode.identicalToReference = true
      }
      mode.benchmark = try await EngineBenchmark.run(host: host, model: model, settings: settings).summary
      modes.append(mode)
    }
    let formatter = ISO8601DateFormatter()
    return Receipt(version: OrvletEngineMain.version, createdAt: formatter.string(from: Date()),
      machine: .init(chip: EngineBenchmark.chip(), memoryBytes: ProcessInfo.processInfo.physicalMemory,
        osVersion: ProcessInfo.processInfo.operatingSystemVersionString,
        gpu: EngineSystemMemory.device?.name, gpuFamily: EngineBenchmark.gpuFamily()),
      model: model, format: format,
      settings: .init(promptTokens: settings.promptTokens, maxTokens: settings.maxTokens, runs: settings.runs,
        temperature: 0, followUp: false, task: settings.task),
      reference: reference, modes: modes)
  }

  static func encoded(_ receipt: Receipt) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    return try encoder.encode(receipt)
  }
}
