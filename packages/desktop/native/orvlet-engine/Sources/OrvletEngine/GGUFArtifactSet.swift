// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import CLabGGUF
import CryptoKit
import Foundation

/// Structural validation independent of the task's runtime. A download can be
/// complete without its architecture being supported by the chat decoder.
struct GGUFArtifactSet: Sendable {
  struct SplitName: Sendable {
    let prefix: String
    let number: Int
    let count: Int
    func filename(_ index: Int) -> String {
      prefix + String(format: "-%05d-of-%05d.gguf", index, count)
    }
  }
  static func splitName(_ name: String) -> SplitName? {
    let suffix = #"-([0-9]{5})-of-([0-9]{5})\.gguf$"#
    guard let range = name.range(of: suffix, options: .regularExpression) else { return nil }
    let parts = name[range].dropFirst().dropLast(5).components(separatedBy: "-of-")
    guard parts.count == 2, let number = Int(parts[0]), let count = Int(parts[1]) else { return nil }
    return SplitName(prefix: String(name[..<range.lowerBound]), number: number, count: count)
  }
  /// The first file of a model: not a later split part, and not a companion (a vision projector or a drafter, row 2457).
  static func isPrimary(_ url: URL) -> Bool {
    !HubCatalog.isCompanionGGUF(url.lastPathComponent) && (splitName(url.lastPathComponent).map { $0.number == 1 } ?? true)
  }

  let urls: [URL]
  let files: [LocalMLXModel.FileIdentity]
  let strings: [String: String]
  let numbers: [String: UInt64]
  var floats: [String: Double] = [:]
  var architectureArrays: [String: [UInt64]] = [:]
  /// Legacy Qwen admission checks the exact packed-attention text tensor layout.
  var tensorDimensions: [String: [UInt64]] = [:]
  let recurrentMask: [UInt64]?
  let tensorNames: Set<String>
  let tensorBytes: UInt64
  /// Every tensor's payload bytes by name, across every shard: the mixture-of-experts admission
  /// splits routed-expert bytes from dense bytes without reading a weight (row 1974).
  var tensorByteSizes: [String: UInt64] = [:]
  /// How many tensors use each ggml type, across every shard (quantization labels, row 1097).
  var tensorTypeCounts: [UInt32: Int] = [:]

  static func inspect(_ selection: URL) throws -> Self {
    let selected = selection.standardizedFileURL
    let layout = splitName(selected.lastPathComponent)
    if let layout {
      guard !layout.prefix.isEmpty, (1...256).contains(layout.count), (1...layout.count).contains(layout.number) else {
        throw invalid("Invalid GGUF shard filename or unsupported shard count (maximum 256).")
      }
    }
    let parent = selected.deletingLastPathComponent()
    let firstURL = layout.map { parent.appendingPathComponent($0.filename(1)) } ?? selected
    let first = try Header.read(firstURL)
    let count = first.numbers["split.count", default: 1]
    guard count > 0, count <= 256 else { throw invalid("Invalid GGUF split count (maximum 256).") }
    if count > 1 {
      guard let layout, layout.count == Int(count), first.numbers["split.no"] == 0 else {
        throw invalid("Keep all GGUF shards together with their original -00001-of-000NN.gguf filenames.")
      }
    } else {
      guard (layout == nil || layout?.count == 1), first.numbers["split.no", default: 0] == 0 else {
        throw invalid("GGUF split metadata does not match its filename.")
      }
    }
    let urls = count == 1 ? [firstURL] : (1...Int(count)).map { parent.appendingPathComponent(layout!.filename($0)) }
    var files: [LocalMLXModel.FileIdentity] = [], names = Set<String>(), bytes: UInt64 = 0
    var dimensions: [String: [UInt64]] = [:], typeCounts: [UInt32: Int] = [:]
    var sizes: [String: UInt64] = [:]
    var metadataBytes = 0, resolved = Set<String>()
    for (index, url) in urls.enumerated() {
      let header = index == 0 ? first : try Header.read(url,
        retainTensorDimensions: ["qwen", "laguna"].contains(first.strings["general.architecture"] ?? ""))
      if count > 1 {
        guard header.types["split.no"] == 2, header.types["split.count"] == 2,
          header.types["split.tensors.count"] == 5,
          header.numbers["split.no"] == UInt64(index), header.numbers["split.count"] == count,
          let total = first.numbers["split.tensors.count"], total > 0, total <= 100_000,
          header.numbers["split.tensors.count"] == total else {
          throw invalid("GGUF shard numbering, tensor count or metadata types do not match: " + url.lastPathComponent)
        }
        // Subsidiary shards may carry only split metadata. If model metadata is
        // repeated it must match, rather than silently overriding the first file.
        for (key, hash) in header.hashes where !key.hasPrefix("split.") && key != "general.alignment" {
          guard first.hashes[key] == hash else { throw invalid("Mixed GGUF model metadata in " + url.lastPathComponent) }
        }
      }
      guard !header.names.isEmpty || (index == 0 && count > 1),
        names.isDisjoint(with: header.names), resolved.insert(header.file.path).inserted else {
        throw invalid("GGUF shards contain duplicate tensors, duplicate files or an empty weight shard.")
      }
      names.formUnion(header.names)
      dimensions.merge(header.tensorDimensions) { first, _ in first }
      typeCounts.merge(header.tensorTypeCounts, uniquingKeysWith: +)
      sizes.merge(header.tensorByteSizes) { first, _ in first }
      metadataBytes += header.metadataBytes
      guard names.count <= 100_000, metadataBytes <= 256 << 20 else { throw invalid("GGUF set exceeds native metadata limits.") }
      let sum = bytes.addingReportingOverflow(header.tensorBytes)
      guard !sum.overflow else { throw invalid("GGUF weights exceed the supported size.") }
      bytes = sum.partialValue
      files.append(header.file)
    }
    if count > 1, UInt64(names.count) != first.numbers["split.tensors.count"] {
      throw invalid("GGUF set does not contain the declared total number of tensors.")
    }
    for (url, file) in zip(urls, files) {
      guard try LocalMLXModel.fileIdentity(url) == file else { throw invalid("GGUF shards changed during inspection.") }
    }
    return Self(urls: urls, files: files, strings: first.strings, numbers: first.numbers,
      floats: first.floats,
      architectureArrays: first.architectureArrays,
      tensorDimensions: dimensions,
      recurrentMask: first.recurrentMask, tensorNames: names, tensorBytes: bytes,
      tensorByteSizes: sizes, tensorTypeCounts: typeCounts)
  }

  private struct Header {
    let file: LocalMLXModel.FileIdentity
    let strings: [String: String]
    let numbers: [String: UInt64]
    let floats: [String: Double]
    let architectureArrays: [String: [UInt64]]
    let tensorDimensions: [String: [UInt64]]
    let types: [String: UInt32]
    let hashes: [String: Data]
    let recurrentMask: [UInt64]?
    let names: Set<String>
    let tensorBytes: UInt64
    let tensorByteSizes: [String: UInt64]
    let metadataBytes: Int
    var tensorTypeCounts: [UInt32: Int] = [:]

    static func read(_ url: URL, retainTensorDimensions: Bool = false) throws -> Self {
      guard FileManager.default.fileExists(atPath: url.path) else {
        throw invalid("Missing GGUF shard: " + url.lastPathComponent + ". Keep every file in the set together.")
      }
      let before = try LocalMLXModel.fileIdentity(url)
      let handle = try FileHandle(forReadingFrom: url)
      defer { try? handle.close() }
      let size = before.size
      let data = try handle.read(upToCount: Int(min(size, 64 << 20))) ?? Data()
      var reader = Reader(data: data)
      guard try reader.bytes(4) == Data("GGUF".utf8), [2, 3].contains(try reader.u32()) else {
        throw invalid("This is not a supported GGUF v2/v3 file.")
      }
      let tensors = try reader.u64(), entries = try reader.u64()
      guard tensors <= 100_000, entries > 0, entries <= 100_000 else { throw invalid("Invalid GGUF metadata or tensor count.") }
      var strings: [String: String] = [:], numbers: [String: UInt64] = [:], floats: [String: Double] = [:]
      var architectureArrays: [String: [UInt64]] = [:]
      var types: [String: UInt32] = [:], hashes: [String: Data] = [:], recurrentMask: [UInt64]?
      for _ in 0..<entries {
        let key = try reader.string(limit: 4096)
        guard types[key] == nil else { throw invalid("Duplicate GGUF metadata key: " + key) }
        let start = reader.offset, type = try reader.u32()
        types[key] = type
        if key.hasSuffix(".attention.recurrent_layers"), type == 9 {
          let element = try reader.u32(), count = try reader.u64()
          guard [UInt32(4), 7].contains(element), count > 0, count <= 512 else { throw invalid("Invalid GGUF recurrent layer map.") }
          recurrentMask = try (0..<count).map { _ in
            guard let value = try reader.value(element), value <= 1 else { throw invalid("Invalid GGUF recurrent layer flag.") }
            return value
          }
        } else if ["step35.attention.head_count", "step35.attention.head_count_kv",
          "step35.attention.sliding_window_pattern"].contains(key), type == 9 {
          let element = try reader.u32(), count = try reader.u64()
          let allowed: [UInt32] = key.hasSuffix("sliding_window_pattern") ? [4, 5, 7] : [4, 5]
          guard allowed.contains(element), count > 0, count <= 512 else {
            throw invalid("Invalid Step attention array.")
          }
          architectureArrays[key] = try (0..<count).map { _ in
            guard let value = try reader.value(element), value <= 4096 else {
              throw invalid("Invalid Step attention dimension.")
            }
            return value
          }
        } else if key == "lfm3.attention.head_count_kv", type == 9 {
          // LFM3 marks its short-convolution layers with a zero key/value head count (row 2459).
          let element = try reader.u32(), count = try reader.u64()
          guard [UInt32(4), 5].contains(element), count > 0, count <= 512 else { throw invalid("Invalid LFM3 head-count array.") }
          architectureArrays[key] = try (0..<count).map { _ in
            guard let value = try reader.value(element), value <= 4096 else { throw invalid("Invalid LFM3 head count.") }
            return value
          }
        } else if key == "bailingmoe3.attention.head_count_kv" {
          // BailingMoE3 marks KDA recurrent layers with 0 and MLA attention layers with positive KV heads (row 2980).
          guard type == 9 else { throw invalid("BailingMoE3 requires a per-layer key/value head-count array.") }
          let element = try reader.u32(), count = try reader.u64()
          guard [UInt32(4), 5].contains(element), count > 0, count <= 512 else {
            throw invalid("Invalid BailingMoE3 head-count array.")
          }
          architectureArrays[key] = try (0..<count).map { _ in
            guard let value = try reader.value(element),
              element != 5 || value <= UInt64(Int32.max), value <= 4096 else {
              throw invalid("Invalid BailingMoE3 head count.")
            }
            return value
          }
        } else if key == "bailingmoe3.expert_feed_forward_length" {
          // llama_model_bailingmoe3 reads expert_feed_forward_length via get_key_or_arr.
          if type == 9 {
            let element = try reader.u32(), count = try reader.u64()
            guard [UInt32(4), 5, 10, 11].contains(element), count > 0, count <= 512 else {
              throw invalid("Invalid BailingMoE3 expert feed-forward array.")
            }
            architectureArrays[key] = try (0..<count).map { _ in
              guard let value = try reader.value(element),
                element != 5 || value <= UInt64(Int32.max), element != 11 || value <= UInt64(Int64.max),
                value > 0, value <= 1_048_576 else {
                throw invalid("Invalid BailingMoE3 expert feed-forward length.")
              }
              return value
            }
          } else if [UInt32(4), 5, 10, 11].contains(type), let value = try reader.value(type),
            type != 5 || value <= UInt64(Int32.max), type != 11 || value <= UInt64(Int64.max) {
            numbers[key] = value
          } else {
            throw invalid("Invalid BailingMoE3 expert feed-forward length.")
          }
        } else if key == "gemma4.attention.head_count_kv" {
          // Gemma 4 uses a scalar KV head count on E2B/E4B and a per-layer array on 12B/26B-A4B/31B (row 2909).
          if type == 9 {
            let element = try reader.u32(), count = try reader.u64()
            guard [UInt32(4), 5].contains(element), count > 0, count <= 512 else {
              throw invalid("Invalid Gemma 4 key/value head-count array.")
            }
            architectureArrays[key] = try (0..<count).map { _ in
              guard let value = try reader.value(element),
                element != 5 || value <= UInt64(Int32.max), value > 0, value <= 4096 else {
                throw invalid("Invalid Gemma 4 key/value head count.")
              }
              return value
            }
          } else if [UInt32(4), 5].contains(type), let value = try reader.value(type),
            type != 5 || value <= UInt64(Int32.max), value > 0, value <= 4096 {
            numbers[key] = value
          } else {
            throw invalid("Invalid Gemma 4 key/value head count.")
          }
        } else if key == "gemma4.attention.sliding_window_pattern" {
          // llama_model_gemma4 requires a per-layer sliding-window boolean/integer array (row 2909).
          guard type == 9 else { throw invalid("Gemma 4 requires a per-layer sliding-window pattern array.") }
          let element = try reader.u32(), count = try reader.u64()
          guard [UInt32(4), 5, 7].contains(element), count > 0, count <= 512 else {
            throw invalid("Invalid Gemma 4 sliding-window pattern array.")
          }
          architectureArrays[key] = try (0..<count).map { _ in
            guard let value = try reader.value(element), value <= 1 else {
              throw invalid("Invalid Gemma 4 sliding-window flag.")
            }
            return value
          }
        } else if key == "gemma4.feed_forward_length" || key == "gemma4.expert_feed_forward_length" {
          // Gemma 4 E2B/E4B store feed_forward_length as a per-layer array; 12B/26B-A4B/31B use scalars.
          if type == 9 {
            let element = try reader.u32(), count = try reader.u64()
            guard [UInt32(4), 5, 10, 11].contains(element), count > 0, count <= 512 else {
              throw invalid("Invalid Gemma 4 feed-forward array.")
            }
            architectureArrays[key] = try (0..<count).map { _ in
              guard let value = try reader.value(element),
                element != 5 || value <= UInt64(Int32.max), element != 11 || value <= UInt64(Int64.max),
                value > 0, value <= 1_048_576 else {
                throw invalid("Invalid Gemma 4 feed-forward length.")
              }
              return value
            }
          } else if [UInt32(4), 5, 10, 11].contains(type), let value = try reader.value(type),
            type != 5 || value <= UInt64(Int32.max), type != 11 || value <= UInt64(Int64.max),
            value <= 1_048_576 {
            numbers[key] = value
          } else {
            throw invalid("Invalid Gemma 4 feed-forward length.")
          }
        } else if key == "laguna.attention.head_count" || key == "laguna.attention.head_count_kv" {
          // Laguna varies query head count across full (48) and SWA (72) layers (row 2985).
          if type == 9 {
            let element = try reader.u32(), count = try reader.u64()
            guard [UInt32(4), 5].contains(element), count > 0, count <= 512 else {
              throw invalid("Invalid Laguna attention head-count array.")
            }
            architectureArrays[key] = try (0..<count).map { _ in
              guard let value = try reader.value(element),
                element != 5 || value <= UInt64(Int32.max), value > 0, value <= 4096 else {
                throw invalid("Invalid Laguna attention head count.")
              }
              return value
            }
          } else if [UInt32(4), 5].contains(type), let value = try reader.value(type),
            type != 5 || value <= UInt64(Int32.max), value > 0, value <= 4096 {
            numbers[key] = value
          } else {
            throw invalid("Invalid Laguna attention head count.")
          }
        } else if key == "laguna.attention.sliding_window_pattern" {
          // llama_model_laguna::load_arch_hparams calls load_swa_pattern (bool/int array or scalar period).
          if type == 9 {
            let element = try reader.u32(), count = try reader.u64()
            guard [UInt32(4), 5, 7].contains(element), count > 0, count <= 512 else {
              throw invalid("Invalid Laguna sliding-window pattern array.")
            }
            architectureArrays[key] = try (0..<count).map { _ in
              guard let value = try reader.value(element), value <= 1 else {
                throw invalid("Invalid Laguna sliding-window flag.")
              }
              return value
            }
          } else if [UInt32(4), 5].contains(type), let value = try reader.value(type),
            type != 5 || value <= UInt64(Int32.max), value <= 512 {
            numbers[key] = value
          } else {
            throw invalid("Invalid Laguna sliding-window pattern.")
          }
        } else if key == "laguna.expert_feed_forward_length" {
          // llama_model_laguna reads expert_feed_forward_length via get_key_or_arr.
          if type == 9 {
            let element = try reader.u32(), count = try reader.u64()
            guard [UInt32(4), 5, 10, 11].contains(element), count > 0, count <= 512 else {
              throw invalid("Invalid Laguna expert feed-forward array.")
            }
            architectureArrays[key] = try (0..<count).map { _ in
              guard let value = try reader.value(element),
                element != 5 || value <= UInt64(Int32.max), element != 11 || value <= UInt64(Int64.max),
                value > 0, value <= 1_048_576 else {
                throw invalid("Invalid Laguna expert feed-forward length.")
              }
              return value
            }
          } else if [UInt32(4), 5, 10, 11].contains(type), let value = try reader.value(type),
            type != 5 || value <= UInt64(Int32.max), type != 11 || value <= UInt64(Int64.max),
            value > 0, value <= 1_048_576 {
            numbers[key] = value
          } else {
            throw invalid("Invalid Laguna expert feed-forward length.")
          }
        } else if [
          "inkling2.attention.head_count", "inkling2.attention.head_count_kv",
          "inkling2_loop.attention.head_count", "inkling2_loop.attention.head_count_kv",
        ].contains(key) {
          // Thinking Machines Inkling2 / Inkling2-Loop store per-layer head counts as uint32 arrays (`specs/orvlet-engine-inkling-family.md`).
          if type == 9 {
            let element = try reader.u32(), count = try reader.u64()
            guard [UInt32(4), 5].contains(element), count > 0, count <= 512 else {
              throw invalid("Invalid Inkling attention head-count array.")
            }
            architectureArrays[key] = try (0..<count).map { _ in
              guard let value = try reader.value(element),
                element != 5 || value <= UInt64(Int32.max), value > 0, value <= 4096 else {
                throw invalid("Invalid Inkling attention head count.")
              }
              return value
            }
          } else if [UInt32(4), 5].contains(type), let value = try reader.value(type),
            type != 5 || value <= UInt64(Int32.max), value > 0, value <= 4096 {
            numbers[key] = value
          } else {
            throw invalid("Invalid Inkling attention head count.")
          }
        } else if key == "inkling2.attention.sliding_window_pattern" || key == "inkling2_loop.attention.sliding_window_pattern" {
          // Inkling2 / Inkling2-Loop store sliding_window_pattern as a bool/int array matching block_count.
          guard type == 9 else { throw invalid("Inkling requires a per-layer sliding-window pattern array.") }
          let element = try reader.u32(), count = try reader.u64()
          guard [UInt32(4), 5, 7].contains(element), count > 0, count <= 512 else {
            throw invalid("Invalid Inkling sliding-window pattern array.")
          }
          architectureArrays[key] = try (0..<count).map { _ in
            guard let value = try reader.value(element), value <= 1 else {
              throw invalid("Invalid Inkling sliding-window flag.")
            }
            return value
          }
        } else if [
          "inkling2.feed_forward_length", "inkling2.expert_feed_forward_length",
          "inkling2_loop.feed_forward_length", "inkling2_loop.expert_feed_forward_length",
        ].contains(key) {
          if type == 9 {
            let element = try reader.u32(), count = try reader.u64()
            guard [UInt32(4), 5, 10, 11].contains(element), count > 0, count <= 512 else {
              throw invalid("Invalid Inkling feed-forward array.")
            }
            architectureArrays[key] = try (0..<count).map { _ in
              guard let value = try reader.value(element),
                element != 5 || value <= UInt64(Int32.max), element != 11 || value <= UInt64(Int64.max),
                value > 0, value <= 1_048_576 else {
                throw invalid("Invalid Inkling feed-forward length.")
              }
              return value
            }
          } else if [UInt32(4), 5, 10, 11].contains(type), let value = try reader.value(type),
            type != 5 || value <= UInt64(Int32.max), type != 11 || value <= UInt64(Int64.max),
            value > 0, value <= 1_048_576 {
            numbers[key] = value
          } else {
            throw invalid("Invalid Inkling feed-forward length.")
          }
        } else if let limit = qwen4ExpArrayLimits[key] {
          // Only these architecture arrays are retained. Tokenizer arrays keep their existing
          // streaming validation and cannot create an unbounded metadata side table.
          if type == 9 {
            let element = try reader.u32(), count = try reader.u64()
            guard [UInt32(4), 5, 10, 11].contains(element), count <= limit else {
              throw invalid("Invalid or oversized Qwen Flash-Next metadata array: " + key)
            }
            architectureArrays[key] = try (0..<count).map { _ in
              guard let value = try reader.value(element),
                element != 5 || value <= Int32.max, element != 11 || value <= Int64.max else {
                throw invalid("Qwen Flash-Next metadata arrays require nonnegative integers.")
              }
              return value
            }
          } else if key == "qwen4exp.attention.compress_ratios", [UInt32(4), 5, 10, 11].contains(type) {
            numbers[key] = try reader.value(type)
          } else { throw invalid("Qwen Flash-Next metadata requires an integer array: " + key) }
        } else if type == 8 { strings[key] = try reader.string(limit: 1 << 20) }
        else if type == 6 { floats[key] = Double(Float(bitPattern: try reader.u32())) }
        else if type == 12 { floats[key] = Double(bitPattern: try reader.u64()) }
        else if let value = try reader.value(type) { numbers[key] = value }
        hashes[key] = Data(SHA256.hash(data: data[start..<reader.offset]))
      }
      let alignment = numbers["general.alignment", default: 32]
      guard alignment > 0, alignment <= 4096, alignment.nonzeroBitCount == 1 else { throw invalid("Invalid GGUF tensor alignment.") }
      var names = Set<String>(), spans: [(offset: UInt64, bytes: UInt64)] = [], tensorBytes: UInt64 = 0
      var tensorDimensions: [String: [UInt64]] = [:], tensorTypeCounts: [UInt32: Int] = [:]
      var tensorByteSizes: [String: UInt64] = [:]
      for _ in 0..<tensors {
        let name = try reader.string(limit: 4096)
        guard names.insert(name).inserted else { throw invalid("Duplicate GGUF tensor: " + name) }
        let rank = try reader.u32()
        guard (1...4).contains(rank) else { throw invalid("Invalid GGUF tensor rank.") }
        let dimensions = try (0..<rank).map { _ in try reader.u64() }
        if retainTensorDimensions || ["qwen", "laguna"].contains(strings["general.architecture"] ?? "") {
          tensorDimensions[name] = dimensions
        }
        let type = try reader.u32(), offset = try reader.u64()
        let bytes = dimensions.withUnsafeBufferPointer { lab_gguf_tensor_bytes(type, $0.baseAddress, $0.count) }
        guard bytes > 0, bytes <= size, offset <= size - bytes, offset.isMultiple(of: alignment), tensorBytes <= size - bytes else {
          throw invalid("GGUF tensor is truncated, misaligned or uses an unsupported quantization layout.")
        }
        tensorBytes += bytes; spans.append((offset, bytes))
        tensorByteSizes[name] = bytes
        tensorTypeCounts[type, default: 0] += 1
      }
      let start = (UInt64(reader.offset) + alignment - 1) / alignment * alignment
      // A shard with no tensors (the metadata shard of a published split set) has no data section
      // to pad: its file ends at the metadata and the next file carries the weights (row 1974).
      guard start <= size || (tensors == 0 && UInt64(reader.offset) <= size) else {
        throw invalid("GGUF tensor data is missing.")
      }
      var end: UInt64 = 0
      for span in spans.sorted(by: { $0.offset < $1.offset }) {
        guard span.offset >= end, span.offset <= size - start, span.bytes <= size - start - span.offset else {
          throw invalid("GGUF tensor data overlaps or is incomplete.")
        }
        end = span.offset + span.bytes
      }
      guard try LocalMLXModel.fileIdentity(url) == before else { throw invalid("GGUF changed during inspection.") }
      return Self(file: before, strings: strings, numbers: numbers, floats: floats,
        architectureArrays: architectureArrays,
        tensorDimensions: tensorDimensions, types: types, hashes: hashes,
        recurrentMask: recurrentMask, names: names, tensorBytes: tensorBytes,
        tensorByteSizes: tensorByteSizes, metadataBytes: reader.offset,
        tensorTypeCounts: tensorTypeCounts)
    }
  }
  private static let qwen4ExpArrayLimits: [String: UInt64] = [
    "qwen4exp.attention.compress_ratios": 512,
    "qwen4exp.ple.layers": 1,
    "qwen4exp.ple.layer_multipliers": 8,
    "qwen4exp.ple.head_offsets": 64,
    "qwen4exp.ple.head_vocab_sizes": 64,
  ]

  private struct Reader {
    let data: Data
    var offset = 0
    mutating func skip(_ count: Int) throws {
      guard count >= 0, count <= data.count - offset else { throw invalid("GGUF header is truncated or exceeds the 64 MiB metadata limit.") }
      offset += count
    }
    mutating func bytes(_ count: Int) throws -> Data {
      let start = offset; try skip(count); return data.subdata(in: start..<offset)
    }
    mutating func integer(_ count: Int) throws -> UInt64 {
      let start = offset; try skip(count)
      return (0..<count).reduce(UInt64(0)) { $0 | (UInt64(data[start + $1]) << (8 * $1)) }
    }
    mutating func u32() throws -> UInt32 { UInt32(try integer(4)) }
    mutating func u64() throws -> UInt64 { try integer(8) }
    mutating func string(limit: Int) throws -> String {
      let length = try u64()
      guard length <= limit, let value = String(data: try bytes(Int(length)), encoding: .utf8),
        !value.contains("\0") else { throw invalid("Invalid or oversized GGUF string.") }
      return value
    }
    mutating func value(_ type: UInt32, arrayElement: Bool = false) throws -> UInt64? {
      switch type {
      case 0, 1, 7: return try integer(1)
      case 2, 3: return try integer(2)
      case 4, 5: return try integer(4)
      case 6: try skip(4); return nil
      case 10, 11: return try integer(8)
      case 12: try skip(8); return nil
      case 8:
        let length = try u64()
        guard length <= 1 << 20 else { throw invalid("Oversized GGUF array string.") }
        try skip(Int(length)); return nil
      case 9:
        guard !arrayElement else { throw invalid("Nested GGUF arrays are unsupported.") }
        let element = try u32(), count = try u64()
        guard count <= 2_000_000 else { throw invalid("Oversized GGUF metadata array.") }
        for _ in 0..<count { _ = try value(element, arrayElement: true) }
        return nil
      default: throw invalid("Unknown GGUF metadata type.")
      }
    }
  }
  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}
