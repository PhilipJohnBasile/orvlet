// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation

/// The Gemma 4 expert pack (row 1975, specs/gemma4-expert-streaming-row-1975.md).
///
/// An MLX checkpoint's tensors sit at whatever byte offsets the converter wrote them. The memory-mapped
/// reader maps a tensor in place only when its offset is a multiple of its element size; a single
/// odd-sized norm vector shifts every later tensor off that boundary, and the reader then copies the
/// misaligned ones. For a streaming load that is fatal: the 13 GB of experts the store serves itself
/// would be read and copied before they are dropped, and the load would peak at a whole shard.
///
/// `NativeGemma4ExpertPack.build` rewrites a checkpoint into two safetensors files with every tensor
/// starting on a 64-byte boundary: `model-core.safetensors` (everything outside the experts) and
/// `model-experts.safetensors` (the nine expert tensors of every layer, in layer order). Tensor bytes are
/// copied unchanged, hashed while they are read and again when the written pack is read back, so a
/// pack that returns is bit-identical to its source. The index, configuration and tokenizer files are
/// carried across (APFS clones where the volume allows).
enum NativeGemma4ExpertPack {
  static let alignment = 64
  static let coreFile = "model-core.safetensors"
  static let expertsFile = "model-experts.safetensors"
  static let marker = "orvlet-gemma4-pack.json"
  /// Files carried across unchanged next to the weights.
  static let companions = [
    "config.json", "generation_config.json", "tokenizer.json", "tokenizer_config.json", "chat_template.jinja",
    "chat_template.json", "processor_config.json", "preprocessor_config.json", "special_tokens_map.json",
    "added_tokens.json", "vocab.json", "merges.txt", "tokenizer.model",
  ]

  struct Report: Codable, Sendable, Equatable {
    let source: String
    let destination: String
    let coreTensors: Int
    let expertTensors: Int
    let coreBytes: UInt64
    let expertBytes: UInt64
    let verified: Bool
  }

  private struct Entry {
    let name: String
    let dtype: String
    let shape: [Int]
    let sourceFile: String
    let sourceStart: Int
    let length: Int
  }

  /// Whether every tensor named by `names` starts at a multiple of its element size, which is what the
  /// memory-mapped reader needs to map it without a copy. Header reads only.
  static func isAligned(directory: URL, matching names: (String) -> Bool) -> Bool {
    guard let headers = try? NativeSafetensorsHeaders.all(in: directory) else { return false }
    for header in headers {
      for (name, tensor) in header.tensors where names(name) {
        let size = elementSize(tensor.dtype)
        guard size > 0, tensor.start % size == 0 else { return false }
      }
    }
    return true
  }

  static func elementSize(_ dtype: String) -> Int {
    switch dtype {
    case "U8", "I8", "BOOL", "F8_E4M3", "F8_E5M2": return 1
    case "U16", "I16", "F16", "BF16": return 2
    case "U32", "I32", "F32": return 4
    case "U64", "I64", "F64": return 8
    default: return 0
    }
  }

  /// Writes the pack for `source` into the new folder `destination` and returns what it holds. Refuses
  /// an existing destination, a source that is not a Gemma 4 expert checkpoint, and any byte that
  /// differs when the written pack is read back.
  static func build(source: URL, destination: URL, progress: (@Sendable (String) -> Void)? = nil) throws -> Report {
    let layout = try NativeGemma4ExpertStore.layout(directory: source)
    guard !FileManager.default.fileExists(atPath: destination.path) else {
      throw CoreFailure(code: "invalid_input", message: "The pack folder already exists; choose a new folder.")
    }
    let headers = try NativeSafetensorsHeaders.all(in: source)
    var core: [Entry] = [], experts: [Entry] = []
    for header in headers {
      for (name, tensor) in header.tensors {
        let entry = Entry(name: name, dtype: tensor.dtype, shape: tensor.shape, sourceFile: header.file,
          sourceStart: tensor.start, length: tensor.byteCount)
        if NativeGemma4ExpertStore.isStreamedBank(name) { experts.append(entry) } else { core.append(entry) }
      }
    }
    guard experts.count == layout.layers * NativeGemma4ExpertStore.projectionNames.count
      * NativeGemma4ExpertStore.suffixes.count else {
      throw CoreFailure(code: "invalid_model", message: "The checkpoint's expert tensors do not match its configuration.")
    }
    core.sort { $0.name < $1.name }
    experts.sort { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
    var committed = false
    defer { if !committed { try? FileManager.default.removeItem(at: destination) } }

    var weightMap: [String: String] = [:]
    var digests: [String: String] = [:]
    for (file, entries) in [(coreFile, core), (expertsFile, experts)] {
      let digestsForFile = try write(entries, to: destination.appendingPathComponent(file), source: source, progress: progress)
      for entry in entries { weightMap[entry.name] = file }
      digests.merge(digestsForFile) { first, _ in first }
    }
    // Read the written pack back and compare every tensor with the bytes hashed from the source.
    progress?("verifying the written pack")
    let written = try NativeSafetensorsHeaders.all(in: destination)
    var verified = 0
    for header in written {
      let handle = try FileHandle(forReadingFrom: destination.appendingPathComponent(header.file))
      defer { try? handle.close() }
      for (name, tensor) in header.tensors.sorted(by: { $0.value.start < $1.value.start }) {
        var hasher = SHA256()
        try handle.seek(toOffset: UInt64(tensor.start))
        var remaining = tensor.byteCount
        while remaining > 0 {
          let chunk = min(remaining, 16 << 20)
          guard let data = try handle.read(upToCount: chunk), data.count == chunk else {
            throw CoreFailure(code: "invalid_model", message: "The written pack ended early at \(name).")
          }
          hasher.update(data: data)
          remaining -= chunk
        }
        let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        guard digests[name] == digest else {
          throw CoreFailure(code: "model_changed", message: "Tensor \(name) differs between the source and the written pack.")
        }
        verified += 1
      }
    }
    guard verified == weightMap.count else {
      throw CoreFailure(code: "invalid_model", message: "The written pack holds \(verified) of \(weightMap.count) tensors.")
    }
    var index: [String: Any] = ["weight_map": weightMap]
    index["metadata"] = ["total_size": core.reduce(0) { $0 + $1.length } + experts.reduce(0) { $0 + $1.length }]
    try JSONSerialization.data(withJSONObject: index, options: [.sortedKeys])
      .write(to: destination.appendingPathComponent("model.safetensors.index.json"))
    for name in companions {
      let from = source.appendingPathComponent(name)
      guard FileManager.default.fileExists(atPath: from.path) else { continue }
      try FileManager.default.copyItem(at: from, to: destination.appendingPathComponent(name))
    }
    let report = Report(
      source: source.path, destination: destination.path, coreTensors: core.count, expertTensors: experts.count,
      coreBytes: UInt64(core.reduce(0) { $0 + $1.length }), expertBytes: UInt64(experts.reduce(0) { $0 + $1.length }),
      verified: true)
    try JSONEncoder().encode(report).write(to: destination.appendingPathComponent(marker))
    committed = true
    return report
  }

  /// Writes one safetensors file with every tensor on a 64-byte boundary and returns the SHA-256 of each
  /// tensor's bytes as read from the source.
  private static func write(_ entries: [Entry], to url: URL, source: URL, progress: (@Sendable (String) -> Void)?) throws
    -> [String: String]
  {
    var offsets: [Int] = []
    var cursor = 0
    for entry in entries {
      cursor = (cursor + alignment - 1) / alignment * alignment
      offsets.append(cursor)
      cursor += entry.length
    }
    var header: [String: Any] = ["__metadata__": ["format": "pt", "orvlet_pack": "gemma4-experts-v1"]]
    for (entry, offset) in zip(entries, offsets) {
      header[entry.name] = ["dtype": entry.dtype, "shape": entry.shape, "data_offsets": [offset, offset + entry.length]]
    }
    var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    // The data begins at 8 + header length; pad the header with spaces so that is a multiple of 64.
    let padded = ((8 + json.count) + alignment - 1) / alignment * alignment - 8
    json.append(Data(repeating: 0x20, count: padded - json.count))
    var prefix = UInt64(json.count).littleEndian
    let descriptor = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o644)
    guard descriptor >= 0 else {
      throw CoreFailure(code: "invalid_input", message: "Cannot create \(url.lastPathComponent) in the pack folder.")
    }
    defer { close(descriptor) }
    try withUnsafeBytes(of: &prefix) { try writeAll(descriptor, $0.baseAddress!, 8, at: 0) }
    try json.withUnsafeBytes { try writeAll(descriptor, $0.baseAddress!, json.count, at: 8) }
    let dataStart = 8 + json.count
    var digests: [String: String] = [:]
    var buffer = [UInt8](repeating: 0, count: 16 << 20)
    var openFiles: [String: Int32] = [:]
    defer { for descriptor in openFiles.values { close(descriptor) } }
    for (entry, offset) in zip(entries, offsets) {
      let input: Int32
      if let existing = openFiles[entry.sourceFile] { input = existing } else {
        input = open(source.appendingPathComponent(entry.sourceFile).path, O_RDONLY | O_CLOEXEC)
        guard input >= 0 else {
          throw CoreFailure(code: "invalid_input", message: "Cannot read \(entry.sourceFile) while building the pack.")
        }
        _ = fcntl(input, F_NOCACHE, 1)
        openFiles[entry.sourceFile] = input
      }
      var hasher = SHA256()
      var done = 0
      while done < entry.length {
        let count = min(buffer.count, entry.length - done)
        try buffer.withUnsafeMutableBytes { raw in
          try NativeJANGHExpertStore.read(input, offset: Int64(entry.sourceStart + done), into: raw.baseAddress!, count: count)
          hasher.update(bufferPointer: UnsafeRawBufferPointer(start: raw.baseAddress!, count: count))
          try writeAll(descriptor, raw.baseAddress!, count, at: Int64(dataStart + offset + done))
        }
        done += count
      }
      digests[entry.name] = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }
    // Extend the file to its declared length when the last tensor is empty or the tail is padding.
    let end = Int64(dataStart + cursor)
    var info = stat()
    if fstat(descriptor, &info) == 0, info.st_size < end { _ = ftruncate(descriptor, off_t(end)) }
    guard fsync(descriptor) == 0 else {
      throw CoreFailure(code: "invalid_input", message: "Cannot flush \(url.lastPathComponent).")
    }
    progress?("wrote \(url.lastPathComponent): \(entries.count) tensors, \(cursor) bytes")
    return digests
  }

  private static func writeAll(_ descriptor: Int32, _ bytes: UnsafeRawPointer, _ count: Int, at offset: Int64) throws {
    var done = 0
    while done < count {
      let result = pwrite(descriptor, bytes + done, count - done, off_t(offset + Int64(done)))
      if result < 0, errno == EINTR { continue }
      guard result > 0 else {
        throw CoreFailure(code: "invalid_input", message: "Writing the pack failed (errno \(errno)); is the volume full?")
      }
      done += result
    }
  }
}

/// `orvlet-engine gemma4-pack --model <checkpoint folder> --out <new pack folder>`
/// (specs/gemma4-expert-streaming-row-1975.md). Prints the pack report as one JSON object.
enum EngineGemma4PackCommand {
  static let usage = "Usage: orvlet-engine gemma4-pack --model <MLX-quantized Gemma 4 folder> --out <new pack folder>"

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    var model: String?, out: String?
    var index = 0
    while index < arguments.count {
      switch arguments[index] {
      case "--model": index += 1; model = index < arguments.count ? arguments[index] : nil
      case "--out": index += 1; out = index < arguments.count ? arguments[index] : nil
      case "--help", "-h": write(usage); return 0
      default:
        write("{\"object\":\"orvlet.gemma4-pack\",\"error\":\"invalid_input\",\"message\":\"Unknown argument.\"}")
        return 1
      }
      index += 1
    }
    guard let model, let out else {
      write("{\"object\":\"orvlet.gemma4-pack\",\"error\":\"invalid_input\",\"message\":\"gemma4-pack needs --model and --out.\"}")
      return 1
    }
    do {
      let report = try NativeGemma4ExpertPack.build(
        source: URL(fileURLWithPath: model, isDirectory: true).standardizedFileURL,
        destination: URL(fileURLWithPath: out, isDirectory: true).standardizedFileURL
      ) { FileHandle.standardError.write(Data(("orvlet-engine: gemma4-pack: " + $0 + "\n").utf8)) }
      let encoded = try JSONEncoder().encode(report)
      write(String(decoding: encoded, as: UTF8.self))
      return 0
    } catch {
      let failure = error as? CoreFailure
      write("{\"object\":\"orvlet.gemma4-pack\",\"error\":\"\(failure?.code ?? "failed")\","
        + "\"message\":\"\((failure?.message ?? error.localizedDescription).replacingOccurrences(of: "\"", with: "'"))\"}")
      return 1
    }
  }
}
