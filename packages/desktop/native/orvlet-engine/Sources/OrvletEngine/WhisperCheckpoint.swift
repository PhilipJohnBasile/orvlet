// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Reads an original dense Whisper Safetensors checkpoint or the CTranslate2 layout used by faster-whisper
// (specs/voice-silero-whisper-v153-row1124.md, "Model files"). The files are opened read-only and
// nothing is fetched. The variable names and binary layout follow CTranslate2's `WhisperSpec`
// (MIT); the reader is Orvlet's own.

import Foundation
import MLX

/// A refusal of a speech model the user chose: the engine answers 400 with the message.
func speechModelRefusal(_ message: String) -> CoreFailure {
  CoreFailure(code: "unavailable_capability", message: message)
}

/// One variable of a CTranslate2 `model.bin`.
struct CTranslate2Variable: Sendable {
  enum ScalarType: UInt8, Sendable {
    case float32 = 0, int8 = 1, int16 = 2, int32 = 3, float16 = 4, bfloat16 = 5
  }

  let name: String
  let shape: [Int]
  let type: ScalarType
  /// Byte range of the payload within the file data.
  let range: Range<Int>
}

/// The variable table of a CTranslate2 model file, parsed without copying the payloads.
struct CTranslate2ModelFile: Sendable {
  static let maximumVariables = 4096
  static let maximumNameBytes = 1024

  let binaryVersion: UInt32
  let specName: String
  let variables: [String: CTranslate2Variable]
  let data: Data

  init(url: URL) throws {
    let data: Data
    do { data = try Data(contentsOf: url, options: .alwaysMapped) } catch {
      throw speechModelRefusal("The Whisper checkpoint's model.bin could not be read.")
    }
    try self.init(data: data)
  }

  init(data: Data) throws {
    self.data = data
    var offset = data.startIndex
    func bytes(_ count: Int) throws -> Range<Int> {
      guard count >= 0, offset <= data.endIndex, data.endIndex - offset >= count else {
        throw speechModelRefusal("The Whisper checkpoint's model.bin is truncated.")
      }
      defer { offset += count }
      return offset..<(offset + count)
    }
    func integer<T: FixedWidthInteger>(_ type: T.Type) throws -> T {
      let range = try bytes(MemoryLayout<T>.size)
      var value = T.zero
      for (shift, byte) in data[range].enumerated() { value |= T(byte) << (8 * shift) }
      return value
    }
    func string() throws -> String {
      let length = Int(try integer(UInt16.self))
      guard length <= Self.maximumNameBytes else {
        throw speechModelRefusal("The Whisper checkpoint's model.bin has an invalid name.")
      }
      var raw = Array(data[try bytes(length)])
      while raw.last == 0 { raw.removeLast() }
      guard let value = String(bytes: raw, encoding: .utf8) else {
        throw speechModelRefusal("The Whisper checkpoint's model.bin has a name that is not UTF-8.")
      }
      return value
    }

    binaryVersion = try integer(UInt32.self)
    guard (5...6).contains(binaryVersion) else {
      throw speechModelRefusal(
        "The Whisper checkpoint's model.bin uses CTranslate2 binary version \(binaryVersion); versions 5 and 6 are supported.")
    }
    specName = try string()
    _ = try integer(UInt32.self)  // spec revision
    let count = Int(try integer(UInt32.self))
    guard count <= Self.maximumVariables else {
      throw speechModelRefusal("The Whisper checkpoint's model.bin lists too many variables.")
    }
    var variables: [String: CTranslate2Variable] = [:]
    for _ in 0..<count {
      let name = try string()
      let rank = Int(try integer(UInt8.self))
      guard rank <= 4 else { throw speechModelRefusal("The Whisper variable \(name) has an unsupported rank.") }
      var shape: [Int] = []
      for _ in 0..<rank { shape.append(Int(try integer(UInt32.self))) }
      guard let type = CTranslate2Variable.ScalarType(rawValue: try integer(UInt8.self)) else {
        throw speechModelRefusal("The Whisper variable \(name) has an unknown scalar type.")
      }
      let byteCount = Int(try integer(UInt32.self))
      let elements = shape.reduce(1) { $0.multipliedReportingOverflow(by: $1).overflow ? Int.max : $0 * $1 }
      let width: Int
      switch type {
      case .int8: width = 1
      case .int16, .float16, .bfloat16: width = 2
      case .int32, .float32: width = 4
      }
      guard elements != Int.max, !elements.multipliedReportingOverflow(by: width).overflow,
        elements * width == byteCount, variables[name] == nil
      else {
        throw speechModelRefusal("The Whisper variable \(name) has an inconsistent size.")
      }
      variables[name] = CTranslate2Variable(name: name, shape: shape, type: type, range: try bytes(byteCount))
    }
    let aliasCount = Int(try integer(UInt32.self))
    guard aliasCount <= Self.maximumVariables else {
      throw speechModelRefusal("The Whisper checkpoint's model.bin lists too many aliases.")
    }
    for _ in 0..<aliasCount {
      let alias = try string(), target = try string()
      guard let variable = variables[target], variables[alias] == nil else {
        throw speechModelRefusal("The Whisper checkpoint's model.bin has an invalid alias \(alias).")
      }
      variables[alias] = CTranslate2Variable(name: alias, shape: variable.shape, type: variable.type, range: variable.range)
    }
    self.variables = variables
  }

  func variable(_ name: String) throws -> CTranslate2Variable {
    guard let variable = variables[name] else {
      throw speechModelRefusal("The Whisper checkpoint is missing \(name).")
    }
    return variable
  }

  /// A small integer flag or count stored as a scalar.
  func scalar(_ name: String) throws -> Int {
    let variable = try variable(name)
    guard variable.shape.isEmpty else { throw speechModelRefusal("The Whisper variable \(name) is not a scalar.") }
    let raw = Array(data[variable.range])
    switch variable.type {
    case .int8: return Int(Int8(bitPattern: raw[0]))
    case .int16: return Int(Int16(bitPattern: UInt16(raw[0]) | UInt16(raw[1]) << 8))
    case .int32:
      return Int(Int32(bitPattern: raw.enumerated().reduce(UInt32(0)) { $0 | UInt32($1.element) << (8 * $1.offset) }))
    default: throw speechModelRefusal("The Whisper variable \(name) is not an integer scalar.")
    }
  }

  /// A floating-point tensor as an MLX array (float32, float16 or bfloat16 as stored).
  func tensor(_ name: String, shape expected: [Int]? = nil) throws -> MLXArray {
    let variable = try variable(name)
    if let expected, variable.shape != expected {
      throw speechModelRefusal("The Whisper variable \(name) has shape \(variable.shape); expected \(expected).")
    }
    let payload = data.subdata(in: variable.range)
    switch variable.type {
    case .float32: return MLXArray(payload, variable.shape, type: Float.self)
    case .float16: return MLXArray(payload, variable.shape, type: Float16.self)
    case .bfloat16: return MLXArray(payload, variable.shape, dtype: .bfloat16)
    case .int8, .int16, .int32:
      throw speechModelRefusal(
        "The Whisper checkpoint stores \(name) as quantized integers. Use a float16 or float32 CTranslate2 conversion.")
    }
  }
}

/// The special tokens and decoding constraints of a checkpoint.
struct WhisperVocabulary: Sendable {
  let endOfText: Int
  let startOfTranscript: Int
  let transcribe: Int
  let noTimestamps: Int
  let noSpeech: Int
  let vocabularySize: Int
  /// Language code (`en`) → token id; empty for English-only checkpoints.
  let languages: [String: Int]
  let suppress: [Int]
  let suppressAtBegin: [Int]
  /// Token id → byte-level BPE string, for decoding.
  private let pieces: [Int: String]
  private static let byteDecoder: [Character: UInt8] = {
    // GPT-2's reversible byte ↔ printable-character table.
    var bytes = Array(33...126) + Array(161...172) + Array(174...255)
    var characters = bytes
    var extra = 0
    for byte in 0..<256 where !bytes.contains(byte) {
      bytes.append(byte); characters.append(256 + extra); extra += 1
    }
    var table: [Character: UInt8] = [:]
    for (byte, scalar) in zip(bytes, characters) {
      table[Character(UnicodeScalar(UInt32(scalar))!)] = UInt8(byte)
    }
    return table
  }()

  init(tokenizerJSON: [String: Any], config: [String: Any], vocabularySize: Int) throws {
    guard let model = tokenizerJSON["model"] as? [String: Any], model["type"] as? String == "BPE",
      let vocab = model["vocab"] as? [String: Int]
    else {
      throw speechModelRefusal("The Whisper checkpoint's tokenizer.json is not a byte-level BPE vocabulary.")
    }
    var pieces: [Int: String] = [:]
    var ids: [String: Int] = [:]
    for (piece, id) in vocab { pieces[id] = piece; ids[piece] = id }
    for case let token as [String: Any] in tokenizerJSON["added_tokens"] as? [Any] ?? [] {
      guard let id = token["id"] as? Int, let content = token["content"] as? String else { continue }
      pieces[id] = content; ids[content] = id
    }
    func required(_ token: String) throws -> Int {
      guard let id = ids[token], id < vocabularySize else {
        throw speechModelRefusal("The Whisper tokenizer has no \(token) token.")
      }
      return id
    }
    endOfText = try required("<|endoftext|>")
    startOfTranscript = try required("<|startoftranscript|>")
    transcribe = try required("<|transcribe|>")
    noTimestamps = try required("<|notimestamps|>")
    guard let noSpeech = ids["<|nospeech|>"] ?? ids["<|nocaptions|>"], noSpeech < vocabularySize else {
      throw speechModelRefusal("The Whisper tokenizer has no no-speech token.")
    }
    self.noSpeech = noSpeech
    self.vocabularySize = vocabularySize
    var languages: [String: Int] = [:]
    for case let id as Int in config["lang_ids"] as? [Any] ?? [] {
      guard id < vocabularySize, let piece = pieces[id], piece.hasPrefix("<|"), piece.hasSuffix("|>") else {
        throw speechModelRefusal("The Whisper checkpoint's lang_ids name tokens that are not language tokens.")
      }
      languages[String(piece.dropFirst(2).dropLast(2))] = id
    }
    self.languages = languages
    suppress = (config["suppress_ids"] as? [Any] ?? []).compactMap { $0 as? Int }.filter { $0 >= 0 && $0 < vocabularySize }
    suppressAtBegin = (config["suppress_ids_begin"] as? [Any] ?? []).compactMap { $0 as? Int }
      .filter { $0 >= 0 && $0 < vocabularySize }
    self.pieces = pieces
  }

  /// The first timestamp token (`<|0.00|>`); it and everything after are timestamps.
  var timestampBegin: Int { noTimestamps + 1 }

  /// Text tokens are those before `<|endoftext|>`.
  func isText(_ token: Int) -> Bool { token < endOfText }

  func decode(_ tokens: [Int]) -> String {
    var bytes: [UInt8] = []
    for token in tokens where isText(token) {
      guard let piece = pieces[token] else { continue }
      for character in piece { if let byte = Self.byteDecoder[character] { bytes.append(byte) } }
    }
    return String(decoding: bytes, as: UTF8.self)
  }
}

/// A validated checkpoint directory: geometry, weights and vocabulary.
struct WhisperCheckpoint: @unchecked Sendable {
  struct Geometry: Sendable, Equatable {
    let mels: Int
    let audioContext: Int
    let audioWidth: Int
    let audioHeads: Int
    let audioLayers: Int
    let textContext: Int
    let textWidth: Int
    let textHeads: Int
    let textLayers: Int
    let vocabularySize: Int
  }

  static let requiredFiles = ["model.bin", "config.json", "tokenizer.json"]

  let directory: URL
  let geometry: Geometry
  let vocabulary: WhisperVocabulary
  let file: WhisperWeightFile
  /// Size and modification date of the files, to notice a checkpoint replaced on disk.
  let identity: [String]
  var weightBytes: Int { file.byteCount }
  /// Conservative extra storage for lazy original attention fusion, beyond the stored weights.
  var projectionWorkingBytes: UInt64 {
    switch file { case .cTranslate2: 0; case .huggingFace(let file): file.layout.projectionWorkingBytes }
  }

  /// Resolves an absolute directory path a request named, refusing anything else.
  static func directory(fromModel model: String) -> URL? {
    guard model.hasPrefix("/"), model.utf8.count <= 4096, !model.contains("\0") else { return nil }
    return URL(fileURLWithPath: model, isDirectory: true).standardizedFileURL
  }

  static let huggingFaceFiles = ["model.safetensors", "config.json", "generation_config.json",
    "preprocessor_config.json", "tokenizer_config.json", "tokenizer.json"]

  static func identity(of directory: URL) -> [String] {
    let files = FileManager.default.fileExists(atPath: directory.appendingPathComponent("model.safetensors").path)
      ? huggingFaceFiles : requiredFiles
    return files.map { name in
      let url = directory.appendingPathComponent(name)
      let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
      return "\(name):\(values?.fileSize ?? -1):\(values?.contentModificationDate?.timeIntervalSince1970 ?? 0)"
    }
  }

  init(directory: URL) throws {
    let directory = directory.resolvingSymlinksInPath()
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: directory.path, isDirectory: &isDirectory), isDirectory.boolValue else {
      throw speechModelRefusal("The Whisper checkpoint folder does not exist.")
    }
    let hasOriginal = FileManager.default.fileExists(atPath: directory.appendingPathComponent("model.safetensors").path)
    if hasOriginal {
      guard !FileManager.default.fileExists(atPath: directory.appendingPathComponent("model.bin").path) else {
        throw speechModelRefusal("Choose one Whisper checkpoint format; this folder contains both model.bin and model.safetensors.")
      }
      self = try Self(huggingFaceDirectory: directory)
      return
    }
    for name in Self.requiredFiles where !FileManager.default.isReadableFile(atPath: directory.appendingPathComponent(name).path) {
      throw speechModelRefusal("The Whisper checkpoint folder has no readable \(name). Choose a CTranslate2 (faster-whisper) checkpoint.")
    }
    func json(_ name: String) throws -> [String: Any] {
      guard let data = try? Data(contentsOf: directory.appendingPathComponent(name)),
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else { throw speechModelRefusal("The Whisper checkpoint's \(name) is not a JSON object.") }
      return object
    }
    let identity = Self.identity(of: directory)
    let config = try json("config.json")
    let tokenizer = try json("tokenizer.json")
    let file = try CTranslate2ModelFile(url: directory.appendingPathComponent("model.bin"))
    guard file.specName == "WhisperSpec" else {
      throw speechModelRefusal("The model.bin is a CTranslate2 \(file.specName), not a Whisper checkpoint.")
    }
    guard try file.scalar("decoder/activation") == 3 else {
      throw speechModelRefusal("The Whisper checkpoint's decoder activation is not exact GELU.")
    }
    guard try file.scalar("decoder/pre_norm") == 1, try file.scalar("decoder/scale_embeddings") == 0 else {
      throw speechModelRefusal("The Whisper checkpoint's decoder normalization layout is not supported.")
    }
    let conv1 = try file.variable("encoder/conv1/weight").shape
    let audioPositions = try file.variable("encoder/position_encodings/encodings").shape
    let embeddings = try file.variable("decoder/embeddings/weight").shape
    let textPositions = try file.variable("decoder/position_encodings/encodings").shape
    guard conv1.count == 3, conv1[2] == 3, audioPositions.count == 2, embeddings.count == 2, textPositions.count == 2,
      audioPositions[1] == conv1[0], textPositions[1] == embeddings[1]
    else {
      throw speechModelRefusal("The Whisper checkpoint's encoder or decoder shapes are inconsistent.")
    }
    func layerCount(_ prefix: String) -> Int {
      var count = 0
      while file.variables["\(prefix)/layer_\(count)/ffn/linear_0/weight"] != nil { count += 1 }
      return count
    }
    let geometry = Geometry(
      mels: conv1[1], audioContext: audioPositions[0], audioWidth: conv1[0],
      audioHeads: try file.scalar("encoder/num_heads"), audioLayers: layerCount("encoder"),
      textContext: textPositions[0], textWidth: embeddings[1], textHeads: try file.scalar("decoder/num_heads"),
      textLayers: layerCount("decoder"), vocabularySize: embeddings[0])
    guard [80, 128].contains(geometry.mels), geometry.audioContext == 1500, (1...64).contains(geometry.audioLayers),
      (1...64).contains(geometry.textLayers), geometry.audioHeads > 0, geometry.textHeads > 0,
      geometry.audioWidth % geometry.audioHeads == 0, geometry.textWidth % geometry.textHeads == 0,
      geometry.audioWidth == geometry.textWidth, (64...4096).contains(geometry.textContext),
      (50_000...60_000).contains(geometry.vocabularySize)
    else {
      throw speechModelRefusal("The Whisper checkpoint's geometry is outside what the Orvlet Engine supports.")
    }
    self.directory = directory
    self.geometry = geometry
    self.vocabulary = try WhisperVocabulary(tokenizerJSON: tokenizer, config: config, vocabularySize: geometry.vocabularySize)
    self.file = .cTranslate2(file)
    self.identity = identity
  }
}


/// Original HF projections exposed to the existing Whisper graph without writing a conversion.
struct WhisperHuggingFaceLayout: Sendable {
  let geometry: WhisperCheckpoint.Geometry
  let expected: [String: [Int]]
  /// Logical execution tensor shape and ordered original sources; nil is the absent K bias.
  let plans: [String: (shape: [Int], sources: [String?])]

  /// JSON numbers do not admit booleans, fractional values or a lossy Int conversion.
  static func integer(_ raw: Any?) -> Int? {
    guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
      n.doubleValue.isFinite, n.doubleValue.rounded() == n.doubleValue else { return nil }
    return Int(exactly: n.doubleValue)
  }

  static func boolean(_ raw: Any?) -> Bool? {
    guard let n = raw as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
  }

  static func validateDither(_ front: [String: Any]) throws {
    guard front["dither"] == nil || integer(front["dither"]) == 0 else {
      throw speechModelRefusal("Original Whisper dither requires a different front-end adapter.")
    }
  }

  /// HF's base and added tokens may repeat an identical mapping, but may not conflict.
  static func validateVocabulary(_ tokenizer: [String: Any], size: Int) throws {
    guard size > 0, let model = tokenizer["model"] as? [String: Any],
      model["type"] as? String == "BPE", let base = model["vocab"] as? [String: Any] else {
      throw speechModelRefusal("Original Whisper needs a complete byte-level BPE vocabulary.")
    }
    var ids: [String: Int] = [:], tokens: [Int: String] = [:]
    func insert(_ token: String, _ raw: Any?) throws {
      guard let id = integer(raw), (0..<size).contains(id),
        ids[token] == nil || ids[token] == id, tokens[id] == nil || tokens[id] == token else {
        throw speechModelRefusal("Original Whisper token mappings conflict or contain an invalid ID.")
      }
      ids[token] = id; tokens[id] = token
    }
    for (token, id) in base { try insert(token, id) }
    if let raw = tokenizer["added_tokens"] {
      guard let added = raw as? [[String: Any]] else {
        throw speechModelRefusal("Original Whisper added tokens have an invalid shape.")
      }
      for token in added {
        guard let content = token["content"] as? String else {
          throw speechModelRefusal("Original Whisper added token has no text.")
        }
        try insert(content, token["id"])
      }
    }
    guard tokens.count == size, ids.count == size,
      let noSpeech = ids["<|nospeech|>"] ?? ids["<|nocaptions|>"], (0..<size).contains(noSpeech) else {
      throw speechModelRefusal("Original Whisper vocabulary must cover every ID and include its no-speech token.")
    }
  }

  /// Destinations and absent-bias sources may coexist with original arrays during lazy fusion.
  var projectionWorkingBytes: UInt64 {
    plans.values.filter { $0.sources.count > 1 }.reduce(UInt64(0)) { total, plan in
      let destination = plan.shape.reduce(UInt64(4)) { $0 * UInt64($1) }
      let absentBias = UInt64(plan.sources.filter { $0 == nil }.count * geometry.textWidth * 4)
      return total + destination + absentBias
    }
  }

  init(config: [String: Any]) throws {
    guard config["model_type"] as? String == "whisper",
      config["architectures"] as? [String] == ["WhisperForConditionalGeneration"],
      Self.boolean(config["is_encoder_decoder"]) == true,
      config["activation_function"] as? String == "gelu",
      (config["scale_embedding"] == nil || Self.boolean(config["scale_embedding"]) == false),
      (config["tie_word_embeddings"] == nil || Self.boolean(config["tie_word_embeddings"]) == true),
      config["auto_map"] == nil, config["quantization_config"] == nil, config["quantization"] == nil else {
      throw speechModelRefusal("Choose an original dense, tied-output Whisper conditional-generation checkpoint.")
    }
    func integer(_ key: String, _ range: ClosedRange<Int>) throws -> Int {
      guard let value = Self.integer(config[key]), range.contains(value) else {
        throw speechModelRefusal("Invalid original Whisper geometry: " + key)
      }
      return value
    }
    let width = try integer("d_model", 64...4096)
    let g = try WhisperCheckpoint.Geometry(mels: integer("num_mel_bins", 80...80),
      audioContext: integer("max_source_positions", 1500...1500), audioWidth: width,
      audioHeads: integer("encoder_attention_heads", 1...64), audioLayers: integer("encoder_layers", 1...64),
      textContext: integer("max_target_positions", 64...4096), textWidth: width,
      textHeads: integer("decoder_attention_heads", 1...64), textLayers: integer("decoder_layers", 1...64),
      vocabularySize: integer("vocab_size", 50_000...60_000))
    guard width.isMultiple(of: g.audioHeads), width.isMultiple(of: g.textHeads) else {
      throw speechModelRefusal("Original Whisper attention heads do not divide the model width.")
    }
    let encoderHidden = try integer("encoder_ffn_dim", 64...32768)
    let decoderHidden = try integer("decoder_ffn_dim", 64...32768)
    var expected: [String: [Int]] = [:]
    var plans: [String: (shape: [Int], sources: [String?])] = [:]
    func direct(_ logical: String, _ source: String, _ shape: [Int]) {
      expected[source] = shape; plans[logical] = (shape, [source])
    }
    func norm(_ logical: String, _ source: String) {
      direct(logical + "/gamma", source + ".weight", [width])
      direct(logical + "/beta", source + ".bias", [width])
    }
    func linear(_ logical: String, _ source: String, _ outputs: Int, _ inputs: Int) {
      direct(logical + "/weight", source + ".weight", [outputs, inputs])
      direct(logical + "/bias", source + ".bias", [outputs])
    }
    func fused(_ logical: String, _ source: String, _ projections: [String]) {
      let weights = projections.map { source + "." + $0 + "_proj.weight" }
      let biases = projections.map { $0 == "k" ? nil : source + "." + $0 + "_proj.bias" }
      for weight in weights { expected[weight] = [width, width] }
      for case let bias? in biases { expected[bias] = [width] }
      plans[logical + "/weight"] = ([projections.count * width, width], weights.map { Optional($0) })
      plans[logical + "/bias"] = ([projections.count * width], biases)
    }
    for convolution in ["conv1", "conv2"] {
      direct("encoder/" + convolution + "/weight", "model.encoder." + convolution + ".weight",
        [width, convolution == "conv1" ? g.mels : width, 3])
      direct("encoder/" + convolution + "/bias", "model.encoder." + convolution + ".bias", [width])
    }
    direct("encoder/position_encodings/encodings", "model.encoder.embed_positions.weight", [g.audioContext, width])
    norm("encoder/layer_norm", "model.encoder.layer_norm")
    direct("decoder/embeddings/weight", "model.decoder.embed_tokens.weight", [g.vocabularySize, width])
    direct("decoder/position_encodings/encodings", "model.decoder.embed_positions.weight", [g.textContext, width])
    norm("decoder/layer_norm", "model.decoder.layer_norm")
    for (side, layers, hidden) in [("encoder", g.audioLayers, encoderHidden), ("decoder", g.textLayers, decoderHidden)] {
      for index in 0..<layers {
        let logical = "\(side)/layer_\(index)", source = "model.\(side).layers.\(index)"
        norm(logical + "/self_attention/layer_norm", source + ".self_attn_layer_norm")
        fused(logical + "/self_attention/linear_0", source + ".self_attn", ["q", "k", "v"])
        linear(logical + "/self_attention/linear_1", source + ".self_attn.out_proj", width, width)
        norm(logical + "/ffn/layer_norm", source + ".final_layer_norm")
        linear(logical + "/ffn/linear_0", source + ".fc1", hidden, width)
        linear(logical + "/ffn/linear_1", source + ".fc2", width, hidden)
        if side == "decoder" {
          norm(logical + "/attention/layer_norm", source + ".encoder_attn_layer_norm")
          linear(logical + "/attention/linear_0", source + ".encoder_attn.q_proj", width, width)
          fused(logical + "/attention/linear_1", source + ".encoder_attn", ["k", "v"])
          linear(logical + "/attention/linear_2", source + ".encoder_attn.out_proj", width, width)
        }
      }
    }
    geometry = g; self.expected = expected; self.plans = plans
  }

  func validate(header: [String: Any], payloadBytes: Int) throws {
    guard Set(header.keys.filter { $0 != "__metadata__" }) == Set(expected.keys), payloadBytes > 0 else {
      throw speechModelRefusal("Original Whisper weights must contain every admitted tensor and no separate or missing output head.")
    }
    var ranges: [(Int, Int)] = []
    for (name, shape) in expected {
      guard let tensor = header[name] as? [String: Any], tensor["dtype"] as? String == "F32",
        let rawShape = tensor["shape"] as? [Any], rawShape.count == shape.count,
        rawShape.compactMap(Self.integer) == shape,
        let rawRange = tensor["data_offsets"] as? [Any], rawRange.count == 2,
        let lower = Self.integer(rawRange[0]), let upper = Self.integer(rawRange[1]),
        lower >= 0, upper >= lower, upper <= payloadBytes else {
        throw speechModelRefusal("Invalid original Whisper F32 tensor: " + name)
      }
      var elements = 1
      for dimension in shape {
        let next = elements.multipliedReportingOverflow(by: dimension)
        guard !next.overflow else { throw speechModelRefusal("Original Whisper tensor size overflows.") }
        elements = next.partialValue
      }
      let bytes = elements.multipliedReportingOverflow(by: 4)
      guard !bytes.overflow, upper - lower == bytes.partialValue else {
        throw speechModelRefusal("Original Whisper tensor payload has an inconsistent size: " + name)
      }
      ranges.append((lower, upper))
    }
    var cursor = 0
    for range in ranges.sorted(by: { $0.0 < $1.0 }) {
      guard range.0 == cursor else { throw speechModelRefusal("Original Whisper tensor ranges overlap or leave gaps.") }
      cursor = range.1
    }
    guard cursor == payloadBytes else { throw speechModelRefusal("Original Whisper weights have unvalidated trailing data.") }
  }
}

struct WhisperHuggingFaceFile: Sendable {
  let layout: WhisperHuggingFaceLayout
  let data: Data
  let header: [String: CTranslate2Variable]

  init(url: URL, layout: WhisperHuggingFaceLayout) throws {
    let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
    guard size > 8, size <= 4 << 30 else { throw speechModelRefusal("Original Whisper weights exceed the bounded single-file format.") }
    let data = try Data(contentsOf: url, options: .alwaysMapped)
    let headerSize = data.prefix(8).enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << (8 * $1.offset) }
    guard headerSize > 0, headerSize <= 4 << 20, headerSize < UInt64(data.count - 8),
      let header = try JSONSerialization.jsonObject(with: data.subdata(in: 8..<(8 + Int(headerSize)))) as? [String: Any] else {
      throw speechModelRefusal("Original Whisper Safetensors header is invalid.")
    }
    let offset = 8 + Int(headerSize)
    try layout.validate(header: header, payloadBytes: data.count - offset)
    var variables: [String: CTranslate2Variable] = [:]
    for name in layout.expected.keys {
      let tensor = header[name] as! [String: Any], raw = tensor["data_offsets"] as! [Any]
      let lower = WhisperHuggingFaceLayout.integer(raw[0])!, upper = WhisperHuggingFaceLayout.integer(raw[1])!
      variables[name] = .init(name: name, shape: layout.expected[name]!, type: .float32,
        range: (offset + lower)..<(offset + upper))
    }
    self.layout = layout; self.data = data; self.header = variables
  }

  func variable(_ name: String) throws -> CTranslate2Variable {
    guard let plan = layout.plans[name] else { throw speechModelRefusal("Unknown original Whisper projection: " + name) }
    return .init(name: name, shape: plan.shape, type: .float32, range: 0..<0)
  }

  func tensor(_ name: String, shape expected: [Int]? = nil) throws -> MLXArray {
    guard let plan = layout.plans[name], expected == nil || expected == plan.shape else {
      throw speechModelRefusal("Original Whisper execution projection shape differs: " + name)
    }
    let parts = try plan.sources.map { source -> MLXArray in
      guard let source else { return MLXArray.zeros([layout.geometry.textWidth], dtype: .float32) }
      guard let tensor = header[source] else { throw speechModelRefusal("Original Whisper tensor is missing: " + source) }
      return MLXArray(data.subdata(in: tensor.range), tensor.shape, type: Float.self)
    }
    return parts.count == 1 ? parts[0] : concatenated(parts, axis: 0)
  }
}

enum WhisperWeightFile: Sendable {
  case cTranslate2(CTranslate2ModelFile)
  case huggingFace(WhisperHuggingFaceFile)
  var byteCount: Int {
    switch self { case .cTranslate2(let file): file.data.count; case .huggingFace(let file): file.data.count }
  }
  func variable(_ name: String) throws -> CTranslate2Variable {
    switch self { case .cTranslate2(let file): try file.variable(name); case .huggingFace(let file): try file.variable(name) }
  }
  func tensor(_ name: String, shape: [Int]? = nil) throws -> MLXArray {
    switch self { case .cTranslate2(let file): try file.tensor(name, shape: shape); case .huggingFace(let file): try file.tensor(name, shape: shape) }
  }
}

extension WhisperCheckpoint {
  init(huggingFaceDirectory directory: URL) throws {
    guard !["model.safetensors.index.json", "adapter_config.json"].contains(where: {
      FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path)
    }), try FileManager.default.contentsOfDirectory(atPath: directory.path).filter({ $0.hasSuffix(".safetensors") }) == ["model.safetensors"] else {
      throw speechModelRefusal("Choose one complete original Whisper Safetensors checkpoint, without shards or adapters.")
    }
    func json(_ name: String) throws -> [String: Any] {
      let url = directory.appendingPathComponent(name)
      guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0, size <= 8 << 20,
        let data = try? Data(contentsOf: url), let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw speechModelRefusal("The original Whisper checkpoint has no bounded readable " + name + " JSON object.")
      }
      return value
    }
    let identity = Self.identity(of: directory)
    let config = try json("config.json"), generation = try json("generation_config.json")
    let front = try json("preprocessor_config.json")
    let tokenizer = try json("tokenizer.json"), tokenizerConfig = try json("tokenizer_config.json")
    let layout = try WhisperHuggingFaceLayout(config: config)
    try WhisperHuggingFaceLayout.validateDither(front)
    try WhisperHuggingFaceLayout.validateVocabulary(tokenizer, size: layout.geometry.vocabularySize)
    guard front["feature_extractor_type"] as? String == "WhisperFeatureExtractor",
      WhisperHuggingFaceLayout.integer(front["sampling_rate"]) == 16000,
      WhisperHuggingFaceLayout.integer(front["n_fft"]) == 400,
      WhisperHuggingFaceLayout.integer(front["hop_length"]) == 160,
      WhisperHuggingFaceLayout.integer(front["feature_size"]) == layout.geometry.mels,
      WhisperHuggingFaceLayout.integer(front["chunk_length"]) == 30,
      WhisperHuggingFaceLayout.integer(front["n_samples"]) == 480000,
      WhisperHuggingFaceLayout.integer(front["nb_max_frames"]) == 3000, front["padding_side"] as? String == "right",
      WhisperHuggingFaceLayout.integer(front["padding_value"]) == 0,
      tokenizerConfig["tokenizer_class"] as? String == "WhisperTokenizer" else {
      throw speechModelRefusal("Original Whisper preprocessing or tokenizer declarations need a different adapter.")
    }
    if let filters = front["mel_filters"] {
      guard let rows = filters as? [[Double]], rows.count == layout.geometry.mels,
        rows.allSatisfy({ $0.count == WhisperFeatures.frequencyBins && $0.allSatisfy(\.isFinite) }) else {
        throw speechModelRefusal("Original Whisper mel filter matrix has an invalid shape or value.")
      }
      let admitted = WhisperFeatures.melFilters(mels: layout.geometry.mels)
      guard rows.flatMap({ $0 }).enumerated().allSatisfy({ abs(Float($0.element) - admitted[$0.offset]) <= 1e-7 }) else {
        throw speechModelRefusal("Custom Whisper mel filters require a different front-end adapter.")
      }
    }
    guard WhisperHuggingFaceLayout.boolean(generation["is_multilingual"]) == true,
      let rawLanguages = generation["lang_to_id"] as? [String: Any], !rawLanguages.isEmpty,
      let tasks = generation["task_to_id"] as? [String: Any],
      let transcribe = WhisperHuggingFaceLayout.integer(tasks["transcribe"]),
      (0..<layout.geometry.vocabularySize).contains(transcribe) else {
      throw speechModelRefusal("Original multilingual Whisper generation metadata is incomplete.")
    }
    var languages: [String: Int] = [:]
    for (language, raw) in rawLanguages {
      guard language.hasPrefix("<|"), language.hasSuffix("|>"),
        let id = WhisperHuggingFaceLayout.integer(raw), (0..<layout.geometry.vocabularySize).contains(id) else {
        throw speechModelRefusal("Original Whisper language token declaration is invalid.")
      }
      languages[language] = id
    }
    func tokenList(_ generationKey: String) throws -> [Int] {
      guard let raw = (generation[generationKey] ?? config[generationKey]) as? [NSNumber],
        raw.allSatisfy({ guard let id = WhisperHuggingFaceLayout.integer($0) else { return false }
          return (0..<layout.geometry.vocabularySize).contains(id) }) else {
        throw speechModelRefusal("Original Whisper suppression metadata is invalid: " + generationKey)
      }
      return raw.map(\.intValue)
    }
    let file = try WhisperHuggingFaceFile(url: directory.appendingPathComponent("model.safetensors"), layout: layout)
    var vocabularyConfig = config
    vocabularyConfig["lang_ids"] = languages.values.sorted()
    vocabularyConfig["suppress_ids"] = try tokenList("suppress_tokens")
    vocabularyConfig["suppress_ids_begin"] = try tokenList("begin_suppress_tokens")
    let vocabulary = try WhisperVocabulary(tokenizerJSON: tokenizer, config: vocabularyConfig,
      vocabularySize: layout.geometry.vocabularySize)
    guard vocabulary.endOfText == WhisperHuggingFaceLayout.integer(config["eos_token_id"]),
      vocabulary.startOfTranscript == WhisperHuggingFaceLayout.integer(config["decoder_start_token_id"]),
      vocabulary.noTimestamps == WhisperHuggingFaceLayout.integer(generation["no_timestamps_token_id"]),
      vocabulary.transcribe == transcribe,
      vocabulary.languages.count == languages.count,
      languages.allSatisfy({ vocabulary.languages[String($0.key.dropFirst(2).dropLast(2))] == $0.value }),
      Self.identity(of: directory) == identity else {
      throw speechModelRefusal("Original Whisper token declarations or checkpoint files changed during inspection.")
    }
    self.directory = directory; self.geometry = layout.geometry; self.vocabulary = vocabulary
    self.file = .huggingFace(file); self.identity = identity
  }
}
