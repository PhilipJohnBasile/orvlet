// SPDX-License-Identifier: Apache-2.0
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Tokenizers

enum EngineWspLogits {
  struct Allocation: Decodable {
    let name: String
    let shape: [Int]
    let keep: Bool
    let bits: Int?
    let groupSize: Int?
    let rebalanceScale: Float
  }

  struct Request: Decodable {
    let allocations: [Allocation]
    let shards: [String]
    let probes: [String]
  }

  static func invalid(_ reason: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: reason)
  }

  static func candidate(_ w: MLXArray, _ a: Allocation) throws -> MLXArray {
    guard !a.keep else { return w }
    guard let group = a.groupSize, [32, 64, 128].contains(group), w.ndim >= 2, w.dim(-1) % group == 0,
      let bits = a.bits, [2, 3, 4, 5, 6, 8].contains(bits), (0.5...2).contains(a.rebalanceScale) else {
      throw invalid("Invalid affine allocation for \(a.name).")
    }
    if a.rebalanceScale == 1 {
      let (packed, scales, biases) = quantized(w, groupSize: group, bits: bits)
      let result = dequantized(packed, scales: scales, biases: biases, groupSize: group, bits: bits, dtype: w.dtype)
      eval(result)
      return result
    }
    // Reproduce the search recipe's centered affine range, including range expansion.
    let groups = w.asType(.float32).reshaped([-1, group])
    let low = groups.min(axis: -1, keepDims: true)
    let high = groups.max(axis: -1, keepDims: true)
    let half = (high - low) * (0.5 * a.rebalanceScale)
    let bias = (high + low) * 0.5 - half
    let levels = Float((1 << bits) - 1)
    let scale = half * (2 / levels)
    let codes = clip(round((groups - bias) / maximum(scale, Float.leastNormalMagnitude)), min: 0, max: levels)
    let result = (codes * scale.asType(.float16).asType(.float32) + bias.asType(.float16).asType(.float32)).reshaped(w.shape).asType(w.dtype)
    eval(result)
    return result
  }

  static func forward(directory: URL, request: Request, tokens: [[Int]], quantize: Bool) async throws -> Data {
    let (config, object, type) = try EngineMLXQuantizeCommand.checkSource(directory)
    guard object["quantization"] == nil, object["quantization_config"] == nil else { throw invalid("Expected floating-point source weights.") }
    let model = try await LLMTypeRegistry.shared.createModel(configuration: config, modelType: type)
    var weights: [String: MLXArray] = [:]
    var metadata: [String: String] = [:]
    var allocations: [String: Allocation] = [:]
    for a in request.allocations {
      guard allocations.updateValue(a, forKey: a.name) == nil else { throw invalid("Duplicate recipe tensor.") }
    }
    for shard in request.shards {
      guard shard == (shard as NSString).lastPathComponent, shard.hasSuffix(".safetensors") else { throw invalid("Invalid shard path.") }
      let (arrays, fields) = try loadArraysAndMetadata(url: directory.appendingPathComponent(shard))
      metadata.merge(fields) { first, _ in first }
      for (name, weight) in arrays {
        guard let a = allocations.removeValue(forKey: name), a.shape == weight.shape else { throw invalid("Shape or recipe mismatch for \(name).") }
        weights[name] = quantize ? try candidate(weight, a) : weight
      }
    }
    guard allocations.isEmpty else { throw invalid("Checkpoint omits a recipe tensor.") }
    weights = model.sanitize(weights: weights, metadata: metadata)
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    weights.removeAll()
    try model.prepare()
    eval(model)
    var result = Data()
    for ids in tokens {
      let logits = model(MLXArray(ids.map(Int32.init))[.newAxis], cache: nil)
      guard logits.ndim == 3, logits.dim(0) == 1, logits.dim(1) == ids.count, (2...262144).contains(logits.dim(2)) else {
        throw invalid("Unsupported model output dimensions.")
      }
      let row = logits[0, ids.count - 1].asType(.float32).asArray(Float.self)
      row.withUnsafeBytes { result.append(contentsOf: $0) }
    }
    return result
  }

  static func run(_ args: [String], write: @Sendable (String) -> Void) async -> Int32 {
    do {
      guard args.count == 7, args[1] == "--input", args[3] == "--recipe", args[5] == "--output" else { throw invalid("Expected input, recipe and output paths.") }
      let directory = URL(fileURLWithPath: args[2])
      let request = try JSONDecoder().decode(Request.self, from: Data(contentsOf: URL(fileURLWithPath: args[4])))
      guard (1...16).contains(request.probes.count), !request.shards.isEmpty else { throw invalid("Invalid calibration request.") }
      await NativePopularModelFamiliesRegistration.registerAll()
      let tokenizer = try await NativeMLXTokenizerLoader.upstream(directory: directory, modelType: NativeMLXTokenizerLoader.modelType(in: directory))
      let tokens = request.probes.map { tokenizer.encode(text: $0, addSpecialTokens: false) }
      guard tokens.allSatisfy({ (1...256).contains($0.count) }) else { throw invalid("Calibration prompt exceeds token bounds.") }
      var result = try await forward(directory: directory, request: request, tokens: tokens, quantize: false)
      MLX.Memory.clearCache()
      let candidate = try await forward(directory: directory, request: request, tokens: tokens, quantize: true)
      guard result.count == candidate.count else { throw invalid("Inconsistent candidate vocabulary size.") }
      var header = Data("WSP1".utf8)
      for n in [tokens.count, result.count / (4 * tokens.count)] {
        withUnsafeBytes(of: UInt32(n).littleEndian) { header.append(contentsOf: $0) }
      }
      result.insert(contentsOf: header, at: 0)
      result.append(candidate)
      try result.write(to: URL(fileURLWithPath: args[6]), options: .atomic)
      return 0
    } catch {
      write(LocalModelServer.message(for: error))
      return 1
    }
  }
}
