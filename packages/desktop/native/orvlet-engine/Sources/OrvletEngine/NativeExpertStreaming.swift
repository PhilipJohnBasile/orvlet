// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation

/// Admission of mixture-of-experts packs that do not fit the resident budget (row 1269,
/// specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "Beyond the resident budget").
/// Mapped banks alone do not stream: Metal keeps a no-copy buffer's pages wired once the GPU used
/// it. A streaming load therefore reserves dense weights in full plus a working-set floor of the
/// experts, and `NativeJANGHExpertStore` serves the experts from SSD within that floor.
enum NativeExpertStreaming {
  /// Fraction of routed-expert bytes reserved when streaming. Top-8 of 256
  /// experts touches ~3% per token; a quarter keeps prompt-wide working sets hot.
  static let workingSetFraction: UInt64 = 4

  /// Kept free beyond the context's turn estimate when the expert cache takes the rest of the
  /// budget (row 1547), for request scratch the estimate does not price.
  static let turnMarginBytes: UInt64 = 2 << 30

  static func isRoutedExpertTensor(_ name: String) -> Bool {
    name.contains(".switch_mlp.") || name.contains(".mlp.experts.") || name.contains(".ffn.experts.")
      || NativeGemma4ExpertStore.isStreamedBank(name)
  }

  /// Bytes of routed-expert tensors from safetensors headers only (no weight reads).
  static func streamableBytes(directory: URL) -> UInt64 {
    guard let headers = try? NativeJANGHSafetensorsHeaders(directory: directory).headers else { return 0 }
    var total: UInt64 = 0
    for (name, header) in headers where isRoutedExpertTensor(name) && header.end > header.start {
      total &+= UInt64(header.end - header.start)
    }
    return total
  }

  /// How a checkpoint's configuration declares its routed experts. A checkpoint published without a safetensors
  /// index (the Flint build) has no tensor map to count, but it still has routed experts, and the refusal must not
  /// say otherwise.
  struct RoutedExpertDeclaration: Sendable, Equatable {
    let count: Int
    let topK: Int?

    /// "256 routed experts", the phrase a refusal names.
    var summary: String { "\(count) routed experts" }
  }

  static func routedExpertDeclaration(directory: URL) -> RoutedExpertDeclaration? {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    let text = root["text_config"] as? [String: Any]
    func value(_ keys: [String]) -> Int? {
      for key in keys {
        if let number = (text?[key] ?? root[key]) as? Int, number > 0 { return number }
      }
      return nil
    }
    guard let count = value(["num_experts", "num_local_experts", "n_routed_experts", "moe_num_experts"]), count > 1
    else { return nil }
    let topK = value(["num_experts_per_tok", "num_experts_per_token", "moe_top_k", "top_k_experts"])
    return RoutedExpertDeclaration(count: count, topK: topK)
  }

  static func declaresRoutedExperts(directory: URL) -> Bool {
    routedExpertDeclaration(directory: directory) != nil
  }

  /// The resident weight bytes to reserve when the whole pack does not fit.
  static func streamingWeightBytes(weights: UInt64, streamable: UInt64) -> UInt64 {
    let expert = min(streamable, weights)
    return (weights - expert) + expert / workingSetFraction
  }

  /// Said when a model without routed experts does not fit: nothing in it can page from SSD
  /// (specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "Beyond the resident budget").
  static let denseRefusalAdvice =
    "A model can load beyond the memory budget only by streaming routed experts from SSD (Naive-N0.5 JANGH packs); this model has no routed experts. Raise the memory budget, unload another model or choose a smaller model."

  /// Said when a mixture-of-experts model does not fit and its experts are not ones the bounded
  /// store (`NativeJANGHExpertStore`) can serve: mapped banks the GPU reads stay wired in full.
  static let unsupportedExpertsAdvice =
    "Streaming routed experts from SSD beyond the memory budget is supported for Naive-N0.5 JANGH packs only; this model must fit in the budget. Raise the memory budget, unload another model or choose a smaller model."

  /// The refusal for a model whose configuration declares routed experts. It names their count, so a
  /// mixture of experts is never reported as a dense model, and says where SSD streaming is available
  /// (Naive-N0.5 JANGH packs, row 1269) instead of claiming the model has none.
  static func expertsRefusalAdvice(for declaration: RoutedExpertDeclaration) -> String {
    "This model has \(declaration.summary); streaming routed experts from SSD beyond the memory budget is supported for Naive-N0.5 JANGH packs only, so this pack must fit in the budget. Raise the memory budget, unload another model or choose a smaller model."
  }

  /// The advice for a checkpoint folder: names its routed experts when its configuration declares
  /// them, otherwise says that it has none.
  static func refusalAdvice(directory: URL) -> String {
    if NativeGemma4ExpertStore.supports(directory: directory), !NativeGemma4ExpertStore.streams(directory: directory) {
      return NativeGemma4ExpertStore.packAdvice
    }
    return routedExpertDeclaration(directory: directory).map(expertsRefusalAdvice(for:)) ?? denseRefusalAdvice
  }
}

/// How the loaded local model's weights were admitted (row 1269). `resident` reserved every weight
/// byte; `streaming-routed-experts` reserved the dense weights and a working-set floor of the
/// routed experts, and the remaining expert pages are clean, file-backed and page from the mapped
/// files on demand.
struct NativeWeightResidency: Codable, Sendable, Equatable {
  static let resident = "resident"
  static let streamingRoutedExperts = "streaming-routed-experts"
  let mode: String
  let weightsBytes: UInt64
  let reservedWeightBytes: UInt64
  let streamableExpertBytes: UInt64
}

/// This process's cumulative storage reads and page-ins (`proc_pid_rusage`), so a client can bound
/// the I/O a turn caused while routed experts stream from SSD (row 1269). Nil when the kernel
/// does not answer.
enum EngineProcessIO {
  struct Counters: Codable, Sendable, Equatable {
    let diskReadBytes: UInt64
    let pageIns: UInt64
  }

  static func current() -> Counters? {
    var info = rusage_info_v4()
    let result = withUnsafeMutablePointer(to: &info) { pointer in
      pointer.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) {
        proc_pid_rusage(getpid(), RUSAGE_INFO_V4, $0)
      }
    }
    guard result == 0 else { return nil }
    return Counters(diskReadBytes: info.ri_diskio_bytesread, pageIns: info.ri_pageins)
  }
}

/// Persisted model identity digests keyed by every file's name, path, size,
/// inode and modification time — the same standard `LocalMLXModel.validate()`
/// enforces before a load. Unchanged files reuse their digest instead of
/// re-reading every weight byte.
///
/// The file lives in `<home>/Library/Caches/orvlet-engine/model-identities-v1.json`, where home is
/// the engine's configured `home`, else `HOME` (`EngineUserDirectories`), so an isolated home never
/// writes the account's real caches (specs/orvlet-engine-user-directories.md).
final class LocalMLXIdentityCache: @unchecked Sendable {
  static let shared = LocalMLXIdentityCache(caches: EngineUserDirectories.caches())
  static let relativePath = "orvlet-engine/model-identities-v1.json"
  private let lock = NSLock()
  private var entries: [String: String]
  private var url: URL

  init(caches: URL) {
    url = caches.appendingPathComponent(Self.relativePath)
    entries = Self.read(url)
  }

  /// The JSON file this cache reads and writes.
  var fileURL: URL { lock.withLock { url } }

  /// Points the cache at `<home>/Library/Caches` for the engine's configured home. A different
  /// folder starts from that folder's own file; nothing is copied between homes.
  func use(home: String?) {
    let next = EngineUserDirectories.caches(configured: home).appendingPathComponent(Self.relativePath)
    lock.withLock {
      guard next != url else { return }
      url = next
      entries = Self.read(next)
    }
  }

  private static func read(_ url: URL) -> [String: String] {
    guard let data = try? Data(contentsOf: url),
      let decoded = try? JSONDecoder().decode([String: String].self, from: data), decoded.count <= 4096
    else { return [:] }
    return decoded
  }

  static func key(_ files: [LocalMLXModel.FileIdentity]) -> String {
    var hasher = SHA256()
    for file in files {
      let line = "\(file.name)\u{0}\(file.path)\u{0}\(file.size)\u{0}\(file.inode)\u{0}"
        + "\(file.modified.timeIntervalSince1970.bitPattern)\n"
      hasher.update(data: Data(line.utf8))
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  func lookup(_ key: String) -> String? {
    lock.withLock { entries[key] }
  }

  func store(_ key: String, identity: String) {
    let (snapshot, url): ([String: String], URL) = lock.withLock {
      if entries.count >= 4096 { entries.removeAll() }
      entries[key] = identity
      return (entries, self.url)
    }
    try? FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    if let data = try? JSONEncoder().encode(snapshot) {
      try? data.write(to: url, options: .atomic)
    }
  }
}
