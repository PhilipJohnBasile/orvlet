// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Tokenizers

/// Row 2768 (specs/orvlet-engine-learned-precision-row-2768.md): per-layer mixed precision learned from measured
/// sensitivity, written as a `quantize-mlx --recipe` file, and a held-out KL evaluation of finished builds against the
/// full-precision model.
enum EngineLearnedPrecision {
  static let groupSize = 64
  /// Bits per weight added by the fp16 scale and bias of each 64-weight group.
  static let overheadBits = 32.0 / Double(groupSize)

  struct Curve: Codable, Equatable, Sendable {
    let group: String
    let weights: Int
    /// Mean KL(reference || quantized) by width, monotone non-increasing in width.
    var kl: [Int: Double]
  }

  struct Plan: Codable, Equatable, Sendable {
    var bitsByGroup: [String: Int]
    var averageBits: Double
    var predictedKL: Double
    var bytes: Double
  }

  static func bytes(weights: Int, bits: Int) -> Double { Double(weights) * (Double(bits) + overheadBits) / 8 }

  /// A wider width never reports more error than a narrower one; measurement noise is clamped away.
  static func monotone(_ kl: [Int: Double]) -> [Int: Double] {
    var result: [Int: Double] = [:]
    var best = Double.infinity
    for bits in kl.keys.sorted() {
      best = min(best, kl[bits]!)
      result[bits] = best
    }
    return result
  }

  /// The group of a module path: `layers.<n>.<block>` (for example `layers.12.mlp`), or nil for a module outside the
  /// layer stack.
  static func groupID(_ path: String) -> String? {
    let parts = path.split(separator: ".").map(String.init)
    guard let index = parts.firstIndex(of: "layers"), index + 2 < parts.count, Int(parts[index + 1]) != nil else { return nil }
    return "layers.\(parts[index + 1]).\(parts[index + 2])"
  }

  /// Greedy knapsack: start narrow, take the best KL reduction per added byte until the budget is spent.
  /// `fixedWeights` are quantized at `fixedBits` outside the search and count against the budget.
  static func allocate(curves: [Curve], candidates: [Int], budgetBits: Double, fixedWeights: Int = 0, fixedBits: Int = 8) throws -> Plan {
    let widths = candidates.sorted()
    guard let narrow = widths.first, !curves.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "Learned precision needs at least one candidate width and one measured group.")
    }
    let curves = curves.sorted { $0.group < $1.group }
    for curve in curves where !widths.allSatisfy({ curve.kl[$0] != nil }) {
      throw CoreFailure(code: "invalid_input", message: "\(curve.group) has no measurement for every candidate width.")
    }
    let totalWeights = curves.reduce(fixedWeights) { $0 + $1.weights }
    let budgetBytes = Double(totalWeights) * budgetBits / 8
    var spent = bytes(weights: fixedWeights, bits: fixedBits)
    var chosen: [String: Int] = [:]
    for curve in curves {
      chosen[curve.group] = narrow
      spent += bytes(weights: curve.weights, bits: narrow)
    }
    guard spent <= budgetBytes + 1e-6 else {
      throw CoreFailure(code: "invalid_input", message: "A \(narrow)-bit floor already needs \(String(format: "%.2f", spent * 8 / Double(totalWeights))) bits per weight, over the \(budgetBits) budget.")
    }
    let byGroup = Dictionary(uniqueKeysWithValues: curves.map { ($0.group, $0) })
    while true {
      var best: (group: String, bits: Int, ratio: Double, cost: Double)?
      for curve in curves {
        let current = chosen[curve.group]!
        for bits in widths where bits > current {
          let gain = curve.kl[current]! - curve.kl[bits]!
          let cost = bytes(weights: curve.weights, bits: bits) - bytes(weights: curve.weights, bits: current)
          guard gain > 0, cost > 0, spent + cost <= budgetBytes + 1e-6 else { continue }
          let ratio = gain / cost
          if best == nil || ratio > best!.ratio { best = (curve.group, bits, ratio, cost) }
        }
      }
      guard let step = best else { break }
      chosen[step.group] = step.bits
      spent += step.cost
    }
    let predicted = curves.reduce(0.0) { $0 + byGroup[$1.group]!.kl[chosen[$1.group]!]! }
    return Plan(bitsByGroup: chosen, averageBits: spent * 8 / Double(totalWeights), predictedKL: predicted, bytes: spent)
  }

  /// A `quantize-mlx --recipe` document for a plan.
  static func recipe(plan: Plan, narrowest: Int) -> [String: Any] {
    var rules: [[String: Any]] = [
      // Vision and audio towers are outside the measured layer stack; their widths need not divide the group size.
      ["pattern": "*visual*", "keep": true],
      ["pattern": "*lm_head", "bits": 8, "group_size": groupSize],
      ["pattern": "*embed_tokens", "bits": 8, "group_size": groupSize],
    ]
    for group in plan.bitsByGroup.keys.sorted() {
      rules.append(["pattern": "*\(group).*", "bits": plan.bitsByGroup[group]!, "group_size": groupSize])
    }
    return ["default": ["bits": narrowest, "group_size": groupSize], "rules": rules]
  }

  // MARK: Text to token batches

  /// Packs the text lines into `chunks` batches of `tokens` tokens (the stream wraps if it is short).
  static func chunks(text: String, tokenizer: any Tokenizers.Tokenizer, tokens: Int, chunks count: Int, skip: Int = 0) throws -> MLXArray {
    let lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    var stream: [Int32] = []
    for line in lines { stream += tokenizer.encode(text: line, addSpecialTokens: false).map(Int32.init) }
    let needed = (count + skip) * tokens
    guard stream.count >= tokens else {
      throw CoreFailure(code: "invalid_input", message: "The text has \(stream.count) tokens; at least \(tokens) are needed for one chunk.")
    }
    var cursor = 0
    while stream.count < needed { stream.append(stream[cursor % stream.count]); cursor += 1 }
    var rows: [MLXArray] = []
    for index in 0..<count {
      let start = (index + skip) * tokens
      rows.append(MLXArray(Array(stream[start..<start + tokens])))
    }
    return stacked(rows, axis: 0)
  }

  static func logProbabilities(_ model: any LanguageModel, _ batch: MLXArray) -> MLXArray {
    let logits = model(batch, cache: nil).asType(.float32)
    let result = logits - logSumExp(logits, axis: -1, keepDims: true)
    eval(result)
    return result
  }

  /// Mean over positions of KL(reference || candidate).
  static func meanKL(reference: MLXArray, candidate: MLXArray) -> Double {
    let divergence = (exp(reference) * (reference - candidate)).sum(axis: -1).mean()
    return Double(divergence.item(Float.self))
  }

  static func top1Agreement(reference: MLXArray, candidate: MLXArray) -> Double {
    Double((reference.argMax(axis: -1) .== candidate.argMax(axis: -1)).asType(.float32).mean().item(Float.self))
  }

  /// Mean negative log-likelihood of each next token in the batch.
  static func nll(_ logProbabilities: MLXArray, _ batch: MLXArray) -> Double {
    let predicted = logProbabilities[0..., ..<(batch.dim(1) - 1), 0...]
    let target = batch[0..., 1...][.ellipsis, .newAxis]
    return Double((-takeAlong(predicted, target, axis: -1)).mean().item(Float.self))
  }

  // MARK: Learn

  struct LearnReceipt: Encodable {
    let object = "orvlet.quantize-mlx-learn"
    let input: String
    let recipe: String
    let groups: Int
    let candidates: [Int]
    let budgetBits: Double
    let averageBits: Double
    let predictedKL: Double
    let widthHistogram: [String: Int]
    let milliseconds: Int
  }

  static func learn(input: URL, calibration: URL, budgets: [Double], candidates: [Int], tokens: Int, chunkCount: Int,
    recipeOutput: URL, report: URL?) async throws -> [LearnReceipt] {
    let started = Date()
    let (data, object, modelType) = try EngineMLXQuantizeCommand.checkSource(input)
    guard object["quantization"] == nil, object["quantization_config"] == nil else {
      throw CoreFailure(code: "unavailable_capability", message: "Learn precision from an unquantized model.")
    }
    guard candidates.count >= 2, candidates.allSatisfy({ EngineMLXQuantizeCommand.bitChoices.contains($0) }) else {
      throw CoreFailure(code: "invalid_input", message: "--candidates needs two or more of 2, 3, 4, 5, 6, 8.")
    }
    guard let text = try? String(contentsOf: calibration, encoding: .utf8) else {
      throw CoreFailure(code: "invalid_input", message: "\(calibration.path) is not a readable UTF-8 text file.")
    }
    let model = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: modelType)
    try await loadWeights(modelDirectory: input, model: model)
    eval(model)
    let tokenizer = try await AutoTokenizer.from(modelFolder: input)
    let batch = try chunks(text: text, tokenizer: tokenizer, tokens: tokens, chunks: chunkCount)
    let reference = logProbabilities(model, batch)

    struct Member { let path: String; let module: Module; let weights: Int }
    var members: [String: [Member]] = [:]
    var fixedWeights = 0
    for (path, module) in model.leafModules().flattened().sorted(by: { $0.0 < $1.0 }) {
      let weight: MLXArray
      if let linear = module as? Linear { weight = linear.weight }
      else if let embedding = module as? Embedding { weight = embedding.weight }
      else { continue }
      guard weight.ndim == 2, weight.dim(-1) % groupSize == 0 else { continue }
      let count = weight.shape.reduce(1, *)
      if let group = groupID(path) { members[group, default: []].append(Member(path: path, module: module, weights: count)) }
      else { fixedWeights += count }
    }
    guard !members.isEmpty else { throw CoreFailure(code: "invalid_input", message: "No layer-stack linear can be quantized with group size \(groupSize).") }

    // Sensitivity sweeps are long; each finished group is checkpointed so an interrupted run resumes.
    let checkpoint = recipeOutput.deletingPathExtension().appendingPathExtension("curves-checkpoint.json")
    var saved: [String: [String: Double]] = [:]
    if let data = try? Data(contentsOf: checkpoint),
       let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       object["tokens"] as? Int == tokens, object["chunks"] as? Int == chunkCount, (object["candidates"] as? [Int]) == candidates,
       let groups = object["groups"] as? [String: [String: Double]] { saved = groups }
    var curves: [Curve] = []
    for group in members.keys.sorted() {
      let list = members[group]!
      if let done = saved[group], done.count == candidates.count {
        curves.append(Curve(group: group, weights: list.reduce(0) { $0 + $1.weights },
          kl: monotone(Dictionary(uniqueKeysWithValues: done.compactMap { entry in Int(entry.key).map { ($0, entry.value) } }))))
        continue
      }
      var kl: [Int: Double] = [:]
      for bits in candidates {
        let replacements: [(String, Module)] = try list.map { member in
          guard let quantized = quantizeSingle(layer: member.module, groupSize: groupSize, bits: bits, mode: .affine) else {
            throw CoreFailure(code: "invalid_input", message: "Could not quantize \(member.path) at \(bits) bits.")
          }
          return (member.path, quantized)
        }
        try EngineOQQuantizer.replaceModules(in: model, replacements)
        kl[bits] = meanKL(reference: reference, candidate: logProbabilities(model, batch))
        try EngineOQQuantizer.replaceModules(in: model, list.map { ($0.path, $0.module) })
      }
      curves.append(Curve(group: group, weights: list.reduce(0) { $0 + $1.weights }, kl: monotone(kl)))
      saved[group] = Dictionary(uniqueKeysWithValues: kl.map { (String($0.key), $0.value) })
      let document: [String: Any] = ["tokens": tokens, "chunks": chunkCount, "candidates": candidates, "groups": saved]
      if let data = try? JSONSerialization.data(withJSONObject: document) { try? data.write(to: checkpoint, options: .atomic) }
      FileHandle.standardError.write(Data("orvlet-engine: learn \(saved.count)/\(members.count) groups measured\n".utf8))
    }

    var receipts: [LearnReceipt] = []
    var reports: [[String: Any]] = []
    for budgetBits in budgets {
      let plan = try allocate(curves: curves, candidates: candidates, budgetBits: budgetBits, fixedWeights: fixedWeights)
      let narrowest = candidates.min()!
      let target = budgets.count == 1 ? recipeOutput
        : recipeOutput.deletingPathExtension().appendingPathExtension("\(budgetBits).json")
      try JSONSerialization.data(withJSONObject: recipe(plan: plan, narrowest: narrowest), options: [.prettyPrinted, .sortedKeys])
        .write(to: target)
      reports.append(["budgetBits": budgetBits, "recipe": target.path, "averageBits": plan.averageBits,
        "predictedKL": plan.predictedKL, "bytes": plan.bytes, "bitsByGroup": plan.bitsByGroup])
      var histogram: [String: Int] = [:]
      for bits in plan.bitsByGroup.values { histogram[String(bits), default: 0] += 1 }
      receipts.append(LearnReceipt(input: input.path, recipe: target.path, groups: curves.count, candidates: candidates, budgetBits: budgetBits,
        averageBits: plan.averageBits, predictedKL: plan.predictedKL, widthHistogram: histogram,
        milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded())))
    }
    if let report {
      let document: [String: Any] = [
        "object": "orvlet.learned-precision-report", "input": input.path, "fixedWeights": fixedWeights,
        "tokens": tokens, "chunks": chunkCount, "plans": reports,
        "curves": curves.map { ["group": $0.group, "weights": $0.weights, "kl": Dictionary(uniqueKeysWithValues: $0.kl.map { (String($0.key), $0.value) })] },
      ]
      try JSONSerialization.data(withJSONObject: document, options: [.prettyPrinted, .sortedKeys]).write(to: report)
    }
    return receipts
  }

  // MARK: KL evaluation

  struct BuildQuality: Encodable {
    let folder: String
    let bytes: Int64
    let meanKL: Double
    let top1Agreement: Double
    let nll: Double
  }

  struct EvalReceipt: Encodable {
    let object = "orvlet.quantize-mlx-kl-eval"
    let reference: String
    let referenceNLL: Double
    let tokens: Int
    let builds: [BuildQuality]
  }

  static func folderBytes(_ folder: URL) -> Int64 {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
    return names.filter { $0.hasSuffix(".safetensors") }.reduce(0) { total, name in
      let url = folder.appendingPathComponent(name).resolvingSymlinksInPath()
      return total + (((try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber)?.int64Value ?? 0)
    }
  }

  static func evaluate(reference input: URL, heldout: URL, candidates: [URL], tokens: Int, chunkCount: Int) async throws -> EvalReceipt {
    let (data, _, modelType) = try EngineMLXQuantizeCommand.checkSource(input)
    guard let text = try? String(contentsOf: heldout, encoding: .utf8) else {
      throw CoreFailure(code: "invalid_input", message: "\(heldout.path) is not a readable UTF-8 text file.")
    }
    let tokenizer = try await AutoTokenizer.from(modelFolder: input)
    let batch = try chunks(text: text, tokenizer: tokenizer, tokens: tokens, chunks: chunkCount)
    let referenceProbabilities: MLXArray
    do {
      let model = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: modelType)
      try await loadWeights(modelDirectory: input, model: model)
      eval(model)
      referenceProbabilities = logProbabilities(model, batch)
    }
    MLX.Memory.clearCache()
    var builds: [BuildQuality] = []
    for folder in candidates {
      let configuration = try Data(contentsOf: folder.appendingPathComponent("config.json"))
      let base = try JSONDecoder().decode(BaseConfiguration.self, from: configuration)
      let model = try await LLMTypeRegistry.shared.createModel(configuration: configuration, modelType: modelType)
      try await loadWeights(modelDirectory: folder, model: model, perLayerQuantization: base.perLayerQuantization)
      eval(model)
      let probabilities = logProbabilities(model, batch)
      builds.append(BuildQuality(folder: folder.path, bytes: folderBytes(folder),
        meanKL: meanKL(reference: referenceProbabilities, candidate: probabilities),
        top1Agreement: top1Agreement(reference: referenceProbabilities, candidate: probabilities),
        nll: nll(probabilities, batch)))
      MLX.Memory.clearCache()
    }
    return EvalReceipt(reference: input.path, referenceNLL: nll(referenceProbabilities, batch), tokens: tokens * chunkCount, builds: builds)
  }

  // MARK: Command

  static func run(_ arguments: [String], write: @Sendable (String) -> Void) async -> Int32 {
    let usage = "Usage: orvlet-engine quantize-mlx --learn --input <folder> --calibration <file> --budget-bits <n> --output <recipe.json> [--report <file>] [--candidates 3,4,6,8] [--chunk-tokens N] [--chunks N] | --kl-eval --input <folder> --heldout <file> --candidate <folder>... --output <report.json> [--chunk-tokens N] [--chunks N]"
    var values: [String: String] = [:]
    var candidateFolders: [String] = []
    var flags = Array(arguments.dropFirst())
    while !flags.isEmpty {
      let flag = flags.removeFirst()
      guard flag.hasPrefix("--"), !flags.isEmpty else { write(#"{"event":"error","message":"\#(usage)"}"#); return 1 }
      let value = flags.removeFirst()
      if flag == "--candidate" { candidateFolders.append(value) } else { values[flag] = value }
    }
    do {
      let tokens = Int(values["--chunk-tokens"] ?? "") ?? 256
      guard (16...4096).contains(tokens) else { throw CoreFailure(code: "invalid_input", message: "--chunk-tokens must be 16 to 4096.") }
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      guard let input = values["--input"], let output = values["--output"], input.hasPrefix("/"), output.hasPrefix("/") else {
        throw CoreFailure(code: "invalid_input", message: usage)
      }
      if arguments.first == "--learn" {
        let budgets = (values["--budget-bits"] ?? "").split(separator: ",").compactMap { Double($0) }
        guard let calibration = values["--calibration"], calibration.hasPrefix("/"), !budgets.isEmpty,
          budgets.allSatisfy({ (2.5...8.5).contains($0) }) else { throw CoreFailure(code: "invalid_input", message: usage) }
        let widths = (values["--candidates"] ?? "3,4,6,8").split(separator: ",").compactMap { Int($0) }
        let chunkCount = Int(values["--chunks"] ?? "") ?? 4
        guard (1...64).contains(chunkCount) else { throw CoreFailure(code: "invalid_input", message: "--chunks must be 1 to 64.") }
        let receipt = try await learn(input: URL(fileURLWithPath: input, isDirectory: true), calibration: URL(fileURLWithPath: calibration),
          budgets: budgets, candidates: widths, tokens: tokens, chunkCount: chunkCount, recipeOutput: URL(fileURLWithPath: output),
          report: values["--report"].map { URL(fileURLWithPath: $0) })
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
        return 0
      }
      guard let heldout = values["--heldout"], heldout.hasPrefix("/"), !candidateFolders.isEmpty, candidateFolders.allSatisfy({ $0.hasPrefix("/") }) else {
        throw CoreFailure(code: "invalid_input", message: usage)
      }
      let chunkCount = Int(values["--chunks"] ?? "") ?? 8
      guard (1...64).contains(chunkCount) else { throw CoreFailure(code: "invalid_input", message: "--chunks must be 1 to 64.") }
      let receipt = try await evaluate(reference: URL(fileURLWithPath: input, isDirectory: true), heldout: URL(fileURLWithPath: heldout),
        candidates: candidateFolders.map { URL(fileURLWithPath: $0, isDirectory: true) }, tokens: tokens, chunkCount: chunkCount)
      let json = try encoder.encode(receipt)
      try json.write(to: URL(fileURLWithPath: output))
      write(String(decoding: json, as: UTF8.self))
      return 0
    } catch {
      if let data = try? JSONSerialization.data(withJSONObject: ["event": "error", "message": LocalModelServer.message(for: error)]) {
        write(String(decoding: data, as: UTF8.self))
      }
      return 1
    }
  }
}

// MARK: - Precedence-Constrained (Projection x Bit x GroupSize) Knapsack & Physical Byte Pricing

/// Candidate quantization state along a projection's state ladder (e.g. `2b/g128 -> 2b/g64 -> 3b/g128 -> 4b/g64`).
struct EnginePrecisionState: Codable, Hashable, Sendable, Comparable {
  let bits: Int
  let groupSize: Int
  let scalesDType: String

  init(bits: Int, groupSize: Int, scalesDType: String = "float16") {
    self.bits = bits
    self.groupSize = groupSize
    self.scalesDType = scalesDType
  }

  var label: String {
    scalesDType == "float32" ? "\(bits)b/g\(groupSize)/f32s" : "\(bits)b/g\(groupSize)"
  }

  var scaleElementBytes: Int64 {
    scalesDType == "float32" ? 4 : 2
  }

  /// Exact physical safetensors bytes produced for a tensor of `shape` (packed U32 weights +
  /// scales + biases + 64-byte alignment + per-tensor header overhead).
  func physicalSafetensorsBytes(shape: [Int], headerBytesPerTensor: Int64 = 160) -> Int64 {
    let elements = Int64(max(0, shape.reduce(1, *)))
    guard elements > 0, groupSize > 0, bits > 0 else { return 0 }
    let packedBytes = ((elements * Int64(bits) + 31) / 32) * 4
    let groups = (elements + Int64(groupSize) - 1) / Int64(groupSize)
    let scaleAndBiasBytes = 2 * groups * scaleElementBytes
    func align64(_ n: Int64) -> Int64 { ((n + 63) / 64) * 64 }
    return align64(packedBytes) + align64(scaleAndBiasBytes) + 3 * headerBytesPerTensor
  }

  static func < (lhs: EnginePrecisionState, rhs: EnginePrecisionState) -> Bool {
    if lhs.bits != rhs.bits { return lhs.bits < rhs.bits }
    if lhs.groupSize != rhs.groupSize { return lhs.groupSize > rhs.groupSize }
    return lhs.scaleElementBytes < rhs.scaleElementBytes
  }

  static let defaultLadder: [EnginePrecisionState] = [
    EnginePrecisionState(bits: 2, groupSize: 128),
    EnginePrecisionState(bits: 2, groupSize: 64),
    EnginePrecisionState(bits: 3, groupSize: 128),
    EnginePrecisionState(bits: 4, groupSize: 64),
  ]
}

extension EngineLearnedPrecision {
  struct ProjectionPoint: Codable, Equatable, Sendable {
    let state: EnginePrecisionState
    let physicalBytes: Int64
    let error: Double
  }

  struct ProjectionCurve: Codable, Equatable, Sendable {
    let projection: String
    /// Ordered states along the projection's ladder.
    let states: [ProjectionPoint]
  }

  struct UpgradeStep: Codable, Equatable, Sendable {
    let projection: String
    let fromState: String
    let toState: String
    let addedBytes: Int64
    let errorReduction: Double
    let errorPerByte: Double
  }

  struct PrecedencePlan: Codable, Equatable, Sendable {
    let budgetBytes: Int64
    let fixedBytes: Int64
    let fixedProtections: [String]
    let chosenStateByProjection: [String: EnginePrecisionState]
    let upgradeLedger: [UpgradeStep]
    let predictedPhysicalBytes: Int64
    let predictedError: Double
    let recipeDigest: String
  }

  /// Extracts per-projection granularity (`layers.<n>.<block>.<proj>`, e.g. `layers.12.mlp.down_proj`)
  /// from a full module path, or returns nil for non-layer / protected tensors.
  static func projectionID(_ path: String) -> String? {
    let parts = path.split(separator: ".").map(String.init)
    guard let index = parts.firstIndex(of: "layers"), index + 3 < parts.count,
      Int(parts[index + 1]) != nil
    else { return nil }
    return "layers.\(parts[index + 1]).\(parts[index + 2]).\(parts[index + 3])"
  }

  /// Returns true when `path` belongs to an architecturally protected class that must stay outside
  /// the free low-bit budget (embeddings, LM head, routers, norms, sinks, shared experts, engram,
  /// vision/audio towers, or explicitly protected tail layers).
  static func isArchitecturallyProtected(_ path: String, protectedTailLayers: Set<Int> = []) -> Bool {
    let lowered = path.lowercased()
    let protectedFragments = [
      "embed_tokens", "lm_head", "norm", "sink", "router",
      "shared_expert", "engram", "visual", "vision_tower", "audio",
    ]
    if protectedFragments.contains(where: { lowered.contains($0) }) { return true }
    if lowered.hasSuffix(".mlp.gate") || lowered.hasSuffix(".gate") { return true }
    let parts = path.split(separator: ".").map(String.init)
    if let idx = parts.firstIndex(of: "layers"), idx + 1 < parts.count,
      let layer = Int(parts[idx + 1]), protectedTailLayers.contains(layer)
    {
      return true
    }
    return false
  }

  /// Precedence-constrained multiple-choice knapsack across `(projection x bit x groupSize)` states
  /// priced in physical produced safetensors bytes (`specs/orvlet-engine-learned-precision-row-2768.md`).
  ///
  /// For every projection, starts at its cheapest state, builds the upper-convex frontier of
  /// strictly error-reducing upgrades so non-convex jumps (e.g. `2b/g128 -> 3b/g128` skipping an
  /// inefficient `2b/g64`) are priced honestly, and greedily selects the highest marginal
  /// `(error_a - error_b) / (bytes_b - bytes_a)` transition whose prerequisite state is currently
  /// active until the physical byte budget is exhausted.
  static func allocatePrecedenceConstrained(
    curves: [ProjectionCurve],
    budgetBytes: Int64,
    fixedBytes: Int64 = 0,
    fixedProtections: [String] = []
  ) throws -> PrecedencePlan {
    guard !curves.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "Precedence-constrained allocator requires at least one projection curve.")
    }
    let sortedCurves = curves.sorted { $0.projection < $1.projection }
    var ladders: [String: [ProjectionPoint]] = [:]
    var currentIdx: [String: Int] = [:]
    var spent: Int64 = fixedBytes

    for curve in sortedCurves {
      guard !curve.states.isEmpty else {
        throw CoreFailure(code: "invalid_input", message: "Projection \(curve.projection) has no candidate states.")
      }
      // Sort ascending by physical bytes; tie-break by lower error then canonical state order.
      let ordered = curve.states.sorted {
        if $0.physicalBytes != $1.physicalBytes { return $0.physicalBytes < $1.physicalBytes }
        if $0.error != $1.error { return $0.error < $1.error }
        return $0.state < $1.state
      }
      // Prune dominated points (larger or equal bytes that do not strictly improve error).
      var undominated: [ProjectionPoint] = [ordered[0]]
      for point in ordered.dropFirst() {
        if point.error < undominated.last!.error && point.physicalBytes > undominated.last!.physicalBytes {
          undominated.append(point)
        }
      }
      // Build lower-envelope convex hull in (bytes, error) so marginal slopes are non-increasing.
      var hull: [ProjectionPoint] = []
      for pt in undominated {
        while hull.count >= 2 {
          let a = hull[hull.count - 2]
          let b = hull[hull.count - 1]
          let slopeAB = (a.error - b.error) / Double(b.physicalBytes - a.physicalBytes)
          let slopeBC = (b.error - pt.error) / Double(pt.physicalBytes - b.physicalBytes)
          if slopeBC >= slopeAB {
            hull.removeLast()
          } else {
            break
          }
        }
        hull.append(pt)
      }
      ladders[curve.projection] = hull
      currentIdx[curve.projection] = 0
      spent += hull[0].physicalBytes
    }

    guard spent <= budgetBytes else {
      throw CoreFailure(
        code: "invalid_input",
        message: "Cheapest floor (\(spent) physical bytes including \(fixedBytes) fixed bytes) exceeds budget \(budgetBytes).")
    }

    var ledger: [UpgradeStep] = []
    let projectionNames = sortedCurves.map(\.projection)

    while true {
      var best: (proj: String, nextIdx: Int, addedBytes: Int64, gain: Double, slope: Double)? = nil
      for proj in projectionNames {
        let ladder = ladders[proj]!
        let idx = currentIdx[proj]!
        guard idx + 1 < ladder.count else { continue }
        // Check immediate convex-hull successor first; if it doesn't fit, check any smaller
        // fitting successor on the full undominated ladder is already captured since hull points
        // are ordered by increasing bytes — also allow fitting direct upgrades from `idx`!
        for targetIdx in (idx + 1) ..< ladder.count {
          let from = ladder[idx]
          let to = ladder[targetIdx]
          let added = to.physicalBytes - from.physicalBytes
          let gain = from.error - to.error
          guard added > 0, gain > 0, spent + added <= budgetBytes else { continue }
          let slope = gain / Double(added)
          if best == nil || slope > best!.slope || (slope == best!.slope && proj < best!.proj) {
            best = (proj, targetIdx, added, gain, slope)
          }
          // Because hull slopes strictly decrease, the first fitting index for this projection has max slope.
          break
        }
      }
      guard let pick = best else { break }
      let ladder = ladders[pick.proj]!
      let prevIdx = currentIdx[pick.proj]!
      ledger.append(UpgradeStep(
        projection: pick.proj,
        fromState: ladder[prevIdx].state.label,
        toState: ladder[pick.nextIdx].state.label,
        addedBytes: pick.addedBytes,
        errorReduction: pick.gain,
        errorPerByte: pick.slope))
      currentIdx[pick.proj] = pick.nextIdx
      spent += pick.addedBytes
    }

    var chosen: [String: EnginePrecisionState] = [:]
    var totalError = 0.0
    for proj in projectionNames {
      let pt = ladders[proj]![currentIdx[proj]!]
      chosen[proj] = pt.state
      totalError += pt.error
    }

    let canonicalRecipe = projectionNames.map { "\($0)=\(chosen[$0]!.label)" }.joined(separator: "\n")
      + "\nfixed=\(fixedProtections.sorted().joined(separator: ","))"
    let digest = SHA256.hash(data: Data(canonicalRecipe.utf8)).map { String(format: "%02x", $0) }.joined()
    return PrecedencePlan(
      budgetBytes: budgetBytes,
      fixedBytes: fixedBytes,
      fixedProtections: fixedProtections.sorted(),
      chosenStateByProjection: chosen,
      upgradeLedger: ledger,
      predictedPhysicalBytes: spent,
      predictedError: totalError,
      recipeDigest: digest)
  }
}

// MARK: - Teacher-Forced Continuation Scoring & Batched Top-K Axis Guard

/// Teacher-forced scoring over a single pinned continuation trajectory (`specs/orvlet-engine-quant-regression-suite-row-1965.md`).
enum EngineTeacherForcedContinuation {
  enum ReferenceKind: String, Codable, Equatable, Sendable {
    case source
    case gold
  }

  struct Report: Codable, Equatable, Sendable {
    let referenceKind: ReferenceKind
    let tokenCount: Int
    let meanKL: Double
    let p95KL: Double
    let worstKL: Double
    let top1Flips: Int
    let criticalFlips: Int
    let top1Agreement: Double
    let referenceNLL: Double
    let candidateNLL: Double
  }

  /// Scores `candidateLogProbs` against `referenceLogProbs` (`[B, L, V]` or `[L, V]`) on identical
  /// teacher-forced token IDs (`[B, L]` or `[L]`). Keeps `source` and `gold` references distinct.
  static func score(
    referenceLogProbs: MLXArray,
    candidateLogProbs: MLXArray,
    tokens: MLXArray,
    referenceKind: ReferenceKind,
    criticalProbabilityMargin: Float = 0.25
  ) throws -> Report {
    guard referenceLogProbs.shape == candidateLogProbs.shape, referenceLogProbs.ndim >= 2 else {
      throw CoreFailure(code: "invalid_input", message: "Teacher-forced scoring requires matching [..., L, V] log-probability tensors.")
    }
    let V = referenceLogProbs.dim(-1)
    let positions = referenceLogProbs.size / max(1, V)
    let flatRef = referenceLogProbs.asType(.float32).reshaped([positions, V])
    let flatCand = candidateLogProbs.asType(.float32).reshaped([positions, V])
    let flatTok = tokens.asType(.int32).reshaped([positions])
    guard flatTok.dim(0) == positions, positions > 0 else {
      throw CoreFailure(code: "invalid_input", message: "Teacher-forced token length must match log-probability positions.")
    }

    let refProbs = exp(flatRef)
    let klPerPos = maximum((refProbs * (flatRef - flatCand)).sum(axis: -1), MLXArray(Float(0)))
    let refArgMax = argMax(flatRef, axis: -1)
    let candArgMax = argMax(flatCand, axis: -1)
    let flips = refArgMax .!= candArgMax

    let refTopProb = refProbs.max(axis: -1)
    let critical = logicalAnd(flips, refTopProb .>= MLXArray(criticalProbabilityMargin))

    let refNLLArr = (-takeAlong(flatRef, flatTok.expandedDimensions(axis: -1), axis: -1)).mean()
    let candNLLArr = (-takeAlong(flatCand, flatTok.expandedDimensions(axis: -1), axis: -1)).mean()
    eval(klPerPos, flips, critical, refNLLArr, candNLLArr)

    let kls = klPerPos.asArray(Float.self).map(Double.init).sorted()
    let meanKL = kls.reduce(0, +) / Double(kls.count)
    let p95Idx = min(kls.count - 1, max(0, Int(ceil(Double(kls.count) * 0.95)) - 1))
    let p95KL = kls[p95Idx]
    let worstKL = kls.last ?? 0
    let flipCount = flips.asArray(Bool.self).filter { $0 }.count
    let criticalCount = critical.asArray(Bool.self).filter { $0 }.count

    return Report(
      referenceKind: referenceKind,
      tokenCount: positions,
      meanKL: meanKL,
      p95KL: p95KL,
      worstKL: worstKL,
      top1Flips: flipCount,
      criticalFlips: criticalCount,
      top1Agreement: Double(positions - flipCount) / Double(positions),
      referenceNLL: Double(refNLLArr.item(Float.self)),
      candidateNLL: Double(candNLLArr.item(Float.self)))
  }
}

/// Guards batched `[positions, V]` verification samplers against no-axis flattening bugs
/// (`specs/orvlet-engine-quant-regression-suite-row-1965.md`).
enum EngineBatchedTopKAxisGuard {
  /// Builds a disjoint-row `[rows, vocab]` logit matrix where each row `r` places its unique top-`k`
  /// columns in a disjoint block `[r*k ..< (r+1)*k]` with monotonically higher values on later rows
  /// so a flattened no-axis top-k immediately returns wrong indices for earlier rows.
  static func makeDisjointRowFixture(rows: Int, vocab: Int, k: Int) throws -> (logits: MLXArray, expectedTopK: [[Int]]) {
    guard rows >= 2, k >= 1, rows * k <= vocab else {
      throw CoreFailure(code: "invalid_input", message: "Disjoint-row top-k fixture requires rows >= 2 and rows * k <= vocab.")
    }
    var data = [Float](repeating: -10.0, count: rows * vocab)
    var expected: [[Int]] = []
    for r in 0 ..< rows {
      var rowCols: [Int] = []
      for j in 0 ..< k {
        let col = r * k + j
        // Later rows have strictly larger peaks so global flattening drops row 0's columns!
        data[r * vocab + col] = Float(10 * (r + 1) + (k - j))
        rowCols.append(col)
      }
      expected.append(rowCols)
    }
    return (MLXArray(data, [rows, vocab]), expected)
  }

  /// Selects exact per-row top-`k` indices strictly along `axis: -1` (descending logit order).
  static func perRowTopKIndices(logits: MLXArray, k: Int) throws -> [[Int]] {
    guard logits.ndim == 2, k >= 1, k <= logits.dim(1) else {
      throw CoreFailure(code: "invalid_input", message: "perRowTopKIndices expects [rows, vocab] with 1 <= k <= vocab.")
    }
    let rows = logits.dim(0)
    let order = argSort(-logits.asType(.float32), axis: -1)[0..., ..<k]
    eval(order)
    let flat = order.asArray(Int32.self).map(Int.init)
    return (0 ..< rows).map { r in Array(flat[(r * k) ..< ((r + 1) * k)]) }
  }
}

// MARK: - Target-Shrink Stop Rule & Zero-Swap Appliance Gate

/// Decides when to stop further target quantization and shift optimization to lossless working-set
/// reduction (`specs/orvlet-engine-learned-precision-row-2768.md`).
enum EngineShrinkStopDecision {
  enum Verdict: Equatable, Sendable {
    case continueShrink
    case stopAndSwitchToWorkingSetReduction(reasons: [String])
  }

  static func evaluate(
    candidateBytes: Int64,
    priorAcceptedSlimBytes: Int64,
    adjudication: EngineFrozenReferencePanel.Adjudication,
    minMeaningfulSavingsBytes: Int64 = 512 * 1024 * 1024
  ) -> Verdict {
    if adjudication.stabilityGatePassed {
      return .continueShrink
    }
    var reasons: [String] = []
    if candidateBytes + minMeaningfulSavingsBytes >= priorAcceptedSlimBytes {
      reasons.append(
        "Candidate (\(candidateBytes) B) approached prior accepted slim size (\(priorAcceptedSlimBytes) B) without clearing \(adjudication.candidateOnlyFailures.count) candidate-only failures.")
    }
    if adjudication.nonMonotonicChurnDetected {
      reasons.append(
        "Non-monotonic behavioral churn detected (\(adjudication.newFailures.count) new failures introduced during rescue).")
    }
    if !reasons.isEmpty {
      return .stopAndSwitchToWorkingSetReduction(reasons: reasons)
    }
    return .continueShrink
  }
}

/// Separate zero-swap / pageout appliance gate sampled outside throughput passes
/// (`specs/orvlet-engine-learned-precision-row-2768.md`).
enum EngineZeroSwapApplianceGate {
  struct SwapSnapshot: Codable, Equatable, Sendable {
    let stage: String
    let swapUsedBytes: UInt64
    let pageouts: UInt64
  }

  struct Report: Codable, Equatable, Sendable {
    let passed: Bool
    let snapshots: [SwapSnapshot]
    let peakSwapGrowthBytes: UInt64
    let totalPageoutDelta: UInt64
    let maxSwapGrowthBytes: UInt64
    let maxPageoutDelta: UInt64
    let failureReason: String?
  }

  /// Captures current macOS `vm.swapusage` (`xsw_usage.xsu_used`) and Mach VM `pageouts`.
  static func capture(stage: String) -> SwapSnapshot {
    var swapUsage = xsw_usage()
    var swapSize = MemoryLayout<xsw_usage>.stride
    let swapUsed: UInt64 = sysctlbyname("vm.swapusage", &swapUsage, &swapSize, nil, 0) == 0
      ? swapUsage.xsu_used : 0

    var vmStats = vm_statistics64()
    var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64>.size / MemoryLayout<integer_t>.size)
    let vmOK: Bool = withUnsafeMutablePointer(to: &vmStats) { ptr in
      ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { rebound in
        host_statistics64(mach_host_self(), HOST_VM_INFO64, rebound, &count) == KERN_SUCCESS
      }
    }
    let pageouts: UInt64 = vmOK ? UInt64(vmStats.pageouts) : 0
    return SwapSnapshot(stage: stage, swapUsedBytes: swapUsed, pageouts: pageouts)
  }

  /// Evaluates the 4 lifecycle snapshots (`preLaunch`, `ready`, `postRequest`, `teardown`) against
  /// strict swap-growth and pageout thresholds.
  static func evaluate(
    preLaunch: SwapSnapshot,
    ready: SwapSnapshot,
    postRequest: SwapSnapshot,
    teardown: SwapSnapshot,
    maxSwapGrowthBytes: UInt64 = 0,
    maxPageoutDelta: UInt64 = 0
  ) -> Report {
    let snapshots = [preLaunch, ready, postRequest, teardown]
    let baseSwap = preLaunch.swapUsedBytes
    let peakGrowth = snapshots.map { $0.swapUsedBytes > baseSwap ? $0.swapUsedBytes - baseSwap : 0 }.max() ?? 0
    let maxPageouts = snapshots.map(\.pageouts).max() ?? preLaunch.pageouts
    let pageoutDelta = maxPageouts > preLaunch.pageouts ? maxPageouts - preLaunch.pageouts : 0
    var failures: [String] = []
    if peakGrowth > maxSwapGrowthBytes {
      failures.append("swap grew by \(peakGrowth) bytes (limit \(maxSwapGrowthBytes))")
    }
    if pageoutDelta > maxPageoutDelta {
      failures.append("VM pageouts increased by \(pageoutDelta) (limit \(maxPageoutDelta))")
    }
    return Report(
      passed: failures.isEmpty,
      snapshots: snapshots,
      peakSwapGrowthBytes: peakGrowth,
      totalPageoutDelta: pageoutDelta,
      maxSwapGrowthBytes: maxSwapGrowthBytes,
      maxPageoutDelta: maxPageoutDelta,
      failureReason: failures.isEmpty ? nil : failures.joined(separator: "; "))
  }
}
