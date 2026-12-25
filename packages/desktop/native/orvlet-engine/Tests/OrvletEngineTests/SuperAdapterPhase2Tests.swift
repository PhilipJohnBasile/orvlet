// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Phase 2 native Apple Silicon multi-agent super-adapter tests:
// - Per-module rank_pattern / alpha_pattern and rank-96 LoRA folding (use_rslora false & true)
// - Direct .gguf LoRA file & imported GGUF adapter directory reading and 4-bit MLX folding
// - Lossless orthogonal rank-concatenation (`lora-concat`) + pairwise orthogonality diagnostics
// - CLabGGUF / EngineResolvedAdapter / EngineModelHost GGUF LoRA validation, mismatch refusal,
//   and KV cache / warm-slot invalidation.

import CLabGGUF
import Foundation
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct SuperAdapterPhase2Tests {
  init() { MetalLibraryAnchor.register }

  // MARK: Synthetic GGUF LoRA builder

  enum SyntheticGGUFMetadataValue {
    case string(String)
    case float32(Float)
    case uint32(UInt32)
    case bool(Bool)
  }

  /// Writes a valid GGUF v3 LoRA binary file with float32 tensors in ggml fastest-first dim order.
  /// Each tensor's `values` is stored in contiguous GGUF order (which equals row-major `[dims[1], dims[0]]`
  /// when `dims == [in_dim, r]` for `lora_a` or `[r, out_dim]` for `lora_b`).
  static func writeSyntheticGGUFLoRA(
    to fileURL: URL,
    architecture: String = "qwen3",
    generalType: String = "adapter",
    adapterType: String = "lora",
    alpha: Float = 8.0,
    extraMetadata: [(String, SyntheticGGUFMetadataValue)] = [],
    tensors: [(name: String, dims: [UInt64], values: [Float])]
  ) throws {
    var data = Data()
    func appendLE<T: FixedWidthInteger>(_ value: T) {
      var le = value.littleEndian
      withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
    func appendFloatLE(_ value: Float) {
      appendLE(value.bitPattern)
    }
    func appendGGUFString(_ string: String) {
      let utf8 = Array(string.utf8)
      appendLE(UInt64(utf8.count))
      data.append(contentsOf: utf8)
    }

    var metadata: [(String, SyntheticGGUFMetadataValue)] = [
      ("general.type", .string(generalType)),
      ("general.architecture", .string(architecture)),
      ("adapter.type", .string(adapterType)),
      ("adapter.lora.alpha", .float32(alpha)),
    ]
    metadata.append(contentsOf: extraMetadata)

    // Header: magic "GGUF", version 3, tensor count, metadata kv count.
    data.append(contentsOf: [0x47, 0x47, 0x55, 0x46])
    appendLE(UInt32(3))
    appendLE(UInt64(tensors.count))
    appendLE(UInt64(metadata.count))

    for (key, value) in metadata {
      appendGGUFString(key)
      switch value {
      case .string(let s):
        appendLE(UInt32(8)) // GGUF_TYPE_STRING
        appendGGUFString(s)
      case .float32(let f):
        appendLE(UInt32(6)) // GGUF_TYPE_FLOAT32
        appendFloatLE(f)
      case .uint32(let u):
        appendLE(UInt32(4)) // GGUF_TYPE_UINT32
        appendLE(u)
      case .bool(let b):
        appendLE(UInt32(7)) // GGUF_TYPE_BOOL
        data.append(b ? 1 : 0)
      }
    }

    var offset: UInt64 = 0
    var blobs: [Data] = []
    for (name, dims, values) in tensors {
      precondition(Int(dims.reduce(1, *)) == values.count)
      appendGGUFString(name)
      appendLE(UInt32(dims.count))
      for d in dims { appendLE(d) }
      appendLE(UInt32(0)) // GGML_TYPE_F32
      appendLE(offset)
      var blob = Data(capacity: values.count * 4)
      for v in values {
        var bits = v.bitPattern.littleEndian
        withUnsafeBytes(of: &bits) { blob.append(contentsOf: $0) }
      }
      let pad = (32 - (blob.count % 32)) % 32
      if pad > 0 { blob.append(Data(repeating: 0, count: pad)) }
      offset += UInt64(blob.count)
      blobs.append(blob)
    }

    // Align tensor data section to 32 bytes (GGUF default alignment).
    let headerPad = (32 - (data.count % 32)) % 32
    if headerPad > 0 { data.append(Data(repeating: 0, count: headerPad)) }
    for blob in blobs { data.append(blob) }
    try data.write(to: fileURL)
  }

  /// Writes a multi-projection 4-bit MLX affine checkpoint with custom module names and shapes.
  static func writeMultiProjectionCheckpoint(
    at directory: URL,
    projections: [(name: String, rows: Int, cols: Int)],
    groupSize: Int = 64
  ) throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var arrays: [String: MLXArray] = [:]
    for (idx, proj) in projections.enumerated() {
      let seed = Double(idx + 1) * 0.17
      let w = MLXArray((0 ..< proj.rows * proj.cols).map { Float(sin(Double($0) * 0.13 + seed)) * 0.5 },
        [proj.rows, proj.cols]).asType(.float16)
      let (wq, scales, biases) = MLX.quantized(w, groupSize: groupSize, bits: 4, mode: .affine)
      arrays[proj.name + ".weight"] = wq
      arrays[proj.name + ".scales"] = scales
      arrays[proj.name + ".biases"] = biases!
    }
    arrays["model.norm.weight"] = MLXArray((0 ..< 32).map { Float($0) * 0.01 }, [32]).asType(.float16)
    try MLX.save(arrays: arrays, metadata: ["format": "mlx"], url: directory.appendingPathComponent("model.safetensors"))
    try Data(#"{"model_type":"qwen3","quantization":{"group_size":\#(groupSize),"bits":4}}"#.utf8)
      .write(to: directory.appendingPathComponent("config.json"))
    try Data("{}".utf8).write(to: directory.appendingPathComponent("tokenizer.json"))
  }

  // MARK: 1. rank_pattern / alpha_pattern and rank-96 super-adapter folding

  @Test func rankPatternAlphaPatternAndRank96FoldAccuratelyForStandardAndRSLoRA() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-super-rank96-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }

    let modelDir = root.appendingPathComponent("model")
    let projections: [(String, Int, Int)] = [
      ("model.layers.0.self_attn.q_proj", 128, 128),
      ("model.layers.0.self_attn.k_proj", 64, 128),
      ("model.layers.0.mlp.gate_proj", 128, 128),
    ]
    try Self.writeMultiProjectionCheckpoint(at: modelDir, projections: projections)

    for useRSLoRA in [false, true] {
      let suffix = useRSLoRA ? "rslora" : "standard"
      let adapterDir = root.appendingPathComponent("adapter-\(suffix)")
      try FileManager.default.createDirectory(at: adapterDir, withIntermediateDirectories: true)

      // Global r = 96 (super-adapter rank), with per-module rank_pattern & alpha_pattern overrides.
      let moduleSpecs: [(name: String, rows: Int, cols: Int, rank: Int, alpha: Double)] = [
        ("model.layers.0.self_attn.q_proj", 128, 128, 96, 192.0),
        ("model.layers.0.self_attn.k_proj", 64, 128, 16, 32.0),
        ("model.layers.0.mlp.gate_proj", 128, 128, 32, 48.0),
      ]
      var tensors: [String: MLXArray] = [:]
      var expectedDeltas: [String: MLXArray] = [:]
      for (idx, spec) in moduleSpecs.enumerated() {
        let expectedScale = useRSLoRA ? spec.alpha / Double(spec.rank).squareRoot() : spec.alpha / Double(spec.rank)
        // Scale factor amplitudes so `expectedScale * (B @ A)` has ~0.18 RMS across every rank/scale.
        let targetDeltaRMS = 0.18
        let scaleAmplitude = Float((targetDeltaRMS / max(expectedScale * 0.5 * Double(spec.rank).squareRoot(), 1e-6)).squareRoot())
        let a = MLXArray((0 ..< spec.rank * spec.cols).map { Float(cos(Double($0 + idx * 17) * 0.19)) * scaleAmplitude },
          [spec.rank, spec.cols])
        let b = MLXArray((0 ..< spec.rows * spec.rank).map { Float(sin(Double($0 + idx * 31) * 0.23)) * scaleAmplitude },
          [spec.rows, spec.rank])
        tensors["base_model.model.\(spec.name).lora_A.weight"] = a
        tensors["base_model.model.\(spec.name).lora_B.weight"] = b
        expectedDeltas[spec.name] = matmul(b, a) * MLXArray(Float(expectedScale))
      }
      try MLX.save(arrays: tensors, url: adapterDir.appendingPathComponent("adapter_model.safetensors"))
      let config: [String: Any] = [
        "peft_type": "LORA",
        "r": 96,
        "lora_alpha": 192.0,
        "use_rslora": useRSLoRA,
        "target_modules": ["q_proj", "k_proj", "gate_proj"],
        "bias": "none",
        "fan_in_fan_out": false,
        "rank_pattern": [
          "k_proj": 16,
          "layers.0.mlp.gate_proj": 32,
        ],
        "alpha_pattern": [
          "k_proj": 32.0,
          "layers.0.mlp.gate_proj": 48.0,
        ],
      ]
      try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
        .write(to: adapterDir.appendingPathComponent("adapter_config.json"))

      let loaded = try NativeLoRAAffineFoldRow1705.loadAdapter(adapterDir)
      #expect(loaded.format == .peft)
      #expect(loaded.rank == 96)
      #expect(loaded.useRSLoRA == useRSLoRA)
      #expect(loaded.hasRankPattern)
      #expect(loaded.hasAlphaPattern)
      for spec in moduleSpecs {
        let mod = try #require(loaded.modules[spec.name])
        #expect(mod.rank == spec.rank)
        #expect(abs(mod.alpha - spec.alpha) < 1e-9)
        let expectedScale = useRSLoRA ? spec.alpha / Double(spec.rank).squareRoot() : spec.alpha / Double(spec.rank)
        #expect(abs(mod.scale - expectedScale) < 1e-9)
        let actualDelta = NativeLoRAAffineFoldRow1705.delta(mod)
        let diff = abs(actualDelta - expectedDeltas[spec.name]!).max().item(Float.self)
        #expect(diff < 1e-6)
      }

      let outDir = root.appendingPathComponent("out-\(suffix)")
      let record = try await NativeLoRAAffineFoldRow1705.runMerge([modelDir.path, adapterDir.path, outDir.path, "--no-calibration"]) { _ in }
      #expect(record["adapterFormat"] as? String == "peft")
      #expect(record["adapterRank"] as? Int == 96)
      #expect(record["hasRankPattern"] as? Bool == true)
      #expect(record["hasAlphaPattern"] as? Bool == true)
      #expect(record["useRSLoRA"] as? Bool == useRSLoRA)
      #expect(record["foldedModules"] as? Int == 3)
      #expect((record["changedCodes"] as? Int ?? 0) > 0)

      let check = try await NativeLoRAAffineFoldRow1705.runCheck([modelDir.path, adapterDir.path, outDir.path, "--no-calibration"])
      #expect(check["passed"] as? Bool == true)
      #expect((check["deltaRetentionMedian"] as? Double ?? 0) > 0.5)
      #expect((check["pooledRmsError"] as? Double ?? 1) < (check["pooledRmsErrorOfUnmergedBase"] as? Double ?? 0))
    }

    // Mismatched rank against rank_pattern is still refused.
    let badDir = root.appendingPathComponent("bad-rank-pattern")
    try FileManager.default.createDirectory(at: badDir, withIntermediateDirectories: true)
    try MLX.save(arrays: [
      "base_model.model.model.layers.0.self_attn.k_proj.lora_A.weight": MLXArray.zeros([8, 128]),
      "base_model.model.model.layers.0.self_attn.k_proj.lora_B.weight": MLXArray.zeros([64, 8]),
    ], url: badDir.appendingPathComponent("adapter_model.safetensors"))
    try Data(#"{"peft_type":"LORA","r":96,"lora_alpha":192,"rank_pattern":{"k_proj":16},"bias":"none"}"#.utf8)
      .write(to: badDir.appendingPathComponent("adapter_config.json"))
    #expect(throws: CoreFailure.self) { _ = try NativeLoRAAffineFoldRow1705.loadAdapter(badDir) }
  }

  // MARK: 2. Direct .gguf LoRA reading, Qwen3.5/Qwen3.8 tensor mapping, and folding

  @Test func directGGUFLoRAAndImportedGGUFFolderFoldAccuratelyIntoMLXCheckpoint() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-gguf-fold-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }

    // Include both standard attention/MLP and Qwen3.5/Qwen3.8 hybrid GatedDeltaNet linear_attn projections,
    // wrapped under `language_model.model.` to verify VLM prefix resolution as well.
    let modelDir = root.appendingPathComponent("model")
    let rows = 64, cols = 128, rank = 8
    let alpha: Float = 16.0
    try Self.writeMultiProjectionCheckpoint(at: modelDir, projections: [
      ("language_model.model.layers.0.self_attn.q_proj", rows, cols),
      ("language_model.model.layers.0.mlp.gate_proj", rows, cols),
      ("language_model.model.layers.1.linear_attn.in_proj_qkv", rows, cols),
      ("language_model.model.layers.1.linear_attn.in_proj_z", rows, cols),
      ("language_model.model.layers.1.linear_attn.out_proj", rows, cols),
    ])

    let ggufPairs: [(ggufBase: String, canonical: String, seed: Int)] = [
      ("blk.0.attn_q.weight", "model.layers.0.self_attn.q_proj", 1),
      ("blk.0.ffn_gate.weight", "model.layers.0.mlp.gate_proj", 2),
      ("blk.1.attn_qkv.weight", "model.layers.1.linear_attn.in_proj_qkv", 3),
      ("blk.1.attn_gate.weight", "model.layers.1.linear_attn.in_proj_z", 4),
      ("blk.1.ssm_out.weight", "model.layers.1.linear_attn.out_proj", 5),
    ]
    var ggufTensors: [(String, [UInt64], [Float])] = []
    var referenceDeltas: [String: MLXArray] = [:]
    for item in ggufPairs {
      let aValues = (0 ..< rank * cols).map { Float(cos(Double($0 + item.seed * 19) * 0.11)) * 0.15 }
      let bValues = (0 ..< rows * rank).map { Float(sin(Double($0 + item.seed * 29) * 0.17)) * 0.15 }
      // ggml fastest-first order: lora_a has dims [cols, rank], lora_b has dims [rank, rows].
      ggufTensors.append((item.ggufBase + ".lora_a", [UInt64(cols), UInt64(rank)], aValues))
      ggufTensors.append((item.ggufBase + ".lora_b", [UInt64(rank), UInt64(rows)], bValues))
      let aRef = MLXArray(aValues, [rank, cols])
      let bRef = MLXArray(bValues, [rows, rank])
      referenceDeltas[item.canonical] = matmul(bRef, aRef) * MLXArray(alpha / Float(rank))
    }

    let ggufFile = root.appendingPathComponent("qwen38-super.gguf")
    try Self.writeSyntheticGGUFLoRA(to: ggufFile, architecture: "qwen35", alpha: alpha, tensors: ggufTensors)

    // Verify exact shape transposition and B @ A * (alpha / r) math.
    let loaded = try NativeLoRAAffineFoldRow1705.loadAdapter(ggufFile)
    #expect(loaded.format == .gguf)
    #expect(loaded.rank == rank)
    #expect(abs(loaded.alpha - Double(alpha)) < 1e-6)
    #expect(abs(loaded.scale - Double(alpha) / Double(rank)) < 1e-6)
    for item in ggufPairs {
      let mod = try #require(loaded.modules[item.canonical])
      #expect(mod.a.shape == [rank, cols])
      #expect(mod.b.shape == [rows, rank])
      let diff = abs(NativeLoRAAffineFoldRow1705.delta(mod) - referenceDeltas[item.canonical]!).max().item(Float.self)
      #expect(diff < 1e-6)
    }

    // Fold directly from the .gguf file path into the 4-bit MLX checkpoint.
    let outDirect = root.appendingPathComponent("out-direct")
    let directRecord = try await NativeLoRAAffineFoldRow1705.runMerge([modelDir.path, ggufFile.path, outDirect.path, "--no-calibration"]) { _ in }
    #expect(directRecord["adapterFormat"] as? String == "gguf")
    #expect(directRecord["foldedModules"] as? Int == 5)
    #expect((directRecord["changedCodes"] as? Int ?? 0) > 0)
    let directCheck = try await NativeLoRAAffineFoldRow1705.runCheck([modelDir.path, ggufFile.path, outDirect.path, "--no-calibration"])
    #expect(directCheck["passed"] as? Bool == true)
    #expect((directCheck["deltaRetentionMedian"] as? Double ?? 0) > 0.5)

    // Fold from a Phase-1-style imported GGUF adapter directory (.orvlet-adapter.json with `weightFile`, no adapter_config.json).
    let importedDir = root.appendingPathComponent("imported-gguf-adapter")
    try FileManager.default.createDirectory(at: importedDir, withIntermediateDirectories: true)
    let copiedGGUF = importedDir.appendingPathComponent("adapter.gguf")
    try FileManager.default.copyItem(at: ggufFile, to: copiedGGUF)
    let importRecord: [String: Any] = [
      "format": "orvlet.adapter",
      "version": 1,
      "id": "imported-gguf-adapter",
      "adapterFormat": "gguf",
      "weightFile": "adapter.gguf",
      "baseModel": "orvlet/qwen38-gguf",
      "adapterSHA256": try EngineResolvedAdapter.sha256(copiedGGUF),
    ]
    try JSONSerialization.data(withJSONObject: importRecord)
      .write(to: importedDir.appendingPathComponent(".orvlet-adapter.json"))

    let outFolder = root.appendingPathComponent("out-folder")
    let folderRecord = try await NativeLoRAAffineFoldRow1705.runMerge([modelDir.path, importedDir.path, outFolder.path, "--no-calibration"]) { _ in }
    #expect(folderRecord["adapterFormat"] as? String == "gguf")
    #expect(folderRecord["foldedModules"] as? Int == 5)
    let folderCheck = try await NativeLoRAAffineFoldRow1705.runCheck([modelDir.path, importedDir.path, outFolder.path, "--no-calibration"])
    #expect(folderCheck["passed"] as? Bool == true)

    // Refusals: non-adapter GGUF, embedding LoRA, and mismatched lora_a/lora_b rank.
    let notAdapter = root.appendingPathComponent("not-adapter.gguf")
    try Self.writeSyntheticGGUFLoRA(to: notAdapter, generalType: "model", tensors: [
      ("blk.0.attn_q.weight.lora_a", [128, 4], [Float](repeating: 0.1, count: 512)),
      ("blk.0.attn_q.weight.lora_b", [4, 64], [Float](repeating: 0.1, count: 256)),
    ])
    #expect(throws: CoreFailure.self) { _ = try NativeLoRAAffineFoldRow1705.loadAdapter(notAdapter) }

    let embdLoRA = root.appendingPathComponent("embd-lora.gguf")
    try Self.writeSyntheticGGUFLoRA(to: embdLoRA, tensors: [
      ("token_embd.weight.lora_a", [128, 4], [Float](repeating: 0.1, count: 512)),
      ("token_embd.weight.lora_b", [4, 64], [Float](repeating: 0.1, count: 256)),
    ])
    #expect(throws: CoreFailure.self) { _ = try NativeLoRAAffineFoldRow1705.loadAdapter(embdLoRA) }

    let badRankGGUF = root.appendingPathComponent("bad-rank.gguf")
    try Self.writeSyntheticGGUFLoRA(to: badRankGGUF, tensors: [
      ("blk.0.attn_q.weight.lora_a", [128, 4], [Float](repeating: 0.1, count: 512)),
      ("blk.0.attn_q.weight.lora_b", [6, 64], [Float](repeating: 0.1, count: 384)),
    ])
    #expect(throws: CoreFailure.self) { _ = try NativeLoRAAffineFoldRow1705.loadAdapter(badRankGGUF) }
  }

  // MARK: 3. Lossless orthogonal rank concatenation (`lora-concat`)

  @Test func loraConcatPreservesExactWeightedSumReportsOrthogonalityAndFeedsIntoLoRAMerge() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-lora-concat-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }

    let rows = 64, cols = 128
    // Build 3 mutually orthogonal adapters with heterogeneous ranks (4 + 8 + 4 = 16), mixed use_rslora,
    // custom --weights, and partial module overlap (`v_proj` only on adapters 1 and 2 -> rank 12).
    func makeDisjointBlock(rows: Int, cols: Int, rank: Int, rowStart: Int, colStart: Int, seed: Int) -> (a: MLXArray, b: MLXArray) {
      var aData = [Float](repeating: 0, count: rank * cols)
      var bData = [Float](repeating: 0, count: rows * rank)
      for r in 0 ..< rank {
        for c in 0 ..< 16 {
          aData[r * cols + (colStart + c)] = Float(cos(Double((r + 1) * (c + 3) + seed) * 0.37)) * 0.25
        }
        for o in 0 ..< 16 {
          bData[(rowStart + o) * rank + r] = Float(sin(Double((o + 2) * (r + 5) + seed) * 0.29)) * 0.25
        }
      }
      return (MLXArray(aData, [rank, cols]), MLXArray(bData, [rows, rank]))
    }

    let qMod = "model.layers.0.self_attn.q_proj"
    let vMod = "model.layers.0.self_attn.v_proj"
    let gMod = "model.layers.0.mlp.gate_proj"

    func writePEFT(_ dir: URL, rank: Int, alpha: Double, useRSLoRA: Bool, modules: [String: (a: MLXArray, b: MLXArray)]) throws {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      var tensors: [String: MLXArray] = [:]
      for (name, pair) in modules {
        tensors["base_model.model.\(name).lora_A.weight"] = pair.a
        tensors["base_model.model.\(name).lora_B.weight"] = pair.b
      }
      try MLX.save(arrays: tensors, url: dir.appendingPathComponent("adapter_model.safetensors"))
      let cfg: [String: Any] = [
        "peft_type": "LORA",
        "r": rank,
        "lora_alpha": alpha,
        "use_rslora": useRSLoRA,
        "target_modules": ["q_proj", "v_proj", "gate_proj"],
        "base_model_name_or_path": "orvlet/synthetic-qwen3",
        "bias": "none",
        "fan_in_fan_out": false,
      ]
      try JSONSerialization.data(withJSONObject: cfg, options: [.sortedKeys])
        .write(to: dir.appendingPathComponent("adapter_config.json"))
    }

    let a1Dir = root.appendingPathComponent("a1")
    let a2Dir = root.appendingPathComponent("a2")
    let a3Dir = root.appendingPathComponent("a3")

    let a1Modules: [String: (a: MLXArray, b: MLXArray)] = [
      qMod: makeDisjointBlock(rows: rows, cols: cols, rank: 4, rowStart: 0, colStart: 0, seed: 1),
      vMod: makeDisjointBlock(rows: rows, cols: cols, rank: 4, rowStart: 0, colStart: 0, seed: 2),
      gMod: makeDisjointBlock(rows: rows, cols: cols, rank: 4, rowStart: 0, colStart: 0, seed: 3),
    ]
    let a2Modules: [String: (a: MLXArray, b: MLXArray)] = [
      qMod: makeDisjointBlock(rows: rows, cols: cols, rank: 8, rowStart: 16, colStart: 32, seed: 4),
      vMod: makeDisjointBlock(rows: rows, cols: cols, rank: 8, rowStart: 16, colStart: 32, seed: 5),
      gMod: makeDisjointBlock(rows: rows, cols: cols, rank: 8, rowStart: 16, colStart: 32, seed: 6),
    ]
    let a3Modules: [String: (a: MLXArray, b: MLXArray)] = [
      qMod: makeDisjointBlock(rows: rows, cols: cols, rank: 4, rowStart: 32, colStart: 64, seed: 7),
      gMod: makeDisjointBlock(rows: rows, cols: cols, rank: 4, rowStart: 32, colStart: 64, seed: 8),
    ]
    try writePEFT(a1Dir, rank: 4, alpha: 8.0, useRSLoRA: false, modules: a1Modules)
    try writePEFT(a2Dir, rank: 8, alpha: 16.0, useRSLoRA: true, modules: a2Modules)
    try writePEFT(a3Dir, rank: 4, alpha: 4.0, useRSLoRA: false, modules: a3Modules)

    let weights: [Double] = [1.0, 0.5, -0.75]
    let concatOut = root.appendingPathComponent("super-concat")
    let concatRecord = try await NativeLoRAAffineFoldRow1705.runConcat([
      concatOut.path, a1Dir.path, a2Dir.path, a3Dir.path,
      "--weights", "1.0,0.5,-0.75", "--alpha", "32",
    ])
    #expect(concatRecord["object"] as? String == "orvlet.lora-concat")
    #expect(concatRecord["rank"] as? Int == 16)
    #expect(concatRecord["alpha"] as? Double == 32.0)
    #expect(concatRecord["hasRankPattern"] as? Bool == true)
    #expect(concatRecord["modules"] as? Int == 3)
    #expect(FileManager.default.fileExists(atPath: concatOut.appendingPathComponent("orvlet-lora-concat.json").path))
    #expect(!FileManager.default.fileExists(atPath: concatOut.path + ".tmp"))

    // Verify exact mathematical sum: s_out * B_concat @ A_concat == sum_i w_i * s_i * B_i @ A_i within 1e-5.
    // Compute the dense product in exact float64 over the loaded safetensors arrays so verification
    // is immune to GPU TF32 rounding when `swift test` runs without `MLX_ENABLE_TF32=0`.
    func exactDelta(_ mod: NativeLoRAAffineFoldRow1705.Adapter.Module) -> [Double] {
      eval(mod.a, mod.b)
      let a = mod.a.asArray(Float.self).map(Double.init)
      let b = mod.b.asArray(Float.self).map(Double.init)
      let mRows = mod.b.dim(0), mCols = mod.a.dim(1), r = mod.rank
      var out = [Double](repeating: 0, count: mRows * mCols)
      for row in 0 ..< mRows {
        for col in 0 ..< mCols {
          var sum = 0.0
          for k in 0 ..< r { sum += b[row * r + k] * a[k * mCols + col] }
          out[row * mCols + col] = sum * mod.scale
        }
      }
      return out
    }
    let loadedInputs = try [a1Dir, a2Dir, a3Dir].map(NativeLoRAAffineFoldRow1705.loadAdapter)
    let loadedConcat = try NativeLoRAAffineFoldRow1705.loadAdapter(concatOut)
    #expect(loadedConcat.rank == 16)
    #expect(loadedConcat.modules[qMod]?.rank == 16)
    #expect(loadedConcat.modules[gMod]?.rank == 16)
    #expect(loadedConcat.modules[vMod]?.rank == 12)
    for modName in [qMod, vMod, gMod] {
      let actual = exactDelta(try #require(loadedConcat.modules[modName]))
      var expected = [Double](repeating: 0, count: rows * cols)
      for (idx, input) in loadedInputs.enumerated() {
        if let mod = input.modules[modName] {
          let part = exactDelta(mod)
          for k in 0 ..< expected.count { expected[k] += part[k] * weights[idx] }
        }
      }
      let maxDiff = zip(actual, expected).map { abs($0 - $1) }.max() ?? 0
      #expect(maxDiff < 1e-5, "concatenated delta for \(modName) drifted by \(maxDiff)")
    }

    // Verify pairwise orthogonality report is near 0 for orthogonal synthetic adapters.
    let pairs = try #require(concatRecord["orthogonality"] as? [[String: Any]])
    #expect(pairs.count == 3)
    for pair in pairs {
      #expect((pair["deltaCosineMax"] as? Double ?? 1) < 1e-5)
      #expect((pair["columnSpaceCosineMax"] as? Double ?? 1) < 1e-5)
      #expect((pair["rowSpaceCosineMax"] as? Double ?? 1) < 1e-5)
    }

    // Verify pairwise orthogonality report is near 1 for collinear adapters.
    let col1 = root.appendingPathComponent("col1"), col2 = root.appendingPathComponent("col2")
    let basePair = makeDisjointBlock(rows: rows, cols: cols, rank: 4, rowStart: 0, colStart: 0, seed: 42)
    try writePEFT(col1, rank: 4, alpha: 4.0, useRSLoRA: false, modules: [qMod: basePair])
    try writePEFT(col2, rank: 4, alpha: 8.0, useRSLoRA: false, modules: [
      qMod: (a: basePair.a * MLXArray(Float(-2.5)), b: basePair.b * MLXArray(Float(1.7))),
    ])
    let colOut = root.appendingPathComponent("col-concat")
    let colRecord = try await NativeLoRAAffineFoldRow1705.runConcat([colOut.path, col1.path, col2.path])
    let colPairs = try #require(colRecord["orthogonality"] as? [[String: Any]])
    #expect(colPairs.count == 1)
    #expect((colPairs[0]["deltaCosineMean"] as? Double ?? 0) > 0.999)
    #expect((colPairs[0]["columnSpaceCosineMean"] as? Double ?? 0) > 0.999)
    #expect((colPairs[0]["rowSpaceCosineMean"] as? Double ?? 0) > 0.999)

    // Verify the concatenated super-adapter feeds directly into `lora-merge` and passes `lora-merge-check`.
    let modelDir = root.appendingPathComponent("model")
    try Self.writeMultiProjectionCheckpoint(at: modelDir, projections: [
      (qMod, rows, cols), (vMod, rows, cols), (gMod, rows, cols),
    ])
    let mergedDir = root.appendingPathComponent("merged-super")
    let mergeRecord = try await NativeLoRAAffineFoldRow1705.runMerge([modelDir.path, concatOut.path, mergedDir.path, "--no-calibration"]) { _ in }
    #expect(mergeRecord["foldedModules"] as? Int == 3)
    #expect(mergeRecord["hasRankPattern"] as? Bool == true)
    let checkRecord = try await NativeLoRAAffineFoldRow1705.runCheck([modelDir.path, concatOut.path, mergedDir.path, "--no-calibration"])
    #expect(checkRecord["passed"] as? Bool == true)

    // Argument and safety refusals.
    #expect(throws: CoreFailure.self) { _ = try NativeLoRAAffineFoldRow1705.parseConcat([root.appendingPathComponent("x").path, a1Dir.path]) }
    #expect(throws: CoreFailure.self) {
      _ = try NativeLoRAAffineFoldRow1705.parseConcat([
        root.appendingPathComponent("x").path, a1Dir.path, a2Dir.path, a3Dir.path, col1.path, col2.path,
      ])
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeLoRAAffineFoldRow1705.parseConcat([
        root.appendingPathComponent("x").path, a1Dir.path, a2Dir.path, "--weights", "1.0",
      ])
    }
    await #expect(throws: CoreFailure.self) {
      _ = try await NativeLoRAAffineFoldRow1705.runConcat([concatOut.path, a1Dir.path, a2Dir.path])
    }
  }

  // MARK: 4. Live GGUF LoRA resolution, format mismatch rejection, and CLabGGUF KV invalidation

  @Test func ggufAdapterResolutionDiscoveryMismatchRejectionAndCLabGGUFKVInvalidation() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-gguf-runtime-lora-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let adaptersDir = root.appendingPathComponent("adapters", isDirectory: true)
    try FileManager.default.createDirectory(at: adaptersDir, withIntermediateDirectories: true)

    // 1. Write a Phase-1-formatted GGUF adapter bundle (.orvlet-adapter.json with weightFile + adapter.gguf, NO adapter_config.json).
    let ggufAdapterDir = adaptersDir.appendingPathComponent("gguf-super", isDirectory: true)
    try FileManager.default.createDirectory(at: ggufAdapterDir, withIntermediateDirectories: true)
    let ggufWeights = ggufAdapterDir.appendingPathComponent("adapter.gguf")
    try Self.writeSyntheticGGUFLoRA(to: ggufWeights, architecture: "qwen35", alpha: 16.0, tensors: [
      ("blk.0.attn_q.weight.lora_a", [64, 8], [Float](repeating: 0.05, count: 512)),
      ("blk.0.attn_q.weight.lora_b", [8, 64], [Float](repeating: 0.05, count: 512)),
    ])
    let ggufSHA = try EngineResolvedAdapter.sha256(ggufWeights)
    let ggufRecord: [String: Any] = [
      "format": "orvlet.adapter",
      "version": 1,
      "id": "gguf-super",
      "adapterFormat": "gguf",
      "weightFile": "adapter.gguf",
      "baseModel": "orvlet/qwen38-gguf",
      "adapterSHA256": ggufSHA,
    ]
    try JSONSerialization.data(withJSONObject: ggufRecord)
      .write(to: ggufAdapterDir.appendingPathComponent(".orvlet-adapter.json"))

    // 2. Write a minimal MLX adapter bundle in the same adapters directory.
    let mlxAdapterDir = adaptersDir.appendingPathComponent("mlx-lora", isDirectory: true)
    try FileManager.default.createDirectory(at: mlxAdapterDir, withIntermediateDirectories: true)
    let mlxWeights = mlxAdapterDir.appendingPathComponent("adapters.safetensors")
    try MLX.save(arrays: ["model.layers.0.self_attn.q_proj.lora_a": MLXArray.zeros([64, 4]),
      "model.layers.0.self_attn.q_proj.lora_b": MLXArray.zeros([4, 64])], url: mlxWeights)
    try Data(#"{"fine_tune_type":"lora","num_layers":1,"lora_parameters":{"rank":4,"scale":2.0}}"#.utf8)
      .write(to: mlxAdapterDir.appendingPathComponent("adapter_config.json"))
    try JSONSerialization.data(withJSONObject: [
      "format": "orvlet.adapter", "version": 1, "id": "mlx-lora",
      "baseModel": "orvlet/qwen38-mlx", "adapterSHA256": try EngineResolvedAdapter.sha256(mlxWeights),
    ]).write(to: mlxAdapterDir.appendingPathComponent(".orvlet-adapter.json"))

    // Verify resolution of GGUF adapter (without adapter_config.json).
    let resolvedGGUF = try EngineResolvedAdapter.resolve("gguf-super", adaptersDirectory: adaptersDir.path)
    #expect(resolvedGGUF.format == .gguf)
    #expect(resolvedGGUF.weightsFileName == "adapter.gguf")
    #expect(resolvedGGUF.rank == 8)
    #expect(abs(resolvedGGUF.scale - 2.0) < 1e-6)
    #expect(resolvedGGUF.weightsSHA256 == ggufSHA)

    let resolvedMLX = try EngineResolvedAdapter.resolve("mlx-lora", adaptersDirectory: adaptersDir.path)
    #expect(resolvedMLX.format == .mlx)

    // Verify EngineAdapterStack.loaderProblem prevents every cross-format mismatch.
    let ggufStack = EngineAdapterStack(members: [.init(adapter: resolvedGGUF, weight: 1.0)])
    let mlxStack = EngineAdapterStack(members: [.init(adapter: resolvedMLX, weight: 1.0)])
    let mixedStack = EngineAdapterStack(members: [.init(adapter: resolvedGGUF, weight: 1.0), .init(adapter: resolvedMLX, weight: 1.0)])
    #expect(ggufStack.loaderProblem(.gguf) == nil)
    #expect(ggufStack.loaderProblem(.language)?.code == "invalid_input")
    #expect(ggufStack.loaderProblem(.vision)?.code == "unavailable_capability")
    #expect(mlxStack.loaderProblem(.gguf)?.code == "unavailable_capability")
    #expect(mixedStack.loaderProblem(.gguf)?.code == "unavailable_capability")
    #expect(mixedStack.loaderProblem(.language)?.code == "invalid_input")

    // Verify EngineModelHost discovers BOTH GGUF and MLX adapters via /lora-adapters, and refuses cross-format selection.
    var options = EngineOptions()
    options.adaptersDirectory = adaptersDir.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let listings = try await host.loraAdapterListings()
    #expect(Set(listings.map(\.path)) == ["gguf-super", "mlx-lora"])

    let ggufEntry = EngineCatalogEntry(
      id: "orvlet/qwen38-gguf", name: "Qwen3.8 GGUF", source: "orvlet", format: "gguf",
      path: root.appendingPathComponent("model.gguf").path, sizeBytes: 1024, kind: "chat",
      readiness: "ready", contextTokens: 4096)
    let mlxEntry = EngineCatalogEntry(
      id: "orvlet/qwen38-mlx", name: "Qwen3.8 MLX", source: "orvlet", format: "mlx",
      path: root.appendingPathComponent("model-mlx").path, sizeBytes: 1024, kind: "chat",
      readiness: "ready", contextTokens: 4096)

    // Matching GGUF adapter on GGUF model succeeds.
    let selectedGGUF = try #require(try await host.adapterSelection(NativeLoadProfile(adapter: "gguf-super"), entry: ggufEntry))
    #expect(selectedGGUF.members.count == 1)
    #expect(selectedGGUF.members[0].adapter.format == .gguf)

    // Mismatches are refused cleanly: MLX adapter on GGUF model and GGUF adapter on MLX model.
    // Even if baseModel matched, format mismatch must refuse!
    let wrongFmtDir = adaptersDir.appendingPathComponent("mlx-for-gguf", isDirectory: true)
    try FileManager.default.copyItem(at: mlxAdapterDir, to: wrongFmtDir)
    try JSONSerialization.data(withJSONObject: [
      "format": "orvlet.adapter", "version": 1, "id": "mlx-for-gguf",
      "baseModel": "orvlet/qwen38-gguf",
      "adapterSHA256": try EngineResolvedAdapter.sha256(wrongFmtDir.appendingPathComponent("adapters.safetensors")),
    ]).write(to: wrongFmtDir.appendingPathComponent(".orvlet-adapter.json"))
    await #expect(throws: CoreFailure.self) {
      _ = try await host.adapterSelection(NativeLoadProfile(adapter: "mlx-for-gguf"), entry: ggufEntry)
    }

    let wrongGGUFDir = adaptersDir.appendingPathComponent("gguf-for-mlx", isDirectory: true)
    try FileManager.default.copyItem(at: ggufAdapterDir, to: wrongGGUFDir)
    try JSONSerialization.data(withJSONObject: [
      "format": "orvlet.adapter", "version": 1, "id": "gguf-for-mlx",
      "adapterFormat": "gguf", "weightFile": "adapter.gguf",
      "baseModel": "orvlet/qwen38-mlx", "adapterSHA256": ggufSHA,
    ]).write(to: wrongGGUFDir.appendingPathComponent(".orvlet-adapter.json"))
    await #expect(throws: CoreFailure.self) {
      _ = try await host.adapterSelection(NativeLoadProfile(adapter: "gguf-for-mlx"), entry: mlxEntry)
    }

    // Checksum tamper on GGUF adapter is refused.
    let tamperedDir = adaptersDir.appendingPathComponent("gguf-tampered", isDirectory: true)
    try FileManager.default.copyItem(at: ggufAdapterDir, to: tamperedDir)
    let handle = try FileHandle(forWritingTo: tamperedDir.appendingPathComponent("adapter.gguf"))
    try handle.seekToEnd()
    try handle.write(contentsOf: Data([0xFF]))
    try handle.close()
    #expect(throws: CoreFailure.self) { _ = try EngineResolvedAdapter.resolve("gguf-tampered", adaptersDirectory: adaptersDir.path) }

    // Unsafe weightFile path traversal is refused.
    let escapeDir = adaptersDir.appendingPathComponent("gguf-escape", isDirectory: true)
    try FileManager.default.createDirectory(at: escapeDir, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: [
      "format": "orvlet.adapter", "version": 1, "id": "gguf-escape",
      "adapterFormat": "gguf", "weightFile": "../gguf-super/adapter.gguf",
      "baseModel": "orvlet/qwen38-gguf", "adapterSHA256": ggufSHA,
    ]).write(to: escapeDir.appendingPathComponent(".orvlet-adapter.json"))
    #expect(throws: CoreFailure.self) { _ = try EngineResolvedAdapter.resolve("gguf-escape", adaptersDirectory: adaptersDir.path) }

    await host.shutdown()

    // 3. CLabGGUF C++ LoRA validation & KV cache / warm-slot invalidation on shell model.
    let shell = try #require(lab_gguf_create_empty_for_testing())
    defer { lab_gguf_free(shell) }

    func callSetTest(_ specs: [(String, Float)]) -> Int32 {
      var err = [CChar](repeating: 0, count: 512)
      if specs.isEmpty { return lab_gguf_set_lora_adapters_for_testing(shell, nil, nil, 0, &err, err.count) }
      let copies = specs.map { strdup($0.0) }
      defer { copies.forEach { free($0) } }
      let ptrs: [UnsafePointer<CChar>?] = copies.map { UnsafePointer($0) }
      let scales = specs.map(\.1)
      return ptrs.withUnsafeBufferPointer { pBuf in
        scales.withUnsafeBufferPointer { sBuf in
          lab_gguf_set_lora_adapters_for_testing(shell, pBuf.baseAddress, sBuf.baseAddress, specs.count, &err, err.count)
        }
      }
    }

    func warmStats() -> (slots: Int, bytes: Int, epoch: UInt64) {
      var slots = 0, bytes = 0
      var epoch: UInt64 = 0
      lab_gguf_warm_slot_stats_for_testing(shell, &slots, &bytes, &epoch)
      return (slots, bytes, epoch)
    }

    // Invalid inputs are refused before mutating state.
    #expect(callSetTest([("a", 1), ("b", 1), ("c", 1), ("d", 1), ("e", 1)]) == 1, "more than 4 adapters refused")
    #expect(callSetTest([("a", 4.5)]) == 1, "out-of-range scale refused")
    #expect(callSetTest([("a", 1.0), ("a", 0.5)]) == 1, "duplicate path refused")
    // Real call against weightless shell fails cleanly without crashing.
    var realErr = [CChar](repeating: 0, count: 512)
    let p = strdup("/nonexistent/adapter.gguf")
    defer { free(p) }
    let pArr: [UnsafePointer<CChar>?] = [UnsafePointer(p)]
    let sArr: [Float] = [1.0]
    let realStatus = pArr.withUnsafeBufferPointer { pb in
      sArr.withUnsafeBufferPointer { sb in
        lab_gguf_set_lora_adapters(shell, pb.baseAddress, sb.baseAddress, 1, &realErr, realErr.count)
      }
    }
    #expect(realStatus == -1)

    // Populate warm KV slots, then attach adapter -> warm slots wiped & kept_epoch advances.
    #expect(lab_gguf_push_warm_slot_for_testing(shell, "pc-1111111111111111", 4096, 32))
    #expect(lab_gguf_push_warm_slot_for_testing(shell, "pc-2222222222222222", 8192, 64))
    let beforeAttach = warmStats()
    #expect(beforeAttach.slots == 2 && beforeAttach.bytes == 12288)

    #expect(callSetTest([("/adapters/a.gguf", 1.0)]) == 0)
    #expect(lab_gguf_active_lora_count(shell) == 1)
    let afterAttach = warmStats()
    #expect(afterAttach.slots == 0 && afterAttach.bytes == 0)
    #expect(afterAttach.epoch == beforeAttach.epoch + 1)

    // Re-applying identical (path, scale) preserves warm KV slots and does NOT bump kept_epoch.
    #expect(lab_gguf_push_warm_slot_for_testing(shell, "pc-3333333333333333", 2048, 16))
    let beforeNoOp = warmStats()
    #expect(callSetTest([("/adapters/a.gguf", 1.0)]) == 0)
    let afterNoOp = warmStats()
    #expect(afterNoOp.slots == 1 && afterNoOp.bytes == 2048 && afterNoOp.epoch == beforeNoOp.epoch)

    // Changing only the scale invalidates KV cache and bumps kept_epoch.
    #expect(callSetTest([("/adapters/a.gguf", 0.5)]) == 0)
    let afterScaleChange = warmStats()
    #expect(afterScaleChange.slots == 0 && afterScaleChange.bytes == 0)
    #expect(afterScaleChange.epoch == beforeNoOp.epoch + 1)

    // Clearing adapters invalidates KV cache and drops active count to 0.
    #expect(lab_gguf_push_warm_slot_for_testing(shell, "pc-4444444444444444", 1024, 8))
    let beforeClear = warmStats()
    lab_gguf_clear_lora_adapters(shell)
    #expect(lab_gguf_active_lora_count(shell) == 0)
    let afterClear = warmStats()
    #expect(afterClear.slots == 0 && afterClear.bytes == 0 && afterClear.epoch == beforeClear.epoch + 1)
  }
}
