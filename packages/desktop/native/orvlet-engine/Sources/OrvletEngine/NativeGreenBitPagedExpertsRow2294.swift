// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2294: read a GreenBitAI paged 4-bit expert package without gbx-lm, and stripe expert reads
// across drives (specs/orvlet-engine-hybrid-moe-lookaside.md).
//
// The published package (`GreenBitAI/GLM-5.3-Flash-4bit-paged`) is not a format mlx-lm reads: the
// resident trunk lives in `model.safetensors`, and every routed expert is one fixed-size record in
// `experts.bin`, described by `experts_index.json`. This file parses that real manifest, validates
// every field against the record and the file size, and serves records from one or more roots
// ("stripes"). Expert *reads* are what is striped: record `r` is read from root `r % roots.count`.
//
// The module that consumes the records for GLM-5.3-Flash lives beside this reader; it dequantizes
// with the package's own 4-bit affine planes (group 64) through `quantizedMM`, so no gbx-lm code is
// used and no weight is rewritten.

import Darwin
import Foundation
import MLX
import MLXNN

/// The package manifest exactly as published, after validation.
struct NativeGreenBitExpertIndex: Sendable, Equatable {
  struct Field: Sendable, Equatable {
    let projection: String
    let field: String
    let dtype: String
    let shape: [Int]
    let offset: Int
    let nbytes: Int
  }

  static let fileName = "experts_index.json"
  static let format = "gbx-paged-experts-v1"
  static let maximumBytes = 4 << 20

  let layers: [Int]
  let experts: Int
  let recordBytes: Int
  let fields: [Field]
  let region: String

  enum IndexError: Error, LocalizedError, Equatable {
    case unreadable(String)
    case unsupportedFormat(String)
    case invalidField(String)
    case noExperts
    case recordMismatch(declared: Int, fields: Int)
    case regionMissing(String)
    case regionSize(String, expected: UInt64, found: UInt64)

    var errorDescription: String? {
      switch self {
      case .unreadable(let reason): return "experts_index.json could not be read: \(reason)"
      case .unsupportedFormat(let format):
        return "The expert package declares '\(format)', not '\(NativeGreenBitExpertIndex.format)'."
      case .invalidField(let name): return "The expert package field \(name) is invalid."
      case .noExperts: return "The expert package declares no routed experts."
      case .recordMismatch(let declared, let fields):
        return "The expert package declares \(declared) bytes per record but its fields cover \(fields)."
      case .regionMissing(let name): return "The expert package file \(name) is missing."
      case .regionSize(let name, let expected, let found):
        return "\(name) is \(found) bytes; the package declares \(expected)."
      }
    }
  }

  static func read(directory: URL) throws -> NativeGreenBitExpertIndex {
    let url = directory.appendingPathComponent(fileName)
    guard let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize), size > 0,
      size <= maximumBytes, let data = try? Data(contentsOf: url)
    else { throw IndexError.unreadable("missing or oversized") }
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let format = root["format"] as? String
    else { throw IndexError.unreadable("not JSON") }
    guard format == Self.format else { throw IndexError.unsupportedFormat(format) }
    guard let experts = root["num_experts"] as? Int, experts > 0,
      let layerList = root["layers"] as? [Int], !layerList.isEmpty,
      let recordBytes = root["record_bytes"] as? Int, recordBytes > 0,
      let region = root["region"] as? String, !region.isEmpty, !region.contains("/")
    else { throw IndexError.noExperts }
    guard let rawFields = root["fields"] as? [[String: Any]], !rawFields.isEmpty else {
      throw IndexError.noExperts
    }
    var fields: [Field] = []
    var occupied = 0
    for raw in rawFields {
      guard let projection = raw["proj"] as? String,
        ["gate_proj", "up_proj", "down_proj"].contains(projection),
        let name = raw["field"] as? String,
        ["weight", "scales", "biases"].contains(name),
        let dtype = raw["dtype"] as? String,
        ["uint32", "bfloat16", "float16", "float32"].contains(dtype),
        let shape = raw["shape"] as? [Int], !shape.isEmpty, shape.allSatisfy({ $0 > 0 }),
        let offset = raw["offset"] as? Int, offset >= 0,
        let nbytes = raw["nbytes"] as? Int, nbytes > 0, offset + nbytes <= recordBytes
      else { throw IndexError.invalidField("\(raw["proj"] ?? "?")/\(raw["field"] ?? "?")") }
      fields.append(Field(
        projection: projection, field: name, dtype: dtype, shape: shape, offset: offset, nbytes: nbytes))
      occupied += nbytes
    }
    guard occupied == recordBytes else {
      throw IndexError.recordMismatch(declared: recordBytes, fields: occupied)
    }
    // The declared record geometry must cover every expert the routing expects, and the file must
    // hold exactly one record per (layer, expert).
    let expected = UInt64(layerList.count) &* UInt64(experts) &* UInt64(recordBytes)
    // The region may be a symlink to a package on another drive; `resourceValues` reports the link
    // itself, so resolve it before reading the size.
    let regionURL = directory.appendingPathComponent(region).resolvingSymlinksInPath()
    let regionSize = (try? regionURL.resourceValues(forKeys: [.fileSizeKey]))?.fileSize
    guard let found = regionSize.map(UInt64.init) else {
      throw IndexError.regionMissing(region)
    }
    guard found == expected else {
      throw IndexError.regionSize(region, expected: expected, found: found)
    }
    return Self(
      layers: layerList.sorted(), experts: experts, recordBytes: recordBytes, fields: fields,
      region: region)
  }

  func fields(projection: String) -> [Field] {
    fields.filter { $0.projection == projection }
  }

  func recordIndex(layer: Int, expert: Int) -> Int? {
    guard let slot = layers.firstIndex(of: layer), (0..<experts).contains(expert) else { return nil }
    return slot * experts + expert
  }
}

/// A bounded record reader over one or more roots. Each root holds the same `region` file (the
/// package itself, or a copy on another drive); record `r` is served by `r % roots.count`.
final class NativeGreenBitExpertStore: @unchecked Sendable {
  struct Telemetry: Sendable, Equatable {
    var reads = 0
    var bytesRead: UInt64 = 0
    var perRootReads: [Int] = []
  }

  let index: NativeGreenBitExpertIndex
  let roots: [URL]
  private let descriptors: [Int32]
  private let lock = NSLock()
  private var telemetryValue: Telemetry

  // Row 2663: benchmark-only instrumentation. `ORVLET_INJECTED_READ_DELAY_US` adds a controlled
  // wait after every completed expert record read so a paired experiment can show, causally,
  // whether expert-read time drives decode latency. Off (0) by default, so serving is unchanged.
  private static let instrumentationLock = NSLock()
  nonisolated(unsafe) private static var delayMicros = UInt32(
    ProcessInfo.processInfo.environment["ORVLET_INJECTED_READ_DELAY_US"].flatMap(UInt32.init) ?? 0)
  nonisolated(unsafe) private static var readLatenciesMs: [Double] = []

  static var injectedReadDelayMicros: UInt32 {
    get { instrumentationLock.withLock { delayMicros } }
    set { instrumentationLock.withLock { delayMicros = newValue } }
  }

  static func resetReadLatency() {
    instrumentationLock.withLock { readLatenciesMs.removeAll(keepingCapacity: true) }
  }

  static var readLatencyP50Ms: Double {
    instrumentationLock.withLock {
      guard !readLatenciesMs.isEmpty else { return 0 }
      let sorted = readLatenciesMs.sorted()
      return sorted[sorted.count / 2]
    }
  }

  private static func recordReadLatency(_ milliseconds: Double) {
    instrumentationLock.withLock { readLatenciesMs.append(milliseconds) }
  }

  enum StoreError: Error, LocalizedError, Equatable {
    case noRoots
    case unreadable(String)
    case shortRead(expert: Int, expected: Int, found: Int)
    case outOfRange(layer: Int, expert: Int)

    var errorDescription: String? {
      switch self {
      case .noRoots: return "A paged expert store needs at least one root."
      case .unreadable(let path): return "The paged expert region could not be opened: \(path)"
      case .shortRead(let expert, let expected, let found):
        return "Expert \(expert) read \(found) of \(expected) bytes."
      case .outOfRange(let layer, let expert):
        return "The package has no expert \(layer).\(expert)."
      }
    }
  }

  init(index: NativeGreenBitExpertIndex, roots: [URL]) throws {
    guard !roots.isEmpty else { throw StoreError.noRoots }
    self.index = index
    self.roots = roots
    var opened: [Int32] = []
    for root in roots {
      let url = root.appendingPathComponent(index.region)
      let descriptor = open(url.path, O_RDONLY)
      guard descriptor >= 0 else {
        for descriptor in opened { close(descriptor) }
        throw StoreError.unreadable(url.path)
      }
      opened.append(descriptor)
    }
    descriptors = opened
    telemetryValue = Telemetry(perRootReads: Array(repeating: 0, count: roots.count))
  }

  deinit { for descriptor in descriptors { close(descriptor) } }

  var telemetry: Telemetry { lock.withLock { telemetryValue } }

  /// The raw fixed-size record for one expert, read from its stripe.
  func record(layer: Int, expert: Int) throws -> Data {
    guard let record = index.recordIndex(layer: layer, expert: expert) else {
      throw StoreError.outOfRange(layer: layer, expert: expert)
    }
    let root = record % descriptors.count
    let offset = off_t(record) * off_t(index.recordBytes)
    var bytes = [UInt8](repeating: 0, count: index.recordBytes)
    let started = DispatchTime.now().uptimeNanoseconds
    let read = bytes.withUnsafeMutableBytes { buffer in
      pread(descriptors[root], buffer.baseAddress, index.recordBytes, offset)
    }
    // The delay is part of the read's completion, after the bytes landed: the experiment asks
    // whether later expert-read completion raises decode latency, not whether reads are skipped.
    let delay = Self.injectedReadDelayMicros
    if delay > 0 { usleep(delay) }
    Self.recordReadLatency(Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)
    guard read == index.recordBytes else {
      throw StoreError.shortRead(expert: expert, expected: index.recordBytes, found: read)
    }
    lock.withLock {
      telemetryValue.reads += 1
      telemetryValue.bytesRead += UInt64(index.recordBytes)
      telemetryValue.perRootReads[root] += 1
    }
    return Data(bytes)
  }
}

/// Shared field decoding for a package record: `uint32` packed weights and `bfloat16` affine
/// scales/biases, as the published MLX-4bit source stores them.
enum NativeGreenBitFieldDecoder {
  static func uint32(_ data: Data, _ field: NativeGreenBitExpertIndex.Field) -> MLXArray {
    var values = [UInt32](repeating: 0, count: field.nbytes / 4)
    _ = data.withUnsafeBytes { raw in
      memcpy(&values, raw.baseAddress!.advanced(by: field.offset), field.nbytes)
    }
    return MLXArray(values, field.shape)
  }

  static func float(_ data: Data, _ field: NativeGreenBitExpertIndex.Field) -> MLXArray {
    // bfloat16 -> float32 is a bit shift, not a numeric conversion: copy the 16-bit words and shift
    // them into the high half of a uint32, then reinterpret. A Swift element loop here costs
    // ~1.4 M iterations per expert and dominates decode.
    let count = field.nbytes / 2
    var bits = [UInt16](repeating: 0, count: count)
    _ = data.withUnsafeBytes { raw in
      memcpy(&bits, raw.baseAddress!.advanced(by: field.offset), field.nbytes)
    }
    let shifted = MLXArray(bits, [count]).asType(.uint32) << 16
    return view(shifted, dtype: .float32).reshaped(field.shape)
  }

  /// The three projections of one expert, decoded on the fly.
  static func projections(
    _ data: Data, index: NativeGreenBitExpertIndex
  ) -> (gate: (MLXArray, MLXArray, MLXArray), up: (MLXArray, MLXArray, MLXArray),
    down: (MLXArray, MLXArray, MLXArray))?
  {
    func triple(_ projection: String) -> (MLXArray, MLXArray, MLXArray)? {
      let fields = index.fields(projection: projection)
      guard let weight = fields.first(where: { $0.field == "weight" }),
        let scales = fields.first(where: { $0.field == "scales" }),
        let biases = fields.first(where: { $0.field == "biases" }),
        weight.dtype == "uint32", scales.dtype == "bfloat16", biases.dtype == "bfloat16"
      else { return nil }
      return (
        uint32(data, weight), float(data, scales).asType(.bfloat16),
        float(data, biases).asType(.bfloat16))
    }
    guard let gate = triple("gate_proj"), let up = triple("up_proj"), let down = triple("down_proj")
    else { return nil }
    return (gate, up, down)
  }
}

/// A package directory plus the roots its region is striped across. The package's own directory is
/// the first root; `expert_stripes.json` may add copies on other drives (each root holds the same
/// region file, and record `r` is read from root `r % roots.count`).
struct NativeGreenBitPagedPackage: Sendable {
  static let stripesFileName = "expert_stripes.json"

  let index: NativeGreenBitExpertIndex
  let roots: [URL]

  enum PackageError: Error, LocalizedError, Equatable {
    case invalidStripes(String)
    case missingRegion(String)

    var errorDescription: String? {
      switch self {
      case .invalidStripes(let reason): return "expert_stripes.json is invalid: \(reason)"
      case .missingRegion(let path): return "The striped expert region is missing: \(path)"
      }
    }
  }

  /// Nil when the directory is not a GreenBit paged package.
  static func detect(directory: URL) throws -> NativeGreenBitPagedPackage? {
    let manifest = directory.appendingPathComponent(NativeGreenBitExpertIndex.fileName)
    guard FileManager.default.fileExists(atPath: manifest.path) else { return nil }
    let index = try NativeGreenBitExpertIndex.read(directory: directory)
    var roots = [directory]
    let stripes = directory.appendingPathComponent(stripesFileName)
    if let size = (try? stripes.resourceValues(forKeys: [.fileSizeKey])).flatMap(\.fileSize),
      size > 0, size <= 1 << 20,
      let data = try? Data(contentsOf: stripes),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let list = root["roots"] as? [String], !list.isEmpty
    {
      guard list.count <= 8 else { throw PackageError.invalidStripes("at most eight roots") }
      var urls: [URL] = []
      for path in list {
        guard path.hasPrefix("/"), !path.contains("/../") else {
          throw PackageError.invalidStripes("roots must be absolute paths")
        }
        let url = URL(fileURLWithPath: path, isDirectory: true)
        let region = url.appendingPathComponent(index.region)
        guard FileManager.default.fileExists(atPath: region.path) else {
          throw PackageError.missingRegion(region.path)
        }
        urls.append(url)
      }
      roots = urls
    }
    return NativeGreenBitPagedPackage(index: index, roots: roots)
  }

  func store() throws -> NativeGreenBitExpertStore {
    try NativeGreenBitExpertStore(index: index, roots: roots)
  }
}

/// Routed experts for one glm5_next layer, served from a GreenBit paged package. The router, the
/// shared expert and every attention weight stay resident; only this layer's 288 expert records are
/// paged. A route reads its record, dequantizes with the package's affine planes inside
/// `quantizedMM`, and accumulates the weighted expert output.
final class NativeGlm5NextPagedExperts: Module, NativeGlm5NextRoutedExperts {
  let hidden: Int
  let routes: Int
  let limit: Float?
  let layer: Int
  private let store: NativeGreenBitExpertStore
  private let index: NativeGreenBitExpertIndex

  init(package: NativeGreenBitPagedPackage, layer: Int, c: NativeGlm5NextContract) throws {
    guard package.index.experts == c.expertCount else {
      throw NativeRoutedExpertLayout.LayoutError.expertOutOfRange(
        layer: layer, expert: package.index.experts, count: c.expertCount)
    }
    self.layer = layer
    hidden = c.hiddenSize
    routes = c.routes
    limit = c.swigluLimit
    index = package.index
    store = try package.store()
    super.init()
  }

  var telemetry: NativeGreenBitExpertStore.Telemetry { store.telemetry }

  func callRouted(_ input: MLXArray, indices: MLXArray, scores: MLXArray) -> MLXArray {
    let tokens = input.size / hidden
    precondition(input.dim(-1) == hidden, "glm5_next paged expert input width mismatch")
    precondition(indices.size == tokens * routes && scores.size == tokens * routes,
      "glm5_next paged expert route count mismatch")
    let ids = indices.asType(.int32).asArray(Int32.self)
    let weights = scores.asType(.float32).asArray(Float.self)
    // Group routes by expert: one record read serves every token routed to that expert this step.
    var groups: [Int: [(token: Int, weight: Float)]] = [:]
    for slot in 0..<(tokens * routes) {
      let expert = Int(ids[slot])
      let token = slot / routes
      groups[expert, default: []].append((token, weights[slot]))
    }
    var rows = [MLXArray](repeating: MLXArray.zeros([1, hidden], dtype: input.dtype), count: tokens)
    for expert in groups.keys.sorted() {
      guard let members = groups[expert] else { continue }
      let record: Data
      do { record = try store.record(layer: layer, expert: expert) }
      catch {
        NativeForwardFailureLatch.recordCurrent(
          code: "provider_failure",
          message: "glm5_next paged expert read failed: \(error)")
        return MLXArray.zeros(input.shape, dtype: input.dtype)
      }
      guard let (gate, up, down) = NativeGreenBitFieldDecoder.projections(record, index: index) else {
        NativeForwardFailureLatch.recordCurrent(
          code: "provider_failure",
          message: "glm5_next paged expert \(layer).\(expert) has no decodable projections.")
        return MLXArray.zeros(input.shape, dtype: input.dtype)
      }
      var unique: [Int: Float] = [:]
      for member in members { unique[member.token, default: 0] += member.weight }
      let tokenRows = MLXArray(unique.keys.sorted().map(Int32.init), [unique.count])
      let x = take(input.reshaped(tokens, hidden), tokenRows, axis: 0)
      let g = quantizedMM(x, gate.0, scales: gate.1.asType(x.dtype), biases: gate.2.asType(x.dtype),
        transpose: true, groupSize: 64, bits: 4)
      let u = quantizedMM(x, up.0, scales: up.1.asType(x.dtype), biases: up.2.asType(x.dtype),
        transpose: true, groupSize: 64, bits: 4)
      let activated = NativeGlm5NextActivation.clampedSwiGLU(gate: g, up: u, limit: limit)
      let y = quantizedMM(activated, down.0,
        scales: down.1.asType(activated.dtype), biases: down.2.asType(activated.dtype),
        transpose: true, groupSize: 64, bits: 4)
      let weightValues = unique.keys.sorted().map { unique[$0]! }
      let scaled = y * MLXArray(weightValues, [weightValues.count, 1]).asType(y.dtype)
      for (offset, token) in unique.keys.sorted().enumerated() {
        rows[token] = rows[token] + scaled[offset..<(offset + 1)]
      }
    }
    return concatenated(rows, axis: 0).reshaped(input.shape)
  }
}
