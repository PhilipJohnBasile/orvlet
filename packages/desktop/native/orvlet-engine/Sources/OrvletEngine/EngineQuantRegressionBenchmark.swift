// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 1965's receipt: per-suite and overall pass rates with Wilson 95% intervals for a quantized
/// artifact and its baseline, measured through the ordinary load and completion path. Numbers and
/// model identities only — never prompt or answer text.
struct QuantRegressionReceipt: Codable, Sendable, Equatable {
  struct Variant: Codable, Sendable, Equatable {
    let modelId: String
    let quantization: String?
    let weightsBytes: Int64
    let contextTokens: Int
  }

  struct SuiteOutcome: Codable, Sendable, Equatable {
    let suite: String
    let items: Int
    let baseline: EnginePassRate
    let quantized: EnginePassRate
    let comparison: EngineRateComparison
  }

  var object = "orvlet.quant-regression-suite"
  let version: String
  let createdAt: String
  let machine: EngineBenchmark.Receipt.Machine
  let temperature: Double
  let baseline: Variant
  let quantized: Variant
  let suites: [SuiteOutcome]
  let overall: SuiteOutcome
  var reasoningSource: String
  var receiptPath: String? = nil
}

extension EngineModelHost {
  /// Runs every suite over one loaded model at temperature 0 and returns the per-suite pass counts.
  /// `maxTokens` caps each answer; tool items use the engine's own tool protocol.
  func quantRegressionScores(model: String, reasoningItems: [EngineQuantRegressionSuite.ReasoningItem],
    maxTokens: Int) async throws -> (reasoning: Int, reasoningTotal: Int, instruction: Int, instructionTotal: Int,
    terminal: Int, terminalTotal: Int) {
    var reasoningPassed = 0
    for item in reasoningItems {
      let answer = try await complete(model: model, request: .init(
        messages: [.init(role: .user, content: item.prompt)], tools: [], toolChoice: .none,
        parallelTools: true, maxTokens: maxTokens, temperature: 0))
      if item.isPassed(by: answer.text) { reasoningPassed += 1 }
    }
    var instructionPassed = 0
    for item in EngineQuantRegressionSuite.instructionItems {
      let answer = try await complete(model: model, request: .init(
        messages: [.init(role: .user, content: item.prompt)], tools: [], toolChoice: .none,
        parallelTools: true, maxTokens: maxTokens, temperature: 0))
      if item.isPassed(by: answer.text) { instructionPassed += 1 }
    }
    var terminalPassed = 0
    for item in EngineQuantRegressionSuite.terminalItems {
      // `.auto`, not `.required`: a model that answers instead of calling fails the item. Only a
      // refused tool call is caught — any other failure still aborts the run.
      let answer: LocalChatCompletion?
      do {
        answer = try await complete(model: model, request: .init(
          messages: [.init(role: .user, content: item.instruction)],
          tools: item.tools.map(\.definition), toolChoice: .auto, parallelTools: false,
          maxTokens: maxTokens, temperature: 0))
      } catch let failure as CoreFailure where failure.code == "provider_failure" {
        answer = nil
      }
      if item.isPassed(call: answer?.toolCalls.first) { terminalPassed += 1 }
    }
    return (reasoningPassed, reasoningItems.count, instructionPassed,
      EngineQuantRegressionSuite.instructionItems.count, terminalPassed, EngineQuantRegressionSuite.terminalItems.count)
  }

  /// Measures a quantized artifact against its baseline through the ordinary load path, one model
  /// resident at a time (unload between), and reports per-suite and overall Wilson 95% intervals.
  func quantRegressionSuite(baselineID: String, quantizedID: String,
    reasoningItems: [EngineQuantRegressionSuite.ReasoningItem], maxTokens: Int = 96) async throws -> QuantRegressionReceipt {
    let catalog = await models()
    func entry(_ id: String) throws -> EngineCatalogEntry {
      guard let found = catalog.first(where: { $0.id == id || $0.id.hasPrefix(id + "/") }) else {
        throw CoreFailure(code: "model_not_found", message: "No local model named \(id).")
      }
      return found
    }
    let baselineEntry = try entry(baselineID)
    let quantizedEntry = try entry(quantizedID)
    let formatter = ISO8601DateFormatter()
    func measure(_ candidate: EngineCatalogEntry) async throws -> (scores: (reasoning: Int, reasoningTotal: Int,
      instruction: Int, instructionTotal: Int, terminal: Int, terminalTotal: Int), variant: QuantRegressionReceipt.Variant) {
      _ = try await unload()
      _ = try await load(candidate.id)
      guard let resident = await status().model, resident.id == candidate.id else {
        throw CoreFailure(code: "provider_changed", message: "The measured model did not stay loaded.")
      }
      let scores = try await quantRegressionScores(model: candidate.id, reasoningItems: reasoningItems, maxTokens: maxTokens)
      let variant = QuantRegressionReceipt.Variant(modelId: candidate.id, quantization: candidate.quantization,
        weightsBytes: candidate.sizeBytes, contextTokens: resident.contextTokens)
      return (scores, variant)
    }
    do {
      let baseline = try await measure(baselineEntry)
      let quantized = try await measure(quantizedEntry)
      _ = try await unload()
      func outcome(_ suite: String, _ baselinePassed: Int, _ baselineTotal: Int, _ quantizedPassed: Int, _ quantizedTotal: Int) throws
        -> QuantRegressionReceipt.SuiteOutcome {
        .init(suite: suite, items: baselineTotal,
          baseline: try EnginePassRate.measure(passed: baselinePassed, total: baselineTotal),
          quantized: try EnginePassRate.measure(passed: quantizedPassed, total: quantizedTotal),
          comparison: .compare(baseline: try EnginePassRate.measure(passed: baselinePassed, total: baselineTotal),
            candidate: try EnginePassRate.measure(passed: quantizedPassed, total: quantizedTotal)))
      }
      let suites = [
        try outcome("reasoning", baseline.scores.reasoning, baseline.scores.reasoningTotal,
          quantized.scores.reasoning, quantized.scores.reasoningTotal),
        try outcome("instruction-following", baseline.scores.instruction, baseline.scores.instructionTotal,
          quantized.scores.instruction, quantized.scores.instructionTotal),
        try outcome("terminal", baseline.scores.terminal, baseline.scores.terminalTotal,
          quantized.scores.terminal, quantized.scores.terminalTotal),
      ]
      let overall = try outcome("overall",
        baseline.scores.reasoning + baseline.scores.instruction + baseline.scores.terminal,
        baseline.scores.reasoningTotal + baseline.scores.instructionTotal + baseline.scores.terminalTotal,
        quantized.scores.reasoning + quantized.scores.instruction + quantized.scores.terminal,
        quantized.scores.reasoningTotal + quantized.scores.instructionTotal + quantized.scores.terminalTotal)
      return QuantRegressionReceipt(version: OrvletEngineMain.version,
        createdAt: formatter.string(from: Date()),
        machine: .init(chip: EngineBenchmark.chip(), memoryBytes: ProcessInfo.processInfo.physicalMemory,
          osVersion: ProcessInfo.processInfo.operatingSystemVersionString),
        temperature: 0, baseline: baseline.variant, quantized: quantized.variant,
        suites: suites, overall: overall, reasoningSource: "built-in")
    } catch {
      _ = try? await unload()
      throw error
    }
  }
}
