// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 1718 (specs/expert-pack-entropy-study-row1718.md). The canonical-Huffman row codec (code
// lengths, canonical bit-reversed codes, the one-byte LUT slot format) and the row-parallel decode
// kernel follow an earlier entropy-decode project by the same author (MIT, Copyright (c) 2026
// Philip John Basile: _format.py and entropy_decode.metal), whose codec is the one the
// owner validated in iliria's codec_row_huff.h (Apache-2.0). Reused in Orvlet under Apache-2.0 with
// the owner's authorization of 2026-10-24; see THIRD-PARTY-NOTICES.md.

import Darwin
import Foundation
import MLX

/// One canonical Huffman code over the 16 nibble symbols.
struct NibbleHuffmanCode: Sendable, Equatable {
  static let symbols = 16
  static let maximumLength = 15

  /// Code length per symbol, 0 for an absent symbol.
  let lengths: [UInt8]
  /// Canonical codewords, bit-reversed for LSB-first streaming.
  let reversedCodes: [UInt32]
  /// Longest codeword (at least 1).
  let maximumUsedLength: Int
  /// `1 << maximumUsedLength` slots: symbol in the low nibble, its length in the high nibble.
  let table: [UInt8]

  /// Optimal lengths from a histogram (min-heap merge; ties by insertion order, as in the source).
  static func lengths(counts: [Int]) -> [UInt8] {
    precondition(counts.count == symbols)
    var lengths = [UInt8](repeating: 0, count: symbols)
    struct Node { let count: Int; let id: Int; let children: (Int, Int)? }
    var nodes: [Node] = []
    var heap: [Int] = []
    for (symbol, count) in counts.enumerated() where count > 0 {
      nodes.append(Node(count: count, id: symbol, children: nil))
      heap.append(nodes.count - 1)
    }
    if heap.isEmpty { return lengths }
    if heap.count == 1 {
      lengths[nodes[heap[0]].id] = 1
      return lengths
    }
    func less(_ a: Int, _ b: Int) -> Bool {
      (nodes[a].count, nodes[a].id) < (nodes[b].count, nodes[b].id)
    }
    var nextID = symbols
    while heap.count > 1 {
      heap.sort { less($0, $1) }
      let a = heap.removeFirst()
      let b = heap.removeFirst()
      nodes.append(Node(count: nodes[a].count + nodes[b].count, id: nextID, children: (a, b)))
      nextID += 1
      heap.append(nodes.count - 1)
    }
    var stack: [(Int, Int)] = [(heap[0], 0)]
    while let (node, depth) = stack.popLast() {
      if let (left, right) = nodes[node].children {
        stack.append((left, depth + 1))
        stack.append((right, depth + 1))
      } else {
        lengths[nodes[node].id] = UInt8(depth)
      }
    }
    return lengths
  }

  init(counts: [Int]) {
    self.init(lengths: Self.lengths(counts: counts))
  }

  init(lengths: [UInt8]) {
    self.lengths = lengths
    let order = (0 ..< Self.symbols).filter { lengths[$0] > 0 }.sorted { (lengths[$0], $0) < (lengths[$1], $1) }
    var reversed = [UInt32](repeating: 0, count: Self.symbols)
    var code: UInt32 = 0
    var previous = 0
    for symbol in order {
      let length = Int(lengths[symbol])
      code <<= UInt32(length - previous)
      var value = code, flipped: UInt32 = 0
      for _ in 0 ..< length { flipped = (flipped << 1) | (value & 1); value >>= 1 }
      reversed[symbol] = flipped
      code += 1
      previous = length
    }
    reversedCodes = reversed
    let maximum = max(1, order.map { Int(lengths[$0]) }.max() ?? 1)
    maximumUsedLength = maximum
    var table = [UInt8](repeating: 0, count: 1 << maximum)
    if order.count == 1 {
      let symbol = UInt8(order[0])
      for index in table.indices { table[index] = symbol | (1 << 4) }
    } else {
      for symbol in order {
        let length = Int(lengths[symbol])
        let block = 1 << (maximum - length)
        for high in 0 ..< block {
          table[Int(reversed[symbol]) | (high << length)] = UInt8(symbol) | UInt8(length << 4)
        }
      }
    }
    self.table = table
  }

  /// Kraft sum of the present symbols' lengths (1 for a complete code).
  var kraftSum: Double { lengths.filter { $0 > 0 }.reduce(0) { $0 + pow(2, -Double($1)) } }

  /// Bits a byte costs: its low nibble's code then its high nibble's.
  var byteBits: [Int] { (0 ..< 256).map { Int(lengths[$0 & 15]) + Int(lengths[$0 >> 4]) } }
}

/// Rows of packed bytes coded independently, each starting on a byte boundary.
struct NibbleRowStream: Sendable {
  let payload: [UInt8]
  /// `rows + 1` byte offsets into `payload`.
  let offsets: [UInt32]

  static func histogram(_ bytes: UnsafeBufferPointer<UInt8>) -> [Int] {
    let chunks = max(1, min(32, bytes.count / (4 << 20)))
    let partials = UnsafeMutablePointer<Int>.allocate(capacity: chunks * 16)
    partials.initialize(repeating: 0, count: chunks * 16)
    defer { partials.deallocate() }
    DispatchQueue.concurrentPerform(iterations: chunks) { chunk in
      var local = [Int](repeating: 0, count: 256)
      let start = bytes.count * chunk / chunks, end = bytes.count * (chunk + 1) / chunks
      for index in start ..< end { local[Int(bytes[index])] += 1 }
      for value in 0 ..< 256 {
        partials[chunk * 16 + (value & 15)] += local[value]
        partials[chunk * 16 + (value >> 4)] += local[value]
      }
    }
    return (0 ..< 16).map { symbol in (0 ..< chunks).reduce(0) { $0 + partials[$1 * 16 + symbol] } }
  }

  /// Byte length of every coded row (no payload is written).
  static func rowBytes(_ bytes: UnsafeBufferPointer<UInt8>, rowBytes: Int, code: NibbleHuffmanCode) -> [Int] {
    let rows = rowBytes == 0 ? 0 : bytes.count / rowBytes
    let cost = code.byteBits
    var sizes = [Int](repeating: 0, count: rows)
    sizes.withUnsafeMutableBufferPointer { sizes in
      DispatchQueue.concurrentPerform(iterations: max(1, min(64, rows))) { chunk in
        let start = rows * chunk / max(1, min(64, rows)), end = rows * (chunk + 1) / max(1, min(64, rows))
        for row in start ..< end {
          var bits = 0
          let base = row * rowBytes
          for index in base ..< base + rowBytes { bits += cost[Int(bytes[index])] }
          sizes[row] = (bits + 7) / 8
        }
      }
    }
    return sizes
  }

  static func encode(_ bytes: UnsafeBufferPointer<UInt8>, rowBytes: Int, code: NibbleHuffmanCode) throws -> NibbleRowStream {
    let sizes = Self.rowBytes(bytes, rowBytes: rowBytes, code: code)
    var offsets = [UInt32](repeating: 0, count: sizes.count + 1)
    var total = 0
    for (row, size) in sizes.enumerated() {
      total += size
      guard total <= Int(UInt32.max) else {
        throw CoreFailure(code: "invalid_input", message: "A coded tensor over 4 GiB is not supported by the study.")
      }
      offsets[row + 1] = UInt32(total)
    }
    var payload = [UInt8](repeating: 0, count: total)
    let rows = sizes.count
    let lengths = code.lengths.map { UInt64($0) }
    let codes = code.reversedCodes.map { UInt64($0) }
    payload.withUnsafeMutableBufferPointer { out in
      offsets.withUnsafeBufferPointer { offsets in
        let parts = max(1, min(64, rows))
        DispatchQueue.concurrentPerform(iterations: parts) { chunk in
          for row in rows * chunk / parts ..< rows * (chunk + 1) / parts {
            var position = Int(offsets[row])
            var accumulator: UInt64 = 0
            var count: UInt64 = 0
            let base = row * rowBytes
            for index in base ..< base + rowBytes {
              let byte = Int(bytes[index])
              for symbol in [byte & 15, byte >> 4] {
                accumulator |= codes[symbol] << count
                count += lengths[symbol]
                while count >= 8 {
                  out[position] = UInt8(truncatingIfNeeded: accumulator)
                  position += 1
                  accumulator >>= 8
                  count -= 8
                }
              }
            }
            if count > 0 { out[position] = UInt8(truncatingIfNeeded: accumulator) }
          }
        }
      }
    }
    return NibbleRowStream(payload: payload, offsets: offsets)
  }

  /// CPU reference decode back to packed bytes (low nibble first).
  func decode(rowBytes: Int, code: NibbleHuffmanCode) -> [UInt8] {
    let rows = offsets.count - 1
    var out = [UInt8](repeating: 0, count: rows * rowBytes)
    let maximum = code.maximumUsedLength
    for row in 0 ..< rows {
      var position = Int(offsets[row])
      let end = Int(offsets[row + 1])
      var accumulator: UInt64 = 0
      var count = 0
      for index in 0 ..< rowBytes * 2 {
        while count < maximum && position < end {
          accumulator |= UInt64(payload[position]) << UInt64(count)
          position += 1
          count += 8
        }
        let entry = code.table[Int(accumulator & ((1 << UInt64(maximum)) - 1))]
        let symbol = entry & 15
        let length = Int(entry >> 4)
        out[row * rowBytes + index / 2] |= index % 2 == 0 ? symbol : symbol << 4
        accumulator >>= UInt64(length)
        count -= length
      }
    }
    return out
  }
}

/// The GPU decode: one thread per row, the LUT in threadgroup memory.
enum NibbleHuffmanGPUDecoder {
  static let source = """
    threadgroup uchar lut_tg[32768];
    uint tid = thread_position_in_threadgroup.x;
    uint tg_size = threads_per_threadgroup.x;
    uint row = thread_position_in_grid.x;
    uint total_rows = meta[0];
    uint symbols_per_row = meta[1];
    uint maxlen = meta[2];
    uint lut_size = meta[3];
    for (uint idx = tid; idx < lut_size; idx += tg_size) {
      lut_tg[idx] = lut[idx];
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (row >= total_rows) return;
    uint pos = offsets[row];
    uint end = offsets[row + 1];
    ulong acc = 0;
    int nbits = 0;
    ulong mask = (((ulong)1) << maxlen) - 1;
    ulong base = (ulong)row * symbols_per_row;
    for (uint i = 0; i < symbols_per_row; i++) {
      while (nbits < (int)maxlen && pos < end) {
        acc |= ((ulong)payload[pos]) << nbits;
        pos++;
        nbits += 8;
      }
      uchar entry = lut_tg[(uint)(acc & mask)];
      out[base + i] = entry & 0xF;
      acc >>= (entry >> 4);
      nbits -= (int)(entry >> 4);
    }
    """

  static let kernel = MLXFast.metalKernel(
    name: "orvlet_nibble_huffman_decode_rows_v1", inputNames: ["payload", "offsets", "lut", "meta"],
    outputNames: ["out"], source: source)

  struct Prepared {
    let payload: MLXArray
    let offsets: MLXArray
    let table: MLXArray
    let meta: MLXArray
    let rows: Int
    let symbolsPerRow: Int
  }

  static func prepare(_ stream: NibbleRowStream, rows: Int, rowBytes: Int, code: NibbleHuffmanCode) -> Prepared {
    let payload = stream.payload.isEmpty ? MLXArray([UInt8(0)]) : MLXArray(stream.payload)
    let prepared = Prepared(payload: payload, offsets: MLXArray(stream.offsets), table: MLXArray(code.table),
      meta: MLXArray([UInt32(rows), UInt32(rowBytes * 2), UInt32(code.maximumUsedLength), UInt32(code.table.count)]),
      rows: rows, symbolsPerRow: rowBytes * 2)
    eval(prepared.payload, prepared.offsets, prepared.table, prepared.meta)
    return prepared
  }

  /// Decoded nibble symbols `[rows, 2 · rowBytes]` (uint8).
  static func decode(_ prepared: Prepared) -> MLXArray {
    let threads = 256
    let grid = max(threads, (prepared.rows + threads - 1) / threads * threads)
    return kernel([prepared.payload, prepared.offsets, prepared.table, prepared.meta],
      grid: (grid, 1, 1), threadGroup: (threads, 1, 1),
      outputShapes: [[prepared.rows, prepared.symbolsPerRow]], outputDTypes: [.uint8])[0]
  }

  /// Repacks decoded symbols into bytes (low nibble first).
  static func repack(_ symbols: MLXArray) -> MLXArray {
    let pairs = symbols.reshaped([symbols.dim(0), symbols.dim(1) / 2, 2])
    return pairs[0..., 0..., 0] | (pairs[0..., 0..., 1] << MLXArray(UInt8(4)))
  }
}

/// `orvlet-engine expert-entropy-study`: measures, decodes, times and writes a verdict.
enum EngineExpertEntropyStudy {
  struct Options {
    var input: URL
    var output: URL?
    var shardLimit: Int?
    var allowPartial = false
    var repeats = 5
    var storageFile: URL?
  }

  struct TensorEntry {
    let name: String
    let file: String
    let dtype: String
    let shape: [Int]
    let start: Int
    let end: Int
  }

  struct GroupResult: Encodable {
    let group: String
    let layer: Int?
    let tensors: Int
    let experts: Int
    let rows: Int
    let rowBytes: Int
    let codeBytes: Int
    let compressedBytes: Int
    let ratio: Double
    let entropyBitsPerNibble: Double
    let entropyBoundBytes: Int
    let maximumCodeLength: Int
    let bitExact: Bool
    let decodeMillisecondsWhole: Double
    let decodeGBPerSecond: Double
    let tokenRows: Int
    let decodeMillisecondsOneToken: Double
  }

  struct Pack: Encodable {
    let path: String
    let modelType: String
    let streamable: Bool
    let installed: Bool
    let shardsIndexed: Int
    let shardsPresent: Int
    let shardsStudied: [String]
    let routedLayers: Int
    let studiedLayers: Int
    let experts: Int
    let expertsPerToken: Int
    let incompleteGroupsSkipped: Int
  }

  struct Storage: Encodable {
    let file: String
    let bytesRead: Int
    let gbPerSecond: Double
    let residentFractionBefore: Double
    let note: String?
  }

  struct Verdict: Encodable {
    let codeBytesPerToken: Double
    let compressedFraction: Double
    let bytesSavedPerToken: Double
    let storageMillisecondsSavedPerToken: Double
    let decodeMillisecondsAddedPerToken: Double
    let headroom: Bool
    let proposeEngineChange: Bool
    let reason: String
  }

  struct Report: Encodable {
    let object = "orvlet.expert-entropy-study"
    let pack: Pack
    let device: String
    let groups: [GroupResult]
    let codeBytes: Int
    let compressedBytes: Int
    let entropyBoundBytes: Int
    let storage: Storage
    let verdict: Verdict
    let milliseconds: Int
  }

  static let usage = "Usage: orvlet-engine expert-entropy-study --input <pack folder> [--output <file.json>] [--shards all|N] [--allow-partial] [--repeats N] [--storage-file <file>]"

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var allowPartial = false
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      if flag == "--allow-partial" { allowPartial = true; index += 1; continue }
      guard ["--input", "--output", "--shards", "--repeats", "--storage-file"].contains(flag), index + 1 < arguments.count,
        values[flag] == nil else { throw CoreFailure(code: "invalid_input", message: usage) }
      values[flag] = arguments[index + 1]
      index += 2
    }
    guard let input = values["--input"], input.hasPrefix("/") else { throw CoreFailure(code: "invalid_input", message: usage) }
    var options = Options(input: URL(fileURLWithPath: input, isDirectory: true))
    options.allowPartial = allowPartial
    if let output = values["--output"] {
      guard output.hasPrefix("/") else { throw CoreFailure(code: "invalid_input", message: "--output must be an absolute path.") }
      options.output = URL(fileURLWithPath: output)
    }
    if let shards = values["--shards"], shards != "all" {
      guard let count = Int(shards), count > 0 else { throw CoreFailure(code: "invalid_input", message: "--shards is all or a positive count.") }
      options.shardLimit = count
    }
    if let repeats = values["--repeats"] {
      guard let count = Int(repeats), (1 ... 100).contains(count) else { throw CoreFailure(code: "invalid_input", message: "--repeats is 1 to 100.") }
      options.repeats = count
    }
    if let file = values["--storage-file"] {
      guard file.hasPrefix("/") else { throw CoreFailure(code: "invalid_input", message: "--storage-file must be an absolute path.") }
      options.storageFile = URL(fileURLWithPath: file)
    }
    return options
  }

  static func headers(_ url: URL) throws -> [String: (dtype: String, shape: [Int], start: Int, end: Int)] {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    let size = Int(try handle.seekToEnd())
    try handle.seek(toOffset: 0)
    guard let prefix = try handle.read(upToCount: 8), prefix.count == 8 else {
      throw CoreFailure(code: "invalid_input", message: "\(url.lastPathComponent) has a truncated header.")
    }
    let length = Int(prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self) }.littleEndian)
    guard length > 0, length < 100_000_000, length <= size - 8, let data = try handle.read(upToCount: length), data.count == length,
      let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "invalid_input", message: "\(url.lastPathComponent) has an invalid header.")
    }
    var result: [String: (String, [Int], Int, Int)] = [:]
    for (name, value) in json where name != "__metadata__" {
      guard let entry = value as? [String: Any], let dtype = entry["dtype"] as? String,
        let shape = (entry["shape"] as? [NSNumber])?.map(\.intValue), let offsets = (entry["data_offsets"] as? [NSNumber])?.map(\.intValue),
        offsets.count == 2, offsets[0] <= offsets[1], 8 + length + offsets[1] <= size else {
        throw CoreFailure(code: "invalid_input", message: "\(url.lastPathComponent) declares an invalid tensor \(name).")
      }
      result[name] = (dtype, shape, 8 + length + offsets[0], 8 + length + offsets[1])
    }
    return result
  }

  /// Whether a tensor holds routed-expert codes the study entropy-codes.
  static func isCodeTensor(_ name: String, dtype: String, names: Set<String>) -> Bool {
    guard NativeExpertStreaming.isRoutedExpertTensor(name) else { return false }
    if name.hasSuffix(NativeJANGHFormatContract.packedSuffix) { return true }
    guard name.hasSuffix(".weight"), ["U8", "U32", "I8", "U16"].contains(dtype) else { return false }
    return names.contains(String(name.dropLast(".weight".count)) + ".scales")
  }

  /// `model.layers.3.mlp.experts.17.up_proj.weight` and its siblings share the group
  /// `model.layers.3.mlp.experts.*.up_proj.weight`; a stacked bank is its own group.
  static func groupKey(_ name: String) -> (key: String, expert: Int?) {
    guard let range = name.range(of: #"\.experts\.\d+\."#, options: .regularExpression) else { return (name, nil) }
    let digits = name[range].dropFirst(".experts.".count).dropLast()
    return (name.replacingCharacters(in: range, with: ".experts.*."), Int(digits))
  }

  static func layer(_ name: String) -> Int? {
    guard let range = name.range(of: #"layers\.\d+\."#, options: .regularExpression) else { return nil }
    return Int(name[range].dropFirst("layers.".count).dropLast())
  }

  static func configuration(_ input: URL) throws -> (modelType: String, experts: Int, perToken: Int) {
    guard let data = try? Data(contentsOf: input.appendingPathComponent("config.json")),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "model_not_found", message: "\(input.path) has no readable config.json.")
    }
    let scopes = [root, root["text_config"] as? [String: Any] ?? [:]]
    func integer(_ keys: [String]) -> Int? {
      for scope in scopes { for key in keys { if let value = (scope[key] as? NSNumber)?.intValue, value > 0 { return value } } }
      return nil
    }
    guard let experts = integer(["num_experts", "n_routed_experts", "num_local_experts", "moe_num_experts"]),
      let perToken = integer(["num_experts_per_tok", "moe_topk", "top_k", "num_experts_per_token"]) else {
      throw CoreFailure(code: "invalid_input", message: "config.json declares no routed experts (num_experts and num_experts_per_tok).")
    }
    let modelType = (root["model_type"] as? String) ?? ((root["text_config"] as? [String: Any])?["model_type"] as? String) ?? "unknown"
    return (modelType, experts, perToken)
  }

  static func pread(_ url: URL, start: Int, count: Int) throws -> [UInt8] {
    let descriptor = open(url.path, O_RDONLY)
    guard descriptor >= 0 else { throw CoreFailure(code: "model_not_found", message: "Cannot open \(url.lastPathComponent).") }
    defer { close(descriptor) }
    var bytes = [UInt8](repeating: 0, count: count)
    var done = 0
    try bytes.withUnsafeMutableBytes { buffer in
      while done < count {
        let read = Darwin.pread(descriptor, buffer.baseAddress! + done, min(count - done, 64 << 20), off_t(start + done))
        guard read > 0 else { throw CoreFailure(code: "io_error", message: "Short read from \(url.lastPathComponent).") }
        done += read
      }
    }
    return bytes
  }

  static func median(_ values: [Double]) -> Double {
    let sorted = values.sorted()
    return sorted.isEmpty ? 0 : sorted[sorted.count / 2]
  }

  static func time(_ repeats: Int, _ body: () -> MLXArray) -> Double {
    eval(body())
    var samples: [Double] = []
    for _ in 0 ..< repeats {
      let started = DispatchTime.now().uptimeNanoseconds
      eval(body())
      samples.append(Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6)
    }
    return median(samples)
  }

  /// Sequential uncached read throughput, with the resident fraction measured first.
  static func storageThroughput(_ url: URL) throws -> Storage {
    let descriptor = open(url.path, O_RDONLY)
    guard descriptor >= 0 else { throw CoreFailure(code: "model_not_found", message: "Cannot open \(url.path).") }
    defer { close(descriptor) }
    var info = stat()
    fstat(descriptor, &info)
    let length = min(Int(info.st_size), 4 << 30)
    var resident = 0.0
    if let mapped = mmap(nil, length, PROT_READ, MAP_SHARED, descriptor, 0), mapped != MAP_FAILED {
      let page = Int(getpagesize())
      let pages = (length + page - 1) / page
      var vector = [CChar](repeating: 0, count: pages)
      if mincore(mapped, length, &vector) == 0 {
        resident = Double(vector.filter { $0 & 1 != 0 }.count) / Double(max(pages, 1))
      }
      munmap(mapped, length)
    }
    _ = fcntl(descriptor, F_NOCACHE, 1)
    let chunk = 16 << 20
    let buffer = UnsafeMutableRawPointer.allocate(byteCount: chunk, alignment: 16384)
    defer { buffer.deallocate() }
    var done = 0
    let started = DispatchTime.now().uptimeNanoseconds
    while done < length {
      let read = Darwin.pread(descriptor, buffer, min(chunk, length - done), off_t(done))
      guard read > 0 else { break }
      done += read
    }
    let seconds = Double(DispatchTime.now().uptimeNanoseconds - started) / 1e9
    return Storage(file: url.path, bytesRead: done, gbPerSecond: seconds > 0 ? Double(done) / seconds / 1e9 : 0,
      residentFractionBefore: resident,
      note: resident > 0.05 ? "Part of the file was already in the page cache, so this is partly a memory read, not an SSD read." : nil)
  }

  /// The verdict arithmetic (spec "Verdict").
  static func verdict(codeBytesPerToken: Double, compressedFraction: Double, storageGBPerSecond: Double,
    decodeMillisecondsPerToken: Double, streamable: Bool, installed: Bool) -> Verdict {
    let saved = codeBytesPerToken * (1 - compressedFraction)
    let savedMilliseconds = storageGBPerSecond > 0 ? saved / (storageGBPerSecond * 1e9) * 1000 : 0
    let headroom = savedMilliseconds > decodeMillisecondsPerToken
    let propose = headroom && streamable && installed
    let reason: String
    if !headroom {
      reason = String(format: "Reading %.0f fewer bytes per token saves %.3f ms of storage time, less than the %.3f ms the GPU decode adds; no engine change is proposed.",
        saved, savedMilliseconds, decodeMillisecondsPerToken)
    } else if !streamable || !installed {
      reason = String(format: "The codes save %.3f ms per token against %.3f ms of decode, but this pack is %@; no engine change is proposed from it.",
        savedMilliseconds, decodeMillisecondsPerToken, !streamable ? "not one the expert store streams" : "not fully installed")
    } else {
      reason = String(format: "Saving %.3f ms of storage time per token exceeds the %.3f ms decode; an entropy-coded expert read may be proposed.",
        savedMilliseconds, decodeMillisecondsPerToken)
    }
    return Verdict(codeBytesPerToken: codeBytesPerToken, compressedFraction: compressedFraction, bytesSavedPerToken: saved,
      storageMillisecondsSavedPerToken: savedMilliseconds, decodeMillisecondsAddedPerToken: decodeMillisecondsPerToken,
      headroom: headroom, proposeEngineChange: propose, reason: reason)
  }

  /// Codes, decodes and times one group of routed-expert code tensors.
  static func study(group: String, members: [TensorEntry], directory: URL, perToken: Int, repeats: Int) throws -> GroupResult {
    let sorted = members.sorted { (groupKey($0.name).expert ?? 0) < (groupKey($1.name).expert ?? 0) }
    guard let first = sorted.first, let last = first.shape.last else {
      throw CoreFailure(code: "invalid_input", message: "\(group) has no tensors.")
    }
    let element = (first.end - first.start) / max(1, first.shape.reduce(1, *))
    let rowBytes = last * element
    var bytes: [UInt8] = []
    for member in sorted {
      guard member.shape.last == last, member.dtype == first.dtype else {
        throw CoreFailure(code: "invalid_input", message: "\(member.name) does not share its group's row layout.")
      }
      bytes += try pread(directory.appendingPathComponent(member.file), start: member.start, count: member.end - member.start)
    }
    guard rowBytes > 0, bytes.count % rowBytes == 0 else { throw CoreFailure(code: "invalid_input", message: "\(group) rows do not divide.") }
    let rows = bytes.count / rowBytes
    let stacked = sorted.count == 1 && first.shape.count >= 3
    let experts = stacked ? first.shape[0] : sorted.count
    let rowsPerExpert = rows / max(1, experts)
    let (counts, stream, code): ([Int], NibbleRowStream, NibbleHuffmanCode) = try bytes.withUnsafeBufferPointer { buffer in
      let counts = NibbleRowStream.histogram(buffer)
      let code = NibbleHuffmanCode(counts: counts)
      return (counts, try NibbleRowStream.encode(buffer, rowBytes: rowBytes, code: code), code)
    }
    let total = Double(counts.reduce(0, +))
    let entropy = counts.filter { $0 > 0 }.reduce(0.0) { partial, count in
      let p = Double(count) / total
      return partial - p * log2(p)
    }
    // Whole-group decode, checked bit for bit on the GPU.
    let prepared = NibbleHuffmanGPUDecoder.prepare(stream, rows: rows, rowBytes: rowBytes, code: code)
    let original = MLXArray(bytes).reshaped([rows, rowBytes])
    let decoded = NibbleHuffmanGPUDecoder.decode(prepared)
    let exact = (NibbleHuffmanGPUDecoder.repack(decoded) .== original).all().item(Bool.self)
    guard exact else { throw CoreFailure(code: "decode_mismatch", message: "The GPU decode of \(group) differs from its bytes.") }
    let wholeMilliseconds = time(repeats) { NibbleHuffmanGPUDecoder.decode(prepared) }
    // One token's share: the rows of `perToken` experts in one launch.
    let tokenRows = min(rows, max(1, perToken * rowsPerExpert))
    let tokenEnd = Int(stream.offsets[tokenRows])
    let tokenStream = NibbleRowStream(payload: Array(stream.payload[0 ..< tokenEnd]), offsets: Array(stream.offsets[0 ... tokenRows]))
    let tokenPrepared = NibbleHuffmanGPUDecoder.prepare(tokenStream, rows: tokenRows, rowBytes: rowBytes, code: code)
    let tokenCheck = (NibbleHuffmanGPUDecoder.repack(NibbleHuffmanGPUDecoder.decode(tokenPrepared)) .== original[0 ..< tokenRows]).all().item(Bool.self)
    guard tokenCheck else { throw CoreFailure(code: "decode_mismatch", message: "The one-token decode of \(group) differs from its bytes.") }
    let tokenMilliseconds = time(repeats) { NibbleHuffmanGPUDecoder.decode(tokenPrepared) }
    let compressed = stream.payload.count + 4 * rows + 16
    Memory.clearCache()
    return GroupResult(group: group, layer: layer(group), tensors: sorted.count, experts: experts, rows: rows, rowBytes: rowBytes,
      codeBytes: bytes.count, compressedBytes: compressed, ratio: Double(compressed) / Double(bytes.count),
      entropyBitsPerNibble: entropy, entropyBoundBytes: Int((entropy * total / 8).rounded(.up)),
      maximumCodeLength: code.maximumUsedLength, bitExact: exact,
      decodeMillisecondsWhole: wholeMilliseconds,
      decodeGBPerSecond: wholeMilliseconds > 0 ? Double(bytes.count) / (wholeMilliseconds / 1000) / 1e9 : 0,
      tokenRows: tokenRows, decodeMillisecondsOneToken: tokenMilliseconds)
  }

  static func run(_ options: Options, log: (String) -> Void = { _ in }) throws -> Report {
    let started = Date()
    let input = options.input
    let (modelType, experts, perToken) = try configuration(input)
    guard let indexData = try? Data(contentsOf: input.appendingPathComponent("model.safetensors.index.json")),
      let index = try? JSONSerialization.jsonObject(with: indexData) as? [String: Any],
      let map = index["weight_map"] as? [String: String], !map.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "The study needs model.safetensors.index.json.")
    }
    let indexedShards = Array(Set(map.values)).sorted()
    guard indexedShards.allSatisfy({ !$0.contains("/") && $0.hasSuffix(".safetensors") }) else {
      throw CoreFailure(code: "invalid_input", message: "The index names an invalid shard.")
    }
    let present = indexedShards.filter { FileManager.default.fileExists(atPath: input.appendingPathComponent($0).path) }
    let installed = present.count == indexedShards.count
    guard installed || options.allowPartial else {
      throw CoreFailure(code: "model_not_found",
        message: "\(indexedShards.count - present.count) of \(indexedShards.count) shards are missing; install the pack or pass --allow-partial.")
    }
    guard !present.isEmpty else { throw CoreFailure(code: "model_not_found", message: "No shard of the pack is present.") }
    let allNames = Set(map.keys)
    let routedLayers = Set(map.keys.filter { NativeExpertStreaming.isRoutedExpertTensor($0) }.compactMap(layer)).count
    // Groups from the index, so a group with members outside the studied shards is known.
    var membersByGroup: [String: [String]] = [:]
    var shardHeaders: [String: [String: (dtype: String, shape: [Int], start: Int, end: Int)]] = [:]
    var studied: [String] = []
    for shard in present {
      let header = try headers(input.appendingPathComponent(shard))
      let codes = header.filter { isCodeTensor($0.key, dtype: $0.value.dtype, names: allNames) }
      guard !codes.isEmpty else { continue }
      if let limit = options.shardLimit, studied.count >= limit { break }
      shardHeaders[shard] = header
      studied.append(shard)
    }
    guard !studied.isEmpty else { throw CoreFailure(code: "invalid_input", message: "No studied shard holds routed-expert codes.") }
    var dtypeOf: [String: String] = [:]
    for header in shardHeaders.values { for (name, value) in header { dtypeOf[name] = value.dtype } }
    for name in map.keys where NativeExpertStreaming.isRoutedExpertTensor(name) {
      let packed = name.hasSuffix(NativeJANGHFormatContract.packedSuffix)
        || (name.hasSuffix(".weight") && allNames.contains(String(name.dropLast(".weight".count)) + ".scales"))
      guard packed else { continue }
      membersByGroup[groupKey(name).key, default: []].append(name)
    }
    let studiedSet = Set(studied)
    var results: [GroupResult] = []
    var skipped = 0
    var layerCodeBytes: [Int: Int] = [:]
    var layerDecode: [Int: Double] = [:]
    var incompleteLayers = Set<Int>()
    for (group, names) in membersByGroup.sorted(by: { $0.key < $1.key }) {
      guard names.allSatisfy({ studiedSet.contains(map[$0]!) }) else {
        if names.contains(where: { studiedSet.contains(map[$0]!) }) { skipped += 1; layer(group).map { _ = incompleteLayers.insert($0) } }
        continue
      }
      let members = try names.map { name -> TensorEntry in
        let file = map[name]!
        guard let header = shardHeaders[file]?[name] else { throw CoreFailure(code: "invalid_input", message: "\(name) is missing from \(file).") }
        return TensorEntry(name: name, file: file, dtype: header.dtype, shape: header.shape, start: header.start, end: header.end)
      }
      guard isCodeTensor(names[0], dtype: members[0].dtype, names: allNames) else { continue }
      log("[orvlet-engine] expert-entropy-study: \(group)")
      let result = try study(group: group, members: members, directory: input, perToken: perToken, repeats: options.repeats)
      results.append(result)
      if let layer = result.layer {
        layerCodeBytes[layer, default: 0] += result.codeBytes
        layerDecode[layer, default: 0] += result.decodeMillisecondsOneToken
      }
    }
    guard !results.isEmpty else { throw CoreFailure(code: "invalid_input", message: "No complete routed-expert code group lies in the studied shards.") }
    let completeLayers = layerCodeBytes.keys.filter { !incompleteLayers.contains($0) }
    let usedLayers = completeLayers.isEmpty ? Array(layerCodeBytes.keys) : completeLayers
    let meanLayerBytes = Double(usedLayers.reduce(0) { $0 + layerCodeBytes[$1]! }) / Double(max(1, usedLayers.count))
    let meanLayerDecode = usedLayers.reduce(0.0) { $0 + layerDecode[$1]! } / Double(max(1, usedLayers.count))
    let codeBytesPerToken = Double(perToken) * meanLayerBytes / Double(experts) * Double(max(routedLayers, 1))
    let codeBytes = results.reduce(0) { $0 + $1.codeBytes }
    let compressedBytes = results.reduce(0) { $0 + $1.compressedBytes }
    func size(_ shard: String) -> Int {
      ((try? FileManager.default.attributesOfItem(atPath: input.appendingPathComponent(shard).path))?[.size] as? NSNumber)?.intValue ?? 0
    }
    let storageURL = options.storageFile ?? input.appendingPathComponent(studied.max { size($0) < size($1) }!)
    let storage = try storageThroughput(storageURL)
    let streamable = NativeJANGHExpertStore.supports(directory: input)
    let pack = Pack(path: input.path, modelType: modelType, streamable: streamable, installed: installed,
      shardsIndexed: indexedShards.count, shardsPresent: present.count, shardsStudied: studied, routedLayers: routedLayers,
      studiedLayers: usedLayers.count, experts: experts, expertsPerToken: perToken, incompleteGroupsSkipped: skipped)
    let decision = verdict(codeBytesPerToken: codeBytesPerToken, compressedFraction: Double(compressedBytes) / Double(codeBytes),
      storageGBPerSecond: storage.gbPerSecond, decodeMillisecondsPerToken: meanLayerDecode * Double(max(routedLayers, 1)),
      streamable: streamable, installed: installed)
    return Report(pack: pack, device: GPU.deviceInfo().architecture, groups: results, codeBytes: codeBytes,
      compressedBytes: compressedBytes, entropyBoundBytes: results.reduce(0) { $0 + $1.entropyBoundBytes }, storage: storage,
      verdict: decision, milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded()))
  }

  static func main(_ arguments: [String], write: (String) -> Void) -> Int32 {
    do {
      let options = try parse(arguments)
      let report = try run(options) { line in try? FileHandle.standardError.write(contentsOf: Data((line + "\n").utf8)) }
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      let data = try encoder.encode(report)
      if let output = options.output {
        let pretty = JSONEncoder()
        pretty.outputFormatting = [.sortedKeys, .withoutEscapingSlashes, .prettyPrinted]
        try pretty.encode(report).write(to: output)
      }
      write(String(decoding: data, as: UTF8.self))
      return 0
    } catch {
      let message = LocalModelServer.message(for: error)
      if let data = try? JSONSerialization.data(withJSONObject: ["event": "error", "message": message], options: [.sortedKeys]) {
        write(String(decoding: data, as: UTF8.self))
      }
      return 1
    }
  }
}
