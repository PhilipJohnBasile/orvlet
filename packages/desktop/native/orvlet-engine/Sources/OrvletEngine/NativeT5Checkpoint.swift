// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreFoundation
import CryptoKit
import Foundation

/// Data-only preparation. The existing owner runs file access off its actor/UI executor,
/// reserves memory, then loads MLX arrays. No network or model initialization occurs here.
struct NativeT5Checkpoint {
  struct FilePin: Equatable, Sendable {
    let name: String
    let bytes: UInt64
    let sha256: String
  }
  enum TokenizerConfigurationSource: Equatable, Sendable {
    case originalFile
    case reviewedOriginal(repository: String, revision: String)
  }
  let directory: URL
  let configuration: [String: Any]
  let generation: [String: Any]
  let geometry: HF2000T5Geometry
  let tokenizerConfiguration: [String: Any]
  let tokenizerConfigurationSource: TokenizerConfigurationSource
  let tokenizerData: [String: Any]
  let files: [FilePin]
  let weightBytes: UInt64
  var weightsURL: URL { directory.appendingPathComponent("model.safetensors") }

  static func inspect(directory: URL, checkCancellation: () throws -> Void) throws -> Self {
    let root = directory.standardizedFileURL
    for unsupported in ["model.safetensors.index.json", "adapter_config.json", "modules.json"] {
      guard !FileManager.default.fileExists(atPath: root.appendingPathComponent(unsupported).path) else {
        throw invalid("This T5 path requires the complete original unsharded conditional-generation checkpoint.")
      }
    }
    func json(_ name: String, maximum: Int) throws -> [String: Any] {
      let url = root.appendingPathComponent(name)
      let size = try regularSize(url)
      guard size <= maximum else { throw invalid("The original T5 metadata exceeds its size limit.") }
      let bytes = try Data(contentsOf: url)
      guard bytes.count == size, let result = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else {
        throw invalid("The original T5 metadata must be a JSON object.")
      }
      return result
    }
    try checkCancellation()
    let configuration = try json("config.json", maximum: 1 << 20)
    let geometry = try HF2000T5Geometry(json: configuration)
    let generation = try json("generation_config.json", maximum: 1 << 20)
    _ = try NativeT5GenerationPolicy(json: generation, geometry: geometry)
    let hasTokenizerConfiguration = try containsEntry(root, name: "tokenizer_config.json")
    let originalTokenizerConfiguration = hasTokenizerConfiguration
      ? try json("tokenizer_config.json", maximum: 1 << 20) : nil
    let tokenizerData = try json("tokenizer.json", maximum: 16 << 20)
    if let originalTokenizerConfiguration {
      try NativeT5Tokenizer.validate(configuration: originalTokenizerConfiguration, data: tokenizerData, geometry: geometry)
    }
    let weightURL = root.appendingPathComponent("model.safetensors")
    let weightBytes = UInt64(try regularSize(weightURL))
    guard weightBytes > 8, weightBytes <= 4 << 30 else { throw invalid("The original T5 weights exceed the bounded native path.") }
    try inspectWeights(weightURL, fileBytes: weightBytes, geometry: geometry)
    var files: [FilePin] = []
    let names = ["config.json", "generation_config.json", "tokenizer.json", "model.safetensors"]
      + (hasTokenizerConfiguration ? ["tokenizer_config.json"] : [])
    for name in names {
      try checkCancellation()
      files.append(try pin(root.appendingPathComponent(name), checkCancellation: checkCancellation))
    }
    let tokenizerConfiguration: [String: Any]
    let tokenizerConfigurationSource: TokenizerConfigurationSource
    if let originalTokenizerConfiguration {
      tokenizerConfiguration = originalTokenizerConfiguration
      tokenizerConfigurationSource = .originalFile
    } else {
      let fallback = try originalTokenizerFallback(configuration: configuration, geometry: geometry, files: files)
      tokenizerConfiguration = fallback.configuration
      tokenizerConfigurationSource = fallback.source
      try NativeT5Tokenizer.validate(configuration: tokenizerConfiguration, data: tokenizerData, geometry: geometry)
      try verifyTokenizerConfigurationAbsent(root)
    }
    // Bind the parsed metadata to the same bytes that were hashed, without trusting mutable file names.
    guard NSDictionary(dictionary: configuration).isEqual(to: try json("config.json", maximum: 1 << 20)),
      NSDictionary(dictionary: generation).isEqual(to: try json("generation_config.json", maximum: 1 << 20)),
      NSDictionary(dictionary: tokenizerData).isEqual(to: try json("tokenizer.json", maximum: 16 << 20)) else {
      throw invalid("The original T5 checkpoint changed during admission.")
    }
    if let originalTokenizerConfiguration {
      guard NSDictionary(dictionary: originalTokenizerConfiguration).isEqual(to: try json("tokenizer_config.json", maximum: 1 << 20)) else {
        throw invalid("The original T5 checkpoint changed during admission.")
      }
    } else {
      try verifyTokenizerConfigurationAbsent(root)
    }
    try checkCancellation()
    return .init(directory: root, configuration: configuration, generation: generation, geometry: geometry,
      tokenizerConfiguration: tokenizerConfiguration, tokenizerConfigurationSource: tokenizerConfigurationSource,
      tokenizerData: tokenizerData, files: files, weightBytes: weightBytes)
  }

  func verifyUnchanged(checkCancellation: () throws -> Void) throws {
    try checkCancellation()
    if case .reviewedOriginal = tokenizerConfigurationSource { try Self.verifyTokenizerConfigurationAbsent(directory) }
    for expected in files {
      guard try Self.pin(directory.appendingPathComponent(expected.name), checkCancellation: checkCancellation) == expected else {
        throw Self.invalid("The original T5 checkpoint changed during loading or execution.")
      }
    }
    if case .reviewedOriginal = tokenizerConfigurationSource { try Self.verifyTokenizerConfigurationAbsent(directory) }
    try checkCancellation()
  }

  static func expectedShapes(_ geometry: HF2000T5Geometry, includesLegacy: Bool) throws -> [String: [Int]] {
    var shapes = geometry.requiredShapes
    if includesLegacy {
      let reviewedShape = [[512, 8, 6, 2048], [768, 12, 12, 3072], [1024, 16, 24, 4096]]
        .contains([geometry.channels, geometry.heads, geometry.encoderLayers, geometry.feedForward])
      guard reviewedShape, geometry.tiedHead, !geometry.gatedGELU, geometry.keyValue == 64,
        geometry.decoderLayers == geometry.encoderLayers, geometry.vocabulary == 32128,
        geometry.buckets == 32, geometry.maxDistance == 128, geometry.epsilon == Float(1e-6),
        geometry.start == 0, geometry.pad == 0, geometry.eos == 1 else {
        throw invalid("The legacy T5 cross-relative tensor requires a reviewed original T5-small, base or large graph.")
      }
      shapes[legacyKey] = [geometry.buckets, geometry.heads]
    }
    return shapes
  }
  static let legacyKey = "decoder.block.0.layer.1.EncDecAttention.relative_attention_bias.weight"

  /// The two reviewed original repositories omit tokenizer_config.json. These
  /// content pins identify the originals, not an inferred tokenizer for a fork.
  /// Keep this derived admission metadata in memory; never create an upstream file.
  static func originalTokenizerFallback(configuration: [String: Any], geometry: HF2000T5Geometry,
    files: [FilePin]) throws -> (configuration: [String: Any], source: TokenizerConfigurationSource) {
    guard Set(files.map(\.name)) == Set(["config.json", "generation_config.json", "tokenizer.json", "model.safetensors"]),
      files.count == 4 else { throw invalid("Missing original T5 tokenizer metadata has no reviewed provenance.") }
    let pins = Dictionary(uniqueKeysWithValues: files.map { ($0.name, $0.sha256) })
    guard pins["tokenizer.json"] == "d2acde0d8d71dd30a711834b07781b9c89feaac33fd332f60507699282740066",
      pins["generation_config.json"] == "f5a1c7e2be8092018d8835128987edf0111637dd98e90599cc80310fef75d95a",
      let positions = configuration["n_positions"] as? NSNumber, CFGetTypeID(positions) != CFBooleanGetTypeID(),
      positions.doubleValue == 512 else { throw invalid("Missing original T5 tokenizer metadata has no reviewed provenance.") }
    _ = try expectedShapes(geometry, includesLegacy: true)
    let source: TokenizerConfigurationSource
    switch (pins["config.json"], pins["model.safetensors"]) {
    case ("46dd7cb62d29c81fb551e0ef1ea274c24a46ba441eeb948897706252933df033",
      "a90903540cc02cbeb7ff9f823f1a80eb778c7e22426a0e620b01c77a5ec8f5b4"):
      source = .reviewedOriginal(repository: "google-t5/t5-base", revision: "a9723ea7f1b39c1eae772870f3b547bf6ef7e6c1")
    case ("3ae9083d31e82430ac5ffaf87af48e4a39758c8911d33837b0d01d423fc50eeb",
      "bb566a699a6939ffa2ac2fa7eb26fd02b13d4d14956186d7af1e46ce19c67d32"):
      source = .reviewedOriginal(repository: "google-t5/t5-large", revision: "150ebc2c4b72291e770f58e6057481c8d2ed331a")
    default:
      throw invalid("Missing original T5 tokenizer metadata has no reviewed provenance.")
    }
    return (["tokenizer_class": "T5TokenizerFast", "eos_token": "</s>", "pad_token": "<pad>",
      "unk_token": "<unk>", "extra_ids": 100, "model_max_length": 512,
      "clean_up_tokenization_spaces": false], source)
  }

  private static func containsEntry(_ directory: URL, name: String) throws -> Bool {
    // A directory entry includes dangling links; fileExists would treat those as absent.
    try FileManager.default.contentsOfDirectory(atPath: directory.path).contains(name)
  }

  static func verifyTokenizerConfigurationAbsent(_ directory: URL) throws {
    guard try !containsEntry(directory, name: "tokenizer_config.json") else {
      throw invalid("The original T5 tokenizer metadata changed from its admitted absence.")
    }
  }

  static func validateHeader(_ header: [String: Any], dataBytes: UInt64, geometry: HF2000T5Geometry) throws {
    let shapes = try expectedShapes(geometry, includesLegacy: header[legacyKey] != nil)
    guard Set(header.keys.filter { $0 != "__metadata__" }) == Set(shapes.keys) else {
      throw invalid("T5 requires every original trained tensor, with no substituted head or unreviewed extra weights.")
    }
    if let metadata = header["__metadata__"], !(metadata is [String: String]) {
      throw invalid("Invalid original T5 safetensors metadata.")
    }
    var ranges: [(UInt64, UInt64)] = []
    for (name, shape) in shapes {
      guard let item = header[name] as? [String: Any], item["dtype"] as? String == "F32",
        let rawShape = item["shape"] as? [Any], rawShape.count == shape.count,
        try rawShape.map(unsigned) == shape.map(UInt64.init),
        let rawOffsets = item["data_offsets"] as? [Any], rawOffsets.count == 2 else {
        throw invalid("Invalid original T5 tensor shape or F32 data type: \(name).")
      }
      let offsets = try rawOffsets.map(unsigned)
      var size: UInt64 = 4
      for dimension in shape {
        let (next, overflow) = size.multipliedReportingOverflow(by: UInt64(dimension))
        guard !overflow else { throw invalid("Original T5 tensor size overflow.") }
        size = next
      }
      guard offsets[0] < offsets[1], offsets[1] <= dataBytes, offsets[1] - offsets[0] == size else {
        throw invalid("Invalid original T5 tensor byte range: \(name).")
      }
      ranges.append((offsets[0], offsets[1]))
    }
    var cursor: UInt64 = 0
    for range in ranges.sorted(by: { $0.0 < $1.0 }) {
      guard cursor == range.0 else { throw invalid("Original T5 tensor ranges overlap or leave gaps.") }
      cursor = range.1
    }
    guard cursor == dataBytes else { throw invalid("Original T5 weights contain unvalidated trailing bytes.") }
  }

  static func inspectWeights(_ url: URL, fileBytes: UInt64, geometry: HF2000T5Geometry) throws {
    let input = try FileHandle(forReadingFrom: url)
    defer { try? input.close() }
    guard let first = try input.read(upToCount: 8), first.count == 8 else { throw invalid("Incomplete original T5 safetensors header.") }
    let length = first.enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << ($1.offset * 8) }
    guard length >= 2, length <= 16 << 20, fileBytes >= 8 + length,
      let data = try input.read(upToCount: Int(length)), data.count == length,
      let header = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("Invalid original T5 safetensors header.")
    }
    try validateHeader(header, dataBytes: fileBytes - 8 - length, geometry: geometry)
  }

  static func pin(_ url: URL, checkCancellation: () throws -> Void) throws -> FilePin {
    let size = try regularSize(url)
    let input = try FileHandle(forReadingFrom: url)
    defer { try? input.close() }
    var digest = SHA256()
    var count: UInt64 = 0
    while let data = try input.read(upToCount: 1 << 20), !data.isEmpty {
      try checkCancellation()
      digest.update(data: data)
      count += UInt64(data.count)
    }
    guard count == size, try regularSize(url) == size else { throw invalid("The original T5 checkpoint changed while reading.") }
    return .init(name: url.lastPathComponent, bytes: count, sha256: digest.finalize().map { String(format: "%02x", $0) }.joined())
  }
  private static func regularSize(_ url: URL) throws -> Int {
    let resource = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
    guard resource.isRegularFile == true, resource.isSymbolicLink != true, let size = resource.fileSize, size > 0 else {
      throw invalid("The original T5 checkpoint requires complete regular local files.")
    }
    return size
  }
  private static func unsigned(_ value: Any) throws -> UInt64 {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
      n.doubleValue.isFinite, let result = UInt64(exactly: n.doubleValue), result <= 4 << 30 else {
      throw invalid("Original T5 tensor dimensions and offsets must be bounded integers.")
    }
    return result
  }
  private static func invalid(_ message: String) -> HF2000T5Failure { .invalid(message) }
}
