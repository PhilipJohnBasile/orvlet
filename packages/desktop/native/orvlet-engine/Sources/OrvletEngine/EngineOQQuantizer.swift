// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Tokenizers

/// Calibration-based, block-grouped oQ allocation for local MLX text models.
///
/// The allocation method follows the published oQ sensitivity tiers and bit budgets. It is an
/// independent implementation: it does not import or copy the oMLX quantizer, use GPTQ, or
/// reproduce oMLX's streaming, MoE batching, or full calibration-corpus paths.
enum EngineOQQuantizer {
  enum Level: String, CaseIterable, Equatable, Sendable {
    case oq2 = "2"
    case oq25 = "2.5"
    case oq27 = "2.7"
    case oq3 = "3"
    case oq35 = "3.5"
    case oq4 = "4"
    case oq5 = "5"
    case oq6 = "6"

    var baseBits: Int {
      switch self {
      case .oq2, .oq25, .oq27: 2
      case .oq3, .oq35: 3
      case .oq4: 4
      case .oq5: 5
      case .oq6: 6
      }
    }

    /// (target average bits per quantized weight, hard cap), from the public oQ level table.
    var budget: (target: Double, hardCap: Double) {
      switch self {
      case .oq2: (2.8, 3.0)
      case .oq25: (3.1, 3.3)
      case .oq27: (3.25, 3.35)
      case .oq3: (3.5, 3.7)
      case .oq35: (3.8, 4.0)
      case .oq4: (4.6, 4.7)
      case .oq5: (5.5, 5.7)
      case .oq6: (6.5, 6.7)
      }
    }
  }

  struct Result: Sendable {
    let level: Level
    let perLayerBits: [String: Int]
    let quantizedLayers: Int
    let sensitivityGroups: Int
    let quantizedWeights: Int
    /// Quantized weight count at each selected width, so a receipt states how much of the model
    /// actually stays at the base width.
    let weightsByBits: [Int: Int]
    let effectiveBitsPerWeight: Double
    let targetBitsPerWeight: Double
    let hardCapBitsPerWeight: Double
  }

  private struct Candidate {
    let path: String
    let group: String
    let module: Module
    let weightCount: Int
    let protected: Bool
    let defaultQuantized: Module
    let protectedQuantized: Module?
    let baseBytes: Int
  }

  private struct Group {
    let id: String
    let members: [Candidate]
    var sensitivity: Double = 0
    var boostedBits: Int = 0
    var boostedBytes: Int = 0
  }

  private struct Prompt {
    let tokens: MLXArray
  }

  /// A small, source-controlled offline corpus. The prompts are calibration inputs, not training
  /// data; no network request or model-data download is made.
  private static let calibrationText = [
    "Explain in two sentences why a stable sort preserves the input order of equal keys.",
    "Write a Swift function that returns the first duplicate integer in an array, or nil.",
    "```python\ndef merge(left, right):\n    # Merge two sorted lists without changing either input.\n    pass\n```",
    "A box contains 3 red and 2 blue markers. Two markers are drawn without replacement. What is the probability both are red? Show the calculation.",
    "Review this JavaScript expression for a null value: const label = user.profile.name; Give a safe replacement.",
    "Summarize the difference between authentication and authorization in one short paragraph.",
    "```typescript\ntype Result<T> = { ok: true; value: T } | { ok: false; error: Error };\nfunction mapResult<T, U>(result: Result<T>, map: (value: T) => U): Result<U> {\n  // implement without throwing\n}\n```",
    "A service receives 12 requests per second and processes 9 per second. If it starts empty, how many queued requests are present after 10 seconds? State the simplifying assumption.",
    "Write a SQL query that returns each customer id and their order count, including customers with no orders.",
    "Name two risks of retrying a non-idempotent payment request after a timeout, then give one mitigation.",
    "```rust\nfn clamp(value: i32, low: i32, high: i32) -> i32 {\n    // return value constrained to the inclusive range\n}\n```",
    "Give a concise checklist for reviewing a small code change that updates a public JSON schema.",
  ]

  private static let groupSize = 64
  private static let epsilon = 1e-8

  static func quantize(model: any LanguageModel, modelDirectory: URL, level: Level) async throws -> Result {
    let tokenizer = try await AutoTokenizer.from(modelFolder: modelDirectory)
    let tokenSequences = calibrationText.map { text in
      Array(tokenizer.encode(text: text, addSpecialTokens: true).prefix(64)).map(Int32.init)
    }
    return try quantize(model: model, tokenSequences: tokenSequences, level: level)
  }

  /// Internal token-sequence entry point lets native tests exercise real MLX sensitivity inference
  /// without adding tokenizer files or fetching model assets.
  static func quantize(model: any LanguageModel, tokenSequences: [[Int32]], level: Level) throws -> Result {
    let prompts = tokenSequences.compactMap { ids -> Prompt? in
      guard ids.count >= 2 else { return nil }
      return Prompt(tokens: MLXArray(ids)[.newAxis, .ellipsis])
    }
    guard prompts.count >= 4 else {
      throw CoreFailure(code: "invalid_input", message: "The model tokenizer produced too few calibration prompts for oQ.")
    }

    // Row 1715: the quantizer only ever sees floating-point weights. Packed codes (uint32) of an
    // already-quantized source must have been dequantized by the caller.
    for (path, module) in model.leafModules().flattened() {
      let weight = (module as? Linear)?.weight ?? (module as? Embedding)?.weight
      if module is Quantized || (weight.map { !$0.dtype.isFloatingPoint } ?? false) {
        throw CoreFailure(code: "invalid_input", message: "oQ received packed quantized weights at \(path); dequantize the source first.")
      }
    }
    let candidates = makeCandidates(model: model, baseBits: level.baseBits)
    guard !candidates.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "No linear or embedding layer can be quantized with group size \(groupSize).")
    }
    let byGroup = Dictionary(grouping: candidates, by: \.group)
    var groups = byGroup.keys.sorted().map { Group(id: $0, members: byGroup[$0]!.sorted { $0.path < $1.path }) }
    let originals = candidates.map { ($0.path, $0.module) }

    try model.prepare()
    let reference = try prompts.map { try finalLogits(model: model, prompt: $0) }

    for index in groups.indices {
      let replacements = groups[index].members.map { member in
        (member.path, member.defaultQuantized)
      }
      try replaceModules(in: model, replacements)
      do {
        try model.prepare()
        var score = 0.0
        for (promptIndex, prompt) in prompts.enumerated() {
          let measured = try finalLogits(model: model, prompt: prompt)
          let denominator = max(Double(reference[promptIndex].square().mean().item(Float.self)), epsilon)
          let numerator = Double((reference[promptIndex] - measured).square().mean().item(Float.self))
          let sampleScore = numerator / denominator
          guard sampleScore.isFinite, sampleScore >= 0 else {
            throw CoreFailure(code: "invalid_input", message: "oQ calibration produced a non-finite sensitivity score for \(groups[index].id).")
          }
          score += sampleScore
        }
        groups[index].sensitivity = score / Double(prompts.count)
      } catch {
        try? replaceModules(in: model, originals)
        try? model.prepare()
        throw error
      }
      try replaceModules(in: model, originals)
      try model.prepare()
    }

    try buildBudgetPlan(groups: &groups, level: level)
    var allSelected: [(String, Module)] = []
    for group in groups {
      for member in group.members {
        let selected: Module
        if member.protected {
          selected = member.protectedQuantized!
        } else if group.boostedBits > level.baseBits {
          guard let boosted = quantizeSingle(layer: member.module, groupSize: groupSize, bits: group.boostedBits, mode: .affine) else {
            throw CoreFailure(code: "invalid_input", message: "Could not create the selected oQ bit plan for \(member.path).")
          }
          selected = boosted
        } else {
          selected = member.defaultQuantized
        }
        allSelected.append((member.path, selected))
      }
    }
    try replaceModules(in: model, allSelected)
    try model.prepare()
    eval(model)

    let weightCount = candidates.reduce(0) { $0 + $1.weightCount }
    let selectedBytes = allSelected.reduce(0) { partial, item in partial + parameterBytes(item.1) }
    let effectiveBitsPerWeight = Double(selectedBytes * 8) / Double(weightCount)
    guard effectiveBitsPerWeight <= level.budget.hardCap + 1e-6 else {
      throw CoreFailure(code: "invalid_input", message: "The planned oQ model exceeds the \(level.budget.hardCap) bits-per-weight hard cap.")
    }

    var perLayerBits: [String: Int] = [:]
    var weightsByBits: [Int: Int] = [:]
    for group in groups {
      for member in group.members {
        let bits: Int
        if member.protected {
          bits = 8
        } else if group.boostedBits > level.baseBits {
          bits = group.boostedBits
        } else {
          bits = level.baseBits
        }
        weightsByBits[bits, default: 0] += member.weightCount
        if bits != level.baseBits { perLayerBits[member.path] = bits }
      }
    }
    return Result(level: level, perLayerBits: perLayerBits, quantizedLayers: allSelected.count,
      sensitivityGroups: groups.count, quantizedWeights: weightCount, weightsByBits: weightsByBits,
      effectiveBitsPerWeight: effectiveBitsPerWeight,
      targetBitsPerWeight: level.budget.target, hardCapBitsPerWeight: level.budget.hardCap)
  }

  /// Replaces leaf modules by path through each leaf's parent module.
  ///
  /// A single `update(modules:)` on the root cannot take a partial set of layers: the unflattened
  /// tree for a group that omits `layers.0` starts its `layers` array with a gap, which MLXNN
  /// rejects (and the non-throwing overload turns into a crash). Updating each named child on its
  /// own parent touches exactly the requested leaves.
  static func replaceModules(in model: Module, _ replacements: [(String, Module)]) throws {
    let named = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
    var byParent: [String: [(String, Module)]] = [:]
    for (path, module) in replacements {
      let parts = path.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
      guard let key = parts.last, !key.isEmpty, Int(key) == nil else {
        throw CoreFailure(code: "invalid_input", message: "oQ cannot replace the array-held layer \(path).")
      }
      byParent[parts.dropLast().joined(separator: "."), default: []].append((key, module))
    }
    for (parentPath, children) in byParent.sorted(by: { $0.key < $1.key }) {
      guard let parent = named[parentPath] else {
        throw CoreFailure(code: "invalid_input", message: "oQ could not find the parent module of \(parentPath).")
      }
      try parent.update(modules: ModuleChildren.unflattened(children), verify: .none)
    }
  }

  private static func makeCandidates(model: any LanguageModel, baseBits: Int) -> [Candidate] {
    var candidates: [Candidate] = []
    for (path, module) in model.leafModules().flattened().sorted(by: { $0.0 < $1.0 }) {
      let weight: MLXArray
      if let linear = module as? Linear { weight = linear.weight }
      else if let embedding = module as? Embedding { weight = embedding.weight }
      else { continue }
      guard weight.ndim > 0, weight.dim(-1) % groupSize == 0 else { continue }
      let protected = isProtected(path)
      guard let quantized = quantizeSingle(layer: module, groupSize: groupSize, bits: protected ? 8 : baseBits, mode: .affine) else { continue }
      candidates.append(Candidate(path: path, group: sensitivityGroup(path), module: module,
        weightCount: weight.shape.reduce(1, *), protected: protected, defaultQuantized: quantized,
        protectedQuantized: protected ? quantized : nil, baseBytes: parameterBytes(quantized)))
    }
    return candidates
  }

  private static func buildBudgetPlan(groups: inout [Group], level: Level) throws {
    let maximumSensitivity = groups.map(\.sensitivity).max() ?? 0
    for index in groups.indices {
      let sensitivity = groups[index].sensitivity
      let ratio = maximumSensitivity > 0 ? sensitivity / maximumSensitivity : 0
      let boost = ratio >= 0.5 ? 4 : ratio >= 0.2 ? 2 : 1
      groups[index].boostedBits = nextSupportedBits(level.baseBits + boost)
      var boostedBytes = 0
      for member in groups[index].members {
        if member.protected {
          boostedBytes += member.baseBytes
          continue
        }
        guard let quantized = quantizeSingle(layer: member.module, groupSize: groupSize, bits: groups[index].boostedBits, mode: .affine) else {
          throw CoreFailure(code: "invalid_input", message: "Could not create the oQ bit-boost candidate for \(member.path).")
        }
        boostedBytes += parameterBytes(quantized)
      }
      groups[index].boostedBytes = boostedBytes
    }

    let baseBytes = groups.flatMap(\.members).reduce(0) { $0 + $1.baseBytes }
    let weightCount = groups.flatMap(\.members).reduce(0) { $0 + $1.weightCount }
    let hardCapBytes = Int((Double(weightCount) * level.budget.hardCap / 8).rounded(.down))
    let targetBytes = min(hardCapBytes, Int((Double(weightCount) * level.budget.target / 8).rounded(.down)))
    guard baseBytes <= hardCapBytes else {
      throw CoreFailure(code: "invalid_input", message: "The protected base oQ\(level.rawValue) plan exceeds its \(level.budget.hardCap) bits-per-weight hard cap.")
    }

    var available = targetBytes - baseBytes
    var selected = Set<Int>()
    let ordered = groups.indices.sorted {
      if groups[$0].sensitivity == groups[$1].sensitivity { return groups[$0].id < groups[$1].id }
      return groups[$0].sensitivity > groups[$1].sensitivity
    }
    for index in ordered where groups[index].boostedBits > level.baseBits {
      let baseGroupBytes = groups[index].members.reduce(0) { $0 + $1.baseBytes }
      let increment = groups[index].boostedBytes - baseGroupBytes
      guard increment > 0, increment <= available else { continue }
      available -= increment
      selected.insert(index)
    }
    for index in groups.indices where !selected.contains(index) {
      groups[index].boostedBits = level.baseBits
    }
  }

  private static func finalLogits(model: any LanguageModel, prompt: Prompt) throws -> MLXArray {
    let output = model(prompt.tokens, cache: nil)
    guard output.ndim >= 3 else {
      throw CoreFailure(code: "unavailable_capability", message: "This model does not expose text logits for oQ calibration.")
    }
    // Score in float32: a float16 model's squared logits summed over a full vocabulary overflow
    // float16's range (about 65504), which turned every sensitivity into inf/inf.
    let result = output[0, -1].asType(.float32)
    eval(result)
    return result
  }

  private static func sensitivityGroup(_ path: String) -> String {
    let parts = path.split(separator: ".")
    for index in parts.indices where ["layers", "blocks", "h"].contains(String(parts[index])) {
      let next = parts.index(after: index)
      if next < parts.endIndex, Int(parts[next]) != nil {
        return parts[...next].joined(separator: ".")
      }
    }
    return path
  }

  private static func isProtected(_ path: String) -> Bool {
    let components = path.lowercased().split(separator: ".")
    return components.contains("lm_head") || components.contains(where: { String($0).contains("router") || String($0).contains("shared_expert_gate") })
  }

  private static func nextSupportedBits(_ requested: Int) -> Int {
    [2, 3, 4, 5, 6, 8].first(where: { $0 >= requested }) ?? 8
  }

  private static func parameterBytes(_ module: Module) -> Int {
    module.parameters().flattened().reduce(0) { $0 + $1.1.nbytes }
  }
}
