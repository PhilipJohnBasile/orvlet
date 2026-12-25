// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import MLX
import MLXLMCommon

/// Content-keyed KV blocks in the cold prompt-cache tier (row 2237,
/// specs/orvlet-engine-cache-and-reasoning.md, "Shared cold KV blocks").
///
/// A conversation's second turn extends the first turn's token sequence. The earlier cold tier
/// wrote a whole new snapshot for every save, so turn 2 rewrote every key/value byte of turn 1
/// even though those blocks were unchanged. This store cuts the plain key/value layers into fixed
/// token blocks (512 tokens), names each block file by a digest of the model/cache identity and the
/// block's own token ids, and writes only blocks that do not exist yet. A snapshot becomes a small
/// manifest (a metadata-only safetensors file) pointing at the block files.
///
/// Hybrid models (Qwen3.5/3.6, Qwen3.8) keep a recurrent state in `MambaCache` layers whose state
/// cannot be cut along the token axis. Those layers are written once per snapshot into one small
/// carrier file (the existing `NativeCachePersistenceCodec` carrier format, uncompressed), named by
/// the same identity and token sequence; the key/value layers still share content-keyed blocks.
/// A restore concatenates the key/value blocks, decodes the carrier layers and reads the prompt
/// boundary from the carrier (or from the last block for a plain key/value cache).
///
/// Only caches whose layers are plain `KVCacheSimple`, `MambaCache` or plain `ArraysCache` take this
/// path. Paged, quantized, sealed, compressed and other model-owned caches keep the existing whole
/// snapshot, so no other layout is reinterpreted.
enum NativeColdKVBlocks {
  static let manifestKey = "orvlet.coldBlocks"
  static let carrierKey = "orvlet.coldCarrier"
  static let format = "cold-kv-blocks-1"
  static let blockTokens = 512
  static let folderName = "blocks"

  struct Manifest: Codable, Equatable, Sendable {
    let format: String
    let identity: String
    let layers: Int
    let tokens: Int
    let blockTokens: Int
    let blocks: [Block]
    /// One entry per layer, in model order: "kv" for a sliced key/value layer, "carrier" for a
    /// recurrent layer carried whole. Absent in a v1 manifest (every layer is "kv").
    var layerKinds: [String]? = nil
    /// The recurrent-layer carrier file that holds the non-sliceable layers and the boundary state.
    var carrier: Carrier? = nil
    /// Optional content-keyed interior chunk carriers (e.g. trailing complete grid chunk and
    /// `sys+tools` structural pin) so Turn-2 `gen_prompt` appends hit after restart/eviction.
    var checkpointCarriers: [CheckpointCarrier]? = nil

    struct Block: Codable, Equatable, Sendable {
      let hash: String
      let tokens: Int
      let bytes: UInt64
    }

    struct Carrier: Codable, Equatable, Sendable {
      let hash: String
      let layers: Int
      let bytes: UInt64
    }

    struct CheckpointCarrier: Codable, Equatable, Sendable {
      let position: Int
      let hash: String
      let layers: Int
      let bytes: UInt64
    }
  }

  struct WriteResult: Equatable, Sendable {
    /// Bytes actually written this save (new blocks and carrier plus the manifest).
    let bytesWritten: UInt64
    let manifestBytes: UInt64
    let blocks: Int
    let reusedBlocks: Int
    let totalBytes: UInt64
  }

  /// Whether every layer is a cache this store can describe: a plain key/value layer it can cut
  /// along the token axis, or a recurrent layer `NativeCachePersistenceCodec` can carry whole.
  static func isEligible(_ cache: [KVCache]) -> Bool {
    !cache.isEmpty && cache.allSatisfy { layer in
      if type(of: layer) == KVCacheSimple.self {
        return layer.state.count == 2 && layer.state.allSatisfy { $0.ndim == 4 }
      }
      return isCarrierLayer(layer)
    }
  }

  /// Recurrent layers a hybrid model owns: MambaCache or a plain ArraysCache. Rotating and other
  /// windowed key/value caches are deliberately excluded, because their state is not a prefix slice.
  static func isCarrierLayer(_ layer: KVCache) -> Bool {
    // MambaCache carries the recurrent state of a hybrid model's linear-attention layers. A plain
    // ArraysCache is not admitted: its slots may be windowed or model-owned and have no token prefix
    // semantics this store can name.
    type(of: layer) == MambaCache.self
  }

  /// The block folder shared by every snapshot in this cold-tier directory. It is a sibling of the
  /// snapshot folder, so the store's own file listing, quotas and expiry never see block files.
  static func folder(for snapshot: URL) -> URL {
    snapshot.deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent(folderName, isDirectory: true)
  }

  /// Writes a snapshot as shared blocks plus a metadata-only manifest. `metadata` is the snapshot's
  /// user metadata (metadata-only reads keep working); `state` is the prompt boundary and travels
  /// in the last block (plain key/value caches) or in the recurrent carrier.
  static func write(
    cache: [KVCache], tokens: [Int], identity: String, metadata: [String: String],
    state: LMOutput.State?,
    extraCarriers: [(position: Int, caches: [KVCache])] = [],
    to url: URL
  ) throws -> WriteResult {
    guard isEligible(cache), !tokens.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "This cache has no shareable key/value blocks.")
    }
    let kinds = cache.map { isCarrierLayer($0) ? "carrier" : "kv" }
    let kvIndices = kinds.indices.filter { kinds[$0] == "kv" }
    let carrierIndices = kinds.indices.filter { kinds[$0] == "carrier" }
    let kvStates = try kvIndices.map { index -> [MLXArray] in
      let state = cache[index].state
      guard state.count == 2, state[0].dim(2) == tokens.count, state[1].dim(2) == tokens.count else {
        throw CoreFailure(code: "invalid_input", message: "The cache and its token sequence disagree.")
      }
      return state
    }
    let directory = folder(for: url)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var manifestBlocks: [Manifest.Block] = []
    var written: UInt64 = 0
    var reused = 0
    for start in stride(from: 0, to: tokens.count, by: blockTokens) {
      let end = min(start + blockTokens, tokens.count)
      let blockIDs = Array(tokens[start..<end])
      let hash = digest(identity: identity, tokens: blockIDs, states: kvStates)
      let file = directory.appendingPathComponent(hash + ".safetensors")
      var bytes = fileSize(file)
      if bytes == 0 {
        var blockCaches: [KVCache] = []
        for layer in kvStates {
          let block = KVCacheSimple()
          block.state = [layer[0][0..., 0..., start..<end, 0...], layer[1][0..., 0..., start..<end, 0...]]
          blockCaches.append(block)
        }
        let temporary = directory.appendingPathComponent(".\(hash).\(UUID().uuidString).partial.safetensors")
        try NativeColdKVStoragePolicy.savePromptCacheNoCache(url: temporary, cache: blockCaches,
          metadata: ["orvlet.coldBlockFormat": format],
          state: end == tokens.count && carrierIndices.isEmpty ? state : nil,
          scope: "cold-kv-block-write")
        try FileManager.default.moveItem(at: temporary, to: file)
        bytes = fileSize(file)
        guard bytes > 0 else {
          throw CoreFailure(code: "io", message: "A cold KV block could not be written.")
        }
        written &+= bytes
      } else {
        reused += 1
      }
      manifestBlocks.append(Manifest.Block(hash: hash, tokens: blockIDs.count, bytes: bytes))
    }
    var carrier: Manifest.Carrier?
    if !carrierIndices.isEmpty {
      let carrierCaches = carrierIndices.map { cache[$0] }
      let carrierHash = carrierDigest(identity: identity, tokens: tokens, caches: carrierCaches)
      let file = directory.appendingPathComponent(carrierHash + ".carrier.safetensors")
      var bytes = fileSize(file)
      if bytes == 0 {
        let (carriers, codecMetadata) = try NativeCachePersistenceCodec.encode(carrierCaches, compression: .none)
        var carrierMetadata = codecMetadata
        carrierMetadata[carrierKey] = "1"
        let temporary = directory.appendingPathComponent(".\(carrierHash).\(UUID().uuidString).partial.safetensors")
        try NativeColdKVStoragePolicy.savePromptCacheNoCache(url: temporary, cache: carriers,
          metadata: carrierMetadata, state: state, scope: "cold-kv-carrier-write")
        try FileManager.default.moveItem(at: temporary, to: file)
        bytes = fileSize(file)
        guard bytes > 0 else {
          throw CoreFailure(code: "io", message: "A cold recurrent carrier could not be written.")
        }
        written &+= bytes
      }
      carrier = Manifest.Carrier(hash: carrierHash, layers: carrierCaches.count, bytes: bytes)
    }
    var writtenCheckpointCarriers: [Manifest.CheckpointCarrier] = []
    if !carrierIndices.isEmpty, !extraCarriers.isEmpty {
      for extra in extraCarriers where extra.position > 0 && extra.position < tokens.count
        && extra.caches.count == carrierIndices.count
        && extra.caches.allSatisfy(isCarrierLayer) {
        let prefixTokens = Array(tokens.prefix(extra.position))
        let extraHash = carrierDigest(identity: identity, tokens: prefixTokens, caches: extra.caches)
        let file = directory.appendingPathComponent(extraHash + ".carrier.safetensors")
        var bytes = fileSize(file)
        if bytes == 0 {
          let (carriers, codecMetadata) = try NativeCachePersistenceCodec.encode(extra.caches, compression: .none)
          var carrierMetadata = codecMetadata
          carrierMetadata[carrierKey] = "1"
          let temporary = directory.appendingPathComponent(".\(extraHash).\(UUID().uuidString).partial.safetensors")
          try NativeColdKVStoragePolicy.savePromptCacheNoCache(url: temporary, cache: carriers,
            metadata: carrierMetadata, state: nil, scope: "cold-kv-checkpoint-carrier-write")
          try FileManager.default.moveItem(at: temporary, to: file)
          bytes = fileSize(file)
          guard bytes > 0 else {
            throw CoreFailure(code: "io", message: "A cold recurrent checkpoint carrier could not be written.")
          }
          written &+= bytes
        }
        writtenCheckpointCarriers.append(
          Manifest.CheckpointCarrier(position: extra.position, hash: extraHash, layers: extra.caches.count, bytes: bytes))
      }
      writtenCheckpointCarriers.sort { $0.position < $1.position }
    }
    let manifest = Manifest(
      format: format, identity: identity, layers: cache.count, tokens: tokens.count,
      blockTokens: blockTokens, blocks: manifestBlocks, layerKinds: kinds, carrier: carrier,
      checkpointCarriers: writtenCheckpointCarriers.isEmpty ? nil : writtenCheckpointCarriers)
    let encoded = try JSONEncoder().encode(manifest)
    guard encoded.count <= 4 << 20 else {
      throw CoreFailure(code: "invalid_input", message: "The cold KV block manifest is too large.")
    }
    var merged: [String: String] = [:]
    // The prompt-cache metadata convention: user metadata is carried with a "1." prefix.
    for (key, value) in metadata { merged["1." + key] = value }
    merged["1." + manifestKey] = String(decoding: encoded, as: UTF8.self)
    let temporary = url.deletingLastPathComponent()
      .appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).partial.safetensors")
    try MLX.save(arrays: [:], metadata: merged, url: temporary)
    guard rename(temporary.path, url.path) == 0 else {
      try? FileManager.default.removeItem(at: temporary)
      throw CoreFailure(code: "io", message: "The cold KV block manifest could not be replaced.")
    }
    let manifestBytes = fileSize(url)
    let extraTotalBytes = writtenCheckpointCarriers.reduce(UInt64(0)) { $0 + $1.bytes }
    return WriteResult(
      bytesWritten: written + manifestBytes, manifestBytes: manifestBytes, blocks: manifestBlocks.count,
      reusedBlocks: reused,
      totalBytes: manifestBlocks.reduce(manifestBytes + (carrier?.bytes ?? 0) + extraTotalBytes) { $0 + $1.bytes })
  }

  /// Rebuilds the caches, prompt-boundary state, and optional interior checkpoint carriers from a
  /// block manifest, or nil when the metadata is not one.
  static func restore(url: URL, metadata: [String: String]) throws -> (
    cache: [KVCache], state: LMOutput.State?, checkpointCarriers: [(position: Int, caches: [KVCache])]
  )? {
    guard let raw = metadata[manifestKey] else { return nil }
    guard let data = raw.data(using: .utf8), data.count <= 4 << 20,
      let manifest = try? JSONDecoder().decode(Manifest.self, from: data),
      manifest.format == format, manifest.layers > 0, manifest.tokens > 0,
      manifest.blockTokens == blockTokens,
      manifest.blocks.reduce(0, { $0 + $1.tokens }) == manifest.tokens,
      manifest.blocks.allSatisfy({ $0.tokens > 0 && $0.tokens <= blockTokens && isDigest($0.hash) })
    else { throw CoreFailure(code: "invalid_model", message: "The cold KV block manifest is invalid.") }
    let kinds = manifest.layerKinds ?? Array(repeating: "kv", count: manifest.layers)
    guard kinds.count == manifest.layers, kinds.allSatisfy({ $0 == "kv" || $0 == "carrier" }) else {
      throw CoreFailure(code: "invalid_model", message: "The cold KV block manifest has an invalid layer map.")
    }
    let kvIndices = kinds.indices.filter { kinds[$0] == "kv" }
    let carrierIndices = kinds.indices.filter { kinds[$0] == "carrier" }
    guard carrierIndices.isEmpty == (manifest.carrier == nil) else {
      throw CoreFailure(code: "invalid_model", message: "The cold KV block manifest carrier disagrees with its layer map.")
    }
    let directory = folder(for: url)
    var slices: [[(MLXArray, MLXArray)]] = Array(repeating: [], count: kvIndices.count)
    var state: LMOutput.State?
    for (index, block) in manifest.blocks.enumerated() {
      let snapshot = try NativeColdKVStoragePolicy.loadPromptCacheSnapshotNoCache(
        url: directory.appendingPathComponent(block.hash + ".safetensors"), scope: "cold-kv-block-read")
      guard snapshot.cache.count == kvIndices.count else {
        throw CoreFailure(code: "invalid_model", message: "A cold KV block does not match its manifest.")
      }
      if index == manifest.blocks.count - 1, carrierIndices.isEmpty { state = snapshot.state }
      for (layer, cache) in snapshot.cache.enumerated() {
        let arrays = cache.state
        guard arrays.count == 2, arrays[0].dim(2) == block.tokens, arrays[1].dim(2) == block.tokens else {
          throw CoreFailure(code: "invalid_model", message: "A cold KV block has the wrong shape.")
        }
        slices[layer].append((arrays[0], arrays[1]))
      }
    }
    var kvCaches: [KVCache] = []
    for layer in slices {
      guard let first = layer.first else { return nil }
      let keys = layer.count == 1 ? first.0 : concatenated(layer.map(\.0), axis: 2)
      let values = layer.count == 1 ? first.1 : concatenated(layer.map(\.1), axis: 2)
      let cache = KVCacheSimple()
      cache.state = [keys, values]
      guard cache.offset == manifest.tokens else {
        throw CoreFailure(code: "invalid_model", message: "A restored cold KV cache has the wrong token count.")
      }
      kvCaches.append(cache)
    }
    var carriers: [KVCache] = []
    if let carrier = manifest.carrier {
      guard carrier.layers == carrierIndices.count, isDigest(carrier.hash) else {
        throw CoreFailure(code: "invalid_model", message: "The cold recurrent carrier does not match its manifest.")
      }
      let file = directory.appendingPathComponent(carrier.hash + ".carrier.safetensors")
      let carrierMetadata = PromptCacheSlots.readMetadata(file)
      guard carrierMetadata[carrierKey] == "1" else {
        throw CoreFailure(code: "invalid_model", message: "The cold recurrent carrier is missing.")
      }
      let snapshot = try NativeColdKVStoragePolicy.loadPromptCacheSnapshotNoCache(
        url: file, scope: "cold-kv-carrier-read")
      guard snapshot.cache.count == carrier.layers else {
        throw CoreFailure(code: "invalid_model", message: "The cold recurrent carrier does not match its layer count.")
      }
      carriers = try NativeCachePersistenceCodec.decode(
        snapshot.cache, metadata: carrierMetadata, compression: .none, expectedLayout: nil)
      state = snapshot.state
    }
    var restoredCheckpointCarriers: [(position: Int, caches: [KVCache])] = []
    if let extras = manifest.checkpointCarriers, !carrierIndices.isEmpty {
      for extra in extras where extra.position > 0 && extra.position < manifest.tokens
        && extra.layers == carrierIndices.count && isDigest(extra.hash) {
        let file = directory.appendingPathComponent(extra.hash + ".carrier.safetensors")
        let carrierMetadata = PromptCacheSlots.readMetadata(file)
        guard carrierMetadata[carrierKey] == "1" else { continue }
        guard let snapshot = try? NativeColdKVStoragePolicy.loadPromptCacheSnapshotNoCache(
          url: file, scope: "cold-kv-checkpoint-carrier-read"),
          snapshot.cache.count == extra.layers,
          let decoded = try? NativeCachePersistenceCodec.decode(
            snapshot.cache, metadata: carrierMetadata, compression: .none, expectedLayout: nil) else { continue }
        restoredCheckpointCarriers.append((extra.position, decoded))
      }
      restoredCheckpointCarriers.sort { $0.position < $1.position }
    }
    var caches: [KVCache] = []
    var kvCursor = 0
    var carrierCursor = 0
    for kind in kinds {
      if kind == "kv" {
        guard kvCursor < kvCaches.count else { return nil }
        caches.append(kvCaches[kvCursor])
        kvCursor += 1
      } else {
        guard carrierCursor < carriers.count else { return nil }
        caches.append(carriers[carrierCursor])
        carrierCursor += 1
      }
    }
    guard kvCursor == kvCaches.count, carrierCursor == carriers.count else { return nil }
    return (caches, state, restoredCheckpointCarriers)
  }

  /// Deletes block and carrier files no snapshot manifest in `snapshotFolder` references (row 2237
  /// cold-tier garbage collection). Returns how many were removed.
  @discardableResult
  static func removeUnreferencedBlocks(in snapshotFolder: URL) -> Int {
    let directory = snapshotFolder.deletingLastPathComponent()
      .appendingPathComponent(folderName, isDirectory: true)
    let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
    guard !files.isEmpty else { return 0 }
    var referenced = Set<String>()
    let manifests = (try? FileManager.default.contentsOfDirectory(at: snapshotFolder, includingPropertiesForKeys: nil)) ?? []
    for url in manifests where url.pathExtension == "safetensors" {
      guard let raw = PromptCacheSlots.readMetadata(url)[manifestKey], let data = raw.data(using: .utf8),
        let manifest = try? JSONDecoder().decode(Manifest.self, from: data)
      else { continue }
      referenced.formUnion(manifest.blocks.map(\.hash))
      if let carrier = manifest.carrier { referenced.insert(carrier.hash) }
      if let extras = manifest.checkpointCarriers { referenced.formUnion(extras.map(\.hash)) }
    }
    var removed = 0
    for file in files where file.pathExtension == "safetensors" {
      // Block files are named "<hash>.safetensors"; carriers "<hash>.carrier.safetensors".
      let name = file.lastPathComponent
      let hash = name.hasSuffix(".carrier.safetensors")
        ? String(name.dropLast(".carrier.safetensors".count))
        : file.deletingPathExtension().lastPathComponent
      guard !referenced.contains(hash) else { continue }
      if (try? FileManager.default.removeItem(at: file)) != nil { removed += 1 }
    }
    return removed
  }

  /// Model/cache identity plus the block's own token ids and per-layer geometry. Equal prefixes in
  /// two conversations of the same model share a block; a different model never does.
  private static func digest(identity: String, tokens: [Int], states: [[MLXArray]]) -> String {
    var hasher = SHA256()
    hasher.update(data: Data((format + "\u{0}" + identity + "\u{0}").utf8))
    for token in tokens { hasher.update(data: Data("\(token),".utf8)) }
    for layer in states {
      // Geometry without the token axis: equal token blocks in two turns must hash equal.
      let geometry = layer.map { "\($0.dim(0))x\($0.dim(1))xD\($0.dim(3)):\($0.dtype)" }
        .joined(separator: "|")
      hasher.update(data: Data(("\u{0}" + geometry).utf8))
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  /// A recurrent layer's state is a function of the model and the whole token prefix, so the token
  /// sequence plus each layer's identity tag names the carrier. A different model, cache layout or
  /// prefix never reuses it.
  private static func carrierDigest(identity: String, tokens: [Int], caches: [KVCache]) -> String {
    var hasher = SHA256()
    hasher.update(data: Data(("carrier-1\u{0}" + format + "\u{0}" + identity + "\u{0}").utf8))
    for token in tokens { hasher.update(data: Data("\(token),".utf8)) }
    for cache in caches {
      let tag = (try? NativeCachePersistenceCodec.layoutTag(cache)) ?? "unknown"
      let geometry = cache.state.map { "\($0.shape):\($0.dtype)" }.joined(separator: "|")
      hasher.update(data: Data(("\u{0}" + tag + "\u{0}" + geometry).utf8))
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private static func isDigest(_ value: String) -> Bool {
    value.count == 64 && value.allSatisfy { $0.isHexDigit }
  }

  private static func fileSize(_ url: URL) -> UInt64 {
    guard let values = try? url.resourceValues(forKeys: [.fileSizeKey]), let size = values.fileSize, size > 0
    else { return 0 }
    return UInt64(size)
  }
}
