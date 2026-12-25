// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing

@testable import OrvletEngine

/// Row 1194: MLX `gpuLayers` places Qwen3 and Llama decoder layers on the CPU or Metal stream.
/// Real-model checks run only with ORVLET_ROW1194_LLM_DIRS (comma-separated local MLX model
/// folders) and, for the engine path, ORVLET_ROW1194_LLM_HOME plus ORVLET_ROW1194_LLM_IDS.
private let row1194Environment = ProcessInfo.processInfo.environment

@Suite(.serialized) struct NativeMLXLayerDevicesRow1194Tests {
  init() { MetalLibraryAnchor.register }

  @Test func planKeepsTheLastLayersOnMetalLikeGGUF() {
    #expect(NativeMLXLayerDevices.plan(gpuLayers: 4, layerCount: 6) == [.cpu, .cpu, .gpu, .gpu, .gpu, .gpu])
    #expect(NativeMLXLayerDevices.plan(gpuLayers: 0, layerCount: 3) == [.cpu, .cpu, .cpu])
    #expect(NativeMLXLayerDevices.plan(gpuLayers: 9, layerCount: 3) == [.gpu, .gpu, .gpu])
    #expect(NativeGGUFPerformance(gpuLayers: 4).isDefaultExceptGPULayers)
    #expect(!NativeGGUFPerformance(gpuLayers: 4, cpuThreads: 2).isDefaultExceptGPULayers)
    // Row 1275's GGUF topology CPU layers stay a GGUF-only setting that an MLX load refuses.
    #expect(!NativeGGUFPerformance(cpuLayers: [0]).isDefaultExceptGPULayers)
    #expect(!NativeGGUFPerformance(cpuLayers: [0]).isDefault)
  }

  /// Per-step last-position logits (float32) and their argmax under one placement. With `forced`
  /// the step inputs are those tokens (teacher forcing), so every step sees the reference context.
  private static func run(_ context: ModelContext, prompt: [Int], devices: [Device?]?, steps: Int, forced: [Int]? = nil)
    throws -> (logits: [MLXArray], tokens: [Int]) {
    let placing = try #require(context.model as? any OrvletLayerDevicePlacing)
    placing.orvletLayerDevices = devices
    defer { placing.orvletLayerDevices = nil }
    let cache = try context.model.newCache(parameters: nil)
    var output = context.model(MLXArray(prompt.map(Int32.init)).reshaped(1, -1), cache: cache)
    var logits: [MLXArray] = [], tokens: [Int] = []
    for step in 0..<steps {
      let last = output[0, -1].asType(.float32)
      eval(last)
      logits.append(last)
      tokens.append(argMax(last, axis: -1).item(Int.self))
      let next = forced?[step] ?? tokens[step]
      output = context.model(MLXArray([Int32(next)]).reshaped(1, 1), cache: cache)
    }
    return (logits, tokens)
  }

  /// Bound on CPU-vs-Metal logit differences relative to the step's logit scale. CPU layers run in
  /// float32 and Metal layers round every activation to bfloat16 (2^-8 relative), across up to 28 layers.
  private static let relativeLogitBound: Float = 0.05

  @Test(.enabled(if: row1194Environment["ORVLET_ROW1194_LLM_DIRS"] != nil))
  func placementsMatchAllMetalOnRealQwen3AndLlamaModels() async throws {
    var report: [[String: Any]] = []
    let steps = 24
    for directory in row1194Environment["ORVLET_ROW1194_LLM_DIRS"]!.split(separator: ",").map(String.init) {
      let container = try await LLMModelFactory.shared.loadContainer(
        from: URL(fileURLWithPath: directory), using: NativeMLXTokenizerLoader())
      let entry: Data = try await container.perform { context in
        let layerCount = try #require(context.model as? any OrvletLayerDevicePlacing).orvletLayerCount
        let mapped = context.model.parameters().flattened().allSatisfy { NativeSafetensorsSlice.isMemoryMapped($0.1) }
        let prompt = try context.tokenizer.applyChatTemplate(
          messages: [["role": "user", "content": "Name the largest planet and one of its moons."]])
        let reference = try Self.run(context, prompt: prompt, devices: nil, steps: steps)
        let (scales, margins): ([Float], [Float]) = Device.withDefaultDevice(.cpu) {
          (reference.logits.map { abs($0).max().item(Float.self) },
           reference.logits.map { let top = sorted($0); return (top[-1] - top[-2]).item(Float.self) })
        }
        var placements: [[String: Any]] = []
        for gpuLayers in [layerCount, layerCount - 1, layerCount / 2, 1, 0] {
          let plan = NativeMLXLayerDevices.plan(gpuLayers: gpuLayers, layerCount: layerCount)
          let started = Date()
          let forced = try Self.run(context, prompt: prompt, devices: plan, steps: steps, forced: reference.tokens)
          let seconds = Date().timeIntervalSince(started)
          let free = try Self.run(context, prompt: prompt, devices: plan, steps: steps)
          let differences = Device.withDefaultDevice(.cpu) {
            zip(forced.logits, reference.logits).map { abs($0 - $1).max().item(Float.self) }
          }
          var flips: [[String: Any]] = []
          for step in 0..<steps where forced.tokens[step] != reference.tokens[step] {
            flips.append(["step": step, "reference_token": reference.tokens[step], "placement_token": forced.tokens[step],
              "reference_top2_margin": Double(margins[step]), "max_abs_logit_difference": Double(differences[step])])
            // A greedy choice can change only when the reference's top-two margin is within twice
            // the logit difference; anything else would be a placement bug, not rounding.
            #expect(margins[step] <= 2 * differences[step],
              "\(directory) gpuLayers \(gpuLayers) step \(step): argmax changed with margin \(margins[step]) > 2 x \(differences[step])")
          }
          for step in 0..<steps {
            #expect(differences[step] <= Self.relativeLogitBound * scales[step],
              "\(directory) gpuLayers \(gpuLayers) step \(step): logits differ by \(differences[step]) (scale \(scales[step]))")
          }
          let largest = differences.max() ?? 0
          let divergence = (0..<steps).first { free.tokens[$0] != reference.tokens[$0] }
          placements.append(["gpu_layers": gpuLayers, "teacher_forced_seconds": seconds,
            "max_abs_logit_difference": Double(largest),
            "max_relative_logit_difference": Double(zip(differences, scales).map { $0 / $1 }.max() ?? 0),
            "teacher_forced_argmax_equal_steps": zip(forced.tokens, reference.tokens).filter { $0 == $1 }.count,
            "teacher_forced_flips": flips, "free_running_tokens": free.tokens,
            "free_running_tokens_equal": free.tokens == reference.tokens,
            "free_running_first_divergence_step": divergence.map { $0 as Any } ?? NSNull()])
          if gpuLayers == layerCount {
            #expect(largest == 0, "All layers on Metal is the default placement")
            #expect(free.tokens == reference.tokens)
          } else {
            // CPU kernels round differently from Metal; an exact zero would mean the plan was ignored.
            #expect(largest > 0, "\(directory) gpuLayers \(gpuLayers): no CPU layer actually ran")
          }
        }
        return try JSONSerialization.data(withJSONObject: ["directory": directory, "layers": layerCount,
          "weights_memory_mapped": mapped, "prompt_tokens": prompt.count, "steps": steps,
          "reference_tokens": reference.tokens, "reference_text": context.tokenizer.decode(tokenIds: reference.tokens),
          "relative_logit_bound": Double(Self.relativeLogitBound), "placements": placements])
      }
      report.append(try #require(JSONSerialization.jsonObject(with: entry) as? [String: Any]))
    }
    if let output = row1194Environment["ORVLET_ROW1194_LLM_REPORT"] {
      try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: output))
    }
  }

  /// Main's control `load` with `gpuLayers`, then a greedy completion through the engine host.
  @Test(.enabled(if: row1194Environment["ORVLET_ROW1194_LLM_HOME"] != nil && row1194Environment["ORVLET_ROW1194_LLM_IDS"] != nil))
  func engineLoadAcceptsGPULayersForMLXAndKeepsTheAnswer() async throws {
    var options = EngineOptions()
    options.home = row1194Environment["ORVLET_ROW1194_LLM_HOME"]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    var lines: [String] = []
    for model in row1194Environment["ORVLET_ROW1194_LLM_IDS"]!.split(separator: ",").map(String.init) {
      func load(_ fields: [String: Any]) async throws {
        let params = try JSONDecoder().decode(EngineControl.Params.self,
          from: JSONSerialization.data(withJSONObject: ["model": model].merging(fields) { _, value in value }))
        _ = try await host.load(model, profile: try EngineControl.loadProfile(params),
          residency: try EngineControl.loadResidency(params))
      }
      func answer() async throws -> String {
        let request = LocalInferenceRequest(messages: [.init(role: .user, content: "Name the largest planet. /no_think")],
          tools: [], toolChoice: .none, parallelTools: false, maxTokens: 24, temperature: 0)
        return try await host.complete(model: model, request: request).text
      }
      try await load([:])
      let reference = try await answer()
      for gpuLayers in [8, 0] {
        try await load(["gpuLayers": gpuLayers])
        let text = try await answer()
        #expect(text == reference, "\(model) gpuLayers \(gpuLayers) changed the greedy answer")
        lines.append("{\"model\":\"\(model)\",\"gpuLayers\":\(gpuLayers),\"equal\":\(text == reference)}")
      }
      await #expect(throws: (any Error).self) { try await load(["gpuLayers": 4, "cpuThreads": 2]) }
      lines.append("{\"model\":\"\(model)\",\"reference\":\(String(decoding: try JSONSerialization.data(withJSONObject: [reference]), as: UTF8.self))}")
    }
    await host.shutdown()
    print(lines.map { "[row-1194] \($0)" }.joined(separator: "\n"))
  }
}
