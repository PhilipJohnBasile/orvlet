// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Accelerate
import CoreFoundation
import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Tokenizers

// Row 1705 (specs/orvlet-engine-tensorfold-rows-1702-1706.md): fold a PEFT LoRA adapter into a 4-bit
// MLX affine checkpoint on each group's existing (scale, bias) grid, without the dense base, with
// GPTQ-style error propagation along the upper Cholesky factor of (H + add I)^-1, where H is the
// projection's input second moment captured from the quantized model on calibration text.
// `--quantize` instead merges into a dense base and quantizes fresh; `lora-merge-check` measures the
// result against the exact dense reference.

enum NativeLoRAAffineFoldRow1705 {
  // MARK: Linear algebra

  /// Pure Swift upper factor U with UᵀU = (H + add I)⁻¹ (row-major), for small matrices and tests.
  static func choleskyInverseFactor(hessian: [Float], n: Int, add: Float) throws -> [Float] {
    var z = hessian.map(Double.init)
    for i in 0 ..< n { z[i * n + i] += Double(add) }
    for j in stride(from: n - 1, through: 0, by: -1) {
      var dotTail = 0.0
      for k in (j + 1) ..< n { dotTail += z[j * n + k] * z[j * n + k] }
      let d = z[j * n + j] - dotTail
      guard d > 0 else { throw CoreFailure(code: "invalid_input", message: "Hessian is not positive definite at column \(j).") }
      let zz = d.squareRoot()
      z[j * n + j] = zz
      for i in 0 ..< j {
        var s = 0.0
        for k in (j + 1) ..< n { s += z[i * n + k] * z[j * n + k] }
        z[i * n + j] = (z[i * n + j] - s) / zz
      }
    }
    for r in 0 ..< n { for c in 0 ..< r { z[r * n + c] = 0 } }
    var row = [Double](repeating: 0, count: n)
    for i in stride(from: n - 1, through: 0, by: -1) {
      let inv = 1.0 / z[i * n + i]
      for k in 0 ..< n { row[k] = 0 }
      row[i] = inv
      for k in (i + 1) ..< n {
        let zik = z[i * n + k]
        if zik == 0 { continue }
        for c in k ..< n { row[c] -= zik * z[k * n + c] }
      }
      for c in (i + 1) ..< n { row[c] *= inv }
      for c in i ..< n { z[i * n + c] = row[c] }
    }
    return z.map(Float.init)
  }

  /// LAPACK (Accelerate) float64 upper factor U with UᵀU = (H + add I)⁻¹, row-major.
  static func inverseCholeskyUpper(_ hessian: [Double], n: Int, add: Double) throws -> [Double] {
    var a = hessian
    for i in 0 ..< n { a[i * n + i] += add }
    var order = __CLPK_integer(n), lda = __CLPK_integer(n), info: __CLPK_integer = 0
    var lower = CChar(UInt8(ascii: "L")), upper = CChar(UInt8(ascii: "U"))
    // Row-major symmetric H is the same matrix read column-major.
    dpotrf_(&lower, &order, &a, &lda, &info)
    guard info == 0 else { throw CoreFailure(code: "invalid_input", message: "H + add I is not positive definite (LAPACK dpotrf \(info)).") }
    dpotri_(&lower, &order, &a, &lda, &info)
    guard info == 0 else { throw CoreFailure(code: "invalid_input", message: "Inverting H + add I failed (LAPACK dpotri \(info)).") }
    for column in 0 ..< n { for row in 0 ..< column { a[row + column * n] = a[column + row * n] } }
    dpotrf_(&upper, &order, &a, &lda, &info)
    guard info == 0 else { throw CoreFailure(code: "invalid_input", message: "Factoring (H + add I)^-1 failed (LAPACK dpotrf \(info)).") }
    var result = [Double](repeating: 0, count: n * n)
    for i in 0 ..< n { for j in i ..< n { result[i * n + j] = a[i + j * n] } }
    return result
  }

  /// The unit-test fold: one row-major 4-bit matrix on its existing grid, error carried along U.
  static func foldAddRounded(
    words: inout [UInt32], scales: [Float], biases: [Float], rows: Int, cols: Int, group: Int = 64,
    delta: [Float], hessian: [Float], add: Float = 0.05
  ) throws -> Int {
    let u = try choleskyInverseFactor(hessian: hessian, n: cols, add: add)
    let wordsPerRow = cols / 8
    let groupsPerRow = cols / group
    var target = [Float](repeating: 0, count: rows * cols)
    for r in 0 ..< rows {
      for c in 0 ..< cols {
        let q = Float((words[r * wordsPerRow + c / 8] >> (4 * (c % 8))) & 0x0f)
        let g = r * groupsPerRow + c / group
        target[r * cols + c] = q * scales[g] + biases[g] + delta[r * cols + c]
      }
    }
    var fresh = [UInt32](repeating: 0, count: rows * wordsPerRow)
    for r in 0 ..< rows {
      for j in 0 ..< cols {
        let g = r * groupsPerRow + j / group
        let s = scales[g], b = biases[g]
        let value = target[r * cols + j]
        let code = s == 0 ? 0 : min(15, max(0, Int(((value - b) / s).rounded())))
        fresh[r * wordsPerRow + j / 8] |= UInt32(code) << (4 * (j % 8))
        let error = u[j * cols + j] != 0 ? (value - (s * Float(code) + b)) / u[j * cols + j] : 0
        if error == 0 { continue }
        for k in (j + 1) ..< cols { target[r * cols + k] -= error * u[j * cols + k] }
      }
    }
    var changed = 0
    for i in words.indices {
      var diff = words[i] ^ fresh[i]
      while diff != 0 {
        if diff & 0x0f != 0 { changed += 1 }
        diff >>= 4
      }
      words[i] = fresh[i]
    }
    return changed
  }

  // MARK: 4-bit affine codes

  static var shifts: MLXArray { MLXArray((0 ..< 8).map { UInt32(4 * $0) }) }

  /// Codes [rows, cols] (float32 0...15) of packed 4-bit words [rows, cols / 8].
  static func unpack(_ words: MLXArray) -> MLXArray {
    let rows = words.dim(0), packed = words.dim(1)
    let expanded = (words.reshaped(rows, packed, 1) >> shifts.reshaped(1, 1, 8)) & MLXArray(UInt32(0xF))
    return expanded.reshaped(rows, packed * 8).asType(.float32)
  }

  static func pack(_ codes: MLXArray) -> MLXArray {
    let rows = codes.dim(0), cols = codes.dim(1)
    return (codes.asType(.uint32).reshaped(rows, cols / 8, 8) << shifts.reshaped(1, 1, 8)).sum(axis: -1).asType(.uint32)
  }

  static func dequantize(codes: MLXArray, scales: MLXArray, biases: MLXArray, group: Int) -> MLXArray {
    let rows = codes.dim(0), cols = codes.dim(1)
    let s = scales.asType(.float32).reshaped(rows, cols / group, 1)
    let b = biases.asType(.float32).reshaped(rows, cols / group, 1)
    return (codes.reshaped(rows, cols / group, group) * s + b).reshaped(rows, cols)
  }

  struct FoldStatistics {
    var changedCodes = 0
    var naiveChangedCodes = 0
    /// tr(E H Eᵀ) of the folded and of the naive nearest-code result against base + delta.
    var weightedError = 0.0
    var naiveWeightedError = 0.0
  }

  /// GPTQ on the existing grid: columns in order, each rounded to its group's (scale, bias) code,
  /// its error divided by U[j, j] carried to later columns along row j of U (lazy 128-column blocks).
  static func foldOnGrid(words: MLXArray, scales: MLXArray, biases: MLXArray, group: Int, delta: MLXArray,
    hessian: MLXArray?, inverseFactor: MLXArray) -> (words: MLXArray, statistics: FoldStatistics) {
    let rows = words.dim(0), cols = words.dim(1) * 8
    let baseCodes = unpack(words)
    let target = dequantize(codes: baseCodes, scales: scales, biases: biases, group: group) + delta
    let s32 = scales.asType(.float32), b32 = biases.asType(.float32)
    func code(_ column: MLXArray, _ g: Int) -> MLXArray {
      let s = s32[0..., g], b = b32[0..., g]
      let raw = which(s .!= 0, round((column - b) / which(s .!= 0, s, MLXArray(Float(1)))), MLXArray(Float(0)))
      return clip(raw, min: 0, max: 15)
    }
    var remaining = target
    var blocks: [MLXArray] = []
    let blockSize = 128
    var start = 0
    while start < cols {
      let end = min(cols, start + blockSize)
      var block = remaining[0..., start ..< end]
      let factor = inverseFactor[start ..< end, start ..< end]
      var codes: [MLXArray] = [], errors: [MLXArray] = []
      for local in 0 ..< (end - start) {
        let j = start + local
        let column = block[0..., local]
        let q = code(column, j / group)
        let g = j / group
        let deq = q * s32[0..., g] + b32[0..., g]
        let error = (column - deq) / factor[local, local]
        // U is upper triangular, so this leaves earlier columns as they are.
        block = block - error.reshaped(rows, 1) * factor[local].reshaped(1, end - start)
        codes.append(q)
        errors.append(error)
      }
      let blockCodes = stacked(codes, axis: 1)
      if end < cols {
        let e = stacked(errors, axis: 1)
        let tail = remaining[0..., end...] - matmul(e, inverseFactor[start ..< end, end...])
        remaining = concatenated([remaining[0..., ..<end], tail], axis: 1)
      }
      eval(blockCodes, remaining)
      blocks.append(blockCodes)
      start = end
    }
    let folded = concatenated(blocks, axis: 1)
    var naive = clip(round((target.reshaped(rows, cols / group, group) - b32.reshaped(rows, cols / group, 1))
      / which(s32 .!= 0, s32, MLXArray(Float(1))).reshaped(rows, cols / group, 1)), min: 0, max: 15).reshaped(rows, cols)
    naive = which(repeated(s32 .!= 0, count: group, axis: 1), naive, MLXArray(Float(0)))
    var statistics = FoldStatistics()
    statistics.changedCodes = (folded .!= baseCodes).sum().item(Int.self)
    statistics.naiveChangedCodes = (naive .!= baseCodes).sum().item(Int.self)
    if let hessian {
      let e1 = dequantize(codes: folded, scales: scales, biases: biases, group: group) - target
      let e2 = dequantize(codes: naive, scales: scales, biases: biases, group: group) - target
      statistics.weightedError = Double((matmul(e1, hessian) * e1).sum().item(Float.self))
      statistics.naiveWeightedError = Double((matmul(e2, hessian) * e2).sum().item(Float.self))
    }
    return (pack(folded), statistics)
  }

  // MARK: PEFT and GGUF LoRA adapters

  struct Adapter {
    enum Format: String { case peft, gguf }
    struct Module {
      let a: MLXArray
      let b: MLXArray
      let rank: Int
      let alpha: Double
      let scale: Double
      /// Alternate HF/MLX module names (for GGUF tensors whose target depends on layer type, e.g. attn_qkv).
      let alternateNames: [String]
    }
    let format: Format
    let directory: URL
    let rank: Int
    let alpha: Double
    let scale: Double
    let useRSLoRA: Bool
    let hasRankPattern: Bool
    let hasAlphaPattern: Bool
    let targetModules: [String]
    let baseModel: String?
    /// Canonical model module path (for example `model.layers.0.self_attn.q_proj`) to its factors.
    let modules: [String: Module]
    let sha256: String
  }

  /// Hugging Face PEFT pattern lookup (`rank_pattern` / `alpha_pattern`): exact key first, then
  /// longest `.`-delimited suffix match, falling back to anchored regex match when pattern keys
  /// contain regex metacharacters.
  static func lookupPattern<T>(_ pattern: [String: T], for moduleName: String) -> T? {
    guard !pattern.isEmpty else { return nil }
    if let exact = pattern[moduleName] { return exact }
    let prefixed = "base_model.model." + moduleName
    if let exactPrefixed = pattern[prefixed] { return exactPrefixed }
    var bestKey: String?
    var bestValue: T?
    for (rawKey, value) in pattern {
      let key = rawKey.hasPrefix("base_model.model.") ? String(rawKey.dropFirst("base_model.model.".count)) : rawKey
      let matches = moduleName == key || moduleName.hasSuffix("." + key)
      if matches, bestKey == nil || key.count > bestKey!.count || (key.count == bestKey!.count && key < bestKey!) {
        bestKey = key
        bestValue = value
      }
    }
    if let bestValue { return bestValue }
    for key in pattern.keys.sorted(by: { $0.count != $1.count ? $0.count > $1.count : $0 < $1 }) {
      if let regex = try? NSRegularExpression(pattern: "^(?:.*\\.)?(?:" + key + ")$"),
        regex.firstMatch(in: moduleName, range: NSRange(moduleName.startIndex..., in: moduleName)) != nil {
        return pattern[key]
      }
    }
    return nil
  }

  /// Maps a GGUF LoRA tensor base name (with `.lora_a`/`.lora_b` and optional `.weight` stripped)
  /// to candidate Hugging Face / MLX module paths, aligned with `EngineGGUFToMLXCommand` and pinned
  /// llama.cpp `tensor_mapping.py` (including Qwen3.5/Qwen3.8 hybrid GatedDeltaNet projections).
  static func mlxModuleCandidates(forGGUFBaseName rawName: String, architecture: String?) -> [String]? {
    let base = rawName.hasSuffix(".weight") ? String(rawName.dropLast(".weight".count)) : rawName
    if base == "output" { return ["lm_head"] }
    let parts = base.split(separator: ".")
    guard parts.count == 3, parts[0] == "blk", let layer = Int(parts[1]), layer >= 0 else { return nil }
    let prefix = "model.layers.\(layer)."
    let isHybridQwen = ["qwen35", "qwen35moe", "qwen3next", "qwen4exp"].contains(architecture?.lowercased() ?? "")
    switch parts[2] {
    case "attn_q": return [prefix + "self_attn.q_proj"]
    case "attn_k": return [prefix + "self_attn.k_proj"]
    case "attn_v": return [prefix + "self_attn.v_proj"]
    case "attn_output": return [prefix + "self_attn.o_proj"]
    case "ffn_gate": return [prefix + "mlp.gate_proj"]
    case "ffn_up": return [prefix + "mlp.up_proj"]
    case "ffn_down": return [prefix + "mlp.down_proj"]
    case "ffn_gate_up": return [prefix + "mlp.gate_up_proj"]
    case "ffn_gate_shexp": return [prefix + "mlp.shared_expert.gate_proj"]
    case "ffn_up_shexp": return [prefix + "mlp.shared_expert.up_proj"]
    case "ffn_down_shexp": return [prefix + "mlp.shared_expert.down_proj"]
    case "ffn_gate_inp_shexp": return [prefix + "mlp.shared_expert_gate"]
    case "attn_qkv":
      return isHybridQwen
        ? [prefix + "linear_attn.in_proj_qkv", prefix + "self_attn.qkv_proj"]
        : [prefix + "self_attn.qkv_proj", prefix + "linear_attn.in_proj_qkv"]
    case "attn_gate":
      return isHybridQwen
        ? [prefix + "linear_attn.in_proj_z", prefix + "self_attn.gate_proj"]
        : [prefix + "self_attn.gate_proj", prefix + "linear_attn.in_proj_z"]
    case "ssm_out": return [prefix + "linear_attn.out_proj"]
    case "ssm_alpha": return [prefix + "linear_attn.in_proj_a"]
    case "ssm_beta": return [prefix + "linear_attn.in_proj_b"]
    case "ssm_ba": return [prefix + "linear_attn.in_proj_ba"]
    case "ssm_in": return [prefix + "linear_attn.in_proj_qkvz", prefix + "linear_attn.in_proj"]
    case "ssm_dt": return [prefix + "linear_attn.dt_proj"]
    default: return nil
    }
  }

  /// Loads either a PEFT LoRA folder (`adapter_config.json` + `adapter_model.safetensors`), a
  /// direct `.gguf` LoRA file, or a folder containing a single `*.gguf` LoRA file.
  static func loadAdapter(_ location: URL) throws -> Adapter {
    let fm = FileManager.default
    let standardized = location.standardizedFileURL
    var isDirectory: ObjCBool = false
    guard fm.fileExists(atPath: standardized.path, isDirectory: &isDirectory) else {
      throw CoreFailure(code: "model_not_found", message: "\(standardized.path) does not exist.")
    }
    if !isDirectory.boolValue {
      guard standardized.pathExtension.lowercased() == "gguf" else {
        throw CoreFailure(code: "invalid_input",
          message: "\(standardized.path) is neither a PEFT LoRA folder nor a .gguf LoRA file.")
      }
      return try loadGGUFAdapter(file: standardized)
    }
    let configURL = standardized.appendingPathComponent("adapter_config.json")
    if fm.fileExists(atPath: configURL.path) {
      return try loadPEFTAdapter(directory: standardized)
    }
    // Imported adapter folder containing a GGUF LoRA file (optionally named in `.orvlet-adapter.json`).
    let recordURL = standardized.appendingPathComponent(EngineResolvedAdapter.recordName)
    if let data = try? Data(contentsOf: recordURL),
      let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let weightFile = (record["weightFile"] as? String) ?? (record["weightsFile"] as? String), !weightFile.isEmpty {
      guard !weightFile.contains("/"), !weightFile.contains("\\"), weightFile != ".", weightFile != "..",
        weightFile.lowercased().hasSuffix(".gguf") else {
        throw CoreFailure(code: "invalid_input", message: "The adapter record names an invalid GGUF weightFile '\(weightFile)'.")
      }
      let ggufFile = standardized.appendingPathComponent(weightFile)
      guard fm.fileExists(atPath: ggufFile.path) else {
        throw CoreFailure(code: "model_not_found", message: "\(ggufFile.path) does not exist.")
      }
      return try loadGGUFAdapter(file: ggufFile)
    }
    let ggufFiles = ((try? fm.contentsOfDirectory(atPath: standardized.path)) ?? [])
      .filter { $0.lowercased().hasSuffix(".gguf") }.sorted()
    if ggufFiles.count == 1 {
      return try loadGGUFAdapter(file: standardized.appendingPathComponent(ggufFiles[0]))
    }
    if ggufFiles.count > 1 {
      throw CoreFailure(code: "invalid_input",
        message: "\(standardized.path) contains multiple .gguf files; pass the exact .gguf LoRA file path.")
    }
    throw CoreFailure(code: "invalid_input",
      message: "\(standardized.path) has no readable adapter_config.json (PEFT LoRA folder) or .gguf LoRA file.")
  }

  private static func loadPEFTAdapter(directory: URL) throws -> Adapter {
    let configURL = directory.appendingPathComponent("adapter_config.json")
    guard let data = try? Data(contentsOf: configURL), let config = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "invalid_input", message: "\(directory.path) has no readable adapter_config.json (a PEFT LoRA adapter folder).")
    }
    if let type = config["peft_type"] as? String, type.uppercased() != "LORA" {
      throw CoreFailure(code: "unavailable_capability", message: "Only PEFT LoRA adapters fold; this adapter is \(type).")
    }
    guard let rank = (config["r"] as? NSNumber)?.intValue, rank > 0 else {
      throw CoreFailure(code: "invalid_input", message: "adapter_config.json has no positive rank r.")
    }
    let alpha = (config["lora_alpha"] as? NSNumber)?.doubleValue ?? Double(rank)
    guard alpha.isFinite else { throw CoreFailure(code: "invalid_input", message: "adapter_config.json has a non-finite lora_alpha.") }
    if config["fan_in_fan_out"] as? Bool == true {
      throw CoreFailure(code: "unavailable_capability", message: "fan_in_fan_out adapters are not supported.")
    }
    if config["use_dora"] as? Bool == true { throw CoreFailure(code: "unavailable_capability", message: "DoRA adapters do not fold onto a fixed grid.") }
    if let bias = config["bias"] as? String, bias != "none" {
      throw CoreFailure(code: "unavailable_capability", message: "Adapters that train biases (bias: \(bias)) are not supported.")
    }
    var rankPattern: [String: Int] = [:]
    if let raw = config["rank_pattern"] as? [String: Any] {
      for (key, value) in raw {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.isFinite, number.doubleValue.rounded(.towardZero) == number.doubleValue,
          number.intValue > 0 else {
          throw CoreFailure(code: "invalid_input", message: "rank_pattern['\(key)'] must be a positive integer.")
        }
        rankPattern[key] = number.intValue
      }
    }
    var alphaPattern: [String: Double] = [:]
    if let raw = config["alpha_pattern"] as? [String: Any] {
      for (key, value) in raw {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.isFinite else {
          throw CoreFailure(code: "invalid_input", message: "alpha_pattern['\(key)'] must be a finite number.")
        }
        alphaPattern[key] = number.doubleValue
      }
    }
    if let saved = config["modules_to_save"] as? [Any], !saved.isEmpty {
      throw CoreFailure(code: "unavailable_capability", message: "modules_to_save replaces whole modules and cannot be folded.")
    }
    let useRSLoRA = config["use_rslora"] as? Bool == true
    let globalScale = useRSLoRA ? alpha / Double(rank).squareRoot() : alpha / Double(rank)
    let weightsURL = directory.appendingPathComponent("adapter_model.safetensors")
    guard FileManager.default.fileExists(atPath: weightsURL.path) else {
      throw CoreFailure(code: "invalid_input", message: "\(directory.path) has no adapter_model.safetensors.")
    }
    let weights = try MLX.loadArrays(url: weightsURL)
    var a: [String: MLXArray] = [:], b: [String: MLXArray] = [:]
    for (key, value) in weights {
      var name = key
      for prefix in ["base_model.model."] where name.hasPrefix(prefix) { name = String(name.dropFirst(prefix.count)) }
      let factor: String
      if name.hasSuffix(".lora_A.weight") || name.hasSuffix(".lora_B.weight") {
        factor = String(name.suffix(13).prefix(6))
        name = String(name.dropLast(14))
      } else if name.hasSuffix(".lora_A.default.weight") || name.hasSuffix(".lora_B.default.weight") {
        factor = String(name.suffix(21).prefix(6))
        name = String(name.dropLast(22))
      } else if name.contains("lora_magnitude_vector") || name.contains("lora_embedding") {
        throw CoreFailure(code: "unavailable_capability", message: "\(key) is not a LoRA linear factor; this adapter cannot be folded.")
      } else {
        throw CoreFailure(code: "invalid_input", message: "Unexpected adapter tensor \(key).")
      }
      if factor == "lora_A" {
        guard a[name] == nil else { throw CoreFailure(code: "invalid_input", message: "Duplicate adapter module for \(name).") }
        a[name] = value
      } else {
        guard b[name] == nil else { throw CoreFailure(code: "invalid_input", message: "Duplicate adapter module for \(name).") }
        b[name] = value
      }
    }
    guard Set(a.keys) == Set(b.keys), !a.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "Every adapter module needs both lora_A and lora_B.")
    }
    var modules: [String: Adapter.Module] = [:]
    for (name, factorA) in a {
      let factorB = b[name]!
      let moduleRank = lookupPattern(rankPattern, for: name) ?? rank
      let moduleAlpha = lookupPattern(alphaPattern, for: name) ?? alpha
      let moduleScale = useRSLoRA ? moduleAlpha / Double(moduleRank).squareRoot() : moduleAlpha / Double(moduleRank)
      guard factorA.ndim == 2, factorB.ndim == 2, factorA.dim(0) == moduleRank, factorB.dim(1) == moduleRank else {
        throw CoreFailure(code: "invalid_input",
          message: "\(name) has rank \(factorA.dim(0))/\(factorB.dim(1)), but adapter_config.json declares r = \(moduleRank).")
      }
      modules[name] = Adapter.Module(
        a: factorA.asType(.float32), b: factorB.asType(.float32),
        rank: moduleRank, alpha: moduleAlpha, scale: moduleScale, alternateNames: [])
    }
    var hasher = SHA256()
    hasher.update(data: data)
    hasher.update(data: try Data(contentsOf: weightsURL, options: .mappedIfSafe))
    return Adapter(
      format: .peft, directory: directory, rank: rank, alpha: alpha, scale: globalScale, useRSLoRA: useRSLoRA,
      hasRankPattern: !rankPattern.isEmpty, hasAlphaPattern: !alphaPattern.isEmpty,
      targetModules: (config["target_modules"] as? [String]) ?? [], baseModel: config["base_model_name_or_path"] as? String,
      modules: modules, sha256: hasher.finalize().map { String(format: "%02x", $0) }.joined())
  }

  private static func loadGGUFAdapter(file ggufURL: URL) throws -> Adapter {
    let reader = try EngineGGUFToMLXCommand.Reader(path: ggufURL.path)
    let metadata = try reader.metadata()
    guard (metadata["general.type"] as? String)?.lowercased() == "adapter" else {
      throw CoreFailure(code: "invalid_input",
        message: "\(ggufURL.lastPathComponent) is not a GGUF adapter (general.type must be 'adapter').")
    }
    guard (metadata["adapter.type"] as? String)?.lowercased() == "lora" else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Only GGUF LoRA adapters fold; \(ggufURL.lastPathComponent) has adapter.type '\(metadata["adapter.type"] as? String ?? "unknown")'.")
    }
    let architecture = metadata["general.architecture"] as? String
    let globalAlpha = (metadata["adapter.lora.alpha"] as? NSNumber)?.doubleValue ?? 0.0
    guard globalAlpha.isFinite else {
      throw CoreFailure(code: "invalid_input", message: "The GGUF LoRA has a non-finite adapter.lora.alpha.")
    }
    let useRSLoRA = metadata["adapter.lora.use_rslora"] as? Bool == true
    let tensors = try reader.tensors()
    var pairsA: [String: (Int, EngineGGUFToMLXCommand.Tensor)] = [:]
    var pairsB: [String: (Int, EngineGGUFToMLXCommand.Tensor)] = [:]
    for (index, tensor) in tensors.enumerated() {
      if tensor.name.hasSuffix(".lora_a") {
        let base = String(tensor.name.dropLast(".lora_a".count))
        if base == "token_embd.weight" || base == "token_embd" {
          throw CoreFailure(code: "unavailable_capability",
            message: "\(tensor.name) is an embedding LoRA factor and cannot be folded onto 4-bit linear projections.")
        }
        guard pairsA[base] == nil else {
          throw CoreFailure(code: "invalid_input", message: "Duplicate GGUF LoRA tensor for \(base).lora_a.")
        }
        pairsA[base] = (index, tensor)
      } else if tensor.name.hasSuffix(".lora_b") {
        let base = String(tensor.name.dropLast(".lora_b".count))
        if base == "token_embd.weight" || base == "token_embd" {
          throw CoreFailure(code: "unavailable_capability",
            message: "\(tensor.name) is an embedding LoRA factor and cannot be folded onto 4-bit linear projections.")
        }
        guard pairsB[base] == nil else {
          throw CoreFailure(code: "invalid_input", message: "Duplicate GGUF LoRA tensor for \(base).lora_b.")
        }
        pairsB[base] = (index, tensor)
      } else {
        throw CoreFailure(code: "unavailable_capability",
          message: "Unexpected non-LoRA tensor '\(tensor.name)' in GGUF adapter \(ggufURL.lastPathComponent).")
      }
    }
    guard Set(pairsA.keys) == Set(pairsB.keys), !pairsA.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "Every GGUF LoRA module needs both .lora_a and .lora_b tensors.")
    }

    var modules: [String: Adapter.Module] = [:]
    var distinctRanks = Set<Int>()
    var distinctAlphas = Set<Double>()
    var targetLeaves = Set<String>()
    var perTensorAlphaUsed = false
    for base in pairsA.keys.sorted() {
      guard let candidates = mlxModuleCandidates(forGGUFBaseName: base, architecture: architecture), !candidates.isEmpty else {
        throw CoreFailure(code: "unavailable_capability",
          message: "GGUF LoRA tensor '\(base)' has no supported Hugging Face/MLX projection mapping.")
      }
      let canonical = candidates[0]
      guard modules[canonical] == nil else {
        throw CoreFailure(code: "invalid_input", message: "Duplicate GGUF LoRA module mapping to \(canonical).")
      }
      let (indexA, tensorA) = pairsA[base]!
      let (indexB, tensorB) = pairsB[base]!
      guard tensorA.dimensions.count == 2, tensorB.dimensions.count == 2 else {
        throw CoreFailure(code: "invalid_input", message: "GGUF LoRA module '\(base)' must have 2D lora_a and lora_b tensors.")
      }
      // llama.cpp GGUF layout (ggml fastest-first): lora_a is [in_dim, r], lora_b is [r, out_dim].
      // Reversing dimensions yields MLX row-major [r, in_dim] and [out_dim, r] with no transpose.
      let shapeA = Array(tensorA.dimensions.reversed())
      let shapeB = Array(tensorB.dimensions.reversed())
      guard shapeA[0] > 0, shapeA[0] == shapeB[1], shapeA.reduce(1, *) == tensorA.elements,
        shapeB.reduce(1, *) == tensorB.elements else {
        throw CoreFailure(code: "invalid_input",
          message: "GGUF LoRA module '\(base)' has mismatched lora_a \(tensorA.dimensions) and lora_b \(tensorB.dimensions) dimensions.")
      }
      let moduleRank = shapeA[0]
      let strippedBase = base.hasSuffix(".weight") ? String(base.dropLast(".weight".count)) : base
      let perTensorAlpha = (metadata["adapter.lora.alpha.\(base)"] as? NSNumber)?.doubleValue
        ?? (metadata["adapter.lora.alpha.\(strippedBase)"] as? NSNumber)?.doubleValue
      if perTensorAlpha != nil { perTensorAlphaUsed = true }
      let resolvedAlpha = perTensorAlpha ?? (globalAlpha > 0 ? globalAlpha : Double(moduleRank))
      guard resolvedAlpha.isFinite else {
        throw CoreFailure(code: "invalid_input", message: "GGUF LoRA module '\(base)' has a non-finite alpha.")
      }
      let moduleScale = useRSLoRA ? resolvedAlpha / Double(moduleRank).squareRoot() : resolvedAlpha / Double(moduleRank)
      let valuesA = try reader.floats(indexA, count: tensorA.elements)
      let valuesB = try reader.floats(indexB, count: tensorB.elements)
      let arrayA = MLXArray(valuesA, shapeA).asType(.float32)
      let arrayB = MLXArray(valuesB, shapeB).asType(.float32)
      modules[canonical] = Adapter.Module(
        a: arrayA, b: arrayB, rank: moduleRank, alpha: resolvedAlpha, scale: moduleScale,
        alternateNames: Array(candidates.dropFirst()))
      distinctRanks.insert(moduleRank)
      distinctAlphas.insert(resolvedAlpha)
      if let leaf = canonical.split(separator: ".").last { targetLeaves.insert(String(leaf)) }
    }
    let summaryRank = distinctRanks.max() ?? 1
    let summaryAlpha = globalAlpha > 0 ? globalAlpha : (distinctAlphas.first ?? Double(summaryRank))
    let summaryScale = useRSLoRA ? summaryAlpha / Double(summaryRank).squareRoot() : summaryAlpha / Double(summaryRank)
    let baseModel = (metadata["general.base_model.0.repo_url"] as? String)
      ?? (metadata["general.base_model.0.name"] as? String)
      ?? (metadata["general.name"] as? String)
    return Adapter(
      format: .gguf, directory: ggufURL, rank: summaryRank, alpha: summaryAlpha, scale: summaryScale,
      useRSLoRA: useRSLoRA, hasRankPattern: distinctRanks.count > 1,
      hasAlphaPattern: perTensorAlphaUsed || distinctAlphas.count > 1,
      targetModules: targetLeaves.sorted(), baseModel: baseModel,
      modules: modules, sha256: try EngineResolvedAdapter.sha256(ggufURL))
  }

  static func delta(_ module: Adapter.Module) -> MLXArray {
    matmul(module.b, module.a) * MLXArray(Float(module.scale))
  }

  static func delta(_ module: Adapter.Module, scale: Double) -> MLXArray {
    matmul(module.b, module.a) * MLXArray(Float(scale))
  }

  // MARK: Checkpoint

  struct Checkpoint {
    let directory: URL
    let config: [String: Any]
    let configData: Data
    /// Shard file name to the keys it holds.
    let shards: [String: [String]]
    let weightMap: [String: String]

    func arrays(_ shard: String) throws -> (arrays: [String: MLXArray], metadata: [String: String]) {
      try MLX.loadArraysAndMetadata(url: directory.appendingPathComponent(shard))
    }
  }

  static func openCheckpoint(_ directory: URL) throws -> Checkpoint {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      let config = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "model_not_found", message: "\(directory.path) has no readable config.json.")
    }
    let fm = FileManager.default
    var weightMap: [String: String] = [:]
    let index = directory.appendingPathComponent("model.safetensors.index.json")
    if fm.fileExists(atPath: index.path) {
      guard let root = try JSONSerialization.jsonObject(with: Data(contentsOf: index)) as? [String: Any],
        let map = root["weight_map"] as? [String: String] else {
        throw CoreFailure(code: "invalid_input", message: "model.safetensors.index.json has no weight_map.")
      }
      weightMap = map
    } else {
      let names = try fm.contentsOfDirectory(atPath: directory.path).filter { $0.hasSuffix(".safetensors") }.sorted()
      guard !names.isEmpty else { throw CoreFailure(code: "model_not_found", message: "\(directory.path) has no .safetensors weights.") }
      for name in names {
        for key in try MLX.loadArrays(url: directory.appendingPathComponent(name)).keys { weightMap[key] = name }
      }
    }
    var shards: [String: [String]] = [:]
    for (key, shard) in weightMap {
      guard !shard.contains("/"), shard.hasSuffix(".safetensors") else {
        throw CoreFailure(code: "invalid_input", message: "The weight map names an unsafe shard \(shard).")
      }
      shards[shard, default: []].append(key)
    }
    return Checkpoint(directory: directory, config: config, configData: data, shards: shards, weightMap: weightMap)
  }

  // MARK: Hessians from calibration text

  final class HessianSink: @unchecked Sendable {
    private let lock = NSLock()
    private(set) var sums: [String: MLXArray] = [:]
    private(set) var counts: [String: Int] = [:]
    func add(_ key: String, _ x: MLXArray) {
      let flat = x.reshaped(-1, x.dim(-1)).asType(.float32)
      let product = matmul(flat.transposed(), flat)
      lock.withLock {
        sums[key] = sums[key].map { $0 + product } ?? product
        counts[key, default: 0] += flat.dim(0)
        eval(sums[key]!)
      }
    }
  }

  final class CaptureLinear: QuantizedLinear {
    let key: String
    let sink: HessianSink
    init(_ other: QuantizedLinear, key: String, sink: HessianSink) {
      self.key = key
      self.sink = sink
      super.init(weight: other.weight, bias: other.bias, scales: other.scales, biases: other.biases,
        groupSize: other.groupSize, bits: other.bits, mode: other.mode)
      freeze()
    }
    override func callAsFunction(_ x: MLXArray) -> MLXArray {
      sink.add(key, x)
      return super.callAsFunction(x)
    }
  }

  /// A small source-controlled offline calibration corpus (used without `--calibration`).
  static let calibrationText = [
    "Explain how a hash map handles two keys that land in the same bucket, and what that costs.",
    "def fibonacci(n):\n    \"\"\"Return the n-th Fibonacci number iteratively.\"\"\"\n    a, b = 0, 1\n    for _ in range(n):\n        a, b = b, a + b\n    return a",
    "The committee met on Tuesday to review the budget. After a long discussion, they agreed to postpone the vote.",
    "Write a short SQL query that lists every department with more than ten employees, ordered by size.",
    "Photosynthesis converts light energy into chemical energy stored in glucose, releasing oxygen as a by-product.",
    "function debounce(fn, ms) {\n  let timer;\n  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };\n}",
    "A train leaves at 9:40 and travels 210 kilometres at 84 km/h. At what time does it arrive? Show the steps.",
    "Summarize the main trade-off between consistency and availability in a distributed database.",
    "struct Point { var x: Double; var y: Double }\nfunc distance(_ a: Point, _ b: Point) -> Double { ((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)).squareRoot() }",
    "List three ways to make a command-line tool fail safely when its input file is missing.",
    "The old lighthouse keeper climbed the stairs every evening, counting each step out of habit.",
    "Translate into plain English: the function returns early when the cache already holds the key.",
  ]

  /// Second moments H = Σ x xᵀ / tokens of the inputs of `targets`, captured from the quantized
  /// model on calibration prompts, a bounded group of projections per pass.
  /// The calibration model and tokenizer, created before any MLX work runs.
  struct Calibration: @unchecked Sendable {
    let model: any LanguageModel
    let tokenizer: any Tokenizers.Tokenizer
  }

  /// The calibration model stays referenced until the command ends: releasing the memory-mapped
  /// model while the merge still runs Metal work crashed in IOGPU (observed on an M5 Max).
  nonisolated(unsafe) static var calibrationModels: [AnyObject] = []

  static func prepareCalibration(_ directory: URL) async throws -> Calibration {
    let data = try Data(contentsOf: directory.appendingPathComponent("config.json"))
    guard let config = try JSONSerialization.jsonObject(with: data) as? [String: Any], let modelType = config["model_type"] as? String else {
      throw CoreFailure(code: "invalid_input", message: "config.json names no model_type.")
    }
    let model = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: modelType)
    calibrationModels.append(model)
    return Calibration(model: model, tokenizer: try await AutoTokenizer.from(modelFolder: directory))
  }

  /// MLX keeps one Metal command encoder per thread, so every MLX step of a command runs on one
  /// dedicated thread instead of hopping between Swift concurrency threads.
  private final class Outcome: @unchecked Sendable {
    var result: Result<[String: Any], any Error> = .failure(CancellationError())
  }

  static func onMLXThread(_ body: @escaping () throws -> [String: Any]) async throws -> [String: Any] {
    nonisolated(unsafe) let work = body
    let outcome = Outcome()
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      let thread = Thread {
        outcome.result = Result { try work() }
        continuation.resume()
      }
      thread.stackSize = 64 << 20
      thread.start()
    }
    return try outcome.result.get()
  }

  static func captureHessians(checkpoint: Checkpoint, calibration: Calibration, targets: [String], prompts: [String],
    log: (String) -> Void) throws -> [String: MLXArray] {
    let model = calibration.model, tokenizer = calibration.tokenizer
    let base = try JSONDecoder().decode(BaseConfiguration.self, from: checkpoint.configData)
    try loadWeights(modelDirectory: checkpoint.directory, model: model, quantization: base.quantization,
      perLayerQuantization: base.perLayerQuantization)
    let sequences = prompts.map { Array(tokenizer.encode(text: $0, addSpecialTokens: true).prefix(256)).map(Int32.init) }
      .filter { $0.count >= 2 }
    guard !sequences.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The calibration text produced no tokens.") }
    let named = Dictionary(model.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
    var originals: [(String, QuantizedLinear)] = []
    for target in targets {
      guard let layer = named[target] as? QuantizedLinear else {
        throw CoreFailure(code: "invalid_input", message: "\(target) is not a quantized linear layer of this model.")
      }
      originals.append((target, layer))
    }
    var result: [String: MLXArray] = [:]
    let budget = 2 << 30
    var index = 0
    while index < originals.count {
      var group: [(String, QuantizedLinear)] = []
      var bytes = 0
      while index < originals.count {
        let width = originals[index].1.scales.dim(-1) * originals[index].1.groupSize
        let size = width * width * 4
        if !group.isEmpty, bytes + size > budget { break }
        group.append(originals[index]); bytes += size; index += 1
      }
      let sink = HessianSink()
      try EngineOQQuantizer.replaceModules(in: model, group.map { ($0.0, CaptureLinear($0.1, key: $0.0, sink: sink) as Module) })
      defer { try? EngineOQQuantizer.replaceModules(in: model, group.map { ($0.0, $0.1 as Module) }) }
      for sequence in sequences {
        let output = model(MLXArray(sequence)[.newAxis, .ellipsis], cache: nil)
        eval(output)
      }
      for (key, _) in group {
        guard let sum = sink.sums[key], let count = sink.counts[key], count > 0 else {
          throw CoreFailure(code: "provider_failure", message: "Calibration did not reach \(key).")
        }
        result[key] = sum / MLXArray(Float(count))
      }
      log("captured input second moments for \(index)/\(originals.count) projections")
    }
    return result
  }

  // MARK: Commands

  struct MergeOptions {
    var model: URL
    var adapter: URL
    var output: URL
    var quantizeFresh = false
    var dense: URL?
    var damp = 0.01
    var calibration: URL?
    var identityHessian = false
  }

  static let mergeUsage = "usage: orvlet-engine lora-merge MODEL ADAPTER OUT [--quantize --base DENSE] [--damp X] [--calibration FILE | --no-calibration]"
  static let checkUsage = "usage: orvlet-engine lora-merge-check MODEL ADAPTER OUT [--base DENSE] [--calibration FILE | --no-calibration]"

  static func parseMerge(_ arguments: [String]) throws -> MergeOptions {
    var positional: [String] = []
    var options = MergeOptions(model: URL(fileURLWithPath: "/"), adapter: URL(fileURLWithPath: "/"), output: URL(fileURLWithPath: "/"))
    var index = 0
    func value() throws -> String {
      index += 1
      guard index < arguments.count else { throw CoreFailure(code: "invalid_input", message: "\(arguments[index - 1]) needs a value. \(mergeUsage)") }
      return arguments[index]
    }
    while index < arguments.count {
      switch arguments[index] {
      case "--quantize": options.quantizeFresh = true
      case "--base": options.dense = URL(fileURLWithPath: try value(), isDirectory: true).standardizedFileURL
      case "--damp":
        guard let damp = Double(try value()), damp > 0, damp < 1 else { throw CoreFailure(code: "invalid_input", message: "--damp must be in (0, 1).") }
        options.damp = damp
      case "--calibration": options.calibration = URL(fileURLWithPath: try value())
      case "--no-calibration": options.identityHessian = true
      case let flag where flag.hasPrefix("--"): throw CoreFailure(code: "invalid_input", message: "Unknown option \(flag). \(mergeUsage)")
      default: positional.append(arguments[index])
      }
      index += 1
    }
    guard positional.count == 3 else { throw CoreFailure(code: "invalid_input", message: mergeUsage) }
    options.model = URL(fileURLWithPath: positional[0], isDirectory: true).standardizedFileURL
    options.adapter = URL(fileURLWithPath: positional[1]).standardizedFileURL
    options.output = URL(fileURLWithPath: positional[2], isDirectory: true).standardizedFileURL
    if options.quantizeFresh, options.dense == nil { throw CoreFailure(code: "invalid_input", message: "--quantize needs --base DENSE (the dense base checkpoint).") }
    if options.calibration != nil, options.identityHessian { throw CoreFailure(code: "invalid_input", message: "Choose --calibration or --no-calibration.") }
    return options
  }

  /// The model tensor names an adapter module folds into, with its geometry.
  struct Target {
    let adapterKey: String
    let module: String
    let shard: String
    let rows: Int
    let cols: Int
    let group: Int
  }

  /// Resolves an adapter module name (and optional GGUF alternates plus `model.` /
  /// `language_model.model.` prefixes) uniquely against `checkpoint.weightMap`.
  static func resolveCheckpointModule(adapterKey: String, alternates: [String], in weightMap: [String: String]) throws -> String {
    if weightMap[adapterKey + ".weight"] != nil { return adapterKey }
    var candidates: [String] = []
    func appendUnique(_ name: String) {
      if !candidates.contains(name) { candidates.append(name) }
    }
    for base in [adapterKey] + alternates {
      appendUnique(base)
      if base.hasPrefix("model.") {
        appendUnique("language_model." + base)
        appendUnique(String(base.dropFirst("model.".count)))
      } else if base.hasPrefix("language_model.model.") {
        appendUnique(String(base.dropFirst("language_model.".count)))
      } else {
        appendUnique("model." + base)
        appendUnique("language_model.model." + base)
      }
    }
    let matched = candidates.filter { weightMap[$0 + ".weight"] != nil }
    if matched.count == 1 { return matched[0] }
    if matched.count > 1 {
      throw CoreFailure(code: "invalid_input",
        message: "Adapter module \(adapterKey) ambiguously matches multiple checkpoint weights: \(matched.joined(separator: ", ")).")
    }
    throw CoreFailure(code: "invalid_input", message: "\(adapterKey) is not a 4-bit affine quantized projection in this checkpoint.")
  }

  static func targets(_ adapter: Adapter, _ checkpoint: Checkpoint) throws -> [Target] {
    var result: [Target] = []
    var seenCheckpointModules = Set<String>()
    var cache: [String: [String: MLXArray]] = [:]
    for adapterKey in adapter.modules.keys.sorted() {
      let factors = adapter.modules[adapterKey]!
      let module = try resolveCheckpointModule(adapterKey: adapterKey, alternates: factors.alternateNames, in: checkpoint.weightMap)
      guard seenCheckpointModules.insert(module).inserted else {
        throw CoreFailure(code: "invalid_input", message: "Duplicate adapter modules resolve to checkpoint projection \(module).")
      }
      guard let shard = checkpoint.weightMap[module + ".weight"], checkpoint.weightMap[module + ".scales"] == shard,
        checkpoint.weightMap[module + ".biases"] == shard else {
        throw CoreFailure(code: "invalid_input", message: "\(module) is not a 4-bit affine quantized projection in this checkpoint.")
      }
      if cache[shard] == nil { cache = [shard: try checkpoint.arrays(shard).arrays] }
      let arrays = cache[shard]!
      let words = arrays[module + ".weight"]!, scales = arrays[module + ".scales"]!
      guard words.dtype == .uint32, words.ndim == 2, scales.ndim == 2 else {
        throw CoreFailure(code: "invalid_input", message: "\(module) is not a packed uint32 4-bit weight.")
      }
      let rows = words.dim(0), cols = words.dim(1) * 8
      guard cols % scales.dim(1) == 0 else { throw CoreFailure(code: "invalid_input", message: "\(module) has an unexpected scale layout.") }
      let group = cols / scales.dim(1)
      guard [32, 64, 128].contains(group) else {
        throw CoreFailure(code: "unavailable_capability", message: "\(module) is not 4-bit affine with group 32, 64 or 128.")
      }
      guard factors.a.dim(1) == cols, factors.b.dim(0) == rows else {
        throw CoreFailure(code: "invalid_input", message: "\(module): the adapter is \(factors.b.dim(0))x\(factors.a.dim(1)), the weight \(rows)x\(cols).")
      }
      result.append(Target(adapterKey: adapterKey, module: module, shard: shard, rows: rows, cols: cols, group: group))
    }
    return result
  }

  static func checkDestination(_ output: URL, inputs: [URL]) throws -> URL {
    let fm = FileManager.default
    let staging = output.deletingLastPathComponent().appendingPathComponent(output.lastPathComponent + ".tmp", isDirectory: true)
    for path in [output, staging] {
      if (try? path.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true || fm.fileExists(atPath: path.path) {
        throw CoreFailure(code: "invalid_input", message: "\(path.path) already exists (or is a symbolic link); choose a new output folder.")
      }
    }
    for input in inputs where output == input || output.path.hasPrefix(input.path + "/") {
      throw CoreFailure(code: "invalid_input", message: "The output must be a new folder outside the model and adapter.")
    }
    return staging
  }

  static func runMerge(_ arguments: [String], log: @escaping (String) -> Void) async throws -> [String: Any] {
    let options = try parseMerge(arguments)
    let calibration = !options.quantizeFresh && !options.identityHessian ? try await prepareCalibration(options.model) : nil
    return try await onMLXThread { try mergeBody(options, calibration: calibration, log: log) }
  }

  static func mergeBody(_ options: MergeOptions, calibration: Calibration?, log: (String) -> Void) throws -> [String: Any] {
    let started = Date()
    let checkpoint = try openCheckpoint(options.model)
    let adapter = try loadAdapter(options.adapter)
    let targets = try targets(adapter, checkpoint)
    let staging = try checkDestination(options.output, inputs: [options.model, options.adapter] + (options.dense.map { [$0] } ?? []))
    let dense = try options.dense.map(openCheckpoint)
    if let dense {
      if dense.config["quantization"] != nil { throw CoreFailure(code: "invalid_input", message: "--base must be a dense (unquantized) checkpoint.") }
      for target in targets where dense.weightMap[target.module + ".weight"] == nil {
        throw CoreFailure(code: "invalid_input", message: "The dense base has no \(target.module).weight.")
      }
    }
    var hessians: [String: MLXArray] = [:]
    var hessianSource = "identity (--no-calibration): plain nearest code on the existing grid"
    if !options.quantizeFresh, !options.identityHessian {
      var prompts = calibrationText
      hessianSource = "built-in offline calibration corpus (\(calibrationText.count) texts)"
      if let file = options.calibration {
        let text = try String(contentsOf: file, encoding: .utf8)
        prompts = text.components(separatedBy: "\n\n").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        hessianSource = "\(file.lastPathComponent) (\(prompts.count) texts)"
      }
      hessians = try captureHessians(checkpoint: checkpoint, calibration: calibration!, targets: targets.map(\.module), prompts: prompts, log: log)
    }
    let fm = FileManager.default
    try fm.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o755])
    var completed = false
    defer { if !completed { try? fm.removeItem(at: staging) } }
    for name in try fm.contentsOfDirectory(atPath: options.model.path) where !name.hasSuffix(".safetensors") && name != ".orvlet-model.json" {
      let source = options.model.appendingPathComponent(name).resolvingSymlinksInPath()
      var isDirectory: ObjCBool = false
      guard fm.fileExists(atPath: source.path, isDirectory: &isDirectory), !isDirectory.boolValue else { continue }
      try fm.copyItem(at: source, to: staging.appendingPathComponent(name))
    }
    var perModule: [[String: Any]] = []
    var totals = FoldStatistics()
    let byShard = Dictionary(grouping: targets, by: \.shard)
    for shard in checkpoint.shards.keys.sorted() {
      var (arrays, metadata) = try checkpoint.arrays(shard)
      for target in byShard[shard] ?? [] {
        let words = arrays[target.module + ".weight"]!, scales = arrays[target.module + ".scales"]!
        let biases = arrays[target.module + ".biases"]!
        let mod = adapter.modules[target.adapterKey]!
        let delta = delta(mod)
        if options.quantizeFresh, let dense {
          let denseShard = dense.weightMap[target.module + ".weight"]!
          let base = try dense.arrays(denseShard).arrays[target.module + ".weight"]!
          let merged = (base.asType(.float32) + delta).asType(scales.dtype)
          let fresh = MLX.quantized(merged, groupSize: target.group, bits: 4, mode: .affine)
          eval(fresh.wq, fresh.scales)
          arrays[target.module + ".weight"] = fresh.wq
          arrays[target.module + ".scales"] = fresh.scales
          if let freshBiases = fresh.biases { arrays[target.module + ".biases"] = freshBiases }
          let changed = (unpack(fresh.wq) .!= unpack(words)).sum().item(Int.self)
          totals.changedCodes += changed
          perModule.append(["module": target.module, "changedCodes": changed, "path": "fresh",
            "rank": mod.rank, "alpha": mod.alpha, "scale": mod.scale])
          continue
        }
        let hessian: MLXArray?
        let factor: MLXArray
        if let captured = hessians[target.module] {
          eval(captured)
          var values = captured.asArray(Float.self).map(Double.init)
          let n = target.cols
          var diagonalMean = 0.0
          for i in 0 ..< n { diagonalMean += values[i * n + i] }
          diagonalMean /= Double(n)
          // Inputs that never fired carry no information; they get a unit diagonal (GPTQ's rule).
          for i in 0 ..< n where values[i * n + i] == 0 { values[i * n + i] = 1 }
          let add = options.damp * max(diagonalMean, 1e-12)
          let u = try inverseCholeskyUpper(values, n: n, add: add)
          factor = MLXArray(u.map(Float.init), [n, n])
          hessian = MLXArray(values.map(Float.init), [n, n])
        } else {
          factor = MLXArray.eye(target.cols, dtype: .float32) * MLXArray(Float(1 / (1 + options.damp).squareRoot()))
          hessian = nil
        }
        let (folded, statistics) = foldOnGrid(words: words, scales: scales, biases: biases, group: target.group, delta: delta,
          hessian: hessian, inverseFactor: factor)
        eval(folded)
        arrays[target.module + ".weight"] = folded
        totals.changedCodes += statistics.changedCodes
        totals.naiveChangedCodes += statistics.naiveChangedCodes
        totals.weightedError += statistics.weightedError
        totals.naiveWeightedError += statistics.naiveWeightedError
        perModule.append(["module": target.module, "changedCodes": statistics.changedCodes,
          "naiveChangedCodes": statistics.naiveChangedCodes, "hessianWeightedError": statistics.weightedError,
          "naiveHessianWeightedError": statistics.naiveWeightedError,
          "rank": mod.rank, "alpha": mod.alpha, "scale": mod.scale])
      }
      metadata["format"] = metadata["format"] ?? "mlx"
      try MLX.save(arrays: arrays, metadata: metadata, url: staging.appendingPathComponent(shard))
      log("wrote \(shard)")
    }
    var record: [String: Any] = [
      "object": "orvlet.lora-merge",
      "model": options.model.path,
      "adapter": options.adapter.path,
      "adapterFormat": adapter.format.rawValue,
      "adapterSHA256": adapter.sha256,
      "adapterRank": adapter.rank,
      "adapterAlpha": adapter.alpha,
      "adapterScale": adapter.scale,
      "useRSLoRA": adapter.useRSLoRA,
      "hasRankPattern": adapter.hasRankPattern,
      "hasAlphaPattern": adapter.hasAlphaPattern,
      "baseModelNameOrPath": adapter.baseModel ?? NSNull(),
      "mode": options.quantizeFresh ? "quantize-fresh" : "fold-on-existing-grid",
      "foldedModules": targets.count,
      "changedCodes": totals.changedCodes,
      "milliseconds": Int(Date().timeIntervalSince(started) * 1000),
      "modules": perModule,
    ]
    if !options.quantizeFresh {
      record["hessian"] = hessianSource
      record["damp"] = options.damp
      record["naiveChangedCodes"] = totals.naiveChangedCodes
      record["hessianWeightedError"] = totals.weightedError
      record["naiveHessianWeightedError"] = totals.naiveWeightedError
    } else {
      record["denseBase"] = options.dense!.path
    }
    try JSONSerialization.data(withJSONObject: record, options: [.prettyPrinted, .sortedKeys])
      .write(to: staging.appendingPathComponent("orvlet-lora-merge.json"))
    try fm.moveItem(at: staging, to: options.output)
    completed = true
    return record
  }

  /// Compares OUT with the exact dense reference: the base checkpoint (dense `--base`, else the
  /// dequantized MODEL) plus the adapter delta.
  static func runCheck(_ arguments: [String], log: @escaping (String) -> Void = { _ in }) async throws -> [String: Any] {
    let calibration = arguments.contains("--no-calibration") || arguments.isEmpty || arguments[0].hasPrefix("--") ? nil
      : try await prepareCalibration(URL(fileURLWithPath: arguments[0], isDirectory: true).standardizedFileURL)
    return try await onMLXThread { try checkBody(arguments, calibration: calibration, log: log) }
  }

  static func checkBody(_ arguments: [String], calibration prepared: Calibration?, log: (String) -> Void) throws -> [String: Any] {
    var positional: [String] = []
    var denseURL: URL?
    var calibration: URL?
    var identity = false
    var index = 0
    while index < arguments.count {
      if arguments[index] == "--base" || arguments[index] == "--calibration", index + 1 < arguments.count {
        let url = URL(fileURLWithPath: arguments[index + 1], isDirectory: arguments[index] == "--base").standardizedFileURL
        if arguments[index] == "--base" { denseURL = url } else { calibration = url }
        index += 2
        continue
      }
      if arguments[index] == "--no-calibration" { identity = true; index += 1; continue }
      guard !arguments[index].hasPrefix("--") else { throw CoreFailure(code: "invalid_input", message: checkUsage) }
      positional.append(arguments[index]); index += 1
    }
    guard positional.count == 3 else { throw CoreFailure(code: "invalid_input", message: checkUsage) }
    let model = try openCheckpoint(URL(fileURLWithPath: positional[0], isDirectory: true).standardizedFileURL)
    let adapter = try loadAdapter(URL(fileURLWithPath: positional[1]).standardizedFileURL)
    let output = try openCheckpoint(URL(fileURLWithPath: positional[2], isDirectory: true).standardizedFileURL)
    let dense = try denseURL.map(openCheckpoint)
    let targets = try targets(adapter, model)
    // The fold minimises the input-weighted error tr(E H Eᵀ), so the check measures it with the same
    // calibration second moments the merge uses (unless --no-calibration).
    var hessians: [String: MLXArray] = [:]
    if !identity {
      var prompts = calibrationText
      if let calibration {
        prompts = try String(contentsOf: calibration, encoding: .utf8).components(separatedBy: "\n\n")
          .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
      }
      guard let prepared else { throw CoreFailure(code: "invalid_input", message: checkUsage) }
      hessians = try captureHessians(checkpoint: model, calibration: prepared, targets: targets.map(\.module), prompts: prompts, log: log)
    }
    var weighted = 0.0, weightedBase = 0.0
    var changed = 0, total = 0
    var retentions: [Double] = []
    var squaredError = 0.0, squaredBaseError = 0.0, squaredDelta = 0.0, count = 0.0
    var perModule: [[String: Any]] = []
    var modelCache: (String, [String: MLXArray])?, outputCache: (String, [String: MLXArray])?
    for target in targets {
      if modelCache?.0 != target.shard { modelCache = (target.shard, try model.arrays(target.shard).arrays) }
      guard let outShard = output.weightMap[target.module + ".weight"] else {
        throw CoreFailure(code: "invalid_input", message: "OUT has no \(target.module).weight.")
      }
      if outputCache?.0 != outShard { outputCache = (outShard, try output.arrays(outShard).arrays) }
      let m = modelCache!.1, o = outputCache!.1
      let baseCodes = unpack(m[target.module + ".weight"]!)
      let base = dequantize(codes: baseCodes, scales: m[target.module + ".scales"]!, biases: m[target.module + ".biases"]!, group: target.group)
      let outCodes = unpack(o[target.module + ".weight"]!)
      let outScales = o[target.module + ".scales"]!
      let outGroup = target.cols / outScales.dim(1)
      let folded = dequantize(codes: outCodes, scales: outScales, biases: o[target.module + ".biases"]!, group: outGroup)
      let delta = delta(adapter.modules[target.adapterKey]!)
      let reference: MLXArray
      if let dense {
        let shard = dense.weightMap[target.module + ".weight"]!
        reference = try dense.arrays(shard).arrays[target.module + ".weight"]!.asType(.float32) + delta
      } else {
        reference = base + delta
      }
      let moved = folded - base
      let deltaNorm = Double((delta * delta).sum().item(Float.self))
      let retention = deltaNorm > 0 ? Double((moved * delta).sum().item(Float.self)) / deltaNorm : 0
      let error = Double(((folded - reference) * (folded - reference)).sum().item(Float.self))
      let baseError = Double(((base - reference) * (base - reference)).sum().item(Float.self))
      var moduleWeighted: Double?
      if let h = hessians[target.module] {
        let e = folded - reference, eb = base - reference
        let value = Double((matmul(e, h) * e).sum().item(Float.self))
        weighted += value
        weightedBase += Double((matmul(eb, h) * eb).sum().item(Float.self))
        moduleWeighted = value
      }
      let codes = (outCodes .!= baseCodes).sum().item(Int.self)
      changed += codes; total += target.rows * target.cols
      retentions.append(retention)
      squaredError += error; squaredBaseError += baseError; squaredDelta += deltaNorm
      count += Double(target.rows * target.cols)
      perModule.append(["module": target.module, "changedCodes": codes, "deltaRetention": retention,
        "rmsError": (error / Double(target.rows * target.cols)).squareRoot(), "hessianWeightedError": moduleWeighted ?? NSNull()])
    }
    let sorted = retentions.sorted()
    let median = sorted.isEmpty ? 0 : sorted.count % 2 == 1 ? sorted[sorted.count / 2]
      : (sorted[sorted.count / 2 - 1] + sorted[sorted.count / 2]) / 2
    let pooled = (squaredError / count).squareRoot()
    let pooledBase = (squaredBaseError / count).squareRoot()
    // Passed: the output moved toward the adapter (median retention above one half) and is closer
    // to the dense reference than the unmerged base checkpoint is, measured by the input-weighted
    // error when calibration ran and by the weight RMS otherwise.
    let closer = hessians.isEmpty ? pooled < pooledBase : weighted < weightedBase
    let passed = median > 0.5 && closer
    return [
      "errorMeasure": hessians.isEmpty ? "weight RMS (--no-calibration)" : "input-weighted tr(E H Eᵀ) on calibration second moments",
      "hessianWeightedError": hessians.isEmpty ? NSNull() : weighted,
      "hessianWeightedErrorOfUnmergedBase": hessians.isEmpty ? NSNull() : weightedBase,
      "object": "orvlet.lora-merge-check",
      "reference": dense == nil ? "dequantized MODEL + adapter delta" : "dense --base + adapter delta",
      "modules": targets.count,
      "changedCodes": changed,
      "codes": total,
      "deltaRetentionMedian": median,
      "deltaRetentionMin": sorted.first ?? 0,
      "deltaRetentionMax": sorted.last ?? 0,
      "pooledRmsError": pooled,
      "pooledRmsErrorOfUnmergedBase": pooledBase,
      "pooledRmsDelta": (squaredDelta / count).squareRoot(),
      "passed": passed,
      "perModule": perModule,
    ]
  }

  // MARK: Orthogonal rank concatenation (`lora-concat`)

  struct ConcatOptions {
    var output: URL
    var adapters: [URL]
    var weights: [Double]
    var alpha: Double?
  }

  static let concatUsage = "usage: orvlet-engine lora-concat OUT ADAPTER1 ADAPTER2 [ADAPTER3] [ADAPTER4] [--weights w1,w2,...] [--alpha A]"

  static func parseConcat(_ arguments: [String]) throws -> ConcatOptions {
    var positional: [String] = []
    var rawWeights: [Double]?
    var alpha: Double?
    var index = 0
    func value() throws -> String {
      index += 1
      guard index < arguments.count else {
        throw CoreFailure(code: "invalid_input", message: "\(arguments[index - 1]) needs a value. \(concatUsage)")
      }
      return arguments[index]
    }
    while index < arguments.count {
      switch arguments[index] {
      case "--weights":
        let text = try value()
        let parts = text.split(separator: ",", omittingEmptySubsequences: false)
        guard !parts.isEmpty else { throw CoreFailure(code: "invalid_input", message: "--weights must list finite numbers. \(concatUsage)") }
        var parsed: [Double] = []
        for part in parts {
          guard let w = Double(part.trimmingCharacters(in: .whitespaces)), w.isFinite else {
            throw CoreFailure(code: "invalid_input", message: "Invalid weight '\(part)' in --weights.")
          }
          parsed.append(w)
        }
        rawWeights = parsed
      case "--alpha":
        guard let a = Double(try value()), a.isFinite, a > 0 else {
          throw CoreFailure(code: "invalid_input", message: "--alpha must be a positive finite number.")
        }
        alpha = a
      case let flag where flag.hasPrefix("--"):
        throw CoreFailure(code: "invalid_input", message: "Unknown option \(flag). \(concatUsage)")
      default:
        positional.append(arguments[index])
      }
      index += 1
    }
    guard (3...5).contains(positional.count) else {
      throw CoreFailure(code: "invalid_input", message: "lora-concat takes OUT and 2 to 4 input adapters. \(concatUsage)")
    }
    let output = URL(fileURLWithPath: positional[0], isDirectory: true).standardizedFileURL
    let adapters = positional.dropFirst().map { URL(fileURLWithPath: $0).standardizedFileURL }
    let weights: [Double]
    if let rawWeights {
      guard rawWeights.count == adapters.count else {
        throw CoreFailure(code: "invalid_input",
          message: "--weights has \(rawWeights.count) value(s), but \(adapters.count) adapters were passed.")
      }
      weights = rawWeights
    } else {
      weights = Array(repeating: 1.0, count: adapters.count)
    }
    return ConcatOptions(output: output, adapters: adapters, weights: weights, alpha: alpha)
  }

  /// Float64 symmetric eigendecomposition via LAPACK `dsyev_` (ascending eigenvalues).
  private static func symmetricEigen(_ matrix: [Double], n: Int, computeVectors: Bool) throws -> (values: [Double], vectors: [Double]) {
    guard n > 0 else { return ([], []) }
    var a = matrix
    var jobz = CChar(UInt8(ascii: computeVectors ? "V" : "N"))
    var uplo = CChar(UInt8(ascii: "U"))
    var order = __CLPK_integer(n)
    var lda = __CLPK_integer(n)
    var w = [Double](repeating: 0, count: n)
    var workQuery = 0.0
    var lwork: __CLPK_integer = -1
    var info: __CLPK_integer = 0
    dsyev_(&jobz, &uplo, &order, &a, &lda, &w, &workQuery, &lwork, &info)
    guard info == 0 else {
      throw CoreFailure(code: "provider_failure", message: "LAPACK dsyev workspace query failed (\(info)).")
    }
    lwork = max(1, __CLPK_integer(workQuery))
    var work = [Double](repeating: 0, count: Int(lwork))
    dsyev_(&jobz, &uplo, &order, &a, &lda, &w, &work, &lwork, &info)
    guard info == 0 else {
      throw CoreFailure(code: "provider_failure", message: "LAPACK dsyev failed (\(info)).")
    }
    return (w, a)
  }

  /// Orthonormal whitening matrix W (n x k, row-major) with Wᵀ G W = I_k for a symmetric PSD Gram matrix G.
  private static func gramWhitener(_ gram: [Double], n: Int) throws -> (matrix: [Double], rank: Int) {
    let eig = try symmetricEigen(gram, n: n, computeVectors: true)
    let maxEig = eig.values.last ?? 0
    guard maxEig > 1e-24 else { return ([], 0) }
    let threshold = max(1e-12 * maxEig, 1e-24)
    let kept = (0 ..< n).filter { eig.values[$0] > threshold }
    let k = kept.count
    guard k > 0 else { return ([], 0) }
    var w = [Double](repeating: 0, count: n * k)
    for (col, eigIndex) in kept.enumerated() {
      let invSqrt = 1.0 / eig.values[eigIndex].squareRoot()
      for row in 0 ..< n {
        w[row * k + col] = eig.vectors[row + eigIndex * n] * invSqrt
      }
    }
    return (w, k)
  }

  /// Exact principal-angle cosine similarities (RMS Grassmannian affinity and maximum cosine)
  /// between two subspaces from their tiny r_i x r_i, r_j x r_j, and r_i x r_j Gram matrices.
  static func subspaceCosine(gii: [Double], ri: Int, gjj: [Double], rj: Int, gij: [Double]) throws -> (rms: Double, max: Double) {
    let wi = try gramWhitener(gii, n: ri)
    let wj = try gramWhitener(gjj, n: rj)
    let ki = wi.rank, kj = wj.rank
    let m = min(ki, kj)
    guard m > 0 else { return (0, 0) }
    // T = G_ij * W_j (ri x kj)
    var t = [Double](repeating: 0, count: ri * kj)
    for p in 0 ..< ri {
      for col in 0 ..< kj {
        var sum = 0.0
        for q in 0 ..< rj { sum += gij[p * rj + q] * wj.matrix[q * kj + col] }
        t[p * kj + col] = sum
      }
    }
    // C = W_i^T * T (ki x kj)
    var c = [Double](repeating: 0, count: ki * kj)
    var sumSq = 0.0
    for row in 0 ..< ki {
      for col in 0 ..< kj {
        var sum = 0.0
        for p in 0 ..< ri { sum += wi.matrix[p * ki + row] * t[p * kj + col] }
        c[row * kj + col] = sum
        sumSq += sum * sum
      }
    }
    let rms = min(1.0, max(0.0, sumSq / Double(m)).squareRoot())
    var gramC = [Double](repeating: 0, count: m * m)
    if kj <= ki {
      // M = C^T * C (kj x kj)
      for a in 0 ..< m {
        for b in a ..< m {
          var sum = 0.0
          for p in 0 ..< ki { sum += c[p * kj + a] * c[p * kj + b] }
          gramC[a * m + b] = sum
          gramC[b * m + a] = sum
        }
      }
    } else {
      // M = C * C^T (ki x ki)
      for a in 0 ..< m {
        for b in a ..< m {
          var sum = 0.0
          for q in 0 ..< kj { sum += c[a * kj + q] * c[b * kj + q] }
          gramC[a * m + b] = sum
          gramC[b * m + a] = sum
        }
      }
    }
    let eigC = try symmetricEigen(gramC, n: m, computeVectors: false)
    let maxCos = min(1.0, max(0.0, eigC.values.last ?? 0).squareRoot())
    return (rms, maxCos)
  }

  /// Pairwise Frobenius delta cosine and column/row subspace cosines between two adapters across
  /// their shared modules, computed via r x r Gram products without materializing dense deltas.
  static func pairwiseOrthogonality(_ first: Adapter, _ second: Adapter, firstIndex: Int, secondIndex: Int) throws -> [String: Any] {
    let shared = Set(first.modules.keys).intersection(second.modules.keys).sorted()
    guard !shared.isEmpty else {
      return [
        "pair": [firstIndex, secondIndex],
        "adapters": [first.directory.lastPathComponent, second.directory.lastPathComponent],
        "sharedModules": 0,
        "deltaCosineMean": 0.0,
        "deltaCosineMax": 0.0,
        "columnSpaceCosineMean": 0.0,
        "columnSpaceCosineMax": 0.0,
        "rowSpaceCosineMean": 0.0,
        "rowSpaceCosineMax": 0.0,
      ]
    }
    var deltaSum = 0.0, deltaMax = 0.0
    var colRmsSum = 0.0, colMaxOverall = 0.0
    var rowRmsSum = 0.0, rowMaxOverall = 0.0
    for module in shared {
      let m1 = first.modules[module]!, m2 = second.modules[module]!
      let r1 = m1.rank, r2 = m2.rank
      let gb11 = matmul(m1.b.transposed(), m1.b)
      let gb22 = matmul(m2.b.transposed(), m2.b)
      let gb12 = matmul(m1.b.transposed(), m2.b)
      let ga11 = matmul(m1.a, m1.a.transposed())
      let ga22 = matmul(m2.a, m2.a.transposed())
      let ga12 = matmul(m1.a, m2.a.transposed())
      eval(gb11, gb22, gb12, ga11, ga22, ga12)
      let b11 = gb11.asArray(Float.self).map(Double.init)
      let b22 = gb22.asArray(Float.self).map(Double.init)
      let b12 = gb12.asArray(Float.self).map(Double.init)
      let a11 = ga11.asArray(Float.self).map(Double.init)
      let a22 = ga22.asArray(Float.self).map(Double.init)
      let a12 = ga12.asArray(Float.self).map(Double.init)

      // <B1 A1, B2 A2>_F = sum_{p,q} (B1^T B2)_{p,q} * (A1 A2^T)_{p,q}
      var dot12 = 0.0
      for k in 0 ..< b12.count { dot12 += b12[k] * a12[k] }
      var norm1Sq = 0.0
      for k in 0 ..< b11.count { norm1Sq += b11[k] * a11[k] }
      var norm2Sq = 0.0
      for k in 0 ..< b22.count { norm2Sq += b22[k] * a22[k] }
      let denom = (max(0.0, norm1Sq) * max(0.0, norm2Sq)).squareRoot()
      let deltaCos = denom > 0 ? min(1.0, abs(dot12) / denom) : 0.0
      deltaSum += deltaCos
      deltaMax = max(deltaMax, deltaCos)

      let col = try subspaceCosine(gii: b11, ri: r1, gjj: b22, rj: r2, gij: b12)
      colRmsSum += col.rms
      colMaxOverall = max(colMaxOverall, col.max)

      let row = try subspaceCosine(gii: a11, ri: r1, gjj: a22, rj: r2, gij: a12)
      rowRmsSum += row.rms
      rowMaxOverall = max(rowMaxOverall, row.max)
    }
    let count = Double(shared.count)
    return [
      "pair": [firstIndex, secondIndex],
      "adapters": [first.directory.lastPathComponent, second.directory.lastPathComponent],
      "sharedModules": shared.count,
      "deltaCosineMean": deltaSum / count,
      "deltaCosineMax": deltaMax,
      "columnSpaceCosineMean": colRmsSum / count,
      "columnSpaceCosineMax": colMaxOverall,
      "rowSpaceCosineMean": rowRmsSum / count,
      "rowSpaceCosineMax": rowMaxOverall,
    ]
  }

  static func runConcat(_ arguments: [String], log: @escaping (String) -> Void = { _ in }) async throws -> [String: Any] {
    let options = try parseConcat(arguments)
    return try await onMLXThread { try concatBody(options, log: log) }
  }

  static func concatBody(_ options: ConcatOptions, log: (String) -> Void) throws -> [String: Any] {
    let started = Date()
    let staging = try checkDestination(options.output, inputs: options.adapters)
    let adapters = try options.adapters.map(loadAdapter)
    var allModules = Set<String>()
    for adapter in adapters { allModules.formUnion(adapter.modules.keys) }
    let sortedModules = allModules.sorted()
    guard !sortedModules.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "The input adapters contain no LoRA modules.")
    }

    // Validate shapes across all contributors for every module and compute per-module output rank.
    var moduleRanks: [String: Int] = [:]
    var moduleDims: [String: (out: Int, in: Int)] = [:]
    for module in sortedModules {
      var expectedOut: Int?, expectedIn: Int?
      var rankSum = 0
      for adapter in adapters {
        guard let mod = adapter.modules[module] else { continue }
        let outDim = mod.b.dim(0), inDim = mod.a.dim(1)
        if let eo = expectedOut, let ei = expectedIn {
          guard eo == outDim, ei == inDim else {
            throw CoreFailure(code: "invalid_input",
              message: "Module \(module) shape mismatch across input adapters: \(eo)x\(ei) vs \(outDim)x\(inDim).")
          }
        } else {
          expectedOut = outDim; expectedIn = inDim
        }
        rankSum += mod.rank
      }
      moduleRanks[module] = rankSum
      moduleDims[module] = (expectedOut!, expectedIn!)
    }

    let globalRank = moduleRanks.values.max()!
    let globalAlpha = options.alpha ?? Double(globalRank)
    var rankPattern: [String: Int] = [:]
    for module in sortedModules {
      if let r = moduleRanks[module], r != globalRank { rankPattern[module] = r }
    }

    // Pairwise subspace orthogonality diagnostics.
    var orthogonality: [[String: Any]] = []
    for i in 0 ..< adapters.count {
      for j in (i + 1) ..< adapters.count {
        orthogonality.append(try pairwiseOrthogonality(adapters[i], adapters[j], firstIndex: i, secondIndex: j))
      }
    }
    log("computed pairwise orthogonality across \(orthogonality.count) adapter pair(s)")

    // Exact alpha-preserving orthogonal rank concatenation:
    // scale_out(m) * (B_concat @ A_concat) == sum_i w_i * scale_i * (B_i @ A_i).
    var outputTensors: [String: MLXArray] = [:]
    var targetLeaves = Set<String>()
    for module in sortedModules {
      let rOut = moduleRanks[module]!
      let scaleOut = globalAlpha / Double(rOut)
      var aParts: [MLXArray] = []
      var bParts: [MLXArray] = []
      for (idx, adapter) in adapters.enumerated() {
        guard let mod = adapter.modules[module] else { continue }
        let factor = (options.weights[idx] * mod.scale) / scaleOut
        let gain = Float(abs(factor).squareRoot())
        let sign: Float = factor < 0 ? -1.0 : 1.0
        aParts.append(mod.a.asType(.float32) * MLXArray(gain))
        bParts.append(mod.b.asType(.float32) * MLXArray(sign * gain))
      }
      let aConcat = concatenated(aParts, axis: 0).asType(.float32)
      let bConcat = concatenated(bParts, axis: 1).asType(.float32)
      eval(aConcat, bConcat)
      outputTensors["base_model.model.\(module).lora_A.weight"] = aConcat
      outputTensors["base_model.model.\(module).lora_B.weight"] = bConcat
      if let leaf = module.split(separator: ".").last { targetLeaves.insert(String(leaf)) }
    }

    let fm = FileManager.default
    try fm.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o755])
    var completed = false
    defer { if !completed { try? fm.removeItem(at: staging) } }

    let weightsURL = staging.appendingPathComponent("adapter_model.safetensors")
    try MLX.save(arrays: outputTensors, metadata: ["format": "pt"], url: weightsURL)

    let baseModels = Set(adapters.compactMap { $0.baseModel }.filter { !$0.isEmpty })
    var peftConfig: [String: Any] = [
      "peft_type": "LORA",
      "r": globalRank,
      "lora_alpha": globalAlpha,
      "target_modules": targetLeaves.sorted(),
      "bias": "none",
      "fan_in_fan_out": false,
      "use_rslora": false,
      "rank_pattern": rankPattern,
      "alpha_pattern": [String: Double](),
    ]
    if baseModels.count == 1, let common = baseModels.first {
      peftConfig["base_model_name_or_path"] = common
    } else if let first = adapters.compactMap(\.baseModel).first(where: { !$0.isEmpty }) {
      peftConfig["base_model_name_or_path"] = first
    }
    let configData = try JSONSerialization.data(withJSONObject: peftConfig, options: [.prettyPrinted, .sortedKeys])
    try configData.write(to: staging.appendingPathComponent("adapter_config.json"))

    var hasher = SHA256()
    hasher.update(data: configData)
    hasher.update(data: try Data(contentsOf: weightsURL, options: .mappedIfSafe))
    let outputSHA256 = hasher.finalize().map { String(format: "%02x", $0) }.joined()

    let inputRecords: [[String: Any]] = adapters.enumerated().map { idx, adapter in
      [
        "path": adapter.directory.path,
        "format": adapter.format.rawValue,
        "rank": adapter.rank,
        "alpha": adapter.alpha,
        "scale": adapter.scale,
        "useRSLoRA": adapter.useRSLoRA,
        "weight": options.weights[idx],
        "modules": adapter.modules.count,
        "sha256": adapter.sha256,
      ]
    }
    let record: [String: Any] = [
      "object": "orvlet.lora-concat",
      "output": options.output.path,
      "outputSHA256": outputSHA256,
      "rank": globalRank,
      "alpha": globalAlpha,
      "scale": globalAlpha / Double(globalRank),
      "hasRankPattern": !rankPattern.isEmpty,
      "modules": sortedModules.count,
      "inputs": inputRecords,
      "orthogonality": orthogonality,
      "milliseconds": Int(Date().timeIntervalSince(started) * 1000),
    ]
    try JSONSerialization.data(withJSONObject: record, options: [.prettyPrinted, .sortedKeys])
      .write(to: staging.appendingPathComponent("orvlet-lora-concat.json"))
    try fm.moveItem(at: staging, to: options.output)
    completed = true
    log("wrote concatenated PEFT LoRA (rank \(globalRank), \(sortedModules.count) modules)")
    return record
  }
}
