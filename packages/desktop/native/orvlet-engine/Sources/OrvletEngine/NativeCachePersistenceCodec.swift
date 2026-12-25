// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Carries model-owned caches (deepseek_v4, naive_n05_flash, glm5_next, qwen4_exp and the recurrent
/// layers of their hybrids) through the existing prompt-cache snapshot format, optionally with 8-bit
/// affine cold compression (specs/orvlet-engine-cache-and-reasoning.md, "Model-owned caches in cold
/// snapshots").
///
/// The pinned serializer only knows upstream cache classes and labels any other cache "KVCache".
/// Each layer is therefore written as an upstream `ArraysCache` carrier whose arrays are the layer's
/// own state (or its quantized triples), described by one `orvlet.cache.<layer>` metadata entry. A
/// snapshot made only of full-precision `KVCacheSimple` layers without compression keeps the
/// original layout byte for byte. Decoding validates every identity tag and geometry before any
/// model cache setter (several of which trap on bad input) runs; a mismatch throws and installs nothing.
enum NativeCachePersistenceCodec {
  static let version = "1"
  static let codecKey = "orvlet.cacheCodec"
  static let compressionKey = "orvlet.coldCompression"
  static let layerKeyPrefix = "orvlet.cache."
  static let maximumLayers = 1024
  static let maximumArraysPerLayer = 32

  enum Compression: String, Sendable, Equatable {
    /// Arrays are stored exactly as the live cache holds them.
    case none
    /// Large KV and compressed-pool tensors are stored as MLX 8-bit affine (`quantized`) triples
    /// and dequantized on restore. Indexer, gate, buffer and recurrent arrays stay exact.
    case affine8
  }

  struct Failure: Error, CustomStringConvertible {
    let description: String
  }

  private struct ArrayEncoding: Codable, Equatable {
    /// "raw" (one carrier array), "q8" (weights, scales, biases) or "absent" (nil slot).
    var e: String
    var g: Int?
    var dt: String?
    var s: [Int]?
  }

  private struct LayerDescriptor: Codable, Equatable {
    var kind: String
    var tag: String
    var offset: Int
    var meta: [String]
    var arrays: [ArrayEncoding]
  }

  private static let quantizeMinimumElements = 256

  // MARK: - Identity

  /// The identity tag of one layer: its class and every geometry value fixed at construction.
  static func layoutTag(_ cache: KVCache) throws -> String {
    switch cache {
    case let c as NativeDeepseekV4Cache:
      if let snap = c.snap {
        return ["dsv4_snap_v1", String(snap.kvLoraRank), String(snap.qkRopeHeadDim),
          String(snap.precision.keyBits), String(snap.valueBits), snap.valueQuantMode.rawValue,
          String(snap.groupSize), String(c.compressRatio), String(c.slidingWindow)].joined(separator: ":")
      }
      return "dsv4_cache_v1:cr=\(c.compressRatio):sw=\(c.slidingWindow)"
    case let c as NativeNaiveN05Cache: return c.diskCacheStateIdentifier
    case is NativeGlm5NextIndexedCache: return NativeGlm5NextIndexedCache.identifier
    case is NativeQwen4ExpQSACache: return NativeQwen4ExpQSACache.identifier
    case is NativeQwen4ExpPLECache: return NativeQwen4ExpPLECache.identifier
    case let c as NativeAsymmetricKVCache:
      // Row 2143: the precision, value mode and rotation seed fix the cache's storage layout;
      // headDim and the committed offset are data, not identity.
      return "asym_kv:k=\(c.keyBits):v=\(c.valueBits):\(c.valueQuantMode.rawValue):g=\(c.groupSize):rot=\(c.rotationSeed)"
    default: break
    }
    if type(of: cache) == KVCacheSimple.self { return "KVCacheSimple" }
    if let rotating = cache as? RotatingKVCache, type(of: cache) == RotatingKVCache.self {
      return "RotatingKVCache:max=\(rotating.maxSize ?? 0):keep=\(rotating.metaState.first ?? "")"
    }
    if type(of: cache) == MambaCache.self { return "MambaCache" }
    if let arrays = cache as? ArraysCache, type(of: cache) == ArraysCache.self {
      return "ArraysCache:\(arrays.metaState.first ?? "")"
    }
    throw Failure(description: "This cache type has no reviewed cold-snapshot layout.")
  }

  static func layout(_ cache: [KVCache]) throws -> [String] { try cache.map(layoutTag) }

  /// True when the snapshot can use the original upstream layout unchanged.
  static func isPassthrough(_ cache: [KVCache], compression: Compression) -> Bool {
    compression == .none && !cache.isEmpty && cache.allSatisfy { type(of: $0) == KVCacheSimple.self }
  }

  // MARK: - Encode

  /// Carrier caches and the metadata entries that describe them. The caller merges the metadata
  /// into the snapshot's user metadata before serialization (and sealing).
  static func encode(_ cache: [KVCache], compression: Compression) throws -> (carriers: [KVCache], metadata: [String: String]) {
    guard !cache.isEmpty, cache.count <= maximumLayers else { throw Failure(description: "Invalid cache layer count.") }
    if isPassthrough(cache, compression: compression) { return (cache, [:]) }
    var carriers: [KVCache] = []
    var metadata: [String: String] = [codecKey: version, compressionKey: compression.rawValue]
    for (index, layer) in cache.enumerated() {
      let tag = try layoutTag(layer)
      let (kind, meta, slots, quantizable) = try components(layer)
      guard slots.count <= maximumArraysPerLayer else { throw Failure(description: "Too many cache arrays.") }
      var encodings: [ArrayEncoding] = []
      var stored: [MLXArray] = []
      for (slot, array) in slots.enumerated() {
        guard let array, array.size > 0 else {
          encodings.append(ArrayEncoding(e: "absent")); continue
        }
        if compression == .affine8, quantizable.contains(slot), let group = quantizationGroup(array) {
          let flat = array.reshaped(array.size / group, group)
          let (wq, scales, biases) = MLX.quantized(flat, groupSize: group, bits: 8, mode: .affine)
          guard let biases else { throw Failure(description: "Affine quantization returned no biases.") }
          encodings.append(ArrayEncoding(e: "q8", g: group, dt: dtypeName(array.dtype), s: array.shape))
          stored += [wq, scales, biases]
        } else {
          encodings.append(ArrayEncoding(e: "raw"))
          stored.append(array)
        }
      }
      let descriptor = LayerDescriptor(kind: kind, tag: tag, offset: layer.offset, meta: meta, arrays: encodings)
      metadata[layerKeyPrefix + String(index)] = try String(decoding: JSONEncoder().encode(descriptor), as: UTF8.self)
      let carrier = ArraysCache(size: stored.count)
      for (slot, array) in stored.enumerated() { carrier[slot] = array }
      carriers.append(carrier)
    }
    return (carriers, metadata)
  }

  /// The layer's kind, geometry strings, state slots (nil where absent) and the slots that may be
  /// quantized (attention KV and the compressor pool; never selection or recurrent state).
  private static func components(_ layer: KVCache) throws -> (String, [String], [MLXArray?], Set<Int>) {
    switch layer {
    case let c as NativeDeepseekV4Cache:
      let state = c.state
      guard state.count >= 6 else { throw Failure(description: "Invalid DeepSeek V4 cache state.") }
      let split = state.count - 6
      let slots: [MLXArray?] = state.enumerated().map { index, array in
        index >= split && array.ndim >= 2 && array.dim(1) == 0 ? nil : array
      }
      // Local window keys/values and the compressor pool (attention input); the indexer pool feeds
      // top-k selection and stays exact.
      if c.snap != nil { return ("dsv4_snap", c.metaState, slots, []) }
      return ("dsv4", c.metaState, slots, Set(0..<split).union([split]))
    case let c as NativeNaiveN05Cache:
      return ("naive_n05", c.metaState, c.state, [0, 1])
    case let c as NativeGlm5NextIndexedCache:
      return ("glm5_next", c.metaState, c.state, [0])
    case let c as NativeQwen4ExpQSACache:
      return ("qwen4_exp", c.metaState, c.state, [0, 1])
    case let c as NativeQwen4ExpPLECache:
      return ("qwen4_exp_ple", ["4"], (0..<4).map { c[$0] }, [])
    case let c as NativeAsymmetricKVCache:
      // The asymmetric cache is already quantized in its own storage; every array is stored exactly,
      // never re-compressed. `state` flushes the buffered tail first, so the offset is the committed
      // quantized rows and the arrays are the whole committed storage.
      return ("asym_kv", c.metaState, c.state, [])
    default: break
    }
    if type(of: layer) == KVCacheSimple.self { return ("kv_simple", [], layer.state, [0, 1]) }
    if type(of: layer) == RotatingKVCache.self { return ("rotating", layer.metaState, layer.state, [0, 1]) }
    if let arrays = layer as? ArraysCache, type(of: layer) == MambaCache.self || type(of: layer) == ArraysCache.self {
      let meta = arrays.metaState
      guard meta.count == 2, let count = Int(meta[0]), count > 0, count <= maximumArraysPerLayer else {
        throw Failure(description: "Batched or padded recurrent caches are not persisted.")
      }
      let slots = (0..<count).map { arrays[$0] }
      return (type(of: layer) == MambaCache.self ? "mamba" : "arrays", [String(count)], slots, [])
    }
    throw Failure(description: "This cache type has no reviewed cold-snapshot layout.")
  }

  private static func quantizationGroup(_ array: MLXArray) -> Int? {
    guard [.float16, .bfloat16, .float32].contains(array.dtype), array.size >= quantizeMinimumElements else { return nil }
    return [32, 64].first { array.size % $0 == 0 }
  }

  // MARK: - Decode

  /// Rebuilds the model caches from loaded carriers. `expectedLayout`, when known, must equal the
  /// snapshot's layer identity tags; `compression` must equal the snapshot's recorded compression.
  static func decode(_ loaded: [KVCache], metadata: [String: String], compression: Compression,
    expectedLayout: [String]?) throws -> [KVCache] {
    guard let codec = metadata[codecKey] else {
      // An original-layout snapshot: only valid uncompressed and all KVCacheSimple.
      guard compression == .none, loaded.allSatisfy({ type(of: $0) == KVCacheSimple.self }),
        expectedLayout == nil || expectedLayout! == Array(repeating: "KVCacheSimple", count: loaded.count) else {
        throw Failure(description: "The snapshot layout does not match this model's cache.")
      }
      return loaded
    }
    guard codec == version, metadata[compressionKey] == compression.rawValue,
      !loaded.isEmpty, loaded.count <= maximumLayers,
      metadata.keys.filter({ $0.hasPrefix(layerKeyPrefix) }).count == loaded.count else {
      throw Failure(description: "The snapshot codec or compression does not match this engine's settings.")
    }
    var result: [KVCache] = []
    var tags: [String] = []
    for (index, carrier) in loaded.enumerated() {
      guard type(of: carrier) == ArraysCache.self, let raw = metadata[layerKeyPrefix + String(index)],
        let descriptor = try? JSONDecoder().decode(LayerDescriptor.self, from: Data(raw.utf8)),
        descriptor.arrays.count <= maximumArraysPerLayer, descriptor.offset >= 0 else {
        throw Failure(description: "Invalid cache layer descriptor.")
      }
      let stored = carrier.state
      var cursor = 0
      var slots: [MLXArray?] = []
      for encoding in descriptor.arrays {
        switch encoding.e {
        case "absent": slots.append(nil)
        case "raw":
          guard cursor < stored.count else { throw Failure(description: "Missing cache array.") }
          slots.append(stored[cursor]); cursor += 1
        case "q8":
          guard compression == .affine8, cursor + 3 <= stored.count, let group = encoding.g, [32, 64].contains(group),
            let shape = encoding.s, !shape.isEmpty, shape.allSatisfy({ $0 > 0 }),
            let dtype = encoding.dt.flatMap(dtype(named:)) else { throw Failure(description: "Invalid quantized array.") }
          let count = shape.reduce(1, *)
          let (wq, scales, biases) = (stored[cursor], stored[cursor + 1], stored[cursor + 2])
          cursor += 3
          guard count % group == 0, wq.dtype == .uint32, wq.shape == [count / group, group / 4],
            scales.shape == [count / group, 1], biases.shape == scales.shape, scales.dtype == biases.dtype else {
            throw Failure(description: "Quantized array geometry does not match its descriptor.")
          }
          slots.append(MLX.dequantized(wq, scales: scales, biases: biases, groupSize: group, bits: 8, mode: .affine)
            .asType(dtype).reshaped(shape))
        default: throw Failure(description: "Unknown array encoding.")
        }
      }
      guard cursor == stored.count else { throw Failure(description: "Unexpected cache arrays.") }
      let layer = try restore(descriptor, slots: slots)
      guard try layoutTag(layer) == descriptor.tag, layer.offset == descriptor.offset else {
        throw Failure(description: "Restored cache identity does not match its descriptor.")
      }
      tags.append(descriptor.tag)
      result.append(layer)
    }
    if let expectedLayout, expectedLayout != tags {
      throw Failure(description: "The snapshot layout does not match this model's cache.")
    }
    return result
  }

  private static func restore(_ d: LayerDescriptor, slots: [MLXArray?]) throws -> KVCache {
    func bad(_ what: String) -> Failure { Failure(description: "Invalid \(what) cache snapshot.") }
    func present(_ count: Int) throws -> [MLXArray] {
      guard slots.count == count else { throw bad(d.kind) }
      return try slots.map { guard let a = $0 else { throw bad(d.kind) }; return a }
    }
    func kvPair(_ k: MLXArray, _ v: MLXArray) -> Bool {
      k.ndim == 4 && v.ndim == 4 && Array(k.shape.prefix(3)) == Array(v.shape.prefix(3))
    }
    switch d.kind {
    case "kv_simple":
      let a = try present(2)
      guard d.meta.isEmpty, kvPair(a[0], a[1]), a[0].dim(2) == d.offset else { throw bad("KV") }
      let cache = KVCacheSimple()
      cache.state = a
      return cache

    case "rotating":
      return try rotating(d.meta, slots: slots, offset: d.offset, expectedMax: nil)

    case "dsv4", "dsv4_snap":
      let encoded = d.kind == "dsv4_snap"
      let trailer = encoded ? 4 : 3
      guard d.meta.count >= trailer, d.meta[d.meta.count - 3] == (encoded ? "dsv4_snap_v1" : "dsv4_cache_v1"),
        let cr = Int(d.meta[d.meta.count - 2]), let sw = Int(d.meta[d.meta.count - 1]),
        sw > 0, slots.count >= 6 else { throw bad("DeepSeek V4") }
      let snap: NativeSnapMLACache?
      if encoded {
        let tag = d.tag.split(separator: ":").map(String.init)
        guard tag.count == 9, tag[0] == "dsv4_snap_v1", let rank = Int(tag[1]), let rope = Int(tag[2]),
          (1...KVCacheGeometry.maximumDimension).contains(rank), (1...KVCacheGeometry.maximumDimension).contains(rope),
          let k = Int(tag[3]), let v = Int(tag[4]), let mode = KVValueQuantMode(rawValue: tag[5]),
          let group = Int(tag[6]), Int(tag[7]) == cr, [0, 4, 128].contains(cr), Int(tag[8]) == sw,
          [DType.float16, .bfloat16, .float32].map({ String(describing: $0) }).contains(d.meta[d.meta.count - 4])
        else { throw bad("DeepSeek V4 SnapMLA") }
        let precision = AsymmetricKVPrecision(keyBits: k, valueBits: v, valueQuantMode: mode, groupSize: group)
        guard precision.isValid, v < 16, mode == .turboQuant || rank.isMultiple(of: group) else {
          throw bad("DeepSeek V4 SnapMLA precision")
        }
        snap = NativeSnapMLACache(kvLoraRank: rank, qkRopeHeadDim: rope, precision: precision)
      } else {
        guard cr > 0, d.tag == "dsv4_cache_v1:cr=\(cr):sw=\(sw)" else { throw bad("DeepSeek V4") }
        snap = nil
      }
      let split = slots.count - 6
      let localMeta = Array(d.meta.dropLast(trailer))
      let local = try rotating(localMeta, slots: Array(slots[0..<split]), offset: d.offset, expectedMax: sw)
      let trailing = Array(slots[split...])
      for array in trailing.compactMap({ $0 }) where array.ndim != 3 || array.dim(0) != 1 { throw bad("DeepSeek V4") }
      // Pools: at most one row per completed compress window. Buffers: kv and gate travel together.
      for pool in [trailing[0], trailing[3]].compactMap({ $0 }) where cr == 0 || pool.dim(1) > d.offset / cr { throw bad("DeepSeek V4") }
      for (kv, gate) in [(trailing[1], trailing[2]), (trailing[4], trailing[5])] {
        guard (kv == nil) == (gate == nil) else { throw bad("DeepSeek V4") }
        if let kv, let gate, kv.dim(1) != gate.dim(1) { throw bad("DeepSeek V4") }
      }
      if let snap {
        if split != 0 {
          let half: DType = d.meta[d.meta.count - 4] == String(describing: DType.bfloat16) ? .bfloat16 : .float16
          guard let k = slots[0], let v = slots[1], k.dtype == .uint8, v.dtype == half, k.dim(1) == 1,
            k.dim(-1) == snap.latentBytesPerToken, v.dim(-1) == snap.qkRopeHeadDim else { throw bad("DeepSeek V4 window") }
        }
        if let pool = trailing[0], pool.dtype != .uint8 || pool.dim(-1) != snap.bytesPerToken {
          throw bad("DeepSeek V4 compressor")
        }
        if cr == 0, trailing.contains(where: { $0 != nil }) { throw bad("DeepSeek V4 window") }
      }
      let cache = try NativeDeepseekV4Cache(slidingWindow: sw, compressRatio: cr, snap: snap)
      let sentinel = MLXArray.zeros([1, 0, 1], dtype: .float32)
      cache.state = local.state + trailing.map { $0 ?? sentinel }
      cache.metaState = d.meta
      return cache

    case "naive_n05":
      guard d.meta.count == 2, Int(d.meta[1]) == d.offset else { throw bad("Naive") }
      let parts = d.meta[0].split(separator: "-")
      guard d.meta[0].hasPrefix("naive-n05-paired-v2-window-"), parts.count == 8,
        let window = Int(parts[5]), window >= 0, let indexer = Bool(String(parts[7])) else { throw bad("Naive") }
      let cache = NativeNaiveN05Cache(window: window == 0 ? nil : window, requiresIndexer: indexer)
      guard cache.diskCacheStateIdentifier == d.meta[0] else { throw bad("Naive") }
      if slots.isEmpty {
        guard d.offset == 0 else { throw bad("Naive") }
        return cache
      }
      let a = try present(indexer ? 3 : 2)
      let rows = window == 0 ? d.offset : min(d.offset, window - 1)
      guard a.allSatisfy({ $0.ndim == 4 }), a[0].dim(2) == rows,
        Array(a[1].shape.prefix(3)) == Array(a[0].shape.prefix(3)) else { throw bad("Naive") }
      if indexer {
        guard a[2].dim(0) == a[0].dim(0), a[2].dim(1) == 1, a[2].dim(2) == rows, a[2].dtype == .float32 else {
          throw bad("Naive")
        }
      }
      cache.metaState = d.meta
      cache.state = a
      return cache

    case "glm5_next":
      guard d.meta == [NativeGlm5NextIndexedCache.identifier] else { throw bad("GLM 5") }
      let cache = NativeGlm5NextIndexedCache()
      if slots.isEmpty { guard d.offset == 0 else { throw bad("GLM 5") }; return cache }
      let a = try present(3)
      guard kvPair(a[0], a[1]), a[0].dim(1) == 1, a[1].dim(3) == 1, a[0].dim(2) == d.offset,
        a[2].ndim == 3, a[2].dim(0) == a[0].dim(0), a[2].dim(1) == d.offset else { throw bad("GLM 5") }
      cache.state = a
      return cache

    case "qwen4_exp":
      guard d.meta == [NativeQwen4ExpQSACache.identifier] else { throw bad("Qwen4Exp") }
      let cache = NativeQwen4ExpQSACache()
      if slots.isEmpty { guard d.offset == 0 else { throw bad("Qwen4Exp") }; return cache }
      let a = try present(3)
      guard kvPair(a[0], a[1]), a[0].dim(2) == d.offset, a[2].ndim == 3,
        a[2].dim(0) == a[0].dim(0), a[2].dim(1) == d.offset else { throw bad("Qwen4Exp") }
      cache.state = a
      return cache

    case "qwen4_exp_ple":
      guard d.meta == ["4"], slots.count == 4 else { throw bad("Qwen4Exp PLE") }
      let cache = NativeQwen4ExpPLECache()
      for (slot, array) in slots.enumerated() { cache[slot] = array }
      cache.offset = d.offset
      return cache

    case "asym_kv":
      // metaState: [quantizedOffset, keyBits, valueBits, valueQuantMode, groupSize, headDim, rotationSeed].
      guard d.meta.count == 7, let keyBits = Int(d.meta[1]), let valueBits = Int(d.meta[2]),
        let mode = KVValueQuantMode(rawValue: d.meta[3]), let groupSize = Int(d.meta[4]),
        let headDim = Int(d.meta[5]), let rotationSeed = UInt64(d.meta[6]) else { throw bad("asymmetric KV") }
      let precision = AsymmetricKVPrecision(keyBits: keyBits, valueBits: valueBits,
        valueQuantMode: mode, groupSize: groupSize)
      guard precision.isValid else { throw bad("asymmetric KV") }
      let cache = NativeAsymmetricKVCache(precision: precision, rotationSeed: rotationSeed)
      if slots.isEmpty {
        guard d.offset == 0, headDim == 0 else { throw bad("asymmetric KV") }
      } else {
        let keyCount = precision.keyBits == 16 ? 1 : 3
        let valueCount = precision.valueBits == 16 ? 1 : (precision.valueQuantMode == .turboQuant ? 2 : 3)
        guard slots.count == keyCount + valueCount else { throw bad("asymmetric KV") }
        cache.state = try slots.map { guard let array = $0 else { throw bad("asymmetric KV") }; return array }
      }
      // The meta setter validates the stored precision and rotation seed against the reconstructed
      // cache and restores the committed offset and head dimension.
      cache.metaState = d.meta
      return cache

    case "mamba", "arrays":
      guard d.meta.count == 1, let count = Int(d.meta[0]), count == slots.count, count > 0,
        d.kind != "mamba" || (1...2).contains(count) else { throw bad("recurrent") }
      let cache: ArraysCache = d.kind == "mamba" ? MambaCache() : ArraysCache(size: count)
      for (slot, array) in slots.enumerated() { cache[slot] = array }
      cache.offset = d.offset
      return cache

    default:
      throw bad("unknown")
    }
  }

  /// Validates a `RotatingKVCache` snapshot against its own invariants before the trapping setters.
  private static func rotating(_ meta: [String], slots: [MLXArray?], offset: Int, expectedMax: Int?) throws -> RotatingKVCache {
    let failure = Failure(description: "Invalid sliding-window cache snapshot.")
    guard (5...7).contains(meta.count), let keep = Int(meta[0]), let maxSize = Int(meta[1]),
      let step = Int(meta[2]), let storedOffset = Int(meta[3]), let idx = Int(meta[4]),
      keep >= 0, maxSize > 0, keep < maxSize, step > 0, storedOffset == offset, idx >= 0,
      expectedMax == nil || expectedMax == maxSize,
      meta.count < 6 || ["modelNative", "requested"].contains(meta[5]),
      meta.count < 7 || Bool(meta[6]) != nil else { throw failure }
    let cache = RotatingKVCache(maxSize: maxSize, keep: keep)
    if slots.isEmpty {
      guard offset == 0, idx == 0 else { throw failure }
    } else {
      guard slots.count == 2, let k = slots[0], let v = slots[1], k.ndim == 4, v.ndim == 4,
        Array(k.shape.prefix(3)) == Array(v.shape.prefix(3)), idx <= k.dim(2), k.dim(2) <= max(offset, 1) else { throw failure }
      cache.state = [k, v]
    }
    cache.metaState = meta
    return cache
  }

  private static func dtypeName(_ dtype: DType) -> String {
    switch dtype {
    case .float16: "f16"
    case .bfloat16: "bf16"
    default: "f32"
    }
  }

  private static func dtype(named name: String) -> DType? {
    ["f16": DType.float16, "bf16": .bfloat16, "f32": .float32][name]
  }
}
