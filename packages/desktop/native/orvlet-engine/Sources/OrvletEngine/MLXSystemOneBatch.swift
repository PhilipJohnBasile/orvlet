// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import MLX
import MLXLMCommon

/// True batch dimension over independent questions; no concurrent generation tasks.
enum MLXSystemOneBatch {
  static func score(context: ModelContext, request: SystemOneRequest, contextLimit: Int,
    serialReference: Bool = false) throws -> SystemOneBatchResult {
    let original = context.model.parameters().mapValues { $0.reshaped($0.shape) }
    // Float32 floating parameters remove batch-shape-dependent BF16 rounding; packed weights stay packed.
    context.model.apply { $0.dtype.isFloatingPoint ? $0.asType(.float32) : $0 }
    defer { context.model.update(parameters: original) }
    eval(context.model.parameters().flattened().map { $0.1 })
    let rows = SystemOneBatchPrompt.prompts(request).map { context.tokenizer.encode(text: $0, addSpecialTokens: true) }
    guard rows.allSatisfy({ $0.count >= 2 && $0.count <= contextLimit }) else {
      throw LocalAPIInputError.invalid("System One input exceeds the loaded context and was not truncated.")
    }
    let labelIDs = try SystemOneBatchPrompt.labels.map { label -> Int in
      let ids = context.tokenizer.encode(text: label, addSpecialTokens: false)
      guard ids.count == 1, context.tokenizer.decode(tokenIds: ids, skipSpecialTokens: false) == label else {
        throw SystemOneBatchPrompt.unsupported("Batched System One requires exact single-token A–Z labels.")
      }
      return ids[0]
    }
    guard Set(labelIDs).count == 26 else { throw SystemOneBatchPrompt.unsupported("System One label tokens are not distinct.") }
    let parameters = GenerateParameters(maxTokens: 1, temperature: 1)
    func newCache() throws -> [KVCache] {
      let cache = try context.model.newCache(parameters: parameters)
      guard !cache.isEmpty, cache.allSatisfy({ type(of: $0) == KVCacheSimple.self }) else {
        throw SystemOneBatchPrompt.unsupported("Batched System One currently requires full-attention MLX KVCacheSimple layers; hybrid, recurrent, rotating and quantized caches need separate qualification.")
      }
      return cache
    }
    var forwards = 0
    let pacing = EnginePowerPacingProcessor()
    func forward(_ tokens: MLXArray, _ cache: [KVCache]) throws -> MLXArray {
      try Task.checkCancellation()
      let logits = context.model(tokens, cache: cache)
      eval(logits, cache.flatMap { $0.state })
      forwards += 1
      _ = pacing.process(logits: logits)
      SystemOneBatchPrompt.onForward?(forwards)
      try Task.checkCancellation()
      return logits
    }
    func candidates(_ row: MLXArray, _ count: Int) throws -> [Double] {
      let values = row.asArray(Float.self)
      guard labelIDs.prefix(count).allSatisfy({ values.indices.contains($0) }) else {
        throw SystemOneBatchPrompt.unsupported("System One label token is outside this model's output vocabulary.")
      }
      let result = labelIDs.prefix(count).map { Double(values[$0]) }
      guard result.allSatisfy(\.isFinite) else { throw CoreFailure(code: "provider_failure", message: "System One produced nonfinite logits.") }
      return result
    }
    if serialReference {
      var results: [[Double]] = []
      for (index, row) in rows.enumerated() {
        let cache = try newCache()
        var last: MLXArray?
        for start in stride(from: 0, to: row.count, by: 128) {
          last = try forward(MLXArray(row[start..<min(row.count, start + 128)].map(Int32.init))[.newAxis], cache)
        }
        results.append(try candidates(last![0, -1], request.questions[index].keys.count))
      }
      return SystemOneBatchResult(logits: results, sharedPrefillTokens: 0, questionTokens: rows.reduce(0) { $0 + $1.count }, forwardCalls: forwards, batchRows: 1, precision: "mlx_float32_floating_parameters")
    }
    let prefix = SystemOneBatchPrompt.prefixLength(rows)
    let base = try newCache()
    for start in stride(from: 0, to: prefix, by: 128) {
      _ = try forward(MLXArray(rows[0][start..<min(prefix, start + 128)].map(Int32.init))[.newAxis], base)
    }
    var batch = try newCache()
    if prefix > 0 {
      for index in base.indices {
        batch[index].state = base[index].state.map { concatenated(Array(repeating: $0, count: rows.count), axis: 0) }
      }
    }
    eval(batch.flatMap { $0.state })
    let suffixes = rows.map { Array($0.dropFirst(prefix)) }
    let longest = suffixes.map(\.count).max() ?? 0
    var results = Array(repeating: [Double](), count: rows.count)
    let chunk = 16
    var start = 0
    while start < longest {
      let remaining = longest - start
      // Avoid a final single-position batch without evaluating beyond the admitted context.
      let size = remaining == chunk + 1 ? chunk - 1 : min(chunk, remaining)
      let tokens = suffixes.flatMap { suffix in
        (start..<(start + size)).map { Int32($0 < suffix.count ? suffix[$0] : labelIDs[0]) }
      }
      let logits = try forward(MLXArray(tokens).reshaped([rows.count, size]), batch)
      for row in rows.indices where (start..<(start + size)).contains(suffixes[row].count - 1) {
        results[row] = try candidates(logits[row, suffixes[row].count - 1 - start], request.questions[row].keys.count)
      }
      start += size
    }
    let real = suffixes.reduce(0) { $0 + $1.count }
    return SystemOneBatchResult(logits: results, sharedPrefillTokens: prefix, questionTokens: real,
      paddingTokens: longest * rows.count - real, forwardCalls: forwards, batchRows: rows.count, precision: "mlx_float32_floating_parameters")
  }
}
