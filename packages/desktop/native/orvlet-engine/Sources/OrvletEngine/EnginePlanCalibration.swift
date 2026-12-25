// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import CoreFoundation
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Empirically checked same-graph quantization transfer; derived from the Benchmark owner.
enum EnginePlanCalibration {
  static let method = "qwen3-quantization-transfer-v1"
  struct Target: Codable, Equatable, Sendable {
    let source: ModelHubSource
    let repository: String
    let revision: String
    private enum CodingKeys: String, CodingKey { case source, repository, revision }
    private struct Key: CodingKey {
      let stringValue: String; var intValue: Int? { nil }
      init?(stringValue: String) { self.stringValue = stringValue }; init?(intValue: Int) { return nil }
    }
    init(source: ModelHubSource, repository: String, revision: String) { self.source = source; self.repository = repository; self.revision = revision }
    init(from decoder: Decoder) throws {
      let raw = try decoder.container(keyedBy: Key.self)
      guard Set(raw.allKeys.map(\.stringValue)) == Set(["source", "repository", "revision"]) else { throw EngineBenchmark.invalid("Calibration accepts source, repository and revision only.") }
      let values = try decoder.container(keyedBy: CodingKeys.self)
      source = try values.decode(ModelHubSource.self, forKey: .source)
      repository = try values.decode(String.self, forKey: .repository)
      revision = try values.decode(String.self, forKey: .revision)
      try validate()
    }
    func validate() throws {
      guard source == .huggingface, HubModelFiles.validID(repository), HubCatalog.validHash(revision, length: 40) else {
        throw EngineBenchmark.invalid("Calibration needs an official repository and immutable revision.")
      }
    }
  }
  struct Shape: Codable, Equatable, Sendable {
    let profile: String
    let bits: Int
    static func parse(_ value: Any?) -> Self? {
      let boolean: (Any?, Bool) -> Bool = { raw, expected in
        guard let n = raw as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return false }; return n.boolValue == expected
      }
      guard let root = value as? [String: Any], root["model_type"] as? String == "qwen3",
        root["architectures"] as? [String] == ["Qwen3ForCausalLM"], root["text_config"] == nil, root["vision_config"] == nil,
        root["hidden_act"] as? String == "silu", root["torch_dtype"] as? String == "bfloat16",
        boolean(root["tie_word_embeddings"], true), boolean(root["attention_bias"], false),
        boolean(root["use_sliding_window"], false),
        root["sliding_window"] == nil || root["sliding_window"] is NSNull,
        root["rope_scaling"] == nil || root["rope_scaling"] is NSNull,
        root["num_experts"] == nil, root["num_local_experts"] == nil,
        let q = root["quantization"] as? [String: Any], q.keys.allSatisfy({ ["bits", "group_size", "mode"].contains($0) }), q["mode"] == nil || q["mode"] as? String == "affine" else { return nil }
      let number: (Any?) -> Double? = { raw in
        guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }; return n.doubleValue
      }
      for (key, expected) in ["hidden_size": 1024.0, "num_hidden_layers": 28, "intermediate_size": 3072,
        "num_attention_heads": 16, "num_key_value_heads": 8, "head_dim": 128, "vocab_size": 151936,
        "max_position_embeddings": 40960, "rms_norm_eps": 0.000001, "rope_theta": 1000000] {
        guard number(root[key]) == expected else { return nil }
      }
      guard number(q["group_size"]) == 64, let bits = number(q["bits"]), [4.0, 8.0].contains(bits) else { return nil }
      if let raw = root["quantization_config"] {
        guard let second = raw as? [String: Any], second.keys.allSatisfy({ ["bits", "group_size", "mode"].contains($0) }), number(second["bits"]) == bits, number(second["group_size"]) == 64,
          second["mode"] == nil || second["mode"] as? String == "affine" else { return nil }
      }
      return .init(profile: "qwen3-0.6b-bf16-g64-v1", bits: Int(bits))
    }
    func configuration() throws -> Qwen3Configuration {
      guard profile == "qwen3-0.6b-bf16-g64-v1", [4, 8].contains(bits) else { throw EngineBenchmark.invalid("Unsupported calibration graph.") }
      return try JSONDecoder().decode(Qwen3Configuration.self, from: Data(#"{"hidden_size":1024,"num_hidden_layers":28,"intermediate_size":3072,"num_attention_heads":16,"num_key_value_heads":8,"head_dim":128,"vocab_size":151936,"rms_norm_eps":0.000001,"rope_theta":1000000,"max_position_embeddings":40960,"tie_word_embeddings":true}"#.utf8))
    }
  }
  struct Reference: Codable, Equatable, Sendable {
    let shape: Shape
    let parameterBytes: Int
    let rates: [Double]
    var median: Double? { EnginePlanCalibration.median(rates) }
  }
  struct Point: Codable, Equatable, Sendable {
    let source: ModelHubSource
    let repository: String
    let revision: String
    let originRepository: String
    let originRevision: String
    let method: String
    let tokensPerSecond: Double
    let contextTokens: Int
    let kvBits: Int
    let budgetBytes: UInt64
    let machine: String
    let measuredAt: String
    let sourceRawMedian: Double
    let sourceReferenceMedian: Double
    let targetReferenceMedian: Double
  }
  struct Record: Codable, Equatable, Sendable {
    let target: EnginePlanMeasurements.Artifact
    let sourceReference: Reference
    let targetReference: Reference
    let point: Point
  }
  static func median(_ values: [Double]) -> Double? {
    guard !values.isEmpty, values.allSatisfy({ $0.isFinite && $0 > 0 }) else { return nil }
    let sorted = values.sorted(), i = sorted.count / 2
    return sorted.count % 2 == 0 ? (sorted[i - 1] + sorted[i]) / 2 : sorted[i]
  }
  static func sourceRates(_ receipt: EngineBenchmark.Receipt) -> [Double] {
    receipt.runs.compactMap { run in
      guard run.followUp != true, run.cachePolicyMismatch != true, run.repetitionLoop != true,
        run.cachePolicy == "fresh_kv", run.cachedTokens == 0, (400...600).contains(run.promptTokens), run.outputTokens > 0,
        ["cold", "resident"].contains(run.residency ?? ""),
        let chars = run.visibleOutputCharacters, chars > 0, let stage = run.stages,
        let tokens = stage.decodeTokens, tokens >= 16, tokens <= run.outputTokens,
        let ms = stage.decodeMs, ms.isFinite, ms > 0, ms <= run.durationMs else { return nil }
      return Double(tokens) * 1000 / ms
    }
  }
  static func observedMedian(_ receipt: EngineBenchmark.Receipt) -> Double? {
    let values = sourceRates(receipt); return values.count >= 2 ? median(values) : nil
  }
  static func reference(_ shape: Shape, deadline: ContinuousClock.Instant) throws -> Reference {
    let config = try shape.configuration()
    try Task.checkCancellation()
    guard ContinuousClock.now < deadline else { throw EngineBenchmark.invalid("Calibration exceeded its reference deadline.") }
    // Clear only unreferenced allocator buffers; active baseline/KV arrays remain owned and intact.
    defer { Memory.clearCache() }
    var rates: [Double] = [], parameterBytes = 0
    for seed: UInt64 in [2760, 2761, 2762] {
      try Task.checkCancellation()
      guard ContinuousClock.now < deadline else { throw EngineBenchmark.invalid("Calibration exceeded its reference deadline.") }
      let result = try autoreleasepool { () throws -> (Int, Double) in
        let model = withRandomState(MLXRandom.RandomState(seed: seed)) { Qwen3Model(config) }
        model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) }); eval(model)
        quantize(model: model, groupSize: 64, bits: shape.bits, mode: .affine); eval(model)
        let bytes = model.parameters().flattened().reduce(0) { $0 + $1.1.nbytes }
        let cache = try model.newCache(parameters: nil)
        let prompt = MLXArray((0..<472).map { Int32(($0 * 7919 + Int(seed)) % 151936) }).reshaped([1, 472])
        eval(model(prompt, cache: cache))
        var token = MLXArray([Int32(7)]).reshaped([1, 1]), seconds = 0.0
        for i in 0..<68 {
          try Task.checkCancellation()
          guard ContinuousClock.now < deadline else { throw EngineBenchmark.invalid("Calibration exceeded its reference deadline.") }
          let start = ContinuousClock.now
          let logits = model(token, cache: cache)
          token = argMax(logits[0, -1], axis: -1).asType(.int32).reshaped([1, 1]); eval(token)
          let elapsed = start.duration(to: .now).components
          if i >= 8 { seconds += Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18 }
        }
        guard seconds.isFinite, seconds > 0 else { throw EngineBenchmark.invalid("Calibration produced invalid clocks.") }
        return (bytes, 60 / seconds)
      }
      parameterBytes = result.0; rates.append(result.1)
    }
    return .init(shape: shape, parameterBytes: parameterBytes, rates: rates)
  }
  static func projected(_ receipt: EngineBenchmark.Receipt, details: HubModelDetails,
    chip: String, memory: UInt64, os: String, runtime: String) -> Point? {
    guard let record = receipt.planCalibration, let evidence = receipt.planEvidence,
      receipt.version == OrvletEngineMain.version, receipt.machine.chip == chip, receipt.machine.memoryBytes == memory,
      receipt.machine.osVersion == os, evidence.runtimeIdentity == runtime,
      receipt.settings.promptTokens == 512, receipt.settings.maxTokens == 128, receipt.settings.runs == 3,
      receipt.settings.temperature == 0, !receipt.settings.followUp, receipt.settings.task == "summarize", receipt.settings.chatTurns == nil,
      receipt.model.format == "mlx", evidence.artifact.format == "mlx", evidence.artifact.source == .huggingface,
      !receipt.createdAt.isEmpty, receipt.createdAt.utf8.count <= 64,
      evidence.residency == "resident", evidence.contextTokens == 4096, evidence.kvBits == 16,
      evidence.contextTokens == receipt.model.contextTokens, receipt.model.kvBits == 16,
      evidence.budgetBytes > 0, evidence.budgetBytes <= 9_007_199_254_740_991,
      record.target.format == "mlx", record.target.variant == nil, EnginePlanMeasurements.matches(record.target, details: details),
      details.planCalibrationShape == record.targetReference.shape,
      record.sourceReference.shape.profile == "qwen3-0.6b-bf16-g64-v1", record.sourceReference.shape.bits == 4,
      record.targetReference.shape == Shape(profile: "qwen3-0.6b-bf16-g64-v1", bits: 8),
      record.sourceReference.rates.count == 3, record.targetReference.rates.count == 3,
      record.sourceReference.parameterBytes == 335372288, receipt.model.weightsBytes == 335372288,
      record.targetReference.parameterBytes == 633364480,
      let observed = observedMedian(receipt), let origin = record.sourceReference.median, let target = record.targetReference.median else { return nil }
    let rate = target * observed / origin
    let expected = Point(source: record.target.source, repository: record.target.repository, revision: record.target.revision,
      originRepository: evidence.artifact.repository, originRevision: evidence.artifact.revision, method: method,
      tokensPerSecond: rate, contextTokens: 4096, kvBits: 16, budgetBytes: evidence.budgetBytes,
      machine: chip, measuredAt: receipt.createdAt, sourceRawMedian: observed, sourceReferenceMedian: origin, targetReferenceMedian: target)
    return rate.isFinite && rate > 0 && record.point == expected ? expected : nil
  }
}
