// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Local MLX text-model conversions: uniform affine, bounded oQ allocation, MXFP4 codebook, or
/// documented JANG mixed-precision profiles. Writes `<output>.partial`, then renames it into place.
enum EngineMLXQuantizeCommand {
  static let bitChoices: Set<Int> = [2, 3, 4, 5, 6, 8]
  static let groupChoices: Set<Int> = [32, 64, 128]
  static let shardBytes = 4 << 30
  static let usage = "Usage: orvlet-engine quantize-mlx --input <folder> --output <folder> (--bits 2|3|4|5|6|8 [--group-size 32|64|128] | --oq-level 2|2.5|2.7|3|3.5|4|5|6 | --mode mxfp4|nvfp4 | --jang-profile JANG_2M|JANG_2L|JANG_3M|JANG_4M|JANG_6M | --recipe <recipe.json> [--imatrix <file>] [--free-disk-floor-gb N]); also --verify <folder> and --collect-imatrix"

  struct Options: Equatable {
    var input: String
    var output: String
    var bits: Int?
    var groupSize = 64
    var oqLevel: EngineOQQuantizer.Level?
    var mxfp4 = false
    var nvfp4 = false
    var jangProfile: EngineJANGQuantizer.Profile?

    init(input: String, output: String, bits: Int? = nil, groupSize: Int = 64, oqLevel: EngineOQQuantizer.Level? = nil) {
      self.input = input
      self.output = output
      self.bits = bits
      self.groupSize = groupSize
      self.oqLevel = oqLevel
      self.mxfp4 = false
      self.nvfp4 = false
      self.jangProfile = nil
    }
  }

  struct Receipt: Encodable {
    let object = "orvlet.quantize-mlx"
    let input: String
    let output: String
    let bits: Int
    let groupSize: Int
    let inputBytes: Int64
    let outputBytes: Int64
    let quantizedLayers: Int
    let requantizedLayers: Int
    let requantized: Bool
    let milliseconds: Int
  }

  struct MXFP4Receipt: Encodable {
    let object = "orvlet.quantize-mlx-mxfp4"
    let input: String
    let output: String
    let inputBytes: Int64
    let outputBytes: Int64
    let quantizedLayers: Int
    let requantizedLayers: Int
    let milliseconds: Int
  }

  struct NVFP4Receipt: Encodable {
    let object = "orvlet.quantize-mlx-nvfp4"
    let input: String
    let output: String
    let inputBytes: Int64
    let outputBytes: Int64
    let quantizedLayers: Int
    let requantizedLayers: Int
    let milliseconds: Int
  }

  struct JANGReceipt: Encodable {
    let object = "orvlet.quantize-mlx-jang"
    let input: String
    let output: String
    let profile: String
    let inputBytes: Int64
    let outputBytes: Int64
    let quantizedLayers: Int
    let skippedLayers: Int
    let requantizedLayers: Int
    let effectiveBitsPerWeight: Double
    let milliseconds: Int
  }

  struct OQReceipt: Encodable {
    let object = "orvlet.quantize-mlx-oq"
    let input: String
    let output: String
    let oqLevel: String
    let baseBits: Int
    let groupSize: Int
    let inputBytes: Int64
    let outputBytes: Int64
    let quantizedLayers: Int
    let sensitivityGroups: Int
    let quantizedWeights: Int
    /// Quantized weight count per selected width, keyed by the width as a string.
    let weightsByBits: [String: Int]
    let effectiveBitsPerWeight: Double
    let targetBitsPerWeight: Double
    let hardCapBitsPerWeight: Double
    /// Set when the source was already MLX affine-quantized (row 1715): its layers were dequantized
    /// first, so calibration and the new codes start from that lossy source, not 16-bit weights.
    let sourceQuantization: SourceQuantization?
    let milliseconds: Int
  }

  /// What an already-quantized source declared, and what was done with it.
  struct SourceQuantization: Encodable, Equatable {
    let alreadyQuantized = true
    let mode: String
    let bits: Int
    let groupSize: Int
    let perLayerEntries: Int
    let dequantizedLayers: Int
    let note = "The source was already quantized. Each weight/scales/biases triple was dequantized before oQ measured and requantized it, so errors compound; a 16-bit source gives a better result."
  }

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      guard ["--input", "--output", "--bits", "--group-size", "--oq-level", "--mode", "--jang-profile"].contains(flag),
        index + 1 < arguments.count, values[flag] == nil
      else {
        throw CoreFailure(code: "invalid_input", message: usage)
      }
      values[flag] = arguments[index + 1]
      index += 2
    }
    guard let input = values["--input"], let output = values["--output"] else {
      throw CoreFailure(code: "invalid_input", message: "quantize-mlx needs --input and --output.")
    }
    var options = Options(input: input, output: output)
    let specialModes = [values["--oq-level"] != nil, values["--mode"] != nil, values["--jang-profile"] != nil].filter { $0 }.count
    guard specialModes <= 1 else { throw CoreFailure(code: "invalid_input", message: usage) }
    if let level = values["--oq-level"] {
      guard values["--bits"] == nil, values["--group-size"] == nil, let parsed = EngineOQQuantizer.Level(rawValue: level) else {
        throw CoreFailure(code: "invalid_input", message: "--oq-level must be 2, 2.5, 2.7, 3, 3.5, 4, 5, or 6, and cannot be combined with another conversion mode.")
      }
      options.oqLevel = parsed
    } else if let mode = values["--mode"] {
      guard mode == "mxfp4" || mode == "nvfp4", values["--bits"] == nil, values["--group-size"] == nil else {
        throw CoreFailure(code: "invalid_input", message: "--mode supports only mxfp4 or nvfp4 and cannot be combined with --bits or --group-size.")
      }
      options.mxfp4 = mode == "mxfp4"
      options.nvfp4 = mode == "nvfp4"
    } else if let profile = values["--jang-profile"] {
      guard values["--bits"] == nil, values["--group-size"] == nil, let parsed = EngineJANGQuantizer.Profile(rawValue: profile) else {
        throw CoreFailure(code: "invalid_input", message: "Choose one documented JANG profile and do not combine it with --bits or --group-size.")
      }
      options.jangProfile = parsed
    } else {
      guard let bitsText = values["--bits"], let bits = Int(bitsText), bitChoices.contains(bits) else {
        throw CoreFailure(code: "invalid_input", message: "Use --bits 2, 3, 4, 5, 6, or 8, or choose --oq-level.")
      }
      options.bits = bits
      if let group = values["--group-size"] {
        guard let size = Int(group), groupChoices.contains(size) else {
          throw CoreFailure(code: "invalid_input", message: "--group-size must be 32, 64 or 128.")
        }
        options.groupSize = size
      }
    }
    guard input.hasPrefix("/"), output.hasPrefix("/") else {
      throw CoreFailure(code: "invalid_input", message: "--input and --output must be absolute paths.")
    }
    return options
  }

  /// The source's configuration after checking the folders: an MLX text model in, a new folder out.
  static func check(_ options: Options) throws -> (data: Data, object: [String: Any], modelType: String) {
    let fileManager = FileManager.default
    let input = URL(fileURLWithPath: options.input, isDirectory: true).standardizedFileURL
    let output = URL(fileURLWithPath: options.output, isDirectory: true).standardizedFileURL
    guard let data = try? Data(contentsOf: input.appendingPathComponent("config.json")), data.count <= 4 << 20,
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "model_not_found", message: "\(options.input) has no readable config.json; choose an MLX model folder.")
    }
    guard let modelType = object["model_type"] as? String, !modelType.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "config.json names no model_type.")
    }
    if object["vision_config"] != nil || object["audio_config"] != nil {
      throw CoreFailure(code: "unavailable_capability",
        message: "Vision and audio models are not quantized by the engine: their encoders need the model's own quantization rules.")
    }
    let weights = (try? fileManager.contentsOfDirectory(atPath: input.path))?.filter { $0.hasSuffix(".safetensors") } ?? []
    guard !weights.isEmpty else { throw CoreFailure(code: "model_not_found", message: "\(options.input) has no .safetensors weights.") }
    guard !fileManager.fileExists(atPath: output.path), !fileManager.fileExists(atPath: output.path + ".partial") else {
      throw CoreFailure(code: "invalid_input", message: "\(options.output) already exists; choose another name.")
    }
    guard output != input, !output.path.hasPrefix(input.path + "/") else {
      throw CoreFailure(code: "invalid_input", message: "The output must be a new folder outside the input.")
    }
    return (data, object, modelType)
  }

  /// The source's declared MLX quantization, or nil for an unquantized source (row 1715). Only
  /// affine sources are accepted: one `bits`/`group_size` default (optionally `mode: affine`) and
  /// per-layer entries of the same mode. Anything else is refused before weights load.
  static func affineSourceQuantization(_ object: [String: Any]) throws
    -> (mode: String, bits: Int, groupSize: Int, perLayerEntries: Int)? {
    guard let section = (object["quantization"] ?? object["quantization_config"]) else { return nil }
    guard let declared = section as? [String: Any], let bits = (declared["bits"] as? NSNumber)?.intValue,
      let groupSize = (declared["group_size"] as? NSNumber)?.intValue, bits > 0, groupSize > 0 else {
      throw CoreFailure(code: "unavailable_capability",
        message: "oQ accepts only an unquantized source or one with MLX affine quantization metadata (bits and group_size).")
    }
    let mode = (declared["mode"] as? String)?.lowercased() ?? "affine"
    let method = (declared["quant_method"] as? String)?.lowercased() ?? ""
    guard mode == "affine", method.isEmpty || method == "affine" else {
      throw CoreFailure(code: "unavailable_capability",
        message: "oQ dequantizes only MLX affine sources; this source declares \(mode) quantization. Choose a 16-bit or affine model.")
    }
    var perLayer = 0
    for (key, value) in declared where !["bits", "group_size", "mode", "quant_method"].contains(key) {
      if let entry = value as? [String: Any] {
        guard ((entry["mode"] as? String)?.lowercased() ?? "affine") == "affine" else {
          throw CoreFailure(code: "unavailable_capability", message: "\(key) declares a non-affine quantization that oQ does not dequantize.")
        }
        perLayer += 1
      }
    }
    return (mode, bits, groupSize, perLayer)
  }

  /// Checks one packed affine triple against its declared width before dequantizing it: packed
  /// `uint32` codes, scales and biases of one shape, and `scales[-1] * groupSize * bits ==
  /// weight[-1] * 32`. A stale or mismatched config fails here instead of producing garbage weights.
  static func checkAffineTriple(path: String, weight: MLXArray, scales: MLXArray, biases: MLXArray?, groupSize: Int, bits: Int) throws {
    guard weight.dtype == .uint32, let biases, biases.shape == scales.shape, weight.ndim >= 2,
      Array(weight.shape.dropLast()) == Array(scales.shape.dropLast()), scales.dim(-1) > 0,
      scales.dim(-1) * groupSize * bits == weight.dim(-1) * 32 else {
      throw CoreFailure(code: "invalid_input",
        message: "\(path) has weight/scales/biases that do not match its declared \(bits)-bit, group \(groupSize) affine quantization.")
    }
  }

  /// Every affine `QuantizedLinear` / `QuantizedEmbedding` turned back into its 16-bit layer, after
  /// its triple passes `checkAffineTriple`. Non-affine quantized layers keep the earlier behavior.
  static func dequantizeAffineLayers(_ model: any LanguageModel) throws -> [(String, Module)] {
    var restored: [(String, Module)] = []
    for (path, module) in model.leafModules().flattened() {
      if let layer = module as? QuantizedLinear {
        if layer.mode == .affine {
          try checkAffineTriple(path: path, weight: layer.weight, scales: layer.scales, biases: layer.biases,
            groupSize: layer.groupSize, bits: layer.bits)
        }
        let weight = dequantized(layer.weight, scales: layer.scales, biases: layer.biases,
          groupSize: layer.groupSize, bits: layer.bits, mode: layer.mode)
        restored.append((path, Linear(weight: weight, bias: layer.bias)))
      } else if let layer = module as? QuantizedEmbedding {
        if layer.mode == .affine {
          try checkAffineTriple(path: path, weight: layer.weight, scales: layer.scales, biases: layer.biases,
            groupSize: layer.groupSize, bits: layer.bits)
        }
        let weight = dequantized(layer.weight, scales: layer.scales, biases: layer.biases,
          groupSize: layer.groupSize, bits: layer.bits, mode: layer.mode)
        restored.append((path, Embedding(weight: weight)))
      }
    }
    return restored
  }

  /// An unquantized-or-not MLX text model's configuration, for commands that load it (row 1712).
  static func checkSource(_ input: URL) throws -> (data: Data, object: [String: Any], modelType: String) {
    guard let data = try? Data(contentsOf: input.appendingPathComponent("config.json")), data.count <= 4 << 20,
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "model_not_found", message: "\(input.path) has no readable config.json; choose an MLX model folder.")
    }
    guard let modelType = object["model_type"] as? String, !modelType.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "config.json names no model_type.")
    }
    if object["vision_config"] != nil || object["audio_config"] != nil {
      throw CoreFailure(code: "unavailable_capability", message: "Vision and audio models are not supported here.")
    }
    return (data, object, modelType)
  }

  static func run(_ arguments: [String], write: @Sendable (String) -> Void) async -> Int32 {
    // Row 1712: recipe conversion, metadata verification and importance-matrix collection.
    if arguments.first == "--verify" { return EngineMLXRecipeQuantizer.runVerify(arguments, write: write) }
    // Row 2768: learned per-layer precision and held-out KL evaluation.
    if arguments.first == "--wsp-logits" { return await EngineWspLogits.run(arguments, write: write) }
    if arguments.first == "--learn" || arguments.first == "--kl-eval" { return await EngineLearnedPrecision.run(arguments, write: write) }
    if arguments.first == "--collect-imatrix" { return await EngineMLXRecipeQuantizer.runCollect(arguments, write: write) }
    if arguments.contains("--recipe") {
      let conflicting = ["--bits", "--group-size", "--oq-level", "--mode", "--jang-profile"].filter(arguments.contains)
      guard conflicting.isEmpty else {
        write(#"{"event":"error","message":"--recipe cannot be combined with --bits, --group-size, --oq-level, --mode or --jang-profile."}"#)
        return 1
      }
      return await EngineMLXRecipeQuantizer.run(arguments, write: write)
    }
    let started = Date()
    var partial: URL?
    do {
      let options = try parse(arguments)
      let (data, object, modelType) = try check(options)
      let input = URL(fileURLWithPath: options.input, isDirectory: true)
      let output = URL(fileURLWithPath: options.output, isDirectory: true)
      let model = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: modelType)
      let base = try JSONDecoder().decode(BaseConfiguration.self, from: data)
      var restored: [(String, Module)] = []
      var oqResult: EngineOQQuantizer.Result?
      var sourceQuantization: SourceQuantization?
      var quantization: [String: Any]
      let bits: Int
      let groupSize: Int
      let quantizedLayers: Int
      var mxfp4Layers: Int?
      var nvfp4Layers: Int?
      var jangResult: EngineJANGQuantizer.Result?
      if let level = options.oqLevel {
        if let declared = try affineSourceQuantization(object) {
          try await loadWeights(modelDirectory: input, model: model, perLayerQuantization: base.perLayerQuantization)
          restored = try dequantizeAffineLayers(model)
          if !restored.isEmpty { try EngineOQQuantizer.replaceModules(in: model, restored) }
          if let other = model.leafModules().flattened().first(where: { $0.1 is Quantized }) {
            throw CoreFailure(code: "unavailable_capability",
              message: "\(other.0) is a quantized layer of a kind oQ does not dequantize (for example mixture-of-experts); start from a 16-bit model.")
          }
          sourceQuantization = SourceQuantization(mode: declared.mode, bits: declared.bits, groupSize: declared.groupSize,
            perLayerEntries: declared.perLayerEntries, dequantizedLayers: restored.count)
        } else {
          try await loadWeights(modelDirectory: input, model: model)
        }
        let result = try await EngineOQQuantizer.quantize(model: model, modelDirectory: input, level: level)
        oqResult = result
        quantizedLayers = result.quantizedLayers
        var mixedPrecision: [String: Any] = ["group_size": 64, "bits": level.baseBits]
        for (path, layerBits) in result.perLayerBits {
          mixedPrecision[path] = ["group_size": 64, "bits": layerBits]
        }
        quantization = mixedPrecision
        bits = level.baseBits
        groupSize = 64
      } else {
        try await loadWeights(modelDirectory: input, model: model, perLayerQuantization: base.perLayerQuantization)

        // Already quantized layers go back to 16-bit weights first.
        restored = try dequantizeAffineLayers(model)
        if !restored.isEmpty { try EngineOQQuantizer.replaceModules(in: model, restored) }
        if let other = model.leafModules().flattened().first(where: { $0.1 is Quantized }) {
          throw CoreFailure(code: "unavailable_capability",
            message: "\(other.0) is a quantized layer of a kind the engine does not requantize (for example mixture-of-experts); start from a 16-bit model.")
        }
        if let profile = options.jangProfile {
          let result = try EngineJANGQuantizer.quantize(model: model, profile: profile)
          jangResult = result
          quantizedLayers = result.layerPlans.count
          quantization = result.configuration
          bits = profile.mlpBits
          groupSize = 64
        } else if options.mxfp4 {
          let count = try EngineMXFP4Palettizer.apply(to: model)
          guard count > 0 else {
            throw CoreFailure(code: "invalid_input", message: "No linear or embedding layer can be converted to MXFP4 with group size 32.")
          }
          mxfp4Layers = count
          quantizedLayers = count
          quantization = ["group_size": EngineMXFP4Palettizer.groupSize, "bits": EngineMXFP4Palettizer.bits, "mode": "mxfp4"]
          bits = EngineMXFP4Palettizer.bits
          groupSize = EngineMXFP4Palettizer.groupSize
        } else if options.nvfp4 {
          let count = try EngineNVFP4Palettizer.apply(to: model)
          guard count > 0 else {
            throw CoreFailure(code: "invalid_input", message: "No linear or embedding layer can be converted to NVFP4 with group size 16.")
          }
          nvfp4Layers = count
          quantizedLayers = count
          quantization = ["group_size": EngineNVFP4Palettizer.groupSize, "bits": EngineNVFP4Palettizer.bits, "mode": "nvfp4"]
          bits = EngineNVFP4Palettizer.bits
          groupSize = EngineNVFP4Palettizer.groupSize
        } else {
          let selectedBits = options.bits!
          let selectedGroupSize = options.groupSize
          try EnginePartialQuantization.quantize(model: model, groupSize: selectedGroupSize, bits: selectedBits, mode: .affine, filter: { _, module in
            if let linear = module as? Linear { return linear.weight.dim(-1) % selectedGroupSize == 0 }
            if let embedding = module as? Embedding { return embedding.weight.dim(-1) % selectedGroupSize == 0 }
            return false
          })
          let count = model.leafModules().flattened().filter { $0.1 is Quantized }.count
          guard count > 0 else {
            throw CoreFailure(code: "invalid_input", message: "No layer of this model can be quantized with group size \(selectedGroupSize).")
          }
          quantizedLayers = count
          quantization = ["group_size": selectedGroupSize, "bits": selectedBits]
          bits = selectedBits
          groupSize = selectedGroupSize
        }
      }

      let fileManager = FileManager.default
      let staging = URL(fileURLWithPath: options.output + ".partial", isDirectory: true)
      partial = staging
      try fileManager.createDirectory(at: staging, withIntermediateDirectories: true)
      // Tokenizer, templates and other files are copied; weights, their index, the config and Orvlet's
      // record are written anew.
      let skipped: Set<String> = ["config.json", "model.safetensors.index.json", ".orvlet-model.json"]
      for name in try fileManager.contentsOfDirectory(atPath: input.path) where !name.hasSuffix(".safetensors") && !skipped.contains(name) {
        let source = input.appendingPathComponent(name)
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: source.path, isDirectory: &isDirectory), !isDirectory.boolValue else { continue }
        try fileManager.copyItem(at: source.resolvingSymlinksInPath(), to: staging.appendingPathComponent(name))
      }
      var configuration = object
      configuration["quantization"] = quantization
      configuration["quantization_config"] = quantization
      try JSONSerialization.data(withJSONObject: configuration, options: [.prettyPrinted, .sortedKeys])
        .write(to: staging.appendingPathComponent("config.json"))

      // Weights in shards of at most 4 GiB, each evaluated only when its shard is written.
      var shards: [[String: MLXArray]] = [[:]]
      var shardSize = 0
      var total = 0
      for (key, value) in model.parameters().flattened().sorted(by: { $0.0 < $1.0 }) {
        let bytes = value.nbytes
        if shardSize > 0, shardSize + bytes > shardBytes { shards.append([:]); shardSize = 0 }
        shards[shards.count - 1][key] = value
        shardSize += bytes
        total += bytes
      }
      var weightMap: [String: String] = [:]
      for (index, shard) in shards.enumerated() {
        let name = shards.count == 1 ? "model.safetensors"
          : String(format: "model-%05d-of-%05d.safetensors", index + 1, shards.count)
        eval(Array(shard.values))
        try MLX.save(arrays: shard, metadata: ["format": "mlx"], url: staging.appendingPathComponent(name))
        for key in shard.keys { weightMap[key] = name }
      }
      let index: [String: Any] = ["metadata": ["total_size": total], "weight_map": weightMap]
      try JSONSerialization.data(withJSONObject: index, options: [.prettyPrinted, .sortedKeys])
        .write(to: staging.appendingPathComponent("model.safetensors.index.json"))
      try fileManager.moveItem(at: staging, to: output)
      partial = nil

      func size(_ folder: URL) -> Int64 {
        ((try? fileManager.contentsOfDirectory(atPath: folder.path)) ?? []).filter { $0.hasSuffix(".safetensors") }.reduce(Int64(0)) {
          $0 + (((try? fileManager.attributesOfItem(atPath: folder.appendingPathComponent($1).resolvingSymlinksInPath().path))?[.size] as? NSNumber)?.int64Value ?? 0)
        }
      }
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      if let oqResult {
        let receipt = OQReceipt(input: options.input, output: options.output, oqLevel: oqResult.level.rawValue,
          baseBits: oqResult.level.baseBits, groupSize: 64, inputBytes: size(input), outputBytes: size(output),
          quantizedLayers: oqResult.quantizedLayers, sensitivityGroups: oqResult.sensitivityGroups,
          quantizedWeights: oqResult.quantizedWeights,
          weightsByBits: Dictionary(uniqueKeysWithValues: oqResult.weightsByBits.map { (String($0.key), $0.value) }),
          effectiveBitsPerWeight: oqResult.effectiveBitsPerWeight,
          targetBitsPerWeight: oqResult.targetBitsPerWeight, hardCapBitsPerWeight: oqResult.hardCapBitsPerWeight,
          sourceQuantization: sourceQuantization,
          milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded()))
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      } else if let jangResult {
        let receipt = JANGReceipt(input: options.input, output: options.output, profile: jangResult.profile.rawValue,
          inputBytes: size(input), outputBytes: size(output), quantizedLayers: jangResult.layerPlans.count,
          skippedLayers: jangResult.skippedPaths.count, requantizedLayers: restored.count,
          effectiveBitsPerWeight: jangResult.effectiveBitsPerWeight,
          milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded()))
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      } else if let mxfp4Layers {
        let receipt = MXFP4Receipt(input: options.input, output: options.output, inputBytes: size(input),
          outputBytes: size(output), quantizedLayers: mxfp4Layers, requantizedLayers: restored.count,
          milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded()))
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      } else if let nvfp4Layers {
        let receipt = NVFP4Receipt(input: options.input, output: options.output, inputBytes: size(input),
          outputBytes: size(output), quantizedLayers: nvfp4Layers, requantizedLayers: restored.count,
          milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded()))
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      } else {
        let receipt = Receipt(input: options.input, output: options.output, bits: bits, groupSize: groupSize,
          inputBytes: size(input), outputBytes: size(output), quantizedLayers: quantizedLayers,
          requantizedLayers: restored.count, requantized: !restored.isEmpty,
          milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded()))
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      }
      return 0
    } catch {
      if let partial { try? FileManager.default.removeItem(at: partial) }
      let message = LocalModelServer.message(for: error)
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] quantize-mlx: \(message)\n".utf8))
      if let data = try? JSONSerialization.data(withJSONObject: ["event": "error", "message": message], options: [.sortedKeys]) {
        write(String(decoding: data, as: UTF8.self))
      }
      return 1
    }
  }
}
