// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Independent implementation of the EXL3 trellis format described by
// turboderp-org/exllamav3@151539c77abc7ab7425d30da7a4e8e3c5c154e7b (MIT) and
// the routed-expert pack contract of beamivalice/sushi@3fb7c409e35641040d1ae9cc16a04ff439b7f351
// (MIT, docs/pack-format.md). No source code is copied; attribution and the
// format citation live in specs/exl3-sushi-packs.md.

import Foundation

/// Procedural EXL3 codebooks (exllamav3 `codebook.cuh` `decode_3inst<cb>`).
enum NativeEXL3Codebook: String, Sendable {
  case mcg
  case mul1

  /// Index used by the Metal kernels.
  var kernelIndex: Int { self == .mcg ? 1 : 2 }
}

/// Codebook plus codeword window: the decoder keeps the low `window` bits of
/// the 16-bit trellis state before decoding (sushi `Window.mask`; 16 = no mask).
struct NativeEXL3Decode: Equatable, Sendable {
  let codebook: NativeEXL3Codebook
  let window: Int

  init(codebook: NativeEXL3Codebook, window: Int) throws {
    guard (8...16).contains(window) else {
      throw NativeEXL3Error.invalid("EXL3 codeword window \(window) is outside 8...16.")
    }
    self.codebook = codebook
    self.window = window
  }

  var mask: UInt32 { (UInt32(1) << UInt32(window)) - 1 }
}

/// A trellis rate keyed by `n`, the uint16 halfwords per 256-weight tile
/// (K = n / 16). Weight `t` (encode order) owns the 16-bit window ending at
/// bit `((t + 1) * n) >> 4` of the tile's tail-biting bitstream.
struct NativeEXL3Rate: Equatable, Sendable {
  let halfwords: Int

  init(halfwords: Int) throws {
    guard (16...128).contains(halfwords), halfwords.isMultiple(of: 2) else {
      throw NativeEXL3Error.invalid("EXL3 tile width of \(halfwords) halfwords is not an even value in 16...128.")
    }
    self.halfwords = halfwords
  }

  var totalBits: Int { 16 * halfwords }
  var words32: Int { halfwords / 2 }
  func bitEnd(_ t: Int) -> Int { ((t + 1) * halfwords) >> 4 }
}

enum NativeEXL3Error {
  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }
}

/// Plain-Swift reference decoder. It is the oracle for the Metal kernels and
/// documents the exact bit layout:
/// - a tile is `n` uint16 words; 32-bit word `i` is `w[2i] | w[2i+1] << 16`
///   and the bitstream is read most-significant bit first across those words
///   (exllamav3 `pack_trellis` writes MSB-first uint16s, then swaps halves);
/// - encoded weight `p` maps to row-major tile slot `tensorCorePermutation[p]`
///   (exllamav3 `tensor_core_perm`); tile rows run along the input dimension;
/// - the weight matrix is `[in, out]` with tiles `[in/16, out/16]` row-major.
enum NativeEXL3Reference {
  static let tensorCorePermutation: [Int] = {
    var perm = [Int](repeating: 0, count: 256)
    for t in 0..<32 {
      let r0 = (t % 4) * 2, c0 = t / 4
      let slots = [(r0, c0), (r0 + 1, c0), (r0 + 8, c0), (r0 + 9, c0),
                   (r0, c0 + 8), (r0 + 1, c0 + 8), (r0 + 8, c0 + 8), (r0 + 9, c0 + 8)]
      for (j, slot) in slots.enumerated() { perm[t * 8 + j] = slot.0 * 16 + slot.1 }
    }
    return perm
  }()

  /// Encode index of row-major tile slot `(row, column)`; the inverse of
  /// `tensorCorePermutation`, in the closed form the kernels use.
  static func encodeIndex(row r: Int, column c: Int) -> Int {
    let thread = (c % 8) * 4 + (r % 8) / 2
    return thread * 8 + (c / 8) * 4 + (r / 8) * 2 + (r % 2)
  }

  /// f16 bit pattern of a codeword (window mask already applied).
  static func decode(codeword: UInt32, codebook: NativeEXL3Codebook) -> UInt16 {
    switch codebook {
    case .mcg:
      let x = (codeword &* 0xCBAC_1FED & 0x8FFF_8FFF) ^ 0x3B60_3B60
      let lo = Float(Float16(bitPattern: UInt16(truncatingIfNeeded: x)))
      let hi = Float(Float16(bitPattern: UInt16(truncatingIfNeeded: x >> 16)))
      // Both halves lie within a few binades, so the f32 sum is exact and the
      // single f16 rounding equals CUDA's __hadd.
      return Float16(lo + hi).bitPattern
    case .mul1:
      let x = codeword &* 0x83DC_D12D
      let sum = (x & 0xFF) + ((x >> 8) & 0xFF) + ((x >> 16) & 0xFF) + (x >> 24) + 0x6400
      let h = Float(Float16(bitPattern: UInt16(truncatingIfNeeded: sum)))
      let inverse = Float(Float16(bitPattern: 0x1EEE)), bias = Float(Float16(bitPattern: 0xC931))
      // h * inverse is exact in f32 and the sum stays on the 2^-18 grid below
      // magnitude 4, so this is one rounding, equal to CUDA's __hfma.
      return Float16(h * inverse + bias).bitPattern
    }
  }

  /// The 256 raw 16-bit codewords of one tile in encode order.
  static func codewords(_ tile: ArraySlice<UInt16>, rate: NativeEXL3Rate) -> [UInt32] {
    precondition(tile.count == rate.halfwords)
    let base = tile.startIndex
    func word(_ i: Int) -> UInt64 {
      UInt64(tile[base + 2 * i]) | (UInt64(tile[base + 2 * i + 1]) << 16)
    }
    return (0..<256).map { p in
      let end = rate.bitEnd(p) + rate.totalBits
      let first = (end - 16) / 32, last = (end - 1) / 32
      let shift = (last + 1) * 32 - end
      let merged = (word(first % rate.words32) << 32) | word(last % rate.words32)
      return UInt32((merged >> UInt64(shift)) & 0xFFFF)
    }
  }

  /// Row-major `[16 * 16]` f16 bit patterns of one tile.
  static func decodeTile(_ tile: ArraySlice<UInt16>, rate: NativeEXL3Rate, decode: NativeEXL3Decode) -> [UInt16] {
    var out = [UInt16](repeating: 0, count: 256)
    for (p, codeword) in codewords(tile, rate: rate).enumerated() {
      out[tensorCorePermutation[p]] = Self.decode(codeword: codeword & decode.mask, codebook: decode.codebook)
    }
    return out
  }

  /// One expert's inner matrix `[input, output]` as f16 bit patterns.
  static func innerMatrix(
    trellis: ArraySlice<UInt16>, input: Int, output: Int, rate: NativeEXL3Rate, decode: NativeEXL3Decode
  ) -> [UInt16] {
    let tilesN = output / 16
    precondition(trellis.count == (input / 16) * tilesN * rate.halfwords)
    var out = [UInt16](repeating: 0, count: input * output)
    for tk in 0..<(input / 16) {
      for tn in 0..<tilesN {
        let start = trellis.startIndex + (tk * tilesN + tn) * rate.halfwords
        let tile = decodeTile(trellis[start..<(start + rate.halfwords)], rate: rate, decode: decode)
        for r in 0..<16 {
          for c in 0..<16 { out[(tk * 16 + r) * output + tn * 16 + c] = tile[r * 16 + c] }
        }
      }
    }
    return out
  }

  /// In-place orthonormal Sylvester H128 over every 128-block (H[i][j] =
  /// (-1)^popcount(i & j) / sqrt(128), exllamav3 `get_hadamard(128)`).
  static func hadamard128(_ values: inout [Float]) {
    precondition(values.count.isMultiple(of: 128))
    for block in stride(from: 0, to: values.count, by: 128) {
      var h = 1
      while h < 128 {
        for i in stride(from: block, to: block + 128, by: 2 * h) {
          for j in i..<(i + h) {
            let a = values[j], b = values[j + h]
            values[j] = a + b
            values[j + h] = a - b
          }
        }
        h *= 2
      }
      for j in block..<(block + 128) { values[j] *= 0.08838834764831845 }
    }
  }

  /// `y = x W` for one expert: `W = diag(suh) H W0 H diag(svh)` (exllamav3
  /// `LinearEXL3.get_weight_tensor`), computed as in its forward pass.
  static func project(
    _ x: [Float], trellis: ArraySlice<UInt16>, suh: ArraySlice<Float16>, svh: ArraySlice<Float16>,
    input: Int, output: Int, rate: NativeEXL3Rate, decode: NativeEXL3Decode
  ) -> [Float] {
    var prepared = zip(x, suh).map { $0 * Float($1) }
    hadamard128(&prepared)
    let inner = innerMatrix(trellis: trellis, input: input, output: output, rate: rate, decode: decode)
    var y = [Float](repeating: 0, count: output)
    for k in 0..<input where prepared[k] != 0 {
      for o in 0..<output { y[o] += prepared[k] * Float(Float16(bitPattern: inner[k * output + o])) }
    }
    hadamard128(&y)
    return zip(y, svh).map { $0 * Float($1) }
  }

  /// exllamav3 `pack_trellis_kernel`: K-bit steps (encode order) to the
  /// stored tile. Used by tests to hand-build blocks from known states.
  static func pack(steps: [UInt16], bits: Int) -> [UInt16] {
    precondition(steps.count == 256 && (1...8).contains(bits))
    var stream = [UInt16](repeating: 0, count: 16 * bits)
    for span in 0..<16 {
      var j = bits * span, k = 32
      var buffer: UInt32 = 0
      for n in 0..<16 {
        k -= bits
        buffer |= (UInt32(steps[span * 16 + n]) & ((1 << bits) - 1)) << UInt32(k)
        if k <= 16 {
          stream[j] = UInt16(truncatingIfNeeded: buffer >> 16)
          buffer <<= 16
          k += 16
          j += 1
        }
      }
    }
    var stored = stream
    for i in stride(from: 0, to: stored.count, by: 2) { stored.swapAt(i, i + 1) }
    return stored
  }
}

/// Strict `config.json` `expert_quant` declaration (sushi pack contract).
struct NativeEXL3ExpertQuant: Equatable, Sendable {
  /// Widest admitted rate, in halfwords per tile (16 * k).
  let maxHalfwords: Int
  let decode: NativeEXL3Decode

  init(declaration: Any) throws {
    guard let object = declaration as? [String: Any] else {
      throw NativeEXL3Error.invalid("expert_quant must be a JSON object.")
    }
    guard let format = object["format"] as? String else {
      throw NativeEXL3Error.invalid("expert_quant.format must be a string.")
    }
    guard format == "exl3" else {
      throw NativeEXL3Error.invalid("expert_quant.format '\(format)' is not an implemented expert format.")
    }
    guard let k = object["k"] as? NSNumber, CFGetTypeID(k) != CFBooleanGetTypeID() else {
      throw NativeEXL3Error.invalid("expert_quant.k must be a number.")
    }
    let halfwords = k.doubleValue * 16
    guard halfwords.isFinite, halfwords == halfwords.rounded(), halfwords >= 16, halfwords <= 128 else {
      throw NativeEXL3Error.invalid("expert_quant.k \(k) is not a rate in 1...8 with an even tile width.")
    }
    maxHalfwords = try NativeEXL3Rate(halfwords: Int(halfwords)).halfwords
    guard let name = object["codebook"] as? String else {
      throw NativeEXL3Error.invalid("expert_quant.codebook must be a string.")
    }
    guard let codebook = NativeEXL3Codebook(rawValue: name) else {
      throw NativeEXL3Error.invalid("expert_quant.codebook '\(name)' is not mcg or mul1.")
    }
    var window = 16
    if let raw = object["window"], !(raw is NSNull) {
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue == number.doubleValue.rounded()
      else { throw NativeEXL3Error.invalid("expert_quant.window must be an integer.") }
      window = number.intValue
    }
    decode = try NativeEXL3Decode(codebook: codebook, window: window)
    if let scales = object["out_scales"], !(scales is NSNull), scales as? String != "svh" {
      throw NativeEXL3Error.invalid("expert_quant.out_scales must be 'svh'.")
    }
  }
}

/// One stacked EXL3 bank (`trellis` `[E, in/16, out/16, n]` U16, `suh`
/// `[E, in]` F16, `svh` `[E, out]` F16) admitted from a safetensors header.
struct NativeEXL3Bank: Equatable, Sendable {
  let prefix: String
  let experts: Int
  let input: Int
  let output: Int
  let rate: NativeEXL3Rate
}

enum NativeEXL3Headers {
  struct Tensor: Equatable {
    let dtype: String
    let shape: [Int]
    let start: Int
    let end: Int
  }

  /// Parses a safetensors header (8-byte little-endian length + JSON). With
  /// `fileSize` the data region must exactly cover the file.
  static func parse(_ data: Data, fileSize: Int? = nil) throws -> (tensors: [String: Tensor], metadata: [String: String]) {
    guard data.count >= 8 else { throw NativeEXL3Error.invalid("safetensors header is truncated.") }
    let length = data.prefix(8).enumerated().reduce(UInt64(0)) { $0 | (UInt64($1.element) << (8 * UInt64($1.offset))) }
    guard length > 0, length <= 100_000_000, UInt64(data.count) >= 8 + length else {
      throw NativeEXL3Error.invalid("safetensors header length is invalid.")
    }
    let json = data.subdata(in: (data.startIndex + 8)..<(data.startIndex + 8 + Int(length)))
    guard let root = try? JSONSerialization.jsonObject(with: json) as? [String: Any] else {
      throw NativeEXL3Error.invalid("safetensors header is not a JSON object.")
    }
    var tensors: [String: Tensor] = [:]
    var metadata: [String: String] = [:]
    let sizes = ["U16": 2, "F16": 2, "BF16": 2, "F32": 4, "U32": 4, "U8": 1, "I32": 4]
    for (name, value) in root {
      if name == "__metadata__" {
        guard let map = value as? [String: String] else {
          throw NativeEXL3Error.invalid("safetensors __metadata__ must map strings to strings.")
        }
        metadata = map
        continue
      }
      guard let entry = value as? [String: Any], let dtype = entry["dtype"] as? String,
        let size = sizes[dtype], let shape = entry["shape"] as? [Int], shape.allSatisfy({ $0 >= 0 }),
        let offsets = entry["data_offsets"] as? [Int], offsets.count == 2, offsets[0] >= 0, offsets[1] >= offsets[0]
      else { throw NativeEXL3Error.invalid("safetensors tensor \(name) has an invalid entry.") }
      let count = shape.reduce(1) { $0.multipliedReportingOverflow(by: $1).partialValue }
      guard count.multipliedReportingOverflow(by: size).partialValue == offsets[1] - offsets[0] else {
        throw NativeEXL3Error.invalid("safetensors tensor \(name) byte range does not match its shape.")
      }
      tensors[name] = Tensor(dtype: dtype, shape: shape, start: offsets[0], end: offsets[1])
    }
    let ranges = tensors.values.sorted { $0.start < $1.start }
    var cursor = 0
    for range in ranges {
      guard range.start == cursor else { throw NativeEXL3Error.invalid("safetensors data ranges overlap or leave gaps.") }
      cursor = range.end
    }
    if let fileSize, fileSize != 8 + Int(length) + cursor {
      throw NativeEXL3Error.invalid("safetensors data region does not match the file size.")
    }
    return (tensors, metadata)
  }

  /// Admits every routed EXL3 bank in one shard header against the declared
  /// expert quantization and the expert geometry. Non-EXL3 tensors refuse:
  /// these shards hold routed banks only.
  static func admit(
    _ data: Data, quant: NativeEXL3ExpertQuant, experts: Int, hidden: Int, intermediate: Int,
    fileSize: Int? = nil
  ) throws -> [NativeEXL3Bank] {
    let (tensors, metadata) = try parse(data, fileSize: fileSize)
    if !metadata.isEmpty {
      guard metadata["format"] == "exl3", metadata["codebook"] == quant.decode.codebook.rawValue,
        Int(metadata["window"] ?? "16") == quant.decode.window,
        let k = Double(metadata["k"] ?? ""), k * 16 <= Double(quant.maxHalfwords)
      else { throw NativeEXL3Error.invalid("EXL3 shard stamp disagrees with expert_quant.") }
    }
    var banks: [NativeEXL3Bank] = []
    var consumed = Set<String>()
    for name in tensors.keys.sorted() where name.hasSuffix(".trellis") {
      let prefix = String(name.dropLast(".trellis".count))
      guard let role = ["gate_proj", "up_proj", "down_proj"].first(where: { prefix.hasSuffix(".mlp.switch_mlp." + $0) })
      else { throw NativeEXL3Error.invalid("EXL3 tensor \(name) is not a routed switch_mlp projection.") }
      let (input, output) = role == "down_proj" ? (intermediate, hidden) : (hidden, intermediate)
      guard let trellis = tensors[name], let suh = tensors[prefix + ".suh"], let svh = tensors[prefix + ".svh"],
        trellis.dtype == "U16", suh.dtype == "F16", svh.dtype == "F16", trellis.shape.count == 4,
        trellis.shape[0] == experts, trellis.shape[1] * 16 == input, trellis.shape[2] * 16 == output,
        suh.shape == [experts, input], svh.shape == [experts, output],
        input.isMultiple(of: 128), output.isMultiple(of: 128)
      else { throw NativeEXL3Error.invalid("EXL3 bank \(prefix) does not match the expert geometry.") }
      let rate = try NativeEXL3Rate(halfwords: trellis.shape[3])
      guard rate.halfwords <= quant.maxHalfwords else {
        throw NativeEXL3Error.invalid("EXL3 bank \(prefix) is wider than expert_quant.k.")
      }
      banks.append(.init(prefix: prefix, experts: experts, input: input, output: output, rate: rate))
      consumed.formUnion([name, prefix + ".suh", prefix + ".svh"])
    }
    guard !banks.isEmpty, consumed == Set(tensors.keys) else {
      throw NativeEXL3Error.invalid("EXL3 shard holds tensors outside complete trellis/suh/svh banks.")
    }
    return banks
  }
}
