// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Host side of rec's resident Flint decode kernel, after rec's engine/src/rec_mlx/kernels/megakernel.py (`FullModel`) and cache.py
// (`KVStorage`), github.com/recursive-oss/rec, revision 497c9035923e6886fbaa6f9bc557b30eb3857a42, Apache-2.0 (licence text in
// third-party/upstream). Weight bank layout, descriptor rows, scratch sizes and KV bank layout follow rec exactly because the Metal
// text indexes them.
// Modified by Orvlet: changes are listed in third-party/copied-components.json and specs/orvlet-engine-flint-megakernel-row-2040.md.
// Modified by Orvlet contributors, 2026: rewritten in Swift over MLX Swift arrays; the model's parameters are re-pointed at views of the
// packed banks so the weights are held once; decode is lazy (no per-token evaluation) and sampling stays in the Engine's pipeline.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Decodes one token for all 49 layers and the output layer in one Metal dispatch (M5 Max only, Flint's exact shapes).
final class NativeFlintMegakernel: @unchecked Sendable {
  struct Unsupported: Error, CustomStringConvertible { let description: String }

  static let blockTokens = 65_536
  static let maximumBlocks = 4
  static func contextRefusal(_ tokens: Int) -> String? {
    let limit = blockTokens * maximumBlocks
    return tokens > limit
      ? "resident Flint kernel not used: the admitted \(tokens)-token context exceeds its \(limit)-token storage; using the native cache path"
      : nil
  }
  static let localWindow = 513
  static let layers = 49
  static let workers = 76, mlpWorkers = 64, headWorkers = 64
  static let threads = 256
  static let vocabulary = 150_144
  static let alignment = 256

  /// `Apple M5 Max` on `applegpu_g17s` is the one chip the shipped kernel text (76 workers, 64 MLP and head workers) was rendered for.
  static func unsupportedReason() -> String? {
    var size = 0
    sysctlbyname("machdep.cpu.brand_string", nil, &size, nil, 0)
    var buffer = [CChar](repeating: 0, count: max(size, 1))
    sysctlbyname("machdep.cpu.brand_string", &buffer, &size, nil, 0)
    let brand = String(cString: buffer)
    let architecture = GPU.deviceInfo().architecture
    guard architecture == "applegpu_g17s", brand == "Apple M5 Max" else {
      return "the resident Flint kernel is verified on the Apple M5 Max (applegpu_g17s) only; this is \(brand) (\(architecture))"
    }
    return nil
  }

  private(set) var banks: [MLXArray] = []
  /// 50 rows of 64 words: the layer descriptors, with the KV offsets of each layer in words 61 and 62.
  private(set) var rows: [[UInt32]] = Array(repeating: Array(repeating: 0, count: 64), count: 50)
  let silu: MLXArray
  let configuration = MLXArray([UInt32(1)])
  private let decodeKernel: MLXFast.MLXFastKernel
  private let writeKernel: MLXFast.MLXFastKernel
  let globalLayers: [Bool]

  /// Packs the model's weights into 13 banks of four layers (rec's layout), re-points the model's parameters at views of them, and
  /// builds the kernels.
  init(model: NativeFlintModel) throws {
    if let reason = Self.unsupportedReason() { throw Unsupported(description: reason) }
    let configuration = model.configuration
    guard configuration.hiddenLayers == Self.layers, configuration.hiddenSize == 2048, configuration.quantGroupSize == 64,
      configuration.quantBits == 4, configuration.routedExpertBits == 4,
      configuration.attentionHeads == 32, configuration.kvHeads == 4, configuration.headDimension == 128,
      configuration.numExperts == 256, configuration.topK == 6, configuration.slidingWindow == Self.localWindow,
      configuration.vocabularySize == Self.vocabulary else {
      throw Unsupported(description: "the resident Flint kernel needs Flint's exact 4-bit shapes")
    }
    globalLayers = (0..<Self.layers).map { configuration.noRopeLayers.contains($0) }
    var parameters = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
    var rebound: [String: MLXArray] = [:]
    var bankList: [MLXArray] = []

    for first in stride(from: 0, to: Self.layers, by: 4) {
      var pieces: [(array: MLXArray, offset: Int, key: String?)] = []
      var size = 0
      let bankID = bankList.count
      @discardableResult func add(_ array: MLXArray, key: String?) -> UInt32 {
        let pad = (Self.alignment - size % Self.alignment) % Self.alignment
        size += pad
        let offset = size
        size += array.nbytes
        pieces.append((array, offset, key))
        return UInt32(offset)
      }
      func tensor(_ key: String) throws -> MLXArray {
        guard let value = parameters[key] else { throw Unsupported(description: "missing tensor \(key)") }
        return value
      }
      func linear(_ row: inout [UInt32], _ base: Int, _ prefix: String) throws {
        let weight = try tensor(prefix + ".weight"), scales = try tensor(prefix + ".scales"), biases = try tensor(prefix + ".biases")
        let w = add(weight, key: prefix + ".weight"), s = add(scales, key: prefix + ".scales"), b = add(biases, key: prefix + ".biases")
        row[base ..< base + 5] = [w, s, b, UInt32(weight.dim(-2)), UInt32(scales.dim(-1) * configuration.quantGroupSize)]
      }
      for layer in first ..< min(first + 4, Self.layers) {
        let prefix = "model.layers.\(layer)"
        var d = rows[layer]
        let sparse = !configuration.denseLayers.contains(layer)
        d[0] = UInt32(bankID); d[1] = globalLayers[layer] ? 1 : 0; d[2] = sparse ? 1 : 0
        d[3] = add(try tensor(prefix + ".input_layernorm.weight"), key: prefix + ".input_layernorm.weight")
        d[4] = add(try tensor(prefix + ".post_attention_layernorm.weight"), key: prefix + ".post_attention_layernorm.weight")
        d[5] = add(try tensor(prefix + ".self_attn.q_norm.weight"), key: prefix + ".self_attn.q_norm.weight")
        d[6] = add(try tensor(prefix + ".self_attn.k_norm.weight"), key: prefix + ".self_attn.k_norm.weight")
        d[7] = add(try tensor(prefix + ".self_attn.softmax_offset").asType(.bfloat16), key: nil)
        if sparse {
          let router = try tensor(prefix + ".mlp.gate.weight")
          d[8] = add(router.asType(.float32), key: nil)
          d[9] = add(try tensor(prefix + ".mlp.gate.expert_bias").asType(.float32), key: nil)
          d[60] = add(router.asType(.bfloat16), key: nil)
        }
        try linear(&d, 10, prefix + ".self_attn.q_proj")
        try linear(&d, 15, prefix + ".self_attn.k_proj")
        try linear(&d, 20, prefix + ".self_attn.v_proj")
        try linear(&d, 25, prefix + ".self_attn.o_proj")
        let mlp = prefix + (sparse ? ".mlp.switch_mlp" : ".mlp")
        try linear(&d, 30, mlp + ".gate_proj")
        try linear(&d, 35, mlp + ".up_proj")
        try linear(&d, 40, mlp + ".down_proj")
        if sparse {
          try linear(&d, 45, prefix + ".mlp.shared_expert.gate_proj")
          try linear(&d, 50, prefix + ".mlp.shared_expert.up_proj")
          try linear(&d, 55, prefix + ".mlp.shared_expert.down_proj")
        }
        rows[layer] = d
      }
      if first == 48 {
        var d = rows[49]
        d[0] = UInt32(bankID)
        d[3] = add(try tensor("model.norm.weight"), key: "model.norm.weight")
        try linear(&d, 10, "model.embed_tokens")
        try linear(&d, 30, "lm_head")
        rows[49] = d
      }
      var parts: [MLXArray] = []
      var cursor = 0
      for piece in pieces {
        if piece.offset > cursor { parts.append(MLXArray.zeros([piece.offset - cursor], dtype: .uint8)) }
        parts.append(piece.array.reshaped(-1).view(dtype: .uint8))
        cursor = piece.offset + piece.array.nbytes
      }
      let bank = concatenated(parts)
      eval(bank)
      for piece in pieces {
        guard let key = piece.key, let original = parameters[key] else { continue }
        rebound[key] = bank[piece.offset ..< piece.offset + original.nbytes].view(dtype: original.dtype).reshaped(original.shape)
        parameters[key] = nil  // release the original as the view takes over
      }
      bankList.append(bank)
      pieces.removeAll()
      parts.removeAll()
      Memory.clearCache()
    }
    banks = bankList
    try model.update(parameters: ModuleParameters.unflattened(rebound), verify: [])
    eval(model)
    let gates = MLXArray(0 ..< UInt32(65_536)) << 16
    silu = MLXNN.silu(gates.view(dtype: .float32).asType(.bfloat16))
    eval(silu)
    decodeKernel = Self.makeDecodeKernel()
    writeKernel = MLXFast.metalKernel(name: "flint_write_kv", inputNames: ["storage", "keys", "values", "layout"],
      outputNames: ["done"], source: NativeFlintMegakernelSource.writeKV)
  }

  private static let clearControlFooter = #"""
    SYNC();
    if (group == 0) {
        for (uint i = tid; i < 1024u; i += 256u) {
            atomic_store_explicit(control + i, 0u, memory_order_relaxed);
        }
    }
"""#

  private static func makeDecodeKernel() -> MLXFast.MLXFastKernel {
    MLXFast.metalKernel(
      name: "flint_decode_fast_activation",
      inputNames: (0..<13).map { "bank\($0)" } + ["metadata", "kv0", "kv1", "kv2", "kv3", "parameters", "silu_table", "private_control", "configuration"],
      outputNames: ["logits", "trace", "diagnostic", "profile", "workspace", "partials", "statistics", "routing"],
      source: NativeFlintMegakernelSource.body + clearControlFooter, header: NativeFlintMegakernelSource.header)
  }

  // MARK: KV storage

  /// The bank storage the kernel reads and appends to: per global layer `[2][4][capacity][128]` bfloat16 in blocks of 65,536 tokens,
  /// per sliding layer a 513-token ring in block 0.
  final class Storage {
    let rows: [[UInt32]]
    let metadata: MLXArray
    private(set) var banks: [MLXArray]
    private(set) var capacity = 0
    private let globalElements: Int
    private let localElements: Int

    init(rows source: [[UInt32]], globalLayers: [Bool]) {
      var rows = source
      let globalCount = globalLayers.filter { $0 }.count
      globalElements = globalCount * NativeFlintMegakernel.blockTokens * 1024
      var globalIndex = 0, localIndex = 0
      for layer in 0 ..< NativeFlintMegakernel.layers {
        if globalLayers[layer] {
          rows[layer][61] = UInt32(globalIndex * NativeFlintMegakernel.blockTokens * 1024)
          rows[layer][62] = UInt32(NativeFlintMegakernel.blockTokens)
          globalIndex += 1
        } else {
          rows[layer][61] = UInt32(globalElements + localIndex * NativeFlintMegakernel.localWindow * 1024)
          rows[layer][62] = UInt32(NativeFlintMegakernel.localWindow)
          localIndex += 1
        }
      }
      localElements = localIndex * NativeFlintMegakernel.localWindow * 1024
      self.rows = rows
      metadata = MLXArray(rows.flatMap { $0 }).reshaped(50, 64)
      eval(metadata)
      banks = (0 ..< NativeFlintMegakernel.maximumBlocks).map { _ in MLXArray.zeros([1, 1024], dtype: .bfloat16) }
      eval(banks)
    }

    func grow(to needed: Int) {
      precondition(needed <= NativeFlintMegakernel.blockTokens * NativeFlintMegakernel.maximumBlocks, "context beyond the kernel's 262,144-token storage")
      let count = (needed + NativeFlintMegakernel.blockTokens - 1) / NativeFlintMegakernel.blockTokens
      for index in capacity / NativeFlintMegakernel.blockTokens ..< count {
        let size = globalElements + (index == 0 ? localElements : 0)
        let block = MLXArray.zeros([size / 1024, 1024], dtype: .bfloat16)
        eval(block)
        banks[index] = block
        capacity = (index + 1) * NativeFlintMegakernel.blockTokens
      }
    }
  }

  func makeStorage() -> Storage { Storage(rows: rows, globalLayers: globalLayers) }

  /// Writes `keys` and `values` (`[1, 4, count, 128]` bfloat16) of layer `layer` into the storage at token position `offset`.
  func write(_ storage: Storage, layer: Int, offset: Int, keys: MLXArray, values: MLXArray) {
    let start = Int(storage.rows[layer][61]), cap = Int(storage.rows[layer][62])
    let count = keys.dim(-2)
    var begin = 0
    while begin < count {
      let (block, position) = (offset + begin).quotientAndRemainder(dividingBy: cap)
      let size = min(count - begin, cap - position)
      let k = keys[.ellipsis, begin ..< begin + size, 0...].asType(.bfloat16), v = values[.ellipsis, begin ..< begin + size, 0...].asType(.bfloat16)
      let result = writeKernel([storage.banks[min(block, storage.banks.count - 1)], contiguous(k), contiguous(v),
        MLXArray([UInt32(start), UInt32(cap), UInt32(position), UInt32(size)])],
        grid: (size * 512, 1, 1), threadGroup: (256, 1, 1), outputShapes: [[1]], outputDTypes: [.uint32])
      eval(result)
      begin += size
    }
  }

  // MARK: Decode

  /// One decode session over a storage: where the next token sits and where the prompt ended.
  final class Session {
    let storage: Storage
    var position: Int
    let initial: Int
    let limit: Int
    private(set) var control: MLXArray
    var stepCalls: Int = 0
    init(storage: Storage, position: Int, limit: Int) {
      self.storage = storage
      self.position = position
      initial = position
      self.limit = limit
      let zeroControl = MLXArray.zeros([1024], dtype: .uint32)
      eval(zeroControl)
      self.control = zeroControl
    }

    func resetControl() {
      let zeroControl = MLXArray.zeros([1024], dtype: .uint32)
      eval(zeroControl)
      self.control = zeroControl
    }
  }

  /// The logits (`[150144]`, bfloat16) for `token` at the session's position; the new token's keys and values are appended on the GPU.
  func step(_ session: Session, token: MLXArray) -> MLXArray {
    precondition(session.position + 1 <= session.limit, "decode context limit exhausted")
    session.storage.grow(to: session.position + 1)
    let id = token.reshaped(-1)[0 ..< 1].asType(.uint32)
    let parameters = concatenated([id, MLXArray([UInt32(session.position), UInt32(session.initial), UInt32(Self.layers)])])
    let outputs = decodeKernel(
      banks + [session.storage.metadata] + session.storage.banks + [parameters, silu, session.control, configuration],
      grid: (Self.threads * Self.workers, 1, 1), threadGroup: (Self.threads, 1, 1),
      outputShapes: [[Self.vocabulary], [50, 2048], [Self.workers], [1], [78_848], [32 * 1024 * 128 / 2], [32 * 1024 * 2], [1280]],
      outputDTypes: [.bfloat16, .bfloat16, .uint32, .uint32, .bfloat16, .float32, .float32, .uint32])
    session.position += 1
    session.stepCalls += 1
    return outputs[0]
  }
}
