import Foundation
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct EnginePlanCalibrationRow2760Tests {
  let profile = "qwen3-0.6b-bf16-g64-v1"
  func config() -> [String: Any] {
    ["model_type": "qwen3", "architectures": ["Qwen3ForCausalLM"], "hidden_act": "silu", "torch_dtype": "bfloat16",
      "tie_word_embeddings": true, "attention_bias": false, "use_sliding_window": false,
      "hidden_size": 1024, "num_hidden_layers": 28, "intermediate_size": 3072, "num_attention_heads": 16,
      "num_key_value_heads": 8, "head_dim": 128, "vocab_size": 151936, "max_position_embeddings": 40960,
      "rms_norm_eps": 0.000001, "rope_theta": 1000000, "quantization": ["bits": 8, "group_size": 64]]
  }
  @Test func onlyTheDeclaredEmpiricalGraphQualifies() {
    #expect(EnginePlanCalibration.Shape.parse(config()) == .init(profile: profile, bits: 8))
    for (key, value): (String, Any) in [("num_hidden_layers", 29), ("hidden_size", true), ("tie_word_embeddings", 1),
      ("attention_bias", 0), ("use_sliding_window", true), ("sliding_window", 4096), ("rope_scaling", ["type": "linear"]),
      ("num_experts", 8), ("architectures", ["Qwen3MoeForCausalLM"]), ("quantization", ["bits": 8, "group_size": 128]),
      ("quantization_config", ["bits": 4, "group_size": 64]), ("quantization_config", false),
      ("quantization", ["bits": 8, "group_size": 64, "overrides": ["x": 4]]), ("torch_dtype", "float32")] {
      var c = config(); c[key] = value; #expect(EnginePlanCalibration.Shape.parse(c) == nil)
    }
  }
  func fixture() throws -> (EngineBenchmark.Receipt, HubModelDetails) {
    let base = EnginePlanMeasurementsRow2760Tests().receipt()
    var json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(base)) as? [String: Any])
    json["version"] = OrvletEngineMain.version
    json["machine"] = ["chip": "Test Mac", "memoryBytes": 128 * 1024 * 1024 * 1024, "osVersion": "test-os"]
    json["model"] = ["id": "source", "format": "mlx", "weightsBytes": 335372288, "contextTokens": 4096, "kvBits": 16]
    json["settings"] = ["promptTokens": 512, "maxTokens": 128, "runs": 3, "temperature": 0, "followUp": false, "task": "summarize"]
    var run = try #require((json["runs"] as? [[String: Any]])?.first)
    run["promptTokens"] = 472; run["outputTokens"] = 24; run["durationMs"] = 3000
    var stages = try #require(run["stages"] as? [String: Any]); stages["decodeTokens"] = 20; stages["decodeMs"] = 2000
    run["stages"] = stages; json["runs"] = [run, run]
    let file = HubFile(path: "model.safetensors", size: 633442000, sha256: String(repeating: "b", count: 64), gitOid: nil)
    let source = EnginePlanMeasurements.Artifact(source: .huggingface, repository: "owner/source", revision: String(repeating: "a", count: 40), format: "mlx", variant: nil, files: [file])
    let evidence = EnginePlanMeasurements.Evidence(artifact: source, loadedIdentity: "digest", budgetBytes: 32 * 1024 * 1024 * 1024,
      contextTokens: 4096, kvBits: 16, residency: "resident", runtimeIdentity: "runtime")
    json["planEvidence"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(evidence))
    var receipt = try JSONDecoder().decode(EngineBenchmark.Receipt.self, from: JSONSerialization.data(withJSONObject: json))
    var details = HubModelDetails(source: .huggingface, id: "owner/target", revision: String(repeating: "c", count: 40), format: "mlx", gated: "false",
      license: HubLicense.classify(id: "apache-2.0"), pipelineTag: nil, files: [file], totalBytes: file.size, variants: [], weightBytes: file.size,
      contextTokens: 40960, quantization: "8-bit", shape: nil, capabilities: [])
    details.planCalibrationShape = .init(profile: profile, bits: 8)
    let point = EnginePlanCalibration.Point(source: .huggingface, repository: details.id, revision: details.revision,
      originRepository: source.repository, originRevision: source.revision, method: EnginePlanCalibration.method,
      tokensPerSecond: 20, contextTokens: 4096, kvBits: 16, budgetBytes: evidence.budgetBytes, machine: "Test Mac", measuredAt: receipt.createdAt,
      sourceRawMedian: 10, sourceReferenceMedian: 10, targetReferenceMedian: 20)
    receipt.planCalibration = .init(target: .init(source: .huggingface, repository: details.id, revision: details.revision, format: "mlx", variant: nil, files: [file]),
      sourceReference: .init(shape: .init(profile: profile, bits: 4), parameterBytes: 335372288, rates: [8, 10, 12]),
      targetReference: .init(shape: .init(profile: profile, bits: 8), parameterBytes: 633364480, rates: [18, 20, 22]), point: point)
    return (receipt, details)
  }
  func point(_ receipt: EngineBenchmark.Receipt, _ details: HubModelDetails, runtime: String = "runtime", chip: String = "Test Mac") -> EnginePlanCalibration.Point? {
    EnginePlanCalibration.projected(receipt, details: details, chip: chip, memory: 128 * 1024 * 1024 * 1024, os: "test-os", runtime: runtime)
  }
  @Test func calibrationRecomputesEquationAndRefusesChangedConditions() throws {
    var (receipt, details) = try fixture(); #expect(point(receipt, details)?.tokensPerSecond == 20)
    #expect(point(receipt, details, runtime: "changed") == nil); #expect(point(receipt, details, chip: "Other") == nil)
    let original = receipt.planCalibration!
    receipt.planCalibration = .init(target: original.target, sourceReference: original.sourceReference,
      targetReference: .init(shape: original.targetReference.shape, parameterBytes: 633364480, rates: [20, 30, 40]), point: original.point)
    #expect(point(receipt, details) == nil)
    receipt.planCalibration = original; details.planCalibrationShape = .init(profile: profile, bits: 4); #expect(point(receipt, details) == nil)
    details.planCalibrationShape = original.targetReference.shape
    var runs = receipt.runs; runs[0].cachePolicyMismatch = true
    var json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(receipt)) as? [String: Any])
    json["runs"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(runs))
    let changed = try JSONDecoder().decode(EngineBenchmark.Receipt.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(point(changed, details) == nil)
  }
  @Test func malformedReferencesAndDeadlinesRefuse() throws {
    #expect(EnginePlanCalibration.median([1, .nan]) == nil)
    #expect(EnginePlanCalibration.median([]) == nil)
    #expect(throws: (any Error).self) { try EnginePlanCalibration.reference(.init(profile: profile, bits: 8), deadline: .now) }
    #expect(throws: (any Error).self) { try JSONDecoder().decode(EnginePlanCalibration.Target.self, from: Data(#"{"source":"huggingface","repository":"owner/model","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","path":"/tmp/x"}"#.utf8)) }
    #expect(throws: (any Error).self) { try EnginePlanCalibration.Target(source: .huggingface, repository: "../bad", revision: "main").validate() }
  }
  @Test func sameSecondPublicationPreservesBothReceiptsAndLegacyData() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let (receipt, _) = try fixture()
    let folder = root.appendingPathComponent("benchmarks")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let legacy = folder.appendingPathComponent("2026-11-18T000000Z-source.json")
    try Data("retained legacy data".utf8).write(to: legacy)
    let first = try EngineBenchmark.save(receipt, stateDirectory: root.path)
    let bytes = try Data(contentsOf: first)
    let second = try EngineBenchmark.save(receipt, stateDirectory: root.path)
    #expect(first != second); #expect(try Data(contentsOf: first) == bytes)
    #expect(try Data(contentsOf: legacy) == Data("retained legacy data".utf8))
    #expect(try Data(contentsOf: second) == bytes)
    for file in [first, second] {
      let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
      #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    }
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { $0.hasPrefix(".benchmark-") }.isEmpty)
  }

  @Test func syntheticReferenceReleasesItsAllocatorPool() throws {
    guard ProcessInfo.processInfo.environment["ORVLET_ROW2760_REFERENCE_MEMORY"] == "1" else {
      print("NOT RUN: opt-in synthetic reference memory check"); return
    }
    MetalLibraryAnchor.register
    Memory.clearCache()
    let sentinel = MLXArray([Int32(1), 2, 3, 4]); eval(sentinel)
    let before = Memory.activeMemory
    let result = try EnginePlanCalibration.reference(.init(profile: profile, bits: 4), deadline: .now.advanced(by: .seconds(60)))
    #expect(result.rates.count == 3 && result.parameterBytes == 335372288)
    #expect(Memory.activeMemory <= before + 1024 * 1024)
    #expect(Memory.cacheMemory == 0)
    #expect(sentinel.asArray(Int32.self) == [1, 2, 3, 4])
    print("row2760-reference-memory: active-before=\(before) active-after=\(Memory.activeMemory) unused-cache-after=\(Memory.cacheMemory)")
  }

}
