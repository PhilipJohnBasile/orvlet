// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing

@testable import OrvletEngine

/// Row 2450, real-model half: one fine-tune step on a Qwen3.5-class checkpoint (hybrid gated delta
/// net + full attention). Gradients flow through both layer kinds, match central finite differences,
/// and an SGD step lowers the loss. Opt-in: `ORVLET_ENGINE_TEST_FINETUNE_FOLDER` is a full-precision
/// release folder (for example `Qwen/Qwen3.5-0.8B`); `ORVLET_ENGINE_TEST_FINETUNE_RECEIPT` receives JSON.
final class ReceiptBox: @unchecked Sendable { var value: [String: Any] = [:] }

/// Module updates mutate the parameter objects, so a baseline needs independent array contexts.
private func row2450Snapshot(_ model: Module) -> [String: MLXArray] {
  let saved = Dictionary(uniqueKeysWithValues: model.parameters().flattened()).mapValues { MLX.stopGradient($0) }
  eval(Array(saved.values))
  return saved
}

@Suite(.serialized) struct FineTuneStepRow2450Tests {
  init() { MetalLibraryAnchor.register }

  @Test func finiteDifferenceBaselineSurvivesParameterMutation() {
    let layer = Linear(1, 1, bias: false)
    layer.update(parameters: ModuleParameters.unflattened([("weight", MLXArray([Float(3)]).reshaped(1, 1))]))
    let baseline = row2450Snapshot(layer)
    let original = baseline["weight"]!
    func at(_ delta: Float) -> Float {
      layer.update(parameters: ModuleParameters.unflattened([("weight", original + delta)]))
      return layer.weight.square().sum().item(Float.self)
    }
    let numeric = (at(0.01) - at(-0.01)) / 0.02
    #expect(abs(numeric - 6) < 0.001)
    layer.update(parameters: ModuleParameters.unflattened(Array(baseline)))
    #expect(layer.weight.item(Float.self) == 3)
  }

  @Test func gradientsThroughGatedDeltaAndAttentionMatchFiniteDifferencesAndLowerTheLoss() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let folder = environment["ORVLET_ENGINE_TEST_FINETUNE_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_FINETUNE_FOLDER")
      return
    }
    let directory = URL(fileURLWithPath: folder, isDirectory: true)
    let container = try await LLMModelFactory.shared.loadContainer(
      from: directory, using: NativeMLXTokenizerLoader())
    let box = ReceiptBox()
    box.value["folder"] = URL(fileURLWithPath: folder).lastPathComponent
    try await container.perform { (context: ModelContext) in
      let model = context.model
      box.value["modelClass"] = String(reflecting: type(of: model))
      box.value["finiteDifferenceTolerance"] = ["absolute": 0.001, "relative": 0.03, "minimumPassingEpsilons": 2]
      let selectedNorms = environment["ORVLET_ENGINE_TEST_FINETUNE_NORMS"] == "1"
      let selectedProjections = environment["ORVLET_ENGINE_TEST_FINETUNE_PROJECTIONS"] == "1"
      let selectedSubset = selectedNorms || selectedProjections
      try #require(!(selectedNorms && selectedProjections))
      let originalParameters = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
      let packed = originalParameters.values.contains { !$0.dtype.isFloatingPoint }
      try #require(!packed || selectedSubset, "packed weights require a frozen-base subset training mode")
      // Preserve packed integer weights; promote floating scales and activations for the check.
      model.update(parameters: model.parameters().mapValues { $0.dtype.isFloatingPoint ? $0.asType(.float32) : $0 })
      var gatedKey: String?
      var attentionKey: String?
      if selectedSubset {
        if selectedProjections {
          let leaves = model.leafModules().flattened().sorted { $0.0 < $1.0 }
          var replacements: [(String, Module)] = []
          var paths: [String] = []
          for suffix in [".linear_attn.in_proj_qkv", ".self_attn.q_proj"] {
            let (path, module) = try #require(leaves.first { $0.0.hasSuffix(suffix) })
            let quantized = try #require(module as? QuantizedLinear)
            let dense = dequantized(quantized.weight, scales: quantized.scales, biases: quantized.biases,
              groupSize: quantized.groupSize, bits: quantized.bits, mode: quantized.mode,
              globalScale: quantized.globalScale, dtype: .float32)
            eval(dense)
            replacements.append((path, Linear(weight: dense, bias: quantized.bias)))
            paths.append(path)
          }
          try EngineOQQuantizer.replaceModules(in: model, replacements)
          gatedKey = paths[0] + ".weight"
          attentionKey = paths[1] + ".weight"
          box.value["dequantizedProjectionPaths"] = paths
        } else {
          let firstGated = try #require(originalParameters.keys.sorted().first { $0.contains(".linear_attn.") })
          let boundary = try #require(firstGated.range(of: ".linear_attn."))
          gatedKey = String(firstGated[..<boundary.lowerBound]) + ".input_layernorm.weight"
          attentionKey = try #require(originalParameters.keys.sorted().first { $0.hasSuffix(".self_attn.q_norm.weight") })
        }
        let selected = Set([try #require(gatedKey), try #require(attentionKey)])
        try #require(selected.allSatisfy { originalParameters[$0] != nil })
        model.freeze()
        for (path, module) in model.leafModules().flattened() where selected.contains(path + ".weight") {
          module.unfreeze(recursive: false, keys: ["weight"])
        }
        #expect(Set(model.trainableParameters().flattened().map { $0.0 }) == selected)
      }
      box.value["trainingScope"] = selectedProjections ? "frozen base; two dequantized projection weights"
        : (selectedNorms ? "frozen base; two normalization weights" : "all floating model parameters")
      box.value["packedBasePresent"] = packed
      model.train(true)
      let text = "The quick brown fox jumps over the lazy dog while the cat sleeps on the warm mat."
      let ids = context.tokenizer.encode(text: text)
      let tokens = MLXArray(ids.map { Int32($0) }).reshaped([1, ids.count])
      let inputs = tokens[0..., ..<(ids.count - 1)], targets = tokens[0..., 1...]
      box.value["tokens"] = ids.count

      func loss(_ m: Module, _ x: MLXArray, _ y: MLXArray) -> MLXArray {
        let logits = (m as! any LanguageModel).callAsFunction(x, cache: nil)
        return crossEntropy(logits: logits.asType(.float32), targets: y, reduction: .mean)
      }
      let lossFn: (Module, MLXArray, MLXArray) -> MLXArray = { m, x, y in loss(m, x, y) }
      let step = valueAndGrad(model: model, lossFn)
      let (before, grads) = step(model, inputs, targets)
      eval(before, grads)
      let flat = Dictionary(uniqueKeysWithValues: grads.flattened())
      let gdn = flat.filter { selectedSubset ? $0.key == gatedKey : $0.key.contains("linear_attn") }
      let attn = flat.filter { selectedSubset ? $0.key == attentionKey : $0.key.contains("self_attn") }
      box.value["trainedParameters"] = flat.keys.sorted()
      box.value["gatedDeltaGradTensors"] = gdn.count
      box.value["attentionGradTensors"] = attn.count
      #expect(!gdn.isEmpty && !attn.isEmpty, "the checkpoint is not hybrid: no linear_attn or self_attn gradients")
      func norm(_ group: [String: MLXArray]) -> Float {
        sqrt(group.values.reduce(Float(0)) { $0 + $1.square().sum().item(Float.self) })
      }
      box.value["gatedDeltaGradNorm"] = norm(gdn)
      box.value["attentionGradNorm"] = norm(attn)
      try #require(norm(gdn) > 0 && norm(gdn).isFinite)
      try #require(norm(attn) > 0 && norm(attn).isFinite)

      // Finite-difference check on the largest-gradient element of one weight in each layer kind.
      var checks: [[String: Any]] = []
      for (label, group) in [("gated_delta", gdn), ("attention", attn)] {
        let suffix = selectedSubset ? ".weight" : (label == "gated_delta" ? ".in_proj_qkv.weight" : ".q_proj.weight")
        let key = try #require(group.keys.filter { $0.hasSuffix(suffix) }.sorted().first)
        let grad = group[key]!
        let gradNorm = sqrt(grad.square().sum().item(Float.self))
        let direction = grad / gradNorm
        let params = row2450Snapshot(model)
        let original = params[key]!
        // Directional derivative along the gradient: analytic value is the gradient norm.
        let analytic = gradNorm
        func lossAt(_ delta: Float) -> Float {
          model.update(parameters: ModuleParameters.unflattened([(key, original + delta * direction)]))
          let value = loss(model, inputs, targets)
          eval(value)
          return value.item(Float.self)
        }
        var sweep: [String: Float] = [:]
        var passing = 0
        let tolerance = max(Float(0.001), abs(analytic) * 0.03)
        for epsilon in [Float(1e-2), 3e-3, 1e-3] {
          let numeric = (lossAt(epsilon) - lossAt(-epsilon)) / (2 * epsilon)
          sweep["eps\(epsilon)"] = numeric
          if numeric.isFinite && abs(analytic - numeric) <= tolerance { passing += 1 }
        }
        model.update(parameters: ModuleParameters.unflattened([(key, original)]))
        checks.append(["layer": label, "parameter": key, "dtype": "\(original.dtype)", "analytic": analytic, "finiteDifferences": sweep])
        #expect(passing >= 2, "\(label) finite differences must match at two epsilon values within \(tolerance)")
      }
      box.value["finiteDifferenceChecks"] = checks

      // Per-tensor directional ratio (numeric / analytic) for the first layer of each kind: diagnostic.
      var perTensor: [String: Float] = [:]
      let layerPrefixes = ["layers.0.", "layers.3."]
      for (key, grad) in flat where layerPrefixes.contains(where: { key.contains($0) }) && key.hasSuffix("weight") {
        let norm = sqrt(grad.square().sum().item(Float.self))
        guard norm > 1e-6, let original = row2450Snapshot(model)[key] else { continue }
        let direction = grad / norm
        func at(_ d: Float) -> Float {
          model.update(parameters: ModuleParameters.unflattened([(key, original + d * direction)]))
          let v = loss(model, inputs, targets); eval(v); return v.item(Float.self)
        }
        let epsilon: Float = 3e-3
        perTensor[key] = ((at(epsilon) - at(-epsilon)) / (2 * epsilon)) / norm
        model.update(parameters: ModuleParameters.unflattened([(key, original)]))
      }
      box.value["directionalRatios"] = perTensor

      // First-order check on whole layer kinds: a tiny SGD step on a subset lowers the loss by
      // about lr * |g|^2 (the ratio of actual to predicted drop tends to 1 as lr shrinks).
      var firstOrder: [String: Any] = [:]
      let baseParams = row2450Snapshot(model)
      for (label, subset) in [("gated_delta", gdn), ("attention", attn), ("all", flat)] {
        let squared = subset.values.reduce(Float(0)) { $0 + $1.square().sum().item(Float.self) }
        let lr: Float = selectedSubset ? min(0.005 / squared, 0.01 / sqrt(squared)) : 1e-6
        let moved = subset.compactMap { (key, g) in baseParams[key].map { (key, $0 - lr * g) } }
        model.update(parameters: ModuleParameters.unflattened(moved))
        let dropped = loss(model, inputs, targets); eval(dropped)
        let actual = before.item(Float.self) - dropped.item(Float.self)
        firstOrder[label] = ["learningRate": lr, "predicted": lr * squared, "actual": actual, "ratio": actual / (lr * squared)] as [String: Float]
        model.update(parameters: ModuleParameters.unflattened(subset.keys.compactMap { key in baseParams[key].map { (key, $0) } }))
      }
      box.value["firstOrderDrop"] = firstOrder
      let gatedRatio = (firstOrder["gated_delta"] as? [String: Float])?["ratio"] ?? 0
      #expect(abs(gatedRatio - 1) < 0.1, "gated delta first-order drop ratio \(gatedRatio)")

      // One SGD step on every trainable tensor lowers the loss on the same batch.
      let learningRate: Float = 1e-3
      let currentParams = row2450Snapshot(model)
      var updated: [(String, MLXArray)] = []
      for (key, grad) in flat { if let p = currentParams[key] { updated.append((key, p - learningRate * grad)) } }
      model.update(parameters: ModuleParameters.unflattened(updated))
      let after = loss(model, inputs, targets)
      eval(after)
      box.value["lossBefore"] = before.item(Float.self)
      box.value["lossAfter"] = after.item(Float.self)
      #expect(after.item(Float.self) < before.item(Float.self), "the SGD step did not lower the loss")
    }
    if let path = environment["ORVLET_ENGINE_TEST_FINETUNE_RECEIPT"] {
      try JSONSerialization.data(withJSONObject: box.value, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: path))
    }
  }
}
