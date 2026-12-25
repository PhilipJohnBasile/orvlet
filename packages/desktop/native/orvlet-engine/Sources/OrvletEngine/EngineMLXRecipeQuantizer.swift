// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 1712 (specs/orvlet-engine-recipe-requantization-row-1712.md). The method (shard-by-shard
// fetch, convert and delete under a free-space floor; a structural verifier of per-path quantization
// metadata) follows two unpublished toolkits by the same author and
// the hy3-demolition-mlx stream-requantize scripts, reused with the owner's authorization of
// 2026-10-24. This Swift implementation is new.

import CryptoKit
import Darwin
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Tokenizers

/// One safetensors file's tensors as its header declares them. Only the header is read.
struct SafetensorsHeaderInfo: Sendable, Equatable {
  struct Tensor: Sendable, Equatable {
    let dtype: String
    let shape: [Int]
  }

  let tensors: [String: Tensor]
  let metadata: [String: String]
  let hasMetadataSection: Bool
  let metadataMalformed: Bool

  static func read(_ url: URL) throws -> SafetensorsHeaderInfo {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    let fileSize = Int(try handle.seekToEnd())
    try handle.seek(toOffset: 0)
    guard let prefix = try handle.read(upToCount: 8), prefix.count == 8 else {
      throw CoreFailure(code: "invalid_input", message: "\(url.lastPathComponent) has a truncated safetensors header.")
    }
    let length = Int(prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self) }.littleEndian)
    guard length > 0, length < 100_000_000, length <= fileSize - 8, let data = try handle.read(upToCount: length),
      data.count == length, let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "invalid_input", message: "\(url.lastPathComponent) has an invalid safetensors header.")
    }
    var tensors: [String: Tensor] = [:]
    var metadata: [String: String] = [:]
    var hasMetadataSection = false
    var metadataMalformed = false
    for (name, value) in json {
      if name == "__metadata__" {
        hasMetadataSection = true
        if let dict = value as? [String: Any] {
          for (mk, mv) in dict {
            if let str = mv as? String {
              metadata[mk] = str
            } else {
              metadataMalformed = true
            }
          }
        } else {
          metadataMalformed = true
        }
        continue
      }
      guard let entry = value as? [String: Any], let dtype = entry["dtype"] as? String,
        let shape = (entry["shape"] as? [NSNumber])?.map(\.intValue) else {
        throw CoreFailure(code: "invalid_input", message: "\(url.lastPathComponent) declares an invalid tensor \(name).")
      }
      tensors[name] = Tensor(dtype: dtype, shape: shape)
    }
    return SafetensorsHeaderInfo(
      tensors: tensors, metadata: metadata,
      hasMetadataSection: hasMetadataSection, metadataMalformed: metadataMalformed)
  }

  static func bytes(of dtype: String) -> Int? {
    switch dtype {
    case "F64", "I64", "U64": 8
    case "F32", "I32", "U32": 4
    case "F16", "BF16", "I16", "U16": 2
    case "F8_E4M3", "F8_E5M2", "I8", "U8", "BOOL": 1
    default: nil
    }
  }

  static func isFloat(_ dtype: String) -> Bool { ["F64", "F32", "F16", "BF16"].contains(dtype) }
}

/// The per-path quantization recipe: patterns over module paths to bits and group size.
struct EngineQuantizationRecipe: Sendable {
  struct Width: Sendable, Equatable, Hashable {
    let bits: Int
    let groupSize: Int
  }

  struct Rule: Sendable {
    let pattern: String
    let width: Width?
    let regex: NSRegularExpression
  }

  enum Choice: Equatable { case quantize(Width), keep }

  enum ScalesDType: String, Sendable, Equatable {
    case source
    case float16
    case float32

    var byteSize: Int64? {
      switch self {
      case .source: nil
      case .float16: 2
      case .float32: 4
      }
    }
  }

  let defaultWidth: Width?
  let rules: [Rule]
  let scalesDType: ScalesDType
  let stripPrefixes: [String]

  static func parse(_ data: Data) throws -> EngineQuantizationRecipe {
    guard data.count <= 1 << 20, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "invalid_input", message: "The recipe must be a JSON object of at most 1 MiB.")
    }
    guard Set(object.keys).isSubset(of: ["default", "rules", "scales_dtype", "strip_prefixes"]) else {
      throw CoreFailure(code: "invalid_input", message: "A recipe has only \"default\", \"rules\", \"scales_dtype\", and \"strip_prefixes\".")
    }
    func width(_ value: Any?, _ label: String) throws -> Width {
      guard let entry = value as? [String: Any], Set(entry.keys) == ["bits", "group_size"],
        let bits = (entry["bits"] as? NSNumber)?.intValue, let group = (entry["group_size"] as? NSNumber)?.intValue,
        EngineMLXQuantizeCommand.bitChoices.contains(bits), EngineMLXQuantizeCommand.groupChoices.contains(group) else {
        throw CoreFailure(code: "invalid_input",
          message: "\(label) needs bits 2, 3, 4, 5, 6 or 8 and group_size 32, 64 or 128.")
      }
      return Width(bits: bits, groupSize: group)
    }
    let parsedScalesDType: ScalesDType
    if let rawScales = object["scales_dtype"] {
      guard let str = rawScales as? String, let parsed = ScalesDType(rawValue: str), parsed != .source else {
        throw CoreFailure(code: "invalid_input", message: "Recipe \"scales_dtype\" must be \"float16\" or \"float32\".")
      }
      parsedScalesDType = parsed
    } else {
      parsedScalesDType = .source
    }
    var parsedStripPrefixes: [String] = []
    if let rawStrip = object["strip_prefixes"] {
      guard let list = rawStrip as? [String],
        list.allSatisfy({ !$0.trimmingCharacters(in: .whitespaces).isEmpty }) else {
        throw CoreFailure(code: "invalid_input", message: "Recipe \"strip_prefixes\" must be an array of non-empty strings.")
      }
      parsedStripPrefixes = list
    }
    let defaultWidth = object["default"].flatMap { $0 is NSNull ? nil : $0 }
    let parsedDefault = try defaultWidth.map { try width($0, "The recipe default") }
    var rules: [Rule] = []
    for (index, value) in ((object["rules"] as? [Any]) ?? []).enumerated() {
      guard var entry = value as? [String: Any], let pattern = entry.removeValue(forKey: "pattern") as? String,
        !pattern.trimmingCharacters(in: .whitespaces).isEmpty, pattern.count <= 512 else {
        throw CoreFailure(code: "invalid_input", message: "Recipe rule \(index + 1) needs a non-empty pattern.")
      }
      let keep = entry.removeValue(forKey: "keep")
      let ruleWidth: Width?
      if let keep {
        guard keep as? Bool == true, entry.isEmpty else {
          throw CoreFailure(code: "invalid_input", message: "Recipe rule \(index + 1) is either \"keep\": true or bits with group_size.")
        }
        ruleWidth = nil
      } else {
        ruleWidth = try width(entry, "Recipe rule \(index + 1)")
      }
      let escaped = pattern.split(separator: "*", omittingEmptySubsequences: false)
        .map { NSRegularExpression.escapedPattern(for: String($0)) }.joined(separator: ".*")
      rules.append(Rule(pattern: pattern, width: ruleWidth, regex: try NSRegularExpression(pattern: "^\(escaped)$")))
    }
    guard parsedDefault != nil || rules.contains(where: { $0.width != nil }) else {
      throw CoreFailure(code: "invalid_input", message: "The recipe quantizes nothing: add a default or a rule with bits.")
    }
    return EngineQuantizationRecipe(
      defaultWidth: parsedDefault, rules: rules,
      scalesDType: parsedScalesDType, stripPrefixes: parsedStripPrefixes)
  }

  func shouldStrip(_ tensorName: String) -> Bool {
    stripPrefixes.contains { tensorName.hasPrefix($0) }
  }

  /// Strips contradictory MTP/DSpark configuration keys from `config.json` (both top-level and
  /// nested `text_config`) when `stripPrefixes` drops sidecar weights.
  static func stripFeatureConfigFields(from config: [String: Any], strippedPrefixes: [String]) -> [String: Any] {
    guard !strippedPrefixes.isEmpty else { return config }
    let stripsMTP = strippedPrefixes.contains { $0.contains("mtp") || $0.contains("nextn") }
    let stripsDSpark = strippedPrefixes.contains { $0.contains("dspark") || $0.contains("mtp") }
    var keysToRemove: Set<String> = []
    if stripsMTP {
      keysToRemove.formUnion(["num_nextn_predict_layers", "mtp_num_hidden_layers", "mtp_config", "mtp_use_dedicated_embeddings"])
    }
    if stripsDSpark {
      keysToRemove.formUnion(["dspark_block_size", "dspark_target_layer_ids", "dspark_markov_rank", "dspark_noise_token_id", "dspark_config"])
    }
    guard !keysToRemove.isEmpty else { return config }
    func prune(_ dict: [String: Any]) -> [String: Any] {
      var out = dict
      for key in keysToRemove { out.removeValue(forKey: key) }
      return out
    }
    var result = prune(config)
    if let text = result["text_config"] as? [String: Any] {
      result["text_config"] = prune(text)
    }
    if let llm = result["llm_config"] as? [String: Any] {
      result["llm_config"] = prune(llm)
    }
    return result
  }

  /// The first matching rule decides; an unmatched path takes the default (or is kept).
  func choice(for path: String) -> Choice {
    let range = NSRange(path.startIndex..., in: path)
    for rule in rules where rule.regex.firstMatch(in: path, range: range) != nil {
      return rule.width.map(Choice.quantize) ?? .keep
    }
    return defaultWidth.map(Choice.quantize) ?? .keep
  }

  /// The config's top-level width: the default, else the first rule's.
  var topLevel: Width { defaultWidth ?? rules.compactMap(\.width).first! }

  enum Plan: Equatable { case copy, quantize(Width), strip }

  /// What happens to one tensor. A matched tensor that cannot take its width is a recipe error.
  func plan(name: String, tensor: SafetensorsHeaderInfo.Tensor) throws -> Plan {
    if shouldStrip(name) { return .strip }
    guard name.hasSuffix(".weight"), tensor.shape.count >= 2, SafetensorsHeaderInfo.isFloat(tensor.dtype) else { return .copy }
    let path = String(name.dropLast(".weight".count))
    guard case .quantize(let width) = choice(for: path) else { return .copy }
    guard let last = tensor.shape.last, last % width.groupSize == 0 else {
      throw CoreFailure(code: "invalid_input",
        message: "\(path) has \(tensor.shape.last ?? 0) input features, which do not divide by the recipe's group size \(width.groupSize).")
    }
    return .quantize(width)
  }

  /// Exact tensor bytes one shard produces under this recipe (headers excluded).
  func outputTensorBytes(_ header: SafetensorsHeaderInfo) throws -> Int64 {
    var total: Int64 = 0
    for (name, tensor) in header.tensors {
      let count = Int64(tensor.shape.reduce(1, *))
      let elementBytes = Int64(SafetensorsHeaderInfo.bytes(of: tensor.dtype) ?? 0)
      switch try plan(name: name, tensor: tensor) {
      case .strip: break
      case .copy: total += count * elementBytes
      case .quantize(let width):
        let scaleBytes = scalesDType.byteSize ?? elementBytes
        total += count * Int64(width.bits) / 8 + 2 * (count / Int64(width.groupSize)) * scaleBytes
      }
    }
    return total
  }
}

/// Checks that recorded per-path quantization agrees with the packed tensors of an MLX folder.
enum EngineQuantizationVerifier {
  struct Report: Encodable, Equatable {
    var passed: Bool { mismatches.isEmpty }
    var quantizedTensors = 0
    var checkedFiles = 0
    var mismatches: [String] = []
  }

  static func verify(folder: URL) throws -> Report {
    let fileManager = FileManager.default
    guard let data = try? Data(contentsOf: folder.appendingPathComponent("config.json")),
      let config = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "invalid_input", message: "\(folder.path) has no readable config.json.")
    }
    let section = (config["quantization"] ?? config["quantization_config"]) as? [String: Any] ?? [:]
    let topBits = (section["bits"] as? NSNumber)?.intValue
    let topGroup = (section["group_size"] as? NSNumber)?.intValue
    var report = Report()
    var tensors: [String: SafetensorsHeaderInfo.Tensor] = [:]
    var fileOf: [String: String] = [:]
    let files = try fileManager.contentsOfDirectory(atPath: folder.path).filter { $0.hasSuffix(".safetensors") }.sorted()
    func note(_ message: String) { report.mismatches.append(message) }
    let recognizedFormats: Set<String> = ["mlx", "pt", "flax", "tf", "np", "orvlet-imatrix"]
    for file in files {
      let header = try SafetensorsHeaderInfo.read(folder.appendingPathComponent(file))
      report.checkedFiles += 1
      if header.metadataMalformed {
        note("\(file) has malformed __metadata__ (must map strings to strings)")
      } else if let format = header.metadata["format"] {
        let trimmed = format.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || !recognizedFormats.contains(trimmed) {
          note("\(file) declares unrecognized __metadata__.format '\(format)'")
        }
      }
      for (name, tensor) in header.tensors {
        tensors[name] = tensor
        fileOf[name] = file
      }
    }
    let textConfig = (config["text_config"] as? [String: Any]) ?? config
    let declaresMTP = ((config["num_nextn_predict_layers"] as? NSNumber)?.intValue ?? 0) > 0
      || ((textConfig["num_nextn_predict_layers"] as? NSNumber)?.intValue ?? 0) > 0
      || ((config["dspark_block_size"] as? NSNumber)?.intValue ?? 0) > 0
      || ((textConfig["dspark_block_size"] as? NSNumber)?.intValue ?? 0) > 0
    if declaresMTP {
      let hasSidecarFile = files.contains("mtp.safetensors")
      let hasEmbeddedSidecar = tensors.keys.contains {
        $0.hasPrefix("mtp.") || $0.hasPrefix("model.mtp.") || $0.hasPrefix("language_model.mtp.")
          || $0.hasPrefix("dspark.") || $0.contains("nextn_predict")
      }
      if !hasSidecarFile && !hasEmbeddedSidecar {
        note("config.json enables MTP/DSpark sidecar fields without any mtp.safetensors or embedded mtp.*/dspark.* weights")
      }
    }
    if let indexData = try? Data(contentsOf: folder.appendingPathComponent("model.safetensors.index.json")),
      let index = try? JSONSerialization.jsonObject(with: indexData) as? [String: Any],
      let map = index["weight_map"] as? [String: String] {
      for (name, file) in map.sorted(by: { $0.key < $1.key }) where fileOf[name] != file {
        note("\(name) is indexed in \(file) but \(fileOf[name].map { "is in \($0)" } ?? "is in no shard")")
      }
    }
    for (name, scales) in tensors.sorted(by: { $0.key < $1.key }) where name.hasSuffix(".scales") {
      let base = String(name.dropLast(".scales".count))
      report.quantizedTensors += 1
      let entry = section[base]
      if let flag = entry as? Bool, flag == false {
        note("\(base) is recorded as unquantized but has scales")
        continue
      }
      let recorded = entry as? [String: Any]
      guard let bits = (recorded?["bits"] as? NSNumber)?.intValue ?? topBits,
        let group = (recorded?["group_size"] as? NSNumber)?.intValue ?? topGroup else {
        note("\(base) has scales but no recorded bits and group size")
        continue
      }
      if let mode = recorded?["mode"] as? String ?? section["mode"] as? String, mode != "affine" { continue }
      guard let weight = tensors[base + ".weight"] else { note("\(base) has scales but no packed weight"); continue }
      guard weight.dtype == "U32" else { note("\(base).weight is \(weight.dtype), not packed U32"); continue }
      guard let biases = tensors[base + ".biases"], biases.shape == scales.shape, biases.dtype == scales.dtype else {
        note("\(base).biases is missing or differs from its scales"); continue
      }
      guard weight.shape.count >= 2, weight.shape.count == scales.shape.count,
        Array(weight.shape.dropLast()) == Array(scales.shape.dropLast()) else {
        note("\(base) weight \(weight.shape) and scales \(scales.shape) disagree on their leading dimensions"); continue
      }
      let logical = (scales.shape.last ?? 0) * group
      if logical * bits != (weight.shape.last ?? 0) * 32 {
        note("\(base) is recorded as \(bits)-bit group \(group), but its packed weight \(weight.shape) and scales \(scales.shape) imply otherwise")
      }
    }
    for (key, value) in section.sorted(by: { $0.key < $1.key }) where value is [String: Any] {
      if tensors[key + ".scales"] == nil { note("\(key) is recorded as quantized but has no scales") }
    }
    for (name, tensor) in tensors.sorted(by: { $0.key < $1.key }) where name.hasSuffix(".weight") && tensor.dtype == "U32" {
      let base = String(name.dropLast(".weight".count))
      if tensors[base + ".scales"] == nil { note("\(base).weight is packed but has no scales") }
    }
    return report
  }
}

/// The optional importance matrix: per module path, the mean squared input of that linear layer.
enum EngineImportanceMatrix {
  static let clipRatios: [Float] = stride(from: 1.0, through: 0.799, by: -0.02).map { Float($0) }

  /// Quantizes `weight` with each group's clipping range chosen to minimize the importance-weighted
  /// squared error, then hands the clipped weights to `MLX.quantized` (ordinary affine output).
  static func quantize(_ weight: MLXArray, importance: MLXArray, bits: Int, groupSize: Int)
    -> (weight: MLXArray, scales: MLXArray, biases: MLXArray) {
    let shape = weight.shape
    let inFeatures = shape.last!
    let groups = inFeatures / groupSize
    let rows = weight.size / inFeatures
    let values = weight.asType(.float32).reshaped([rows, groups, groupSize])
    let weights = maximum(importance.asType(.float32), MLXArray(Float(0))).reshaped([1, groups, groupSize])
    let high = values.max(axis: -1, keepDims: true)
    let low = values.min(axis: -1, keepDims: true)
    let middle = (high + low) / 2
    let half = (high - low) / 2
    func clipped(_ ratio: MLXArray) -> MLXArray {
      clip(values, min: middle - ratio * half, max: middle + ratio * half)
    }
    func error(_ candidate: MLXArray) -> MLXArray {
      let (q, s, b) = MLX.quantized(candidate.reshaped([rows, inFeatures]).asType(weight.dtype), groupSize: groupSize, bits: bits)
      let restored = dequantized(q, scales: s, biases: b, groupSize: groupSize, bits: bits).asType(.float32)
        .reshaped([rows, groups, groupSize])
      return (weights * (values - restored).square()).sum(axis: -1, keepDims: true)
    }
    var bestRatio = MLX.ones([rows, groups, 1], dtype: .float32)
    var bestError = error(values)
    eval(bestRatio, bestError)
    for ratio in clipRatios.dropFirst() {
      let candidateRatio = MLXArray(ratio)
      let candidateError = error(clipped(candidateRatio))
      let better = candidateError .< bestError
      bestRatio = which(better, candidateRatio, bestRatio)
      bestError = which(better, candidateError, bestError)
      eval(bestRatio, bestError)
    }
    let chosen = clipped(bestRatio).reshaped(shape).asType(weight.dtype)
    let (q, s, b) = MLX.quantized(chosen, groupSize: groupSize, bits: bits)
    return (q, s, b!)
  }

  /// A linear layer that adds the squared input of every call to its path's running sum.
  final class RecordingLinear: Linear {
    let path: String
    let store: Store
    init(_ layer: Linear, path: String, store: Store) {
      self.path = path
      self.store = store
      super.init(weight: layer.weight, bias: layer.bias)
    }

    override func callAsFunction(_ x: MLXArray) -> MLXArray {
      let flat = x.asType(.float32).reshaped([-1, x.dim(-1)])
      store.add(path, flat.square().sum(axis: 0), count: flat.dim(0))
      return super.callAsFunction(x)
    }
  }

  final class Store: @unchecked Sendable {
    private var sums: [String: MLXArray] = [:]
    private var counts: [String: Int] = [:]
    func add(_ path: String, _ value: MLXArray, count: Int) {
      let sum = sums[path].map { $0 + value } ?? value
      eval(sum)
      sums[path] = sum
      counts[path, default: 0] += count
    }
    func means() -> [String: MLXArray] {
      Dictionary(uniqueKeysWithValues: sums.map { ($0.key, $0.value / Float(max(counts[$0.key] ?? 1, 1))) })
    }
  }

  struct CollectReceipt: Encodable {
    let object = "orvlet.quantize-mlx-imatrix"
    let input: String
    let output: String
    let calibrationLines: Int
    let tokens: Int
    let layers: Int
    let milliseconds: Int
  }

  static func collect(input: URL, calibration: URL, output: URL) async throws -> CollectReceipt {
    let started = Date()
    let (data, object, modelType) = try EngineMLXQuantizeCommand.checkSource(input)
    guard object["quantization"] == nil, object["quantization_config"] == nil else {
      throw CoreFailure(code: "unavailable_capability", message: "Collect an importance matrix from an unquantized model.")
    }
    guard let text = try? String(contentsOf: calibration, encoding: .utf8) else {
      throw CoreFailure(code: "invalid_input", message: "\(calibration.path) is not a readable UTF-8 text file.")
    }
    let lines = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
      .prefix(512)
    guard !lines.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The calibration file has no text lines.") }
    let model = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: modelType)
    try await loadWeights(modelDirectory: input, model: model)
    eval(model)
    let store = Store()
    var replacements: [(String, Module)] = []
    for (path, module) in model.leafModules().flattened() {
      if let linear = module as? Linear, !(module is Quantized) {
        replacements.append((path, RecordingLinear(linear, path: path, store: store)))
      }
    }
    guard !replacements.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The model has no linear layers to measure.") }
    try EngineOQQuantizer.replaceModules(in: model, replacements)
    let tokenizer = try await AutoTokenizer.from(modelFolder: input)
    var tokens = 0
    for line in lines {
      let ids = Array(tokenizer.encode(text: String(line), addSpecialTokens: true).prefix(256)).map(Int32.init)
      guard !ids.isEmpty else { continue }
      tokens += ids.count
      let logits = model(MLXArray(ids)[.newAxis, .ellipsis], cache: nil)
      eval(logits)
    }
    let means = store.means()
    try MLX.save(arrays: means, metadata: ["format": "orvlet-imatrix", "tokens": String(tokens)], url: output)
    return CollectReceipt(input: input.path, output: output.path, calibrationLines: lines.count, tokens: tokens,
      layers: means.count, milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded()))
  }
}

/// Where the recipe command gets shard files: a local folder (never modified) or a pinned Hub commit.
protocol RecipeShardSource: Sendable {
  var isRemote: Bool { get }
  var description: [String: String] { get }
  /// Every file with its size (and SHA-256 when the source knows it).
  func files() async throws -> [HubFile]
  /// The file's local URL: the folder's own file, or a fresh download at `destination`.
  func materialize(_ file: HubFile, destination: URL) async throws -> URL
}

struct LocalRecipeShardSource: RecipeShardSource {
  let folder: URL
  var isRemote: Bool { false }
  var description: [String: String] { ["folder": folder.path] }

  func files() async throws -> [HubFile] {
    try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted().compactMap { name in
      let url = folder.appendingPathComponent(name).resolvingSymlinksInPath()
      var directory: ObjCBool = false
      guard FileManager.default.fileExists(atPath: url.path, isDirectory: &directory), !directory.boolValue else { return nil }
      let size = ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber)?.int64Value ?? 0
      return HubFile(path: name, size: size, sha256: nil, gitOid: nil)
    }
  }

  func materialize(_ file: HubFile, destination: URL) async throws -> URL {
    folder.appendingPathComponent(file.path).resolvingSymlinksInPath()
  }
}

struct HubRecipeShardSource: RecipeShardSource {
  let repository: String
  let revision: String
  let client: HubClient
  var isRemote: Bool { true }
  var description: [String: String] { ["repository": repository, "revision": revision] }

  func files() async throws -> [HubFile] {
    try await HubNeuralSpeechFileSource(client: client).listing(repository: repository, revision: revision).files
  }

  func materialize(_ file: HubFile, destination: URL) async throws -> URL {
    try await HubNeuralSpeechFileSource(client: client).download(repository: repository, revision: revision, file: file,
      to: destination, progress: { _ in })
    if let expected = file.sha256 {
      let actual = try EngineMLXRecipeQuantizer.sha256(destination)
      guard actual == expected else {
        try? FileManager.default.removeItem(at: destination)
        throw CoreFailure(code: "checksum", message: "\(file.path) does not match the SHA-256 in \(repository)@\(revision)'s file list.")
      }
    }
    return destination
  }
}

/// `quantize-mlx --recipe`: converts shard by shard under a free-disk floor, then verifies.
enum EngineMLXRecipeQuantizer {
  struct Options {
    var recipe: URL
    var output: URL
    var input: URL?
    var repository: String?
    var revision: String?
    var imatrix: URL?
    var floorBytes: Int64 = 20_000_000_000
    var hubBase: URL?
  }

  struct ShardRecord: Encodable {
    let source: String
    let output: String
    let inputBytes: Int64
    let outputBytes: Int64
    let freeBytesBeforeFetch: Int64
    let freeBytesAfterDelete: Int64
    let deletedSource: Bool
  }

  struct Receipt: Encodable {
    let object = "orvlet.quantize-mlx-recipe"
    let source: [String: String]
    let output: String
    let floorBytes: Int64
    let lowestFreeBytes: Int64
    let freeBytesAtStart: Int64
    let sourceWeightBytes: Int64
    let outputWeightBytes: Int64
    let shards: [ShardRecord]
    let quantizedTensors: [String: Int]
    let keptTensors: Int
    let imatrixTensors: Int
    let verifier: EngineQuantizationVerifier.Report
    let milliseconds: Int
  }

  static let usage = "Usage: orvlet-engine quantize-mlx --recipe <recipe.json> --output <folder> (--input <folder> | --repository <owner/name> --revision <commit>) [--imatrix <file.safetensors>] [--free-disk-floor-gb N] [--hub-base <url>]"

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var index = 0
    let flags: Set<String> = ["--recipe", "--output", "--input", "--repository", "--revision", "--imatrix", "--free-disk-floor-gb", "--hub-base"]
    while index < arguments.count {
      let flag = arguments[index]
      guard flags.contains(flag), index + 1 < arguments.count, values[flag] == nil else {
        throw CoreFailure(code: "invalid_input", message: usage)
      }
      values[flag] = arguments[index + 1]
      index += 2
    }
    guard let recipe = values["--recipe"], let output = values["--output"] else { throw CoreFailure(code: "invalid_input", message: usage) }
    for path in [recipe, output, values["--input"], values["--imatrix"]].compactMap({ $0 }) where !path.hasPrefix("/") {
      throw CoreFailure(code: "invalid_input", message: "Recipe, input, output and imatrix paths must be absolute.")
    }
    var options = Options(recipe: URL(fileURLWithPath: recipe), output: URL(fileURLWithPath: output, isDirectory: true).standardizedFileURL)
    options.imatrix = values["--imatrix"].map { URL(fileURLWithPath: $0) }
    if let input = values["--input"] {
      guard values["--repository"] == nil, values["--revision"] == nil else {
        throw CoreFailure(code: "invalid_input", message: "Choose --input or --repository with --revision, not both.")
      }
      options.input = URL(fileURLWithPath: input, isDirectory: true).standardizedFileURL
    } else {
      guard let repository = values["--repository"], HubModelFiles.validID(repository),
        let revision = values["--revision"], HubModelFiles.immutableRevision(revision) == revision else {
        throw CoreFailure(code: "invalid_input", message: "A Hub source needs --repository owner/name and a 40-character --revision commit.")
      }
      options.repository = repository
      options.revision = revision
    }
    if let floor = values["--free-disk-floor-gb"] {
      guard let gigabytes = Double(floor), gigabytes >= 0, gigabytes <= 100_000 else {
        throw CoreFailure(code: "invalid_input", message: "--free-disk-floor-gb must be a number of gigabytes.")
      }
      options.floorBytes = Int64(gigabytes * 1_000_000_000)
    }
    if let base = values["--hub-base"] {
      guard let url = URL(string: base), ["https", "http"].contains(url.scheme ?? "") else {
        throw CoreFailure(code: "invalid_input", message: "--hub-base must be an http(s) URL.")
      }
      options.hubBase = url
    }
    return options
  }

  /// Free bytes on the volume holding `url` (statfs: blocks available to this user).
  static func volumeFreeBytes(_ url: URL) -> Int64 {
    var info = statfs()
    var probe = url
    while !FileManager.default.fileExists(atPath: probe.path), probe.pathComponents.count > 1 { probe.deleteLastPathComponent() }
    guard statfs(probe.path, &info) == 0 else { return 0 }
    return Int64(info.f_bavail) * Int64(info.f_bsize)
  }

  static func sha256(_ url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hash = SHA256()
    while let chunk = try handle.read(upToCount: 16 << 20), !chunk.isEmpty { hash.update(data: chunk) }
    return hash.finalize().map { String(format: "%02x", $0) }.joined()
  }

  static let weightSlack: Int64 = 1 << 20

  static func run(_ arguments: [String], write: @Sendable (String) -> Void) async -> Int32 {
    do {
      let options = try parse(arguments)
      let source: RecipeShardSource
      if let input = options.input {
        source = LocalRecipeShardSource(folder: input)
      } else {
        source = HubRecipeShardSource(repository: options.repository!, revision: options.revision!,
          client: HubClient(base: options.hubBase))
      }
      let receipt = try await convert(options, source: source, freeBytes: volumeFreeBytes)
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      return 0
    } catch {
      let message = LocalModelServer.message(for: error)
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] quantize-mlx --recipe: \(message)\n".utf8))
      if let data = try? JSONSerialization.data(withJSONObject: ["event": "error", "message": message, "code": (error as? CoreFailure)?.code ?? "failed"],
        options: [.sortedKeys]) {
        write(String(decoding: data, as: UTF8.self))
      }
      return 1
    }
  }

  static let smallFileLimit: Int64 = 64 << 20

  static func convert(_ options: Options, source: RecipeShardSource, freeBytes: @escaping (URL) -> Int64) async throws -> Receipt {
    let started = Date()
    let fileManager = FileManager.default
    let recipe = try EngineQuantizationRecipe.parse(try Data(contentsOf: options.recipe))
    let importance = try options.imatrix.map { try MLX.loadArrays(url: $0) } ?? [:]
    let output = options.output
    let staging = URL(fileURLWithPath: output.path + ".partial", isDirectory: true)
    guard !fileManager.fileExists(atPath: output.path), !fileManager.fileExists(atPath: staging.path) else {
      throw CoreFailure(code: "invalid_input", message: "\(output.path) already exists; choose another name.")
    }
    if let input = options.input, output == input || output.path.hasPrefix(input.path + "/") {
      throw CoreFailure(code: "invalid_input", message: "The output must be a new folder outside the input.")
    }
    let files = try await source.files()
    let weights = files.filter { $0.path.hasSuffix(".safetensors") }
    guard !weights.isEmpty, weights.allSatisfy({ !$0.path.contains("/") }) else {
      throw CoreFailure(code: "model_not_found", message: "The source has no top-level .safetensors weights.")
    }
    let foreignWeights = [".bin", ".pt", ".pth", ".gguf", ".onnx", ".msgpack", ".h5", ".ckpt"]
    let others = files.filter { file in
      !file.path.hasSuffix(".safetensors") && !file.path.contains("/") && !file.path.hasPrefix(".") && file.size <= smallFileLimit
        && !foreignWeights.contains(where: { file.path.hasSuffix($0) })
    }
    guard others.contains(where: { $0.path == "config.json" }) else {
      throw CoreFailure(code: "model_not_found", message: "The source has no config.json.")
    }
    let freeAtStart = freeBytes(output.deletingLastPathComponent())
    var lowestFree = freeAtStart
    try fileManager.createDirectory(at: staging, withIntermediateDirectories: true)
    let fetched = staging.appendingPathComponent(".source", isDirectory: true)
    do {
      try fileManager.createDirectory(at: fetched, withIntermediateDirectories: true)
      // Small files first: config, tokenizer, templates, licence and the index.
      var configObject: [String: Any] = [:]
      var weightOrder = weights.map(\.path).sorted()
      for file in others {
        let free = freeBytes(staging)
        guard free - file.size >= options.floorBytes else { throw insufficient(file.path, free: free, floor: options.floorBytes) }
        let local = try await source.materialize(file, destination: fetched.appendingPathComponent(file.path))
        let data = try Data(contentsOf: local)
        if file.path == "config.json" {
          guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw CoreFailure(code: "invalid_input", message: "config.json is not a JSON object.")
          }
          configObject = object
        } else if file.path == "model.safetensors.index.json" {
          if let index = try JSONSerialization.jsonObject(with: data) as? [String: Any], let map = index["weight_map"] as? [String: String] {
            if let expert = map.keys.first(where: { $0.range(of: #"\.experts\.\d+\."#, options: .regularExpression) != nil }) {
              throw CoreFailure(code: "unavailable_capability",
                message: "\(expert) is a per-expert Hugging Face layout, which the loader restacks across shards; convert it to MLX first.")
            }
            let named = Set(map.values)
            weightOrder = weightOrder.filter { named.contains($0) }.sorted()
          }
        } else {
          try data.write(to: staging.appendingPathComponent(file.path))
        }
        if source.isRemote { try? fileManager.removeItem(at: local) }
      }
      guard configObject["quantization"] == nil, configObject["quantization_config"] == nil else {
        throw CoreFailure(code: "unavailable_capability", message: "A recipe converts an unquantized source; this config already declares quantization.")
      }
      if configObject["vision_config"] != nil || configObject["audio_config"] != nil {
        throw CoreFailure(code: "unavailable_capability", message: "Vision and audio models are not converted by a recipe.")
      }

      var records: [ShardRecord] = []
      var weightMap: [String: String] = [:]
      var perPath: [String: EngineQuantizationRecipe.Width] = [:]
      var counts: [String: Int] = [:]
      var kept = 0
      var imatrixUsed = 0
      var totalOut: Int64 = 0
      var totalIn: Int64 = 0
      let byName = Dictionary(uniqueKeysWithValues: weights.map { ($0.path, $0) })
      for (position, name) in weightOrder.enumerated() {
        guard let file = byName[name] else { continue }
        let outName = weightOrder.count == 1 ? "model.safetensors"
          : String(format: "model-%05d-of-%05d.safetensors", position + 1, weightOrder.count)
        let freeBefore = freeBytes(staging)
        lowestFree = min(lowestFree, freeBefore)
        if source.isRemote, freeBefore - file.size < options.floorBytes {
          throw insufficient(name, free: freeBefore, floor: options.floorBytes)
        }
        let local = try await source.materialize(file, destination: fetched.appendingPathComponent(name))
        let afterFetch = freeBytes(staging)
        lowestFree = min(lowestFree, afterFetch)
        let header = try SafetensorsHeaderInfo.read(local)
        if let quantized = header.tensors.keys.first(where: { $0.hasSuffix(".scales") }) {
          throw CoreFailure(code: "unavailable_capability", message: "\(quantized) shows the source is already quantized; a recipe needs an unquantized source.")
        }
        if let expert = header.tensors.keys.first(where: { $0.range(of: #"\.experts\.\d+\."#, options: .regularExpression) != nil }) {
          throw CoreFailure(code: "unavailable_capability",
            message: "\(expert) is a per-expert Hugging Face layout, which the loader restacks across shards; convert it to MLX first.")
        }
        let predicted = try recipe.outputTensorBytes(header) + weightSlack
        guard afterFetch - predicted >= options.floorBytes else {
          throw insufficient(outName, free: afterFetch, floor: options.floorBytes, needed: predicted)
        }
        var arrays = try MLX.loadArrays(url: local)
        var converted: [String: MLXArray] = [:]
        for key in arrays.keys.sorted() {
          guard let tensor = header.tensors[key], let value = arrays.removeValue(forKey: key) else { continue }
          switch try recipe.plan(name: key, tensor: tensor) {
          case .strip:
            continue
          case .copy:
            converted[key] = value
            if key.hasSuffix(".weight"), tensor.shape.count >= 2 { kept += 1 }
          case .quantize(let width):
            let path = String(key.dropLast(".weight".count))
            var q: MLXArray, s: MLXArray, b: MLXArray
            if let vector = importance[path] {
              guard vector.ndim == 1, vector.dim(0) == tensor.shape.last else {
                throw CoreFailure(code: "invalid_input", message: "The imatrix vector for \(path) has \(vector.shape), not [\(tensor.shape.last ?? 0)].")
              }
              (q, s, b) = EngineImportanceMatrix.quantize(value, importance: vector, bits: width.bits, groupSize: width.groupSize)
              imatrixUsed += 1
            } else {
              let result = MLX.quantized(value, groupSize: width.groupSize, bits: width.bits)
              (q, s, b) = (result.wq, result.scales, result.biases!)
            }
            if recipe.scalesDType == .float32 {
              s = s.asType(.float32)
              b = b.asType(.float32)
            } else if recipe.scalesDType == .float16 {
              s = s.asType(.float16)
              b = b.asType(.float16)
            }
            eval(q, s, b)
            converted[path + ".weight"] = q
            converted[path + ".scales"] = s
            converted[path + ".biases"] = b
            perPath[path] = width
            counts["\(width.bits)-bit/g\(width.groupSize)", default: 0] += 1
          }
        }
        arrays.removeAll()
        let outURL = staging.appendingPathComponent(outName)
        try MLX.save(arrays: converted, metadata: ["format": "mlx"], url: outURL)
        for key in converted.keys { weightMap[key] = outName }
        converted.removeAll()
        Memory.clearCache()
        let outBytes = ((try? fileManager.attributesOfItem(atPath: outURL.path))?[.size] as? NSNumber)?.int64Value ?? 0
        let afterWrite = freeBytes(staging)
        lowestFree = min(lowestFree, afterWrite)
        if source.isRemote { try fileManager.removeItem(at: local) }
        let afterDelete = freeBytes(staging)
        totalOut += outBytes
        totalIn += file.size
        records.append(ShardRecord(source: name, output: outName, inputBytes: file.size, outputBytes: outBytes,
          freeBytesBeforeFetch: freeBefore, freeBytesAfterDelete: afterDelete, deletedSource: source.isRemote))
        guard afterWrite >= options.floorBytes else { throw insufficient(outName, free: afterWrite, floor: options.floorBytes) }
      }
      try? fileManager.removeItem(at: fetched)

      var quantization: [String: Any] = ["bits": recipe.topLevel.bits, "group_size": recipe.topLevel.groupSize]
      for (path, width) in perPath { quantization[path] = ["bits": width.bits, "group_size": width.groupSize] }
      var configuration = EngineQuantizationRecipe.stripFeatureConfigFields(
        from: configObject, strippedPrefixes: recipe.stripPrefixes)
      configuration["quantization"] = quantization
      configuration["quantization_config"] = quantization
      try EngineAtomicCheckpointPublisher.writeSafeMetadata(
        try JSONSerialization.data(withJSONObject: configuration, options: [.prettyPrinted, .sortedKeys]),
        to: staging.appendingPathComponent("config.json"))
      let index: [String: Any] = ["metadata": ["total_size": totalOut], "weight_map": weightMap]
      try EngineAtomicCheckpointPublisher.writeSafeMetadata(
        try JSONSerialization.data(withJSONObject: index, options: [.prettyPrinted, .sortedKeys]),
        to: staging.appendingPathComponent("model.safetensors.index.json"))

      let report = try EngineQuantizationVerifier.verify(folder: staging)
      guard report.passed else { throw mismatch(report) }
      try EngineAtomicCheckpointPublisher.publishDirectoryExclusively(from: staging, to: output)
      return Receipt(source: source.description, output: output.path, floorBytes: options.floorBytes,
        lowestFreeBytes: lowestFree, freeBytesAtStart: freeAtStart, sourceWeightBytes: totalIn, outputWeightBytes: totalOut,
        shards: records, quantizedTensors: counts, keptTensors: kept, imatrixTensors: imatrixUsed, verifier: report,
        milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded()))
    } catch {
      try? fileManager.removeItem(at: staging)
      throw error
    }
  }

  static func mismatch(_ report: EngineQuantizationVerifier.Report) -> CoreFailure {
    CoreFailure(code: "quantization_metadata_mismatch",
      message: "The output's recorded quantization disagrees with its tensors: " + report.mismatches.prefix(20).joined(separator: "; "))
  }

  static func insufficient(_ name: String, free: Int64, floor: Int64, needed: Int64? = nil) -> CoreFailure {
    let need = needed.map { " to write \($0) bytes" } ?? ""
    return CoreFailure(code: "insufficient_space",
      message: "Stopped before \(name)\(need): \(free) bytes are free and the floor is \(floor) bytes. Nothing was written past the floor.")
  }

  /// `quantize-mlx --verify <folder>`.
  static func runVerify(_ arguments: [String], write: @Sendable (String) -> Void) -> Int32 {
    guard arguments.count == 2, arguments[0] == "--verify", arguments[1].hasPrefix("/") else {
      write(#"{"event":"error","message":"Usage: orvlet-engine quantize-mlx --verify <absolute folder>"}"#)
      return 1
    }
    do {
      let report = try EngineQuantizationVerifier.verify(folder: URL(fileURLWithPath: arguments[1], isDirectory: true))
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      write(String(decoding: try encoder.encode(report), as: UTF8.self))
      return report.passed ? 0 : 1
    } catch {
      write(#"{"event":"error","message":"\#(LocalModelServer.message(for: error))"}"#)
      return 1
    }
  }

  /// `quantize-mlx --collect-imatrix --input <folder> --calibration <file> --output <file>`.
  static func runCollect(_ arguments: [String], write: @Sendable (String) -> Void) async -> Int32 {
    var values: [String: String] = [:]
    var index = 1
    while index + 1 < arguments.count {
      values[arguments[index]] = arguments[index + 1]
      index += 2
    }
    guard index == arguments.count, Set(values.keys) == ["--input", "--calibration", "--output"],
      values.values.allSatisfy({ $0.hasPrefix("/") }) else {
      write(#"{"event":"error","message":"Usage: orvlet-engine quantize-mlx --collect-imatrix --input <folder> --calibration <text file> --output <file.safetensors>"}"#)
      return 1
    }
    do {
      let receipt = try await EngineImportanceMatrix.collect(input: URL(fileURLWithPath: values["--input"]!, isDirectory: true),
        calibration: URL(fileURLWithPath: values["--calibration"]!), output: URL(fileURLWithPath: values["--output"]!))
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      return 0
    } catch {
      if let data = try? JSONSerialization.data(withJSONObject: ["event": "error", "message": LocalModelServer.message(for: error)]) {
        write(String(decoding: data, as: UTF8.self))
      }
      return 1
    }
  }
}

// MARK: - Atomic No-Replace Publication & Hardlink/Symlink Metadata Hygiene

/// Publishes finished checkpoint directories atomically with `renameatx_np(..., RENAME_EXCL)` and
/// guards mutable metadata files (`config.json`, `model.safetensors.index.json`, manifests) against
/// writing through shared hardlinks (`st_nlink > 1`) or symbolic links (`S_ISLNK`).
enum EngineAtomicCheckpointPublisher {
  /// Atomically renames `staging` to `destination` using macOS `RENAME_EXCL` so an existing
  /// destination is never silently overwritten or merged.
  static func publishDirectoryExclusively(from staging: URL, to destination: URL) throws {
    let rc = staging.path.withCString { src in
      destination.path.withCString { dst in
        renameatx_np(AT_FDCWD, src, AT_FDCWD, dst, UInt32(RENAME_EXCL))
      }
    }
    guard rc == 0 else {
      let err = errno
      if err == EEXIST {
        throw CoreFailure(
          code: "invalid_input",
          message: "Atomic no-replace publish refused: \(destination.path) already exists (RENAME_EXCL).")
      }
      throw CoreFailure(
        code: "io_error",
        message: "Atomic directory publish from \(staging.path) to \(destination.path) failed (errno \(err): \(String(cString: strerror(err)))).")
    }
  }

  /// Verifies that an existing metadata file is neither a symlink nor a multi-link hardlink
  /// (`st_nlink == 1`), ensuring edits to derivative metadata cannot silently mutate a source or
  /// parent checkpoint. Non-existent paths pass (creating a brand-new regular file is safe).
  static func assertSafeMutableMetadataFile(_ url: URL) throws {
    var info = stat()
    let rc = url.path.withCString { lstat($0, &info) }
    if rc != 0 {
      if errno == ENOENT { return }
      throw CoreFailure(
        code: "io_error",
        message: "Could not inspect metadata path \(url.path) (errno \(errno)).")
    }
    if (info.st_mode & S_IFMT) == S_IFLNK {
      throw CoreFailure(
        code: "invalid_input",
        message: "Refusing to mutate symlinked metadata file \(url.lastPathComponent); remove symlink before writing a standalone file.")
    }
    if info.st_nlink > 1 {
      throw CoreFailure(
        code: "invalid_input",
        message: "Refusing to mutate hardlinked metadata file \(url.lastPathComponent) (linkCount=\(info.st_nlink) > 1); copy to a private inode first.")
    }
  }

  /// Writes mutable metadata safely after verifying `linkCount == 1 && !isSymlink`, using atomic
  /// temp-file replacement so partial writes are never visible.
  static func writeSafeMetadata(_ data: Data, to url: URL) throws {
    try assertSafeMutableMetadataFile(url)
    try data.write(to: url, options: .atomic)
  }
}
