// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreML
import Foundation

/// `orvlet-engine ane-chat` (row 2523, specs/dense-qwen-neural-engine-row2523.md): greedy chat for a dense Qwen3
/// checkpoint converted by `scripts/ane/qwen_ane_convert.py` into a stateful Core ML single-token decode model.
/// Core ML places the graph on the Neural Engine (`--units ne`), leaving the GPU free. One JSON receipt goes to stdout.
enum EngineANEChatCommand {
  static let usage = """
    usage: orvlet-engine ane-chat --model <model.mlpackage|.mlmodelc> --tokenizer <HF model folder> --prompt TEXT
      [--max-tokens N] [--units ne|gpu|cpu] [--think]
    """

  struct Receipt: Codable {
    var object = "orvlet.ane-chat.receipt"
    var units = "ne"
    var contextLength = 0
    var promptTokens = 0
    var ids: [Int] = []
    var text = ""
    var prefillSeconds = 0.0
    var prefillTokensPerSecond = 0.0
    var decodeSeconds = 0.0
    var decodeTokensPerSecond = 0.0
    var message: String?
  }

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    var values: [String: String] = [:]
    var think = false
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      if flag == "--think" { think = true; index += 1; continue }
      guard flag.hasPrefix("--"), index + 1 < arguments.count else { write(usage); return 2 }
      values[flag] = arguments[index + 1]
      index += 2
    }
    guard let modelPath = values["--model"], let tokenizerPath = values["--tokenizer"], let prompt = values["--prompt"] else {
      write(usage)
      return 2
    }
    let maxTokens = Int(values["--max-tokens"] ?? "") ?? 64
    let unitsName = values["--units"] ?? "ne"
    let units: MLComputeUnits
    switch unitsName {
    case "ne": units = .cpuAndNeuralEngine
    case "gpu": units = .cpuAndGPU
    case "cpu": units = .cpuOnly
    default: write(usage); return 2
    }
    final class Box: @unchecked Sendable { var receipt = Receipt(); var status: Int32 = 0 }
    let box = Box()
    box.receipt.units = unitsName
    let semaphore = DispatchSemaphore(value: 0)
    Task.detached {
      do {
        try await generate(modelPath: modelPath, tokenizerPath: tokenizerPath, prompt: prompt, maxTokens: maxTokens,
          units: units, think: think, receipt: &box.receipt)
      } catch {
        box.receipt.message = "\(error)"
        box.status = 1
      }
      semaphore.signal()
    }
    semaphore.wait()
    if let data = try? JSONEncoder().encode(box.receipt), let text = String(data: data, encoding: .utf8) { write(text) }
    return box.status
  }

  private static func generate(modelPath: String, tokenizerPath: String, prompt: String, maxTokens: Int,
    units: MLComputeUnits, think: Bool, receipt: inout Receipt) async throws {
    let folder = URL(fileURLWithPath: tokenizerPath)
    let config = try JSONSerialization.jsonObject(with: Data(contentsOf: folder.appendingPathComponent("config.json"))) as? [String: Any] ?? [:]
    let headDimension = config["head_dim"] as? Int ?? 128
    let theta = (config["rope_theta"] as? NSNumber)?.doubleValue ?? 1_000_000
    var url = URL(fileURLWithPath: modelPath)
    if url.pathExtension == "mlpackage" { url = try await MLModel.compileModel(at: url) }
    let configuration = MLModelConfiguration()
    configuration.computeUnits = units
    let model = try MLModel(contentsOf: url, configuration: configuration)
    guard let onehotShape = model.modelDescription.inputDescriptionsByName["onehot"]?.multiArrayConstraint?.shape,
      onehotShape.count == 4 else { throw CoreFailure(code: "invalid_input", message: "This Core ML model is not an Orvlet ANE Qwen decode graph.") }
    let context = onehotShape[2].intValue
    receipt.contextLength = context
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: folder)
    let prompt = try tokenizer.applyChatTemplate(messages: [["role": "user", "content": prompt]], tools: nil,
      additionalContext: ["enable_thinking": think])
    receipt.promptTokens = prompt.count
    guard prompt.count + maxTokens <= context else {
      throw CoreFailure(code: "invalid_input", message: "The prompt and generation need \(prompt.count + maxTokens) positions; the converted context is \(context).")
    }
    let state = model.makeState()
    let eos: Set<Int> = Set([tokenizer.eosTokenId, tokenizer.convertTokenToId("<|im_end|>")].compactMap { $0 })
    let token = try MLMultiArray(shape: [1], dataType: .int32)
    let onehot = try MLMultiArray(shape: onehotShape, dataType: .float16)
    let mask = try MLMultiArray(shape: [1, 1, 1, NSNumber(value: context)], dataType: .float16)
    let cosine = try MLMultiArray(shape: [1, 1, NSNumber(value: headDimension)], dataType: .float16)
    let sine = try MLMultiArray(shape: [1, 1, NSNumber(value: headDimension)], dataType: .float16)
    let onehotPointer = onehot.dataPointer.bindMemory(to: Float16.self, capacity: context)
    let maskPointer = mask.dataPointer.bindMemory(to: Float16.self, capacity: context)
    let cosinePointer = cosine.dataPointer.bindMemory(to: Float16.self, capacity: headDimension)
    let sinePointer = sine.dataPointer.bindMemory(to: Float16.self, capacity: headDimension)
    for slot in 0..<context { onehotPointer[slot] = 0; maskPointer[slot] = -10_000 }
    func step(_ id: Int, position: Int) throws -> MLMultiArray {
      token[0] = NSNumber(value: id)
      if position > 0 { onehotPointer[position - 1] = 0 }
      onehotPointer[position] = 1
      maskPointer[position] = 0
      for pair in 0..<(headDimension / 2) {
        let angle = Double(position) / pow(theta, Double(2 * pair) / Double(headDimension))
        cosinePointer[pair] = Float16(cos(angle)); cosinePointer[pair + headDimension / 2] = Float16(cos(angle))
        sinePointer[pair] = Float16(sin(angle)); sinePointer[pair + headDimension / 2] = Float16(sin(angle))
      }
      let input = try MLDictionaryFeatureProvider(dictionary: ["token": token, "onehot": onehot, "mask": mask, "rcos": cosine, "rsin": sine])
      let output = try model.prediction(from: input, using: state)
      guard let logits = output.featureValue(for: "logits")?.multiArrayValue else {
        throw CoreFailure(code: "internal_error", message: "The Core ML model returned no logits.")
      }
      return logits
    }
    func argmax(_ logits: MLMultiArray) -> Int {
      let count = logits.count
      let pointer = logits.dataPointer.bindMemory(to: Float16.self, capacity: count)
      var best = 0
      var bestValue = pointer[0]
      for candidate in 1..<count where pointer[candidate] > bestValue { bestValue = pointer[candidate]; best = candidate }
      return best
    }
    let prefillStart = Date()
    var logits = try step(prompt[0], position: 0)
    for position in 1..<prompt.count { logits = try step(prompt[position], position: position) }
    receipt.prefillSeconds = Date().timeIntervalSince(prefillStart)
    receipt.prefillTokensPerSecond = Double(prompt.count) / max(receipt.prefillSeconds, 1e-9)
    let decodeStart = Date()
    var position = prompt.count
    while receipt.ids.count < maxTokens {
      let next = argmax(logits)
      if eos.contains(next) { break }
      receipt.ids.append(next)
      logits = try step(next, position: position)
      position += 1
    }
    receipt.decodeSeconds = Date().timeIntervalSince(decodeStart)
    receipt.decodeTokensPerSecond = Double(receipt.ids.count) / max(receipt.decodeSeconds, 1e-9)
    receipt.text = tokenizer.decode(tokenIds: receipt.ids, skipSpecialTokens: true)
  }
}
