// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// Strict pure-Swift reader for 1-D little-endian `int32` NumPy `.npy` vectors
/// (`specs/orvlet-engine-wisp2-mtp.md`). Fails closed on malformed headers, unsupported dtypes,
/// multi-dimensional shapes, truncated or trailing payloads, out-of-range IDs, duplicates, or
/// SHA-256 mismatches.
enum NativeWisp2NPYReader {
  static let maximumFileBytes: UInt64 = 16 * 1024 * 1024
  static let maximumHeaderBytes = 64 * 1024
  private static let magic: [UInt8] = [0x93, 0x4E, 0x55, 0x4D, 0x50, 0x59] // \x93NUMPY

  struct ParsedHeader: Equatable, Sendable {
    let descr: String
    let fortranOrder: Bool
    let shape: [Int]
  }

  static func loadInt32Vector(
    at url: URL,
    expectedCount: Int,
    fullVocabSize: Int,
    expectedSHA256: String? = nil
  ) throws -> [Int32] {
    guard expectedCount > 0, fullVocabSize > 0, expectedCount <= fullVocabSize else {
      throw invalid("Wisp-2 d2t contract has invalid vocabulary dimensions.")
    }
    let identity: LocalMLXModel.FileIdentity
    do {
      identity = try LocalMLXModel.fileIdentity(url)
    } catch {
      throw invalid("Wisp-2 d2t vocabulary map '\(url.lastPathComponent)' is missing or unreadable.")
    }
    guard identity.size > 10, identity.size <= maximumFileBytes else {
      throw invalid("Wisp-2 d2t vocabulary map '\(url.lastPathComponent)' has an invalid file size.")
    }
    let data: Data
    do {
      data = try Data(contentsOf: url)
    } catch {
      throw invalid("Wisp-2 d2t vocabulary map '\(url.lastPathComponent)' could not be read.")
    }
    guard UInt64(data.count) == identity.size else {
      throw invalid("Wisp-2 d2t vocabulary map changed while being validated.")
    }
    if let expectedSHA256 {
      let normalized = expectedSHA256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let actual = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
      guard actual == normalized else {
        throw invalid("Wisp-2 d2t vocabulary map SHA-256 does not match meta.json.")
      }
    }
    return try parseInt32Vector(data: data, expectedCount: expectedCount, fullVocabSize: fullVocabSize)
  }

  static func parseInt32Vector(
    data: Data,
    expectedCount: Int,
    fullVocabSize: Int
  ) throws -> [Int32] {
    guard expectedCount > 0, fullVocabSize > 0, expectedCount <= fullVocabSize else {
      throw invalid("Wisp-2 d2t contract has invalid vocabulary dimensions.")
    }
    guard data.count >= 10 else {
      throw invalid("Wisp-2 d2t.npy is truncated before its NumPy header.")
    }
    let bytes = [UInt8](data.prefix(12))
    guard Array(bytes.prefix(6)) == magic else {
      throw invalid("Wisp-2 d2t.npy has an invalid NumPy magic header.")
    }
    let major = bytes[6]
    let minor = bytes[7]
    let headerPrefixBytes: Int
    let headerLength: Int
    if major == 1 && minor == 0 {
      headerPrefixBytes = 10
      headerLength = Int(UInt16(bytes[8]) | (UInt16(bytes[9]) << 8))
    } else if (major == 2 || major == 3) && minor == 0 {
      guard data.count >= 12 else {
        throw invalid("Wisp-2 d2t.npy is truncated before its v\(major) header length.")
      }
      headerPrefixBytes = 12
      let rawLength = UInt32(bytes[8])
        | (UInt32(bytes[9]) << 8)
        | (UInt32(bytes[10]) << 16)
        | (UInt32(bytes[11]) << 24)
      guard rawLength <= UInt32(maximumHeaderBytes) else {
        throw invalid("Wisp-2 d2t.npy header exceeds the safety limit.")
      }
      headerLength = Int(rawLength)
    } else {
      throw invalid("Wisp-2 d2t.npy uses unsupported NumPy format version \(major).\(minor).")
    }

    guard headerLength > 0, headerLength <= maximumHeaderBytes else {
      throw invalid("Wisp-2 d2t.npy header length is invalid.")
    }
    let payloadOffset = headerPrefixBytes + headerLength
    guard payloadOffset <= data.count else {
      throw invalid("Wisp-2 d2t.npy is truncated inside its NumPy header.")
    }

    let headerData = data.subdata(in: headerPrefixBytes ..< payloadOffset)
    let headerString: String
    if major == 3 {
      guard let decoded = String(data: headerData, encoding: .utf8) else {
        throw invalid("Wisp-2 d2t.npy header is not valid UTF-8.")
      }
      headerString = decoded
    } else {
      guard let decoded = String(data: headerData, encoding: .ascii)
        ?? String(data: headerData, encoding: .isoLatin1) else {
        throw invalid("Wisp-2 d2t.npy header could not be decoded.")
      }
      headerString = decoded
    }

    let parsed = try parseHeaderDictionary(headerString)
    guard parsed.descr == "<i4" || parsed.descr == "=i4" else {
      throw invalid("Wisp-2 d2t.npy must store little-endian int32 (<i4), got '\(parsed.descr)'.")
    }
    guard !parsed.fortranOrder else {
      throw invalid("Wisp-2 d2t.npy must use C-contiguous order (fortran_order=False).")
    }
    guard parsed.shape.count == 1, parsed.shape[0] == expectedCount else {
      throw invalid("Wisp-2 d2t.npy shape \(parsed.shape) does not match expected [\(expectedCount)].")
    }

    let (expectedPayloadBytes, overflow) = expectedCount.multipliedReportingOverflow(by: 4)
    guard !overflow else {
      throw invalid("Wisp-2 d2t.npy payload size overflowed.")
    }
    let actualPayloadBytes = data.count - payloadOffset
    guard actualPayloadBytes == expectedPayloadBytes else {
      throw invalid("Wisp-2 d2t.npy payload size (\(actualPayloadBytes) bytes) does not match expected \(expectedPayloadBytes) bytes.")
    }

    var values: [Int32] = []
    values.reserveCapacity(expectedCount)
    var seen = Set<Int32>(minimumCapacity: expectedCount)
    try data.withUnsafeBytes { rawBuffer in
      let base = rawBuffer.baseAddress!.advanced(by: payloadOffset)
      for index in 0 ..< expectedCount {
        let raw = base.loadUnaligned(fromByteOffset: index * 4, as: UInt32.self).littleEndian
        let tokenID = Int32(bitPattern: raw)
        guard tokenID >= 0, Int(tokenID) < fullVocabSize else {
          throw invalid("Wisp-2 d2t.npy entry \(index) has out-of-range token ID \(tokenID) for vocab size \(fullVocabSize).")
        }
        guard seen.insert(tokenID).inserted else {
          throw invalid("Wisp-2 d2t.npy contains duplicate target token ID \(tokenID).")
        }
        values.append(tokenID)
      }
    }
    return values
  }

  /// Parses the NumPy Python dictionary header literal:
  /// `{'descr': '<i4', 'fortran_order': False, 'shape': (65536,), }`.
  static func parseHeaderDictionary(_ raw: String) throws -> ParsedHeader {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("{"), trimmed.hasSuffix("}") else {
      throw invalid("Wisp-2 d2t.npy header is not a dictionary literal.")
    }
    let body = String(trimmed.dropFirst().dropLast())
    guard let descr = extractStringValue(key: "descr", in: body) else {
      throw invalid("Wisp-2 d2t.npy header is missing a valid 'descr' field.")
    }
    guard let fortranOrder = extractBoolValue(key: "fortran_order", in: body) else {
      throw invalid("Wisp-2 d2t.npy header is missing a valid 'fortran_order' field.")
    }
    guard let shape = extractShapeTuple(key: "shape", in: body) else {
      throw invalid("Wisp-2 d2t.npy header is missing a valid 'shape' tuple.")
    }
    return ParsedHeader(descr: descr, fortranOrder: fortranOrder, shape: shape)
  }

  private static func extractStringValue(key: String, in body: String) -> String? {
    let pattern = "['\"]\(NSRegularExpression.escapedPattern(for: key))['\"]\\s*:\\s*['\"]([^'\"]+)['\"]"
    guard let regex = try? NSRegularExpression(pattern: pattern),
      let match = regex.firstMatch(in: body, range: NSRange(body.startIndex..., in: body)),
      let range = Range(match.range(at: 1), in: body) else { return nil }
    return String(body[range])
  }

  private static func extractBoolValue(key: String, in body: String) -> Bool? {
    let pattern = "['\"]\(NSRegularExpression.escapedPattern(for: key))['\"]\\s*:\\s*(True|False)\\b"
    guard let regex = try? NSRegularExpression(pattern: pattern),
      let match = regex.firstMatch(in: body, range: NSRange(body.startIndex..., in: body)),
      let range = Range(match.range(at: 1), in: body) else { return nil }
    return body[range] == "True"
  }

  private static func extractShapeTuple(key: String, in body: String) -> [Int]? {
    let pattern = "['\"]\(NSRegularExpression.escapedPattern(for: key))['\"]\\s*:\\s*\\(([^\\)]*)\\)"
    guard let regex = try? NSRegularExpression(pattern: pattern),
      let match = regex.firstMatch(in: body, range: NSRange(body.startIndex..., in: body)),
      let range = Range(match.range(at: 1), in: body) else { return nil }
    let inner = body[range].trimmingCharacters(in: .whitespacesAndNewlines)
    if inner.isEmpty { return [] }
    let parts = inner.split(separator: ",", omittingEmptySubsequences: false)
    var dims: [Int] = []
    for (index, part) in parts.enumerated() {
      let token = part.trimmingCharacters(in: .whitespacesAndNewlines)
      if token.isEmpty {
        // Trailing comma in a 1-element tuple `(65536,)` is valid; empty middle items are not.
        guard index == parts.count - 1 else { return nil }
        continue
      }
      guard let value = Int(token), value >= 0 else { return nil }
      dims.append(value)
    }
    return dims
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}

/// Validated Wisp-2 native MTP sidecar contract (`mtp_config.json` + `mtp.safetensors` + `d2t.npy`
/// + optional `meta.json`; `specs/orvlet-engine-wisp2-mtp.md`).
struct NativeWisp2MTPContract: Sendable, Equatable {
  static let configFileName = "mtp_config.json"
  static let metaFileName = "meta.json"
  static let supportedSchemaVersion = "wisp_mtp_config_v2"
  static let drafterModelType = "wisp2_qwen3_5_mtp"
  static let autoDisableEnvironmentKey = "ORVLET_WISP2_MTP"
  static let maximumConfigBytes: UInt64 = 1024 * 1024
  private static let supportedFamilies: Set<String> = [
    "qwen3_5", "qwen3_5_text", "qwen3_5_moe", "qwen3_5_moe_text",
  ]

  let schemaVersion: String
  let modelName: String?
  let variant: String?
  let sidecarFile: String
  let d2tFile: String
  let draftVocabSize: Int
  let fullVocabSize: Int
  let recommendedDraftDepth: Int
  let numMTPLayers: Int
  let enableD15Fusion: Bool
  let normsShifted: Bool?
  let d2tSHA256: String?
  let d2tTokens: [Int32]

  static func isDeclared(directory: URL) -> Bool {
    FileManager.default.fileExists(atPath: directory.appendingPathComponent(configFileName).path)
  }

  /// Validates a Wisp-2 MTP bundle fail-closed. Returns `nil` only when `mtp_config.json` is absent.
  /// Throws a typed `CoreFailure` whenever `mtp_config.json` is present but invalid, contradictory,
  /// or paired with a missing/corrupt `d2t.npy` or `mtp.safetensors`.
  static func inspect(directory: URL, configRoot: [String: Any]? = nil) throws -> NativeWisp2MTPContract? {
    let configURL = directory.appendingPathComponent(configFileName)
    guard FileManager.default.fileExists(atPath: configURL.path) else { return nil }

    let configIdentity: LocalMLXModel.FileIdentity
    do {
      configIdentity = try LocalMLXModel.fileIdentity(configURL)
    } catch {
      throw invalid("Wisp-2 \(configFileName) is unreadable.")
    }
    guard configIdentity.size > 0, configIdentity.size <= maximumConfigBytes,
      let mtpData = try? Data(contentsOf: configURL),
      let mtpRoot = try? JSONSerialization.jsonObject(with: mtpData) as? [String: Any]
    else {
      throw invalid("Wisp-2 \(configFileName) is not a valid JSON object.")
    }

    guard let schemaVersion = mtpRoot["schema_version"] as? String else {
      throw invalid("Wisp-2 \(configFileName) is missing schema_version.")
    }
    guard schemaVersion == supportedSchemaVersion else {
      throw unsupported("Unsupported Wisp-2 MTP schema_version '\(schemaVersion)'; expected '\(supportedSchemaVersion)'.")
    }

    let sidecarFile = (mtpRoot["sidecar_file"] as? String) ?? NativeMTPModel.sidecarName
    let d2tFile = (mtpRoot["d2t_file"] as? String) ?? "d2t.npy"
    guard isSafeComponent(sidecarFile), sidecarFile.hasSuffix(".safetensors") else {
      throw invalid("Wisp-2 \(configFileName) declares an unsafe sidecar_file '\(sidecarFile)'.")
    }
    guard isSafeComponent(d2tFile), d2tFile.hasSuffix(".npy") else {
      throw invalid("Wisp-2 \(configFileName) declares an unsafe d2t_file '\(d2tFile)'.")
    }

    let enableD15Fusion = (mtpRoot["enable_d15_fusion"] as? Bool) ?? false
    guard !enableD15Fusion else {
      throw unsupported("Wisp-2 D-15 multi-layer fusion is not supported by this native MTP runtime.")
    }

    guard let draftVocabSize = exactInt(mtpRoot["draft_vocab_size"]),
      let fullVocabSize = exactInt(mtpRoot["full_vocab_size"]),
      draftVocabSize > 0, fullVocabSize > 0, draftVocabSize <= fullVocabSize
    else {
      throw invalid("Wisp-2 \(configFileName) declares invalid draft_vocab_size or full_vocab_size.")
    }

    guard let recommendedDepth = exactInt(mtpRoot["recommended_draft_depth"]),
      NativeMTPModel.depthRange.contains(recommendedDepth)
    else {
      throw invalid("Wisp-2 \(configFileName) recommended_draft_depth must be between 1 and 3.")
    }

    let numMTPLayers = exactInt(mtpRoot["num_mtp_layers"]) ?? 1
    guard (1 ... 32).contains(numMTPLayers) else {
      throw invalid("Wisp-2 \(configFileName) declares an unsupported num_mtp_layers (\(numMTPLayers)).")
    }

    let root: [String: Any]
    if let configRoot {
      root = configRoot
    } else {
      let modelConfigURL = directory.appendingPathComponent("config.json")
      guard let modelData = try? Data(contentsOf: modelConfigURL),
        modelData.count <= 16 * 1024 * 1024,
        let parsed = try? JSONSerialization.jsonObject(with: modelData) as? [String: Any]
      else {
        throw invalid("Wisp-2 MTP validation requires a readable config.json.")
      }
      root = parsed
    }

    let text = (root["text_config"] as? [String: Any])
      ?? (root["llm_config"] as? [String: Any]) ?? root
    let modelType = (text["model_type"] as? String) ?? (root["model_type"] as? String)
    guard let modelType, supportedFamilies.contains(modelType) else {
      throw unsupported("Wisp-2 MTP requires a qwen3_5 target config, got '\(modelType ?? "unknown")'.")
    }
    guard let configVocabSize = exactInt(text["vocab_size"]) ?? exactInt(root["vocab_size"]),
      configVocabSize == fullVocabSize
    else {
      throw invalid("Wisp-2 \(configFileName) full_vocab_size (\(fullVocabSize)) does not match config.json vocab_size.")
    }
    if let configMTPLayers = exactInt(text["mtp_num_hidden_layers"]) ?? exactInt(root["mtp_num_hidden_layers"]),
      configMTPLayers != numMTPLayers {
      throw invalid("Wisp-2 \(configFileName) num_mtp_layers (\(numMTPLayers)) disagrees with config.json (\(configMTPLayers)).")
    }
    if (text["enable_d15_fusion"] as? Bool) == true || (root["enable_d15_fusion"] as? Bool) == true {
      throw unsupported("Wisp-2 D-15 multi-layer fusion is not supported by this native MTP runtime.")
    }

    var normsShifted: Bool? = nil
    var d2tSHA256: String? = nil
    let metaURL = directory.appendingPathComponent(metaFileName)
    if FileManager.default.fileExists(atPath: metaURL.path) {
      let metaIdentity: LocalMLXModel.FileIdentity
      do {
        metaIdentity = try LocalMLXModel.fileIdentity(metaURL)
      } catch {
        throw invalid("Wisp-2 \(metaFileName) is unreadable.")
      }
      guard metaIdentity.size > 0, metaIdentity.size <= maximumConfigBytes,
        let metaData = try? Data(contentsOf: metaURL),
        let metaRoot = try? JSONSerialization.jsonObject(with: metaData) as? [String: Any]
      else {
        throw invalid("Wisp-2 \(metaFileName) is not a valid JSON object.")
      }
      if let metaD2TDType = metaRoot["d2t_dtype"] as? String, metaD2TDType != "int32" {
        throw invalid("Wisp-2 \(metaFileName) declares unsupported d2t_dtype '\(metaD2TDType)'.")
      }
      if let metaDraftVocab = exactInt(metaRoot["draft_vocab_size"]), metaDraftVocab != draftVocabSize {
        throw invalid("Wisp-2 \(metaFileName) draft_vocab_size (\(metaDraftVocab)) disagrees with \(configFileName) (\(draftVocabSize)).")
      }
      if (metaRoot["enable_d15_fusion"] as? Bool) == true {
        throw unsupported("Wisp-2 \(metaFileName) declares unsupported enable_d15_fusion=true.")
      }
      if let shifted = metaRoot["norms_shifted"] as? Bool {
        normsShifted = shifted
      }
      if let sha = metaRoot["d2t_sha256"] as? String {
        let cleaned = sha.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard cleaned.count == 64, cleaned.utf8.allSatisfy({
          (48 ... 57).contains($0) || (97 ... 102).contains($0)
        }) else {
          throw invalid("Wisp-2 \(metaFileName) declares an invalid d2t_sha256 digest.")
        }
        d2tSHA256 = cleaned
      }
    }

    let sidecarURL = directory.appendingPathComponent(sidecarFile)
    let sidecarIdentity: LocalMLXModel.FileIdentity
    do {
      sidecarIdentity = try LocalMLXModel.fileIdentity(sidecarURL)
    } catch {
      throw invalid("Wisp-2 MTP sidecar '\(sidecarFile)' is missing or unreadable.")
    }
    guard sidecarIdentity.size > 8 else {
      throw invalid("Wisp-2 MTP sidecar '\(sidecarFile)' is empty or truncated.")
    }
    try NativeMTPModel.validateSidecarHeader(at: sidecarURL, size: sidecarIdentity.size)

    let d2tURL = directory.appendingPathComponent(d2tFile)
    let d2tTokens = try NativeWisp2NPYReader.loadInt32Vector(
      at: d2tURL,
      expectedCount: draftVocabSize,
      fullVocabSize: fullVocabSize,
      expectedSHA256: d2tSHA256
    )

    return NativeWisp2MTPContract(
      schemaVersion: schemaVersion,
      modelName: mtpRoot["model_name"] as? String,
      variant: mtpRoot["variant"] as? String,
      sidecarFile: sidecarFile,
      d2tFile: d2tFile,
      draftVocabSize: draftVocabSize,
      fullVocabSize: fullVocabSize,
      recommendedDraftDepth: recommendedDepth,
      numMTPLayers: numMTPLayers,
      enableD15Fusion: enableD15Fusion,
      normsShifted: normsShifted,
      d2tSHA256: d2tSHA256,
      d2tTokens: d2tTokens
    )
  }

  /// Resolves automatic draft depth for default MLX loads when `profile.mtpDepth == nil`.
  /// Supports both Wisp-2.0 (`wisp_mtp_config_v2`) and Wisp-2.1 (`wisp_qwen2_eagle3_v2`).
  /// Returns `nil` when no `mtp_config.json` is present or when `ORVLET_WISP2_MTP=0`.
  /// Throws fail-closed when `mtp_config.json` is present and invalid.
  static func recommendedAutoDepth(
    directory: URL,
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) throws -> Int? {
    guard environment[autoDisableEnvironmentKey] != "0" else { return nil }
    if let wisp21Depth = try NativeWisp21Eagle3Contract.recommendedAutoDepth(
      directory: directory, environment: environment)
    {
      return wisp21Depth
    }
    return try inspect(directory: directory)?.recommendedDraftDepth
  }

  private static func isSafeComponent(_ name: String) -> Bool {
    !name.isEmpty
      && name != "."
      && name != ".."
      && !name.contains("/")
      && !name.contains("\\")
      && !name.contains("\0")
  }

  static func exactInt(_ raw: Any?) -> Int? {
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    if !(number is NSDecimalNumber), CFNumberIsFloatType(number) {
      return Int(exactly: number.doubleValue)
    }
    return Int(exactly: number)
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }

  private static func unsupported(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: message)
  }
}

// MARK: - Sub-1B Hybrid Precision & Dispatch-Bound Recommendation Policy

/// Encodes empirical Apple Silicon precision and dispatch invariants for sub-1B hybrid checkpoints
/// (`specs/orvlet-engine-wisp2-mtp.md`, Section 7):
/// 1. Below `sub1BParameterThreshold` (~1.2B parameters), Metal dispatch and dequantization dominate
///    memory bandwidth; mixed 4/8-bit quantization is both less accurate and slower than uniform 8-bit.
/// 2. Promoting affine quantization `scales`/`biases` and Gated DeltaNet decay/state parameters
///    (`A_log`, `dt_bias`, recurrent state) to `float32` eliminates FP16 logit-grid tie flips during
///    speculative verification without inflating packed weight bytes.
enum NativeHybridPrecisionPolicy {
  /// Parameter ceiling below which sub-1B models are dispatch/dequant-bound on Apple Silicon.
  static let sub1BParameterThreshold: Int64 = 1_200_000_000
  /// Lock-free kill-switch (`ORVLET_HYBRID_FP32_SCALES=0` disables automatic scale promotion).
  static var fp32ScalesEnabled: Bool {
    guard let ptr = getenv("ORVLET_HYBRID_FP32_SCALES") else { return true }
    return !(ptr[0] == 0x30 && ptr[1] == 0)
  }

  /// Linear-recurrence decay parameter names kept in FP32 to prevent recurrent-state drift.
  static let linearRecurrenceFP32Names: [String] = [
    "A_log",
    "a_log",
    "dt_bias",
  ]

  static func isLinearRecurrenceFP32Parameter(_ key: String) -> Bool {
    linearRecurrenceFP32Names.contains { name in
      key == name || key.hasSuffix(".\(name)")
    }
  }

  struct QuantizationRecommendation: Equatable, Sendable {
    enum Verdict: String, Equatable, Sendable {
      case accepted
      case recommendUniform8BitFP32Scales
    }

    let verdict: Verdict
    let recommendedBits: Int
    let recommendedGroupSize: Int
    let recommendFP32Scales: Bool
    let reason: String
  }

  /// Evaluates whether a proposed quantization bit-width is appropriate for a checkpoint of
  /// `parameterCount`. On sub-1B models (especially hybrids), 4-bit / mixed 4-8-bit is gated off
  /// in favor of uniform 8-bit (`group_size = 64`) with FP32 scales unless explicitly forced.
  static func evaluateQuantizationRecommendation(
    parameterCount: Int64,
    proposedBits: Int,
    isHybrid: Bool,
    forceLowBit: Bool = false
  ) -> QuantizationRecommendation {
    let isSub1B = parameterCount > 0 && parameterCount < sub1BParameterThreshold
    if isSub1B && proposedBits < 8 && !forceLowBit {
      let familyLabel = isHybrid ? "sub-1B hybrid" : "sub-1B"
      return QuantizationRecommendation(
        verdict: .recommendUniform8BitFP32Scales,
        recommendedBits: 8,
        recommendedGroupSize: 64,
        recommendFP32Scales: true,
        reason: "Refusing \(proposedBits)-bit recommendation for \(familyLabel) model (\(parameterCount) params): dispatch and dequantization dominate DRAM bandwidth below 1.2B parameters; use uniform 8-bit/g64 with float32 scales."
      )
    }
    return QuantizationRecommendation(
      verdict: .accepted,
      recommendedBits: proposedBits,
      recommendedGroupSize: 64,
      recommendFP32Scales: isSub1B && isHybrid && proposedBits == 8,
      reason: isSub1B && isHybrid && proposedBits == 8
        ? "Uniform 8-bit/g64 accepted for sub-1B hybrid with float32 quantization scales and float32 linear-recurrence decay."
        : "Proposed \(proposedBits)-bit quantization accepted."
    )
  }
}
