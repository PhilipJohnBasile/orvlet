// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// NVFP4 on Apple silicon (specs/mlx-nvfp4-row-1584.md): bit-exact decode against an independent
/// scalar reference, bounded model-level error against the 16-bit source, a written-then-reloaded
/// folder, and header-only refusal of malformed or unsupported checkpoints. A real downloaded
/// model is exercised only when `ORVLET_ENGINE_TEST_NVFP4_SOURCE` names a 16-bit MLX folder.
@Suite(.serialized) struct NVFP4Row1584Tests {
  init() { MetalLibraryAnchor.register }

  private let tinyQwen3 = Data(#"""
    {"model_type":"qwen3","hidden_size":64,"num_hidden_layers":2,"intermediate_size":128,
     "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,
     "rope_theta":10000,"tie_word_embeddings":true,"max_position_embeddings":512}
    """#.utf8)

  // MARK: Independent reference

  /// E2M1 magnitudes for the low three bits; bit 3 is the sign.
  static let e2m1: [Float] = [0, 0.5, 1, 1.5, 2, 3, 4, 6]

  /// E4M3 (fn variant: bias 7, no infinities, 0x7F/0xFF are NaN).
  static func e4m3(_ byte: UInt8) -> Float {
    let sign: Float = (byte & 0x80) != 0 ? -1 : 1
    let exponent = Int((byte >> 3) & 0x0F)
    let mantissa = Float(byte & 0x07)
    if exponent == 0x0F && (byte & 0x07) == 0x07 { return .nan }
    if exponent == 0 { return sign * (mantissa / 8) * powf(2, -6) }
    return sign * (1 + mantissa / 8) * powf(2, Float(exponent - 7))
  }

  /// Decodes MLX's packed layout without MLX: eight nibbles per little-endian word, low nibble first.
  static func referenceDecode(packed: [UInt32], scales: [UInt8], rows: Int, columns: Int) -> [Float] {
    let wordsPerRow = columns / 8, groupsPerRow = columns / 16
    var out = [Float](repeating: 0, count: rows * columns)
    for row in 0..<rows {
      for column in 0..<columns {
        let word = packed[row * wordsPerRow + column / 8]
        let nibble = Int((word >> UInt32(4 * (column % 8))) & 0xF)
        let value = e2m1[nibble & 7] * ((nibble & 8) != 0 ? -1 : 1)
        out[row * columns + column] = value * e4m3(scales[row * groupsPerRow + column / 16])
      }
    }
    return out
  }

  static func cosine(_ a: MLXArray, _ b: MLXArray) -> Float {
    let x = a.asType(.float32).reshaped(-1), y = b.asType(.float32).reshaped(-1)
    return ((x * y).sum() / (sqrt((x * x).sum()) * sqrt((y * y).sum()))).item(Float.self)
  }

  // MARK: Parser and format

  @Test func parserAcceptsNVFP4OnlyAsAModeAndKeepsItApartFromOtherOptions() throws {
    let parse = EngineMLXQuantizeCommand.parse
    let options = try parse(["--input", "/tmp/in", "--output", "/tmp/out", "--mode", "nvfp4"])
    #expect(options.nvfp4 && !options.mxfp4 && options.bits == nil && options.oqLevel == nil)
    #expect(try parse(["--input", "/tmp/in", "--output", "/tmp/out", "--mode", "mxfp4"]).mxfp4)
    for bad in [["--mode", "nvfp4", "--bits", "4"], ["--mode", "nvfp4", "--group-size", "32"], ["--mode", "nvfp4", "--oq-level", "4"],
      ["--mode", "fp4"], ["--mode", "NVFP4x"]] {
      #expect(throws: CoreFailure.self, "\(bad)") { try parse(["--input", "/tmp/in", "--output", "/tmp/out"] + bad) }
    }
  }

  @Test func mlxNVFP4MatchesAnIndependentScalarDecodeAndMatmul() throws {
    MLXRandom.seed(1584)
    let rows = 12, columns = 64
    let weight = MLXRandom.normal([rows, columns]).asType(.float32) * 0.7
    let q = quantized(weight, groupSize: 16, bits: 4, mode: .nvfp4)
    #expect(q.biases == nil)
    #expect(q.wq.dtype == .uint32 && q.wq.shape == [rows, columns / 8])
    #expect(q.scales.dtype == .uint8 && q.scales.shape == [rows, columns / 16])
    eval(q.wq, q.scales)
    let packed = q.wq.asArray(UInt32.self), scales = q.scales.asArray(UInt8.self)
    let reference = Self.referenceDecode(packed: packed, scales: scales, rows: rows, columns: columns)

    let decoded = dequantized(q.wq, scales: q.scales, biases: nil, groupSize: 16, bits: 4, mode: .nvfp4, dtype: .float32)
    eval(decoded)
    let mlxValues = decoded.asArray(Float.self)
    var worst: Float = 0
    for (a, b) in zip(mlxValues, reference) { worst = max(worst, abs(a - b)) }
    print("nvfp4 dequantize vs scalar reference: max abs diff \(worst)")
    #expect(worst == 0, "MLX decode equals the independent reference bit for bit")

    // Quantization error against the source weights is bounded by the format (E2M1 spacing).
    let relative = (sqrt(((decoded - weight) * (decoded - weight)).sum()) / sqrt((weight * weight).sum())).item(Float.self)
    print("nvfp4 weight relative L2 error \(relative)")
    #expect(relative < 0.2)

    // The fused kernel the model runs equals a plain matmul against the reference-decoded matrix.
    let x = MLXRandom.normal([3, columns]).asType(.float32)
    let fused = quantizedMM(x, q.wq, scales: q.scales, biases: nil, transpose: true, groupSize: 16, bits: 4, mode: .nvfp4)
    let plain = matmul(x, MLXArray(reference, [rows, columns]).T)
    eval(fused, plain)
    let diff = abs(fused - plain).max().item(Float.self)
    let scale = abs(plain).max().item(Float.self)
    print("nvfp4 quantizedMM vs reference matmul: max abs diff \(diff) of scale \(scale)")
    #expect(diff <= 1e-3 * scale + 1e-4)
  }

  @Test func tinyModelLogitsStayWithinTheDeclaredBoundOfTheSixteenBitSource() async throws {
    MLXRandom.seed(7)
    let model = try await LLMTypeRegistry.shared.createModel(configuration: tinyQwen3, modelType: "qwen3")
    eval(model)
    let probe = MLXArray([Int32(1), 5, 9, 17, 23, 40])[.newAxis, .ellipsis]
    let reference = model(probe, cache: nil)
    eval(reference)
    let beforeBytes = model.parameters().flattened().reduce(0) { $0 + $1.1.nbytes }
    let count = try EngineNVFP4Palettizer.apply(to: model)
    let quantizedLayers = model.leafModules().flattened().compactMap { $0.1 as? any Quantized }
    let logits = model(probe, cache: nil)
    eval(logits)
    let afterBytes = model.parameters().flattened().reduce(0) { $0 + $1.1.nbytes }
    #expect(count > 0 && quantizedLayers.count == count)
    #expect(quantizedLayers.allSatisfy { $0.bits == 4 && $0.groupSize == 16 && $0.mode == .nvfp4 })
    #expect(afterBytes < beforeBytes)
    let cos = Self.cosine(reference, logits)
    print("nvfp4 tiny qwen3: logits cosine \(cos), bytes \(beforeBytes) -> \(afterBytes)")
    #expect(cos > 0.9)
    #expect(logits.shape == reference.shape)
  }

  // MARK: Written folder, reload, refusals

  private func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-nvfp4-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  /// A tiny random 16-bit qwen3 folder on disk.
  private func sourceFolder(in root: URL) async throws -> (url: URL, reference: MLXArray, probe: MLXArray) {
    MLXRandom.seed(1584)
    let model = try await LLMTypeRegistry.shared.createModel(configuration: tinyQwen3, modelType: "qwen3")
    eval(model)
    let url = root.appendingPathComponent("source", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    try tinyQwen3.write(to: url.appendingPathComponent("config.json"))
    let weights = Dictionary(uniqueKeysWithValues: model.parameters().flattened().map { ($0.0, $0.1) })
    try MLX.save(arrays: weights, metadata: ["format": "mlx"], url: url.appendingPathComponent("model.safetensors"))
    let probe = MLXArray([Int32(2), 11, 29, 31, 53, 70])[.newAxis, .ellipsis]
    let reference = model(probe, cache: nil)
    eval(reference)
    return (url, reference, probe)
  }

  @Test func commandWritesAnNVFP4FolderThatReloadsAndAnswersWithinTheBound() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let source = try await sourceFolder(in: root)
    let output = root.appendingPathComponent("nvfp4").path
    let printed = Printed()
    let status = await EngineMLXQuantizeCommand.run(["--input", source.url.path, "--output", output, "--mode", "nvfp4"]) { printed.add($0) }
    #expect(status == 0)
    let receipt = try #require(printed.all.first.flatMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
    print("quantize-mlx nvfp4 receipt: \(receipt)")
    #expect(receipt["object"] as? String == "orvlet.quantize-mlx-nvfp4")
    #expect((receipt["quantizedLayers"] as? Int ?? 0) > 0)
    #expect(!FileManager.default.fileExists(atPath: output + ".partial"))

    let outputURL = URL(fileURLWithPath: output, isDirectory: true)
    let configData = try Data(contentsOf: outputURL.appendingPathComponent("config.json"))
    let config = try #require(try JSONSerialization.jsonObject(with: configData) as? [String: Any])
    let block = try #require(config["quantization"] as? [String: Any])
    #expect(block["mode"] as? String == "nvfp4" && block["bits"] as? Int == 4 && block["group_size"] as? Int == 16)
    #expect(NativeNVFP4Checkpoint.declaresNVFP4(config))
    let summary = try #require(try NativeNVFP4Checkpoint.validate(directory: outputURL))
    #expect(summary.layers == receipt["quantizedLayers"] as? Int)

    // The saved folder loads through MLX's ordinary loader and stays within the bound.
    let base = try JSONDecoder().decode(BaseConfiguration.self, from: configData)
    let model = try await LLMTypeRegistry.shared.createModel(configuration: configData, modelType: "qwen3")
    try await loadWeights(modelDirectory: outputURL, model: model, perLayerQuantization: base.perLayerQuantization)
    eval(model)
    let logits = model(source.probe, cache: nil)
    eval(logits)
    let cos = Self.cosine(source.reference, logits)
    let top1Same = (argMax(logits, axis: -1) .== argMax(source.reference, axis: -1)).asType(.float32).mean().item(Float.self)
    print("nvfp4 reloaded folder: logits cosine \(cos), top-1 agreement \(top1Same)")
    #expect(cos > 0.9)

    // A second run to the same destination is refused and writes nothing.
    #expect(await EngineMLXQuantizeCommand.run(["--input", source.url.path, "--output", output, "--mode", "nvfp4"]) { _ in } == 1)
  }

  private func tamper(_ original: URL, in root: URL, name: String,
    edit: (inout [String: MLXArray]) -> Void, config: ((inout [String: Any]) -> Void)? = nil) throws -> URL {
    let url = root.appendingPathComponent(name, isDirectory: true)
    try FileManager.default.copyItem(at: original, to: url)
    var weights = try loadArrays(url: url.appendingPathComponent("model.safetensors"))
    edit(&weights)
    try FileManager.default.removeItem(at: url.appendingPathComponent("model.safetensors"))
    try FileManager.default.removeItem(at: url.appendingPathComponent("model.safetensors.index.json"))
    try MLX.save(arrays: weights, metadata: ["format": "mlx"], url: url.appendingPathComponent("model.safetensors"))
    if let config {
      let configURL = url.appendingPathComponent("config.json")
      var object = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: configURL)) as? [String: Any])
      config(&object)
      try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]).write(to: configURL)
    }
    return url
  }

  @Test func malformedAndUnsupportedNVFP4CheckpointsAreRefusedFromTheirHeaders() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let source = try await sourceFolder(in: root)
    let good = root.appendingPathComponent("good").path
    #expect(await EngineMLXQuantizeCommand.run(["--input", source.url.path, "--output", good, "--mode", "nvfp4"]) { _ in } == 0)
    let goodURL = URL(fileURLWithPath: good, isDirectory: true)
    try #require(NativeNVFP4Checkpoint.validate(directory: goodURL) != nil)
    let scaleKey = try #require(try loadArrays(url: goodURL.appendingPathComponent("model.safetensors")).keys.sorted().first { $0.hasSuffix(".scales") })
    let weightKey = String(scaleKey.dropLast(".scales".count)) + ".weight"

    func refuses(_ url: URL, _ fragment: String, line: UInt = #line) {
      do {
        _ = try NativeNVFP4Checkpoint.validate(directory: url)
        Issue.record("\(url.lastPathComponent) was admitted")
      } catch let failure as CoreFailure {
        #expect(failure.message.contains(fragment), "\(failure.message)")
      } catch { Issue.record("unexpected error \(error)") }
    }

    // Scales with a column dropped: one scale per 16 values no longer holds.
    refuses(try tamper(goodURL, in: root, name: "shape") { $0[scaleKey] = $0[scaleKey]![0..., 1...] }, "inconsistent shapes")
    // Scales stored as the wrong element type.
    refuses(try tamper(goodURL, in: root, name: "dtype") { $0[scaleKey] = $0[scaleKey]!.asType(.float16) }, "must be U8")
    // Packed weight stored as the wrong element type.
    refuses(try tamper(goodURL, in: root, name: "weightdtype") { $0[weightKey] = $0[weightKey]!.asType(.int32) }, "must be U32")
    // A bias tensor next to a fixed-codebook layer.
    refuses(try tamper(goodURL, in: root, name: "bias") { $0[String(scaleKey.dropLast(".scales".count)) + ".biases"] = $0[scaleKey]!.asType(.float16) }, "carries biases")
    // A scales tensor with no packed weight.
    refuses(try tamper(goodURL, in: root, name: "orphan") { $0.removeValue(forKey: weightKey) }, "no matching")
    // Declared geometry that is not NVFP4's: group size 32 and 8 bits.
    refuses(try tamper(goodURL, in: root, name: "group", edit: { _ in }, config: {
      $0["quantization"] = ["group_size": 32, "bits": 4, "mode": "nvfp4"] }), "group size 16")
    refuses(try tamper(goodURL, in: root, name: "bits", edit: { _ in }, config: {
      $0["quantization"] = ["group_size": 16, "bits": 8, "mode": "nvfp4"] }), "4-bit")
    // A truncated file (header claims more data than exists) and a lying header length.
    let truncated = try tamper(goodURL, in: root, name: "truncated", edit: { _ in })
    let file = truncated.appendingPathComponent("model.safetensors")
    let size = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.intValue ?? 0
    let handle = try FileHandle(forUpdating: file)
    try handle.truncate(atOffset: UInt64(max(16, size / 2)))
    try handle.close()
    refuses(truncated, "out-of-range")
    let lying = try tamper(goodURL, in: root, name: "lying", edit: { _ in })
    let lyingHandle = try FileHandle(forUpdating: lying.appendingPathComponent("model.safetensors"))
    try lyingHandle.write(contentsOf: Data([0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x7F]))
    try lyingHandle.close()
    refuses(lying, "invalid safetensors header length")

    // Other formats pass through untouched.
    #expect(try NativeNVFP4Checkpoint.validate(directory: source.url) == nil)

    // Mixed oQ4e-style checkpoint (affine base with biases on dense/head layers + nvfp4 expert
    // overrides without biases) must pass NVFP4 validation without rejecting affine biases.
    let mixedURL = try tamper(goodURL, in: root, name: "mixed-affine-nvfp4", edit: { weights in
      weights["lm_head.weight"] = MLXArray.zeros([16, 8], dtype: .uint32)
      weights["lm_head.scales"] = MLXArray.ones([16, 1], dtype: .bfloat16)
      weights["lm_head.biases"] = MLXArray.zeros([16, 1], dtype: .bfloat16)
    }, config: { cfg in
      let nvfp4Base = String(scaleKey.dropLast(".scales".count))
      cfg["quantization"] = [
        "bits": 4,
        "group_size": 64,
        "mode": "affine",
        "lm_head": ["bits": 8, "group_size": 64, "mode": "affine"],
        nvfp4Base: ["bits": 4, "group_size": 16, "mode": "nvfp4"],
      ] as [String: Any]
    })
    let mixedSummary = try #require(try NativeNVFP4Checkpoint.validate(directory: mixedURL))
    #expect(mixedSummary.declared && mixedSummary.layers == 1)
  }

  // MARK: Global-scale NVFP4 admission and MoE loader (row #2549)

  @Test func globalScaleNVFP4HeaderValidationAdmitsValid2DAnd3DMoEAndRefusesMalformed() throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }

    func writePack(name: String, tensors: [String: (dtype: String, shape: [Int], bytes: Data)]) throws -> URL {
      let dir = root.appendingPathComponent(name, isDirectory: true)
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      let cfg: [String: Any] = [
        "model_type": "qwen3_moe",
        "quantization": ["mode": "nvfp4", "bits": 4, "group_size": 16],
      ]
      try JSONSerialization.data(withJSONObject: cfg).write(to: dir.appendingPathComponent("config.json"))
      try NativeModelOptImport.writeSafetensors(named: "model.safetensors", tensors: tensors, to: dir)
      return dir
    }

    let valid = try writePack(name: "valid-gs", tensors: [
      "model.layers.0.self_attn.q_proj.weight": ("U32", [16, 4], Data(count: 16 * 4 * 4)),
      "model.layers.0.self_attn.q_proj.scales": ("U8", [16, 2], Data(repeating: 0x38, count: 16 * 2)),
      "model.layers.0.self_attn.q_proj.global_scale": ("F32", [1], Data(count: 4)),
      "model.layers.0.mlp.switch_mlp.up_proj.weight": ("U32", [4, 16, 4], Data(count: 4 * 16 * 4 * 4)),
      "model.layers.0.mlp.switch_mlp.up_proj.scales": ("U8", [4, 16, 2], Data(repeating: 0x38, count: 4 * 16 * 2)),
      "model.layers.0.mlp.switch_mlp.up_proj.global_scale": ("F32", [4], Data(count: 4 * 4)),
    ])
    let summary = try #require(try NativeNVFP4Checkpoint.validate(directory: valid))
    #expect(summary.declared)
    #expect(summary.layers == 2)
    #expect(summary.globalScaleLayers == 2)
    #expect(NativeNVFP4Checkpoint.hasGlobalScaleMoETensor(directory: valid))

    let badDtype = try writePack(name: "bad-dtype", tensors: [
      "model.layers.0.mlp.switch_mlp.up_proj.weight": ("U32", [4, 16, 4], Data(count: 4 * 16 * 4 * 4)),
      "model.layers.0.mlp.switch_mlp.up_proj.scales": ("U8", [4, 16, 2], Data(repeating: 0x38, count: 4 * 16 * 2)),
      "model.layers.0.mlp.switch_mlp.up_proj.global_scale": ("I32", [4], Data(count: 4 * 4)),
    ])
    #expect(throws: CoreFailure.self) { try NativeNVFP4Checkpoint.validate(directory: badDtype) }

    let badShape = try writePack(name: "bad-shape", tensors: [
      "model.layers.0.mlp.switch_mlp.up_proj.weight": ("U32", [4, 16, 4], Data(count: 4 * 16 * 4 * 4)),
      "model.layers.0.mlp.switch_mlp.up_proj.scales": ("U8", [4, 16, 2], Data(repeating: 0x38, count: 4 * 16 * 2)),
      "model.layers.0.mlp.switch_mlp.up_proj.global_scale": ("F32", [3], Data(count: 3 * 4)),
    ])
    #expect(throws: CoreFailure.self) { try NativeNVFP4Checkpoint.validate(directory: badShape) }

    let orphan = try writePack(name: "orphan-gs", tensors: [
      "model.layers.0.self_attn.q_proj.weight": ("U32", [16, 4], Data(count: 16 * 4 * 4)),
      "model.layers.0.self_attn.q_proj.scales": ("U8", [16, 2], Data(repeating: 0x38, count: 16 * 2)),
      "model.layers.0.orphan.global_scale": ("F32", [1], Data(count: 4)),
    ])
    #expect(throws: CoreFailure.self) { try NativeNVFP4Checkpoint.validate(directory: orphan) }
  }

  @Test func globalScaleNVFP4SwitchLinearMatchesGatherQuantizedMMReference() throws {
    MLXRandom.seed(2549)
    let numExperts = 4, outputDims = 32, inputDims = 64
    let raw = MLXRandom.normal([numExperts, outputDims, inputDims])
      * MLXArray([1.0, 2.0, 4.0, 8.0] as [Float]).reshaped(numExperts, 1, 1)
    let amax = MLX.abs(raw).max(axes: [1, 2])
    let perExpert = (0..<numExperts).map { MLX.quantized(raw[$0], groupSize: 16, bits: 4, mode: .nvfp4, globalScale: amax[$0]) }
    let wq = MLX.stacked(perExpert.map(\.wq))
    let scales = MLX.stacked(perExpert.map(\.scales))

    final class TinyMoEHolder: Module {
      @ModuleInfo(key: "proj") var proj: SwitchLinear
      override init() {
        self._proj.wrappedValue = SwitchLinear(inputDims: 64, outputDims: 32, numExperts: 4, bias: false)
        super.init()
      }
    }

    let holder = TinyMoEHolder()
    let weights: [String: MLXArray] = [
      "proj.weight": wq,
      "proj.scales": scales,
      "proj.global_scale": amax,
    ]
    let replaced = try NativeNVFP4GlobalScaleMoELoader.installGlobalScaleSwitchModules(in: holder, weights: weights)
    #expect(replaced == 1)
    #expect(holder.proj is NativeGlobalScaleNVFP4SwitchLinear)
    try holder.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    NativeNVFP4GlobalScaleMoELoader.syncInstalledModules(in: holder)
    eval(holder)

    let x = MLXRandom.normal([3, 2, inputDims], dtype: .float32)
    let indices = MLXArray([2, 0, 3] as [UInt32])
    let actual = holder.proj(x, indices, sortedIndices: false)
    let reference = MLX.gatherQuantizedMM(
      x, wq, scales: scales, rhsIndices: indices, transpose: true, groupSize: 16, bits: 4,
      mode: .nvfp4, globalScale: amax, sortedIndices: false)
    eval(actual, reference)
    let maxDiff = abs(actual - reference).max().item(Float.self)
    #expect(maxDiff == 0, "NativeGlobalScaleNVFP4SwitchLinear must match gatherQuantizedMM bit-for-bit, diff=\(maxDiff)")
  }

  // MARK: Real model (opt-in)

  /// Converts `source` with the engine command and returns the logits cosine and top-1 agreement of
  /// the written folder against the 16-bit reference on a fixed token sequence.
  private func compare(source: URL, arguments: [String], reference: MLXArray, probe: MLXArray, type: String,
    root: URL, name: String) async throws -> (cosine: Float, agreement: Float, outputBytes: Int64, url: URL) {
    let output = root.appendingPathComponent(name, isDirectory: true)
    let printed = Printed()
    let started = Date()
    #expect(await EngineMLXQuantizeCommand.run(["--input", source.path, "--output", output.path] + arguments) { printed.add($0) } == 0)
    let receipt = printed.all.first.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
    print("real \(name) receipt: \(receipt ?? [:]) in \(Date().timeIntervalSince(started)) s")
    let data = try Data(contentsOf: output.appendingPathComponent("config.json"))
    let base = try JSONDecoder().decode(BaseConfiguration.self, from: data)
    let model = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: type)
    try await loadWeights(modelDirectory: output, model: model, perLayerQuantization: base.perLayerQuantization)
    let actual = model(probe, cache: nil).asType(.float32)
    eval(actual)
    let agreement = (argMax(actual, axis: -1) .== argMax(reference, axis: -1)).asType(.float32).mean().item(Float.self)
    return (Self.cosine(reference, actual), agreement, (receipt?["outputBytes"] as? NSNumber)?.int64Value ?? 0, output)
  }

  @Test func realSixteenBitModelIsConvertedReloadedAndStaysWithinTheBound() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NVFP4_SOURCE"] else {
      print("skipped: set ORVLET_ENGINE_TEST_NVFP4_SOURCE to a 16-bit MLX text-model folder"); return
    }
    let source = URL(fileURLWithPath: path, isDirectory: true)
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let sourceData = try Data(contentsOf: source.appendingPathComponent("config.json"))
    let type = try #require((try JSONSerialization.jsonObject(with: sourceData) as? [String: Any])?["model_type"] as? String)
    let sourceBase = try JSONDecoder().decode(BaseConfiguration.self, from: sourceData)
    let model = try await LLMTypeRegistry.shared.createModel(configuration: sourceData, modelType: type)
    try await loadWeights(modelDirectory: source, model: model, perLayerQuantization: sourceBase.perLayerQuantization)
    let ids = (0..<48).map { Int32(1 + ($0 * 37) % 900) }
    let probe = MLXArray(ids)[.newAxis, .ellipsis]
    let reference = model(probe, cache: nil).asType(.float32)
    eval(reference)

    let nvfp4 = try await compare(source: source, arguments: ["--mode", "nvfp4"], reference: reference, probe: probe, type: type, root: root, name: "nvfp4")
    let summary = try #require(try NativeNVFP4Checkpoint.validate(directory: nvfp4.url))
    #expect(summary.layers > 10)
    // The same model through the other 4-bit formats the engine writes, for context and for a
    // relative bound: NVFP4 (group 16) must not be worse than MXFP4 (group 32).
    let mxfp4 = try await compare(source: source, arguments: ["--mode", "mxfp4"], reference: reference, probe: probe, type: type, root: root, name: "mxfp4")
    let affine = try await compare(source: source, arguments: ["--bits", "4", "--group-size", "32"], reference: reference, probe: probe, type: type, root: root, name: "affine4g32")
    print("real nvfp4 vs 16-bit over \(ids.count) positions: nvfp4 cosine \(nvfp4.cosine) top-1 \(nvfp4.agreement); mxfp4 cosine \(mxfp4.cosine) top-1 \(mxfp4.agreement); affine-4bit-g32 cosine \(affine.cosine) top-1 \(affine.agreement)")
    #expect(nvfp4.cosine >= mxfp4.cosine - 0.01, "NVFP4 (group 16) is not worse than MXFP4 (group 32)")
    // A floor, not a quality claim: small models lose a lot at four bits (see the spec's table).
    let floor = Float(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NVFP4_MIN_COSINE"] ?? "") ?? 0.8
    #expect(nvfp4.cosine > floor, "cosine \(nvfp4.cosine) must exceed \(floor)")
    #expect(nvfp4.outputBytes > 0)
  }

  /// The engine host path: a real 16-bit model is converted by the command, discovered in a models
  /// folder, loaded by the host (admission validates the checkpoint) and answers a prompt.
  @Test func engineHostLoadsAnNVFP4ModelAndAnswers() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NVFP4_SOURCE"] else {
      print("skipped: set ORVLET_ENGINE_TEST_NVFP4_SOURCE to a 16-bit MLX chat-model folder"); return
    }
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let models = root.appendingPathComponent("models", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    let output = models.appendingPathComponent("qwen3-nvfp4").path
    #expect(await EngineMLXQuantizeCommand.run(["--input", path, "--output", output, "--mode", "nvfp4"]) { _ in } == 0)

    var options = EngineOptions()
    options.home = root.appendingPathComponent("home").path
    options.modelsDirectory = models.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = "orvlet/qwen3-nvfp4"
    let entry = try #require(await host.models(refresh: true).first { $0.id == id }, "\(id) is in the library")
    let status = try await host.load(id, profile: NativeLoadProfile(context: .tokens(2048)))
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "What is the capital of France? Answer in one word. /no_think")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 24, temperature: 0)
    let started = Date()
    let answer = try await host.complete(model: id, request: request).text
    let elapsed = Date().timeIntervalSince(started)
    print("engine NVFP4 load: \(entry.sizeBytes) bytes on disk, weights \(status.model?.weightsBytes ?? 0), answer \(answer.debugDescription) in \(elapsed) s")
    #expect(!answer.isEmpty)
    #expect(answer.lowercased().contains("paris"), "answer: \(answer)")
    await host.shutdown()
  }
}
