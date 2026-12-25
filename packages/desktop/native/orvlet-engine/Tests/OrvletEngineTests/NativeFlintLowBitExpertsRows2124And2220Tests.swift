// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// 2- and 3-bit routed experts requantized from the published INT4 build
/// (specs/orvlet-engine-flint-low-bit-experts-rows-2124-2220.md). The structure tests are small; the real-checkpoint
/// test needs `ORVLET_ENGINE_TEST_FLINT_FOLDER` (the INT4 build), `ORVLET_ENGINE_TEST_FLINT_LOWBIT_OUT` (a new folder)
/// and `ORVLET_ENGINE_TEST_FLINT_LOWBIT_BITS` (2 or 3), and `ORVLET_ENGINE_TEST_FLINT_LOWBIT_RECEIPT` (a JSON file).
@Suite(.serialized) struct NativeFlintLowBitExpertsRows2124And2220Tests {
  init() { MetalLibraryAnchor.register }

  static var environment: [String: String] { ProcessInfo.processInfo.environment }

  @Test func routedExpertWeightsAreTheStackedSwitchProjectionsOnly() {
    #expect(FlintExpertRequantizer.isRoutedExpertWeight("model.layers.4.mlp.switch_mlp.gate_proj.weight"))
    #expect(!FlintExpertRequantizer.isRoutedExpertWeight("model.layers.4.mlp.shared_expert.gate_proj.weight"))
    #expect(!FlintExpertRequantizer.isRoutedExpertWeight("model.layers.4.mlp.switch_mlp.gate_proj.scales"))
    #expect(!FlintExpertRequantizer.isRoutedExpertWeight("model.layers.4.self_attn.q_proj.weight"))
  }

  @Test func requantizedExpertsLoadAtTheirWidthAndOtherModulesKeepFour() throws {
    for bits in [2, 3] {
      let config = try NativeFlintBitsRow2170Tests.configuration()
      let model = NativeFlintModel(config)
      model.quantizesFullAttentionKV = false
      let published = NativeFlintBitsRow2170Tests.publishedTensors(config) { path in
        path.contains(".switch_mlp.") ? bits : NativeFlintBitsRow2170Tests.expected(path)
      }
      // The configuration declares the expert width the same way the requantizer's config edit does.
      let declared = try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data([
        "head_dim": 64, "hidden_size": 128, "num_attention_heads": 4, "num_key_value_heads": 2, "vocab_size": 256,
        "num_hidden_layers": 4, "sliding_window": 6, "moe_intermediate_size": 64, "shared_expert_intermediate_size": 64,
        "intermediate_size": 128, "mlx_export": ["bits": 4, "embedding_bits": 8, "routed_expert_bits": bits]]))
      #expect(declared.routedExpertBits == bits)
      let low = NativeFlintModel(declared)
      low.quantizesFullAttentionKV = false
      try low.update(parameters: ModuleParameters.unflattened(low.sanitize(weights: published)), verify: [.all])
      let widths = Dictionary(uniqueKeysWithValues: low.leafModules().flattened().compactMap { path, module -> (String, Int)? in
        (module as? Quantized).map { (path, $0.bits) }
      })
      #expect(widths["model.layers.1.mlp.switch_mlp.down_proj"] == bits)
      #expect(widths["model.layers.1.mlp.shared_expert.up_proj"] == 4 && widths["model.layers.1.self_attn.q_proj"] == 4)
      let tokens = MLXArray((0..<80).map { Int32($0 % 200) })[.newAxis, .ellipsis]
      let logits = low(tokens, cache: nil)
      eval(logits)
      #expect(abs(logits).max().item(Float.self).isFinite)
      // The same weights with the experts dequantized to float must give the same logits: the packed path reads them right.
      var restored = published
      for key in published.keys where FlintExpertRequantizer.isRoutedExpertWeight(key) {
        let path = String(key.dropLast(".weight".count))
        restored[key] = dequantized(published[key]!, scales: published[path + ".scales"]!, biases: published[path + ".biases"]!, groupSize: 64, bits: bits)
        restored[path + ".scales"] = nil; restored[path + ".biases"] = nil
      }
      let reference = NativeFlintModel(declared)
      reference.quantizesFullAttentionKV = false
      try reference.update(parameters: ModuleParameters.unflattened(reference.sanitize(weights: restored)), verify: [.all])
      let expected = reference(tokens, cache: nil)
      let difference = abs(logits - expected).max().item(Float.self)
      #expect(difference <= 0.02 * abs(expected).max().item(Float.self) + 1e-3, "\(bits)-bit experts differ from their dequantized float form by \(difference)")
      _ = model
    }
  }

  @Test func aBuildWithWiderExpertsThanProjectionsOrOneBitIsRefused() {
    for bits in [1, 5, 8] {
      #expect(throws: (any Error).self) {
        _ = try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data(["mlx_export": ["bits": 4, "embedding_bits": 8, "routed_expert_bits": bits]]))
      }
    }
  }

  @Test func theLibraryMarksLowBitExpertBuildsReducedQuality() throws {
    // Row 2124: the model library labels a build whose routed experts are narrower than its
    // projections (mlx_export.routed_expert_bits of 2 or 3) as a reduced-quality variant.
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("flint-label-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    for (bits, expected) in [(2, true), (3, true), (4, false)] {
      let folder = root.appendingPathComponent("build-\(bits)", isDirectory: true)
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      let config: [String: Any] = ["model_type": "flint", "quantization": ["bits": 4, "group_size": 64],
        "mlx_export": ["bits": 4, "embedding_bits": 8, "routed_expert_bits": bits]]
      try JSONSerialization.data(withJSONObject: config).write(to: folder.appendingPathComponent("config.json"))
      let entry = ModelDiscovery.folderEntry(id: "orvlet/build-\(bits)", name: "build-\(bits)",
        source: "orvlet", folder: folder)
      #expect(entry.reducedQuality == expected, "\(bits)-bit experts must mark reducedQuality \(expected)")
    }
    // A plain build without the expert-width declaration carries no mark.
    let plain = root.appendingPathComponent("plain", isDirectory: true)
    try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: ["model_type": "flint", "quantization": ["bits": 4, "group_size": 64]] as [String: Any])
      .write(to: plain.appendingPathComponent("config.json"))
    let plainEntry = ModelDiscovery.folderEntry(id: "orvlet/plain", name: "plain", source: "orvlet", folder: plain)
    #expect(plainEntry.reducedQuality == nil)
  }

  @Test func requantizingAFolderWritesNarrowerExpertsAndCopiesEverythingElse() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("flint-requant-\(UUID().uuidString)")
    let input = root.appendingPathComponent("in"), output = root.appendingPathComponent("out")
    try FileManager.default.createDirectory(at: input, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    MLXRandom.seed(11)
    let experts = MLXRandom.normal([3, 16, 128]) * 0.05
    let q = MLX.quantized(experts, groupSize: 64, bits: 4)
    let other = MLXRandom.normal([8, 128]) * 0.05
    let o = MLX.quantized(other, groupSize: 64, bits: 4)
    try MLX.save(arrays: [
      "model.layers.2.mlp.switch_mlp.up_proj.weight": q.wq, "model.layers.2.mlp.switch_mlp.up_proj.scales": q.scales,
      "model.layers.2.mlp.switch_mlp.up_proj.biases": q.biases!,
      "model.layers.2.self_attn.q_proj.weight": o.wq, "model.layers.2.self_attn.q_proj.scales": o.scales,
      "model.layers.2.self_attn.q_proj.biases": o.biases!,
    ], metadata: ["format": "mlx"], url: input.appendingPathComponent("model-00000.safetensors"))
    let config: [String: Any] = ["model_type": "flint", "quantization": ["bits": 4, "group_size": 64],
      "mlx_export": ["bits": 4, "routed_expert_bits": 4]]
    try JSONSerialization.data(withJSONObject: config).write(to: input.appendingPathComponent("config.json"))
    try Data("tok".utf8).write(to: input.appendingPathComponent("tokenizer.json"))
    try Data("{}".utf8).write(to: input.appendingPathComponent("flint-int4.json"))
    let receipt = try FlintExpertRequantizer.convert(input: input, output: output, bits: 3)
    #expect(receipt.requantizedTensors == 1 && receipt.copiedTensors == 3 && receipt.outputBytes < receipt.sourceBytes + 1 << 20)
    let written = try MLX.loadArrays(url: output.appendingPathComponent("model-00000.safetensors"))
    #expect(written["model.layers.2.mlp.switch_mlp.up_proj.weight"]!.shape == [3, 16, 128 * 3 / 32])
    #expect(written["model.layers.2.mlp.switch_mlp.up_proj.scales"]!.shape == [3, 16, 2])
    #expect(written["model.layers.2.self_attn.q_proj.weight"]!.shape == o.wq.shape)
    let restored = dequantized(written["model.layers.2.mlp.switch_mlp.up_proj.weight"]!, scales: written["model.layers.2.mlp.switch_mlp.up_proj.scales"]!,
      biases: written["model.layers.2.mlp.switch_mlp.up_proj.biases"]!, groupSize: 64, bits: 3)
    let error = abs(restored - experts).mean().item(Float.self)
    #expect(error < 0.02, "3-bit reconstruction error \(error)")
    let newConfig = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: output.appendingPathComponent("config.json"))) as? [String: Any])
    #expect((newConfig["mlx_export"] as? [String: Any])?["routed_expert_bits"] as? Int == 3)
    #expect(!FileManager.default.fileExists(atPath: output.appendingPathComponent("flint-int4.json").path))
    #expect(FileManager.default.fileExists(atPath: output.appendingPathComponent("tokenizer.json").path))
    #expect(throws: (any Error).self) { try FlintExpertRequantizer.convert(input: output, output: root.appendingPathComponent("again"), bits: 4) }
  }

  @Test func requantizedShardsAre16ByteAlignedAndPreserveBF16AndSupportChainedConversionOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      let root = FileManager.default.temporaryDirectory.appendingPathComponent("flint-aligned-\(UUID().uuidString)")
      let input = root.appendingPathComponent("in")
      let out3 = root.appendingPathComponent("out3")
      let out2 = root.appendingPathComponent("out2")
      try FileManager.default.createDirectory(at: input, withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: root) }
      MLXRandom.seed(19)
      let experts = (MLXRandom.normal([2, 8, 128]) * 0.05).asType(.bfloat16)
      let q = FlintMSEGroupQuantizer.quantize(experts.asType(.float32), groupSize: 64, bits: 4, parameterDType: .bfloat16)
      let other = (MLXRandom.normal([8, 128]) * 0.05).asType(.bfloat16)
      let o = FlintMSEGroupQuantizer.quantize(other.asType(.float32), groupSize: 64, bits: 4, parameterDType: .bfloat16)
      // Include an odd-length U8 tensor and a BF16 norm tensor so unpadded/unordered writes would misalign U32/BF16.
      let oddBytes = MLXArray([UInt8(1), 2, 3, 4, 5])
      let norm = MLXArray([Float](repeating: 1.0, count: 128)).asType(.bfloat16)
      try MLX.save(arrays: [
        "model.layers.2.mlp.switch_mlp.up_proj.weight": q.packed.view(dtype: .uint8),
        "model.layers.2.mlp.switch_mlp.up_proj.scales": q.scales,
        "model.layers.2.mlp.switch_mlp.up_proj.biases": q.biases,
        "model.layers.2.self_attn.q_proj.weight": o.packed.view(dtype: .uint8),
        "model.layers.2.self_attn.q_proj.scales": o.scales,
        "model.layers.2.self_attn.q_proj.biases": o.biases,
        "model.layers.2.input_layernorm.weight": norm,
        "model.misc.odd_bytes": oddBytes,
      ], metadata: ["format": "mlx"], url: input.appendingPathComponent("model-00000.safetensors"))
      let config: [String: Any] = ["model_type": "flint", "quantization": ["bits": 4, "group_size": 64],
        "mlx_export": ["bits": 4, "routed_expert_bits": 4]]
      try JSONSerialization.data(withJSONObject: config).write(to: input.appendingPathComponent("config.json"))
      _ = try FlintExpertRequantizer.convert(input: input, output: out3, bits: 3)
      // Chained 3-bit -> 2-bit conversion must succeed even though out3 already contains flint-requantized.json.
      _ = try FlintExpertRequantizer.convert(input: out3, output: out2, bits: 2)

      let itemSizes: [String: Int] = [
        "BOOL": 1, "U8": 1, "I8": 1, "U16": 2, "I16": 2, "F16": 2, "BF16": 2,
        "U32": 4, "I32": 4, "F32": 4, "U64": 8, "I64": 8, "F64": 8,
      ]
      for (folder, expectedBits) in [(out3, 3), (out2, 2)] {
        let shard = folder.appendingPathComponent("model-00000.safetensors")
        let bytes = try Data(contentsOf: shard)
        let headerLen = bytes.prefix(8).withUnsafeBytes { Int(UInt64(littleEndian: $0.load(as: UInt64.self))) }
        let dataStart = 8 + headerLen
        #expect(dataStart % 16 == 0, "data_start \(dataStart) must be 16-byte aligned")
        let headerObj = try #require(try JSONSerialization.jsonObject(with: bytes[8..<(8 + headerLen)]) as? [String: Any])
        for (name, value) in headerObj where name != "__metadata__" {
          let entry = try #require(value as? [String: Any])
          let dtype = try #require(entry["dtype"] as? String)
          let offsets = try #require(entry["data_offsets"] as? [Int])
          let align = try #require(itemSizes[dtype])
          #expect((dataStart + offsets[0]) % align == 0, "\(name) (\(dtype)) offset \(dataStart + offsets[0]) not \(align)-byte aligned")
        }
        let loaded = try MLX.loadArrays(url: shard)
        let w = try #require(loaded["model.layers.2.mlp.switch_mlp.up_proj.weight"])
        let s = try #require(loaded["model.layers.2.mlp.switch_mlp.up_proj.scales"])
        let b = try #require(loaded["model.layers.2.mlp.switch_mlp.up_proj.biases"])
        #expect(w.dtype == .uint32 && w.shape == [2, 8, 128 * expectedBits / 32])
        #expect(s.dtype == .bfloat16 && b.dtype == .bfloat16)
        #expect(try #require(loaded["model.misc.odd_bytes"]).asArray(UInt8.self) == [1, 2, 3, 4, 5])
      }
    }
  }

  @Test(arguments: [2, 3]) func lowBitExpertsMatchDequantizedReferenceForPrefillAndSingleTokenDecodeOnCPU(bits: Int) throws {
    try Device.withDefaultDevice(.cpu) {
      let declared = try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data([
        "head_dim": 64, "hidden_size": 128, "num_attention_heads": 4, "num_key_value_heads": 2, "vocab_size": 256,
        "num_hidden_layers": 4, "sliding_window": 6, "moe_intermediate_size": 64, "shared_expert_intermediate_size": 64,
        "intermediate_size": 128, "mlx_export": ["bits": 4, "embedding_bits": 8, "routed_expert_bits": bits]]))
      // Build routed experts through FlintMSEGroupQuantizer (matching FlintExpertRequantizer) and keep other weights 4-bit.
      let baseConfig = try NativeFlintBitsRow2170Tests.configuration()
      var published = NativeFlintBitsRow2170Tests.publishedTensors(baseConfig, widths: NativeFlintBitsRow2170Tests.expected)
      for key in Array(published.keys) where FlintExpertRequantizer.isRoutedExpertWeight(key) {
        let path = String(key.dropLast(".weight".count))
        let float = dequantized(published[key]!, scales: published[path + ".scales"]!, biases: published[path + ".biases"]!,
          groupSize: 64, bits: 4, dtype: .float32)
        let mse = FlintMSEGroupQuantizer.quantize(float, groupSize: 64, bits: bits, parameterDType: published[path + ".scales"]!.dtype)
        published[key] = mse.packed
        published[path + ".scales"] = mse.scales
        published[path + ".biases"] = mse.biases
      }
      var restored = published
      for key in published.keys where FlintExpertRequantizer.isRoutedExpertWeight(key) {
        let path = String(key.dropLast(".weight".count))
        restored[key] = dequantized(published[key]!, scales: published[path + ".scales"]!, biases: published[path + ".biases"]!,
          groupSize: 64, bits: bits)
        restored[path + ".scales"] = nil; restored[path + ".biases"] = nil
      }
      let low = NativeFlintModel(declared)
      let ref = NativeFlintModel(declared)
      low.quantizesFullAttentionKV = false
      ref.quantizesFullAttentionKV = false
      try low.update(parameters: ModuleParameters.unflattened(low.sanitize(weights: published)), verify: [.all])
      try ref.update(parameters: ModuleParameters.unflattened(ref.sanitize(weights: restored)), verify: [.all])
      // Megakernel must cleanly refuse non-4-bit routed experts rather than reading 2/3-bit weights as 4-bit.
      #expect(throws: NativeFlintMegakernel.Unsupported.self) { _ = try NativeFlintMegakernel(model: low) }
      // Check both multi-token prefill (sorted SwitchGLU path) and sequential 1-token decode (unsorted SwitchGLU path).
      let lowCache = try low.newCache(parameters: nil)
      let refCache = try ref.newCache(parameters: nil)
      let prompt = MLXArray((0..<24).map { Int32($0 % 200) })[.newAxis, .ellipsis]
      let prefillLow = low(prompt, cache: lowCache)
      let prefillRef = ref(prompt, cache: refCache)
      eval(prefillLow, prefillRef)
      let prefillDiff = abs(prefillLow - prefillRef).max().item(Float.self)
      #expect(prefillDiff <= 0.02 * abs(prefillRef).max().item(Float.self) + 1e-3)
      for step in 0..<4 {
        let token = MLXArray([Int32((step * 37 + 11) % 200)])[.newAxis, .ellipsis]
        let stepLow = low(token, cache: lowCache)
        let stepRef = ref(token, cache: refCache)
        eval(stepLow, stepRef)
        let stepDiff = abs(stepLow - stepRef).max().item(Float.self)
        #expect(stepDiff <= 0.02 * abs(stepRef).max().item(Float.self) + 1e-3,
          "\(bits)-bit decode step \(step) differed by \(stepDiff)")
      }
    }
  }

  // MARK: Real checkpoint

  static let auditText = """
    The harbour authority publishes its tide tables every autumn. A small team of surveyors walks the quay at dawn, \
    noting where the water meets the stone, and the figures are checked against the readings from the offshore buoy. \
    When the two disagree by more than a hand's width, the team returns at the next low tide and measures again. \
    Compilers turn source text into machine instructions in several passes: they read tokens, build a tree, check \
    types, optimise the tree and finally emit code for the target processor. A bug in any pass can hide for years \
    until an unusual program exercises it. In cooking, a roux is flour cooked in fat; the longer it cooks, the darker \
    and nuttier it becomes, but the less it thickens. Cooks therefore choose the colour of the roux to match the dish.
    """

  struct Measurement: Codable {
    var bits: Int
    var agreed: Int
    var total: Int
    var auditPerplexity: Double
    var referencePerplexity: Double
    var decodeTokensPerSecond: Double
    var peakBytesAfterLoad: Int
    var peakBytesDuringRun: Int
    var weightBytes: Int64
  }

  static func measure(_ directory: URL, bits: Int) async throws -> Measurement {
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/flint-greedy-reference.row2036.json")
    let root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: Any])
    let rawCases = try #require(root["cases"] as? [[String: Any]])
    let cases: [[String: [Int]]] = try rawCases.map { ["inputIds": try #require($0["inputIds"] as? [Int]), "greedy": try #require($0["greedy"] as? [Int])] }
    await NativeQwenArchitectureRegistration.register()
    Memory.peakMemory = 0
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let afterLoad = Memory.peakMemory
    let weights = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.fileSizeKey])
      .filter { $0.pathExtension == "safetensors" }.reduce(Int64(0)) { $0 + Int64((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
    return try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      model.quantizesFullAttentionKV = true
      func negativeLog(_ ids: [Int], from start: Int) throws -> (Double, Int) {
        let cache = try model.newCache(parameters: nil)
        let logits = model(LMInput.Text(tokens: MLXArray(ids.map(Int32.init))[.newAxis, .ellipsis]), cache: cache, state: nil).logits[0].asType(.float32)
        let logProbs = logits[(start - 1)..<(ids.count - 1)] - logSumExp(logits[(start - 1)..<(ids.count - 1)], axis: -1, keepDims: true)
        let targets = MLXArray(ids[start...].map(Int32.init))
        let picked = takeAlong(logProbs, targets[.ellipsis, .newAxis], axis: -1).squeezed(axis: -1)
        eval(picked)
        return (-picked.sum().item(Double.self), ids.count - start)
      }
      var agreed = 0, total = 0, referenceLoss = 0.0, referenceCount = 0
      var decodeSeconds = 0.0, decodeTokens = 0
      for item in cases {
        let ids = try #require(item["inputIds"]), expected = try #require(item["greedy"])
        let cache = try model.newCache(parameters: nil)
        var logits = model(LMInput.Text(tokens: MLXArray(ids.map(Int32.init))[.newAxis, .ellipsis]), cache: cache, state: nil).logits
        eval(logits)
        let clock = Date()
        var out: [Int] = []
        for token in expected {
          out.append(argMax(logits[0, -1], axis: -1).item(Int.self))
          logits = model(LMInput.Text(tokens: MLXArray([Int32(token)])[.newAxis, .ellipsis]), cache: cache, state: nil).logits
        }
        decodeSeconds += Date().timeIntervalSince(clock); decodeTokens += expected.count
        agreed += zip(out, expected).filter { $0 == $1 }.count; total += expected.count
        let (loss, count) = try negativeLog(ids + expected, from: ids.count)
        referenceLoss += loss; referenceCount += count
      }
      let audit = context.tokenizer.encode(text: Self.auditText, addSpecialTokens: false)
      let (auditLoss, auditCount) = try negativeLog(audit, from: 1)
      return Measurement(bits: bits, agreed: agreed, total: total, auditPerplexity: exp(auditLoss / Double(auditCount)),
        referencePerplexity: exp(referenceLoss / Double(referenceCount)), decodeTokensPerSecond: Double(decodeTokens) / decodeSeconds,
        peakBytesAfterLoad: afterLoad, peakBytesDuringRun: Memory.peakMemory, weightBytes: weights)
    }
  }

  @Test(.enabled(if: NativeFlintLowBitExpertsRows2124And2220Tests.environment["ORVLET_ENGINE_TEST_FLINT_LOWBIT_OUT"] != nil
    && NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func theRealBuildRequantizesLoadsAndAnswers() async throws {
    let input = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    let output = URL(fileURLWithPath: try #require(Self.environment["ORVLET_ENGINE_TEST_FLINT_LOWBIT_OUT"]))
    let bits = Int(Self.environment["ORVLET_ENGINE_TEST_FLINT_LOWBIT_BITS"] ?? "3") ?? 3
    var requantize: FlintExpertRequantizer.Receipt?
    if !FileManager.default.fileExists(atPath: output.path) { requantize = try FlintExpertRequantizer.convert(input: input, output: output, bits: bits) }
    print("FLINT_REQUANT \(String(describing: requantize))")
    let measurement = try await Self.measure(output, bits: bits)
    print("FLINT_LOWBIT \(measurement)")
    if let path = Self.environment["ORVLET_ENGINE_TEST_FLINT_LOWBIT_RECEIPT"] {
      try JSONEncoder().encode(measurement).write(to: URL(fileURLWithPath: path))
    }
    #expect(measurement.decodeTokensPerSecond > 0)
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil && Self.environment["ORVLET_ENGINE_TEST_FLINT_BASELINE_RECEIPT"] != nil), .flintCheckpoint)
  func theInt4BaselineOnTheSameText() async throws {
    let input = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    let measurement = try await Self.measure(input, bits: 4)
    print("FLINT_LOWBIT \(measurement)")
    try JSONEncoder().encode(measurement).write(to: URL(fileURLWithPath: try #require(Self.environment["ORVLET_ENGINE_TEST_FLINT_BASELINE_RECEIPT"])))
  }
}
