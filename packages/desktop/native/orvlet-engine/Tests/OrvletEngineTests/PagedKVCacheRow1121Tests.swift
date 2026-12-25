// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing

@testable import OrvletEngine

@Suite(.serialized) struct PagedKVCacheRow1121Tests {
  init() { MetalLibraryAnchor.register }

  @Test func appendStateRestoreTrimAndCopyKeepPageBoundaries() {
    let keys = MLXArray((0..<70).map { Float($0) }).reshaped([1, 2, 35, 1])
    let values = keys + 100
    let first = LabPagedKVCache()
    _ = first.update(keys: keys[.ellipsis, 0..<11, 0...], values: values[.ellipsis, 0..<11, 0...])
    let (allKeys, allValues) = first.update(
      keys: keys[.ellipsis, 11..<35, 0...], values: values[.ellipsis, 11..<35, 0...])

    #expect(first.offset == 35)
    #expect(first.pageCount == 3)
    #expect(allKeys.allClose(keys, rtol: 0, atol: 0).item(Bool.self))
    #expect(allValues.allClose(values, rtol: 0, atol: 0).item(Bool.self))
    #expect(first.denseState[0].shape == keys.shape)
    #expect(first.metaState == [""])

    let copy = first.copy() as! LabPagedKVCache
    #expect(copy.offset == 35 && copy.pageCount == 3)
    #expect(first.trim(5) == 5)
    #expect(first.offset == 30 && first.pageCount == 2)
    let appended = MLXArray([Float(1), 2]).reshaped([1, 2, 1, 1])
    _ = first.update(keys: appended, values: appended + 100)
    #expect(first.offset == 31 && first.pageCount == 2)
    #expect(
      copy.offset == 35 && copy.pageCount == 3,
      "Trimming and appending one cache must not mutate its copy.")
    #expect(copy.denseState[0].allClose(keys, rtol: 0, atol: 0).item(Bool.self))

    let restored = LabPagedKVCache()
    restored.denseState = copy.denseState
    #expect(restored.offset == 35 && restored.pageCount == 3)
    #expect(restored.denseState[0].allClose(keys, rtol: 0, atol: 0).item(Bool.self))
    #expect(restored.denseState[1].allClose(values, rtol: 0, atol: 0).item(Bool.self))
  }

  @Test func onlinePagedAttentionMatchesDenseMLXForCausalAndArrayMasks() {
    let prefixKeys = MLXArray((0..<76).map { Float($0 % 13) / 13 }).reshaped([1, 2, 19, 2])
    let prefixValues = MLXArray((0..<76).map { Float($0 % 7) / 7 }).reshaped([1, 2, 19, 2])
    let nextKeys = MLXArray((0..<12).map { Float($0 % 5) / 5 }).reshaped([1, 2, 3, 2])
    let nextValues = MLXArray((0..<12).map { Float($0 % 11) / 11 }).reshaped([1, 2, 3, 2])
    let queries = MLXArray((0..<24).map { Float($0 % 9) / 9 }).reshaped([1, 4, 3, 2])

    for (window, returnArray) in [(nil as Int?, false), (4 as Int?, true)] {
      let paged = LabPagedKVCache()
      let dense = KVCacheSimple()
      _ = paged.update(keys: prefixKeys, values: prefixValues)
      _ = dense.update(keys: prefixKeys, values: prefixValues)
      let pagedMask = paged.makeMask(n: 3, windowSize: window, returnArray: returnArray)
      let denseMask = dense.makeMask(n: 3, windowSize: window, returnArray: returnArray)
      let actual = paged.updateAndAttend(
        queries: queries, keys: nextKeys, values: nextValues, scale: 0.7, mask: pagedMask)
      let (denseKeys, denseValues) = dense.update(keys: nextKeys, values: nextValues)
      let expected = MLXFast.scaledDotProductAttention(
        queries: queries, keys: denseKeys, values: denseValues, scale: 0.7, mask: denseMask)

      #expect(
        actual.allClose(expected, rtol: 0.002, atol: 0.002).item(Bool.self),
        "paged mask route: \(returnArray)")
      #expect(paged.offset == dense.offset)
      #expect(paged.pageCount == 2)
    }
  }

  @Test func adapterPagesOnlyOrdinaryFullAttentionCacheAndKeepsPortableSlotShape() throws {
    let keys = MLXArray((0..<38).map { Float($0) }).reshaped([1, 1, 19, 2])
    let values = keys + 50
    let upstream = KVCacheSimple()
    _ = upstream.update(keys: keys, values: values)

    let paged = LabPagedKVModelAdapter.page(upstream) as! LabPagedKVCache
    #expect(paged.offset == 19 && paged.pageCount == 2)
    let untouched = RotatingKVCache(maxSize: 32)
    #expect(type(of: LabPagedKVModelAdapter.page(untouched)) == RotatingKVCache.self)

    let portable = LabPagedKVModelAdapter.portable(paged)
    #expect(type(of: portable) == KVCacheSimple.self)
    #expect(portable.state[0].allClose(keys, rtol: 0, atol: 0).item(Bool.self))
    #expect(portable.state[1].allClose(values, rtol: 0, atol: 0).item(Bool.self))
    try PromptCacheSlotMetadata.validate(
      ["0.0.0": "", "2.0": "__mlx_lm_state_v1__:KVCacheSimple", "1.orvlet.tokenCount": "19"],
      tensorShapes: ["0.0": [1, 1, 19, 2], "0.1": [1, 1, 19, 2]])
  }

  @Test func fullyMaskedPageDoesNotUnderflowLaterNegativeScores() {
    let keys = MLXArray(Array(repeating: Float(-10_000), count: 19)).reshaped([1, 1, 19, 1])
    let values = MLXArray((1...19).map(Float.init)).reshaped([1, 1, 19, 1])
    let queries = MLXArray([Float(1)]).reshaped([1, 1, 1, 1])
    let maskValues = MLXArray(
      Array(repeating: -Float.infinity, count: 16) + Array(repeating: Float(0), count: 3)
    )
    .reshaped([1, 1, 1, 19])
    let mask = MLXFast.ScaledDotProductAttentionMaskMode.array(maskValues)
    let paged = LabPagedKVCache()
    _ = paged.update(keys: keys[.ellipsis, 0..<16, 0...], values: values[.ellipsis, 0..<16, 0...])
    let actual = paged.updateAndAttend(
      queries: queries,
      keys: keys[.ellipsis, 16..<19, 0...],
      values: values[.ellipsis, 16..<19, 0...],
      scale: 0.1,
      mask: mask)

    #expect(
      actual.allClose(MLXArray([Float(18)]).reshaped([1, 1, 1, 1]), rtol: 0, atol: 0.001).item(
        Bool.self))
  }

  /// Qwen3-0.6B attention shape (16 query heads, 8 KV heads, head dim 128) over 698 positions, three
  /// attention blocks: at the model's own dtypes the paged result is no further from a float32
  /// reference than MLX's dense attention is.
  @Test func realShapePagedAttentionIsAsAccurateAsDenseAttention() {
    MLXRandom.seed(1121)
    let scale = 1 / Float(128).squareRoot()
    for dtype in [DType.bfloat16, DType.float16] {
      let total = 698, prefix = 690
      let keys = (MLXRandom.normal([1, 8, total, 128]) * 2).asType(dtype)
      let values = MLXRandom.normal([1, 8, total, 128]).asType(dtype)
      let queries = (MLXRandom.normal([1, 16, total - prefix, 128]) * 2).asType(dtype)
      let paged = LabPagedKVCache()
      let dense = KVCacheSimple()
      _ = paged.update(keys: keys[.ellipsis, 0..<prefix, 0...], values: values[.ellipsis, 0..<prefix, 0...])
      _ = dense.update(keys: keys[.ellipsis, 0..<prefix, 0...], values: values[.ellipsis, 0..<prefix, 0...])
      let mask = dense.makeMask(n: total - prefix, windowSize: nil, returnArray: false)
      let actual = paged.updateAndAttend(
        queries: queries, keys: keys[.ellipsis, prefix..., 0...], values: values[.ellipsis, prefix..., 0...],
        scale: scale, mask: paged.makeMask(n: total - prefix, windowSize: nil, returnArray: false))
      let (denseKeys, denseValues) = dense.update(
        keys: keys[.ellipsis, prefix..., 0...], values: values[.ellipsis, prefix..., 0...])
      let expected = MLXFast.scaledDotProductAttention(
        queries: queries, keys: denseKeys, values: denseValues, scale: scale, mask: mask)
      let reference = MLXFast.scaledDotProductAttention(
        queries: queries.asType(.float32), keys: denseKeys.asType(.float32),
        values: denseValues.asType(.float32), scale: scale, mask: mask)
      let pagedError = abs(actual.asType(.float32) - reference).max().item(Float.self)
      let denseError = abs(expected.asType(.float32) - reference).max().item(Float.self)
      print("row1121 attention \(dtype): paged error \(pagedError), dense error \(denseError)")
      #expect(paged.pageCount == 44 && actual.dtype == dtype)
      #expect(pagedError <= denseError * 1.01 + 1e-6, "\(dtype)")
    }
  }

  @Test func droppedCachesReleaseTheirPagesAndCopiesOwnTheirOwn() {
    let before = LabPagedKVCache.livePages
    let keys = MLXArray((0..<40).map { Float($0) }).reshaped([1, 1, 40, 1])
    var first: LabPagedKVCache? = LabPagedKVCache()
    _ = first?.update(keys: keys, values: keys)
    #expect(LabPagedKVCache.livePages == before + 3)
    var copy: KVCache? = first?.copy()
    #expect(LabPagedKVCache.livePages == before + 6, "a copy owns separate pages")
    #expect(first?.trim(30) == 30)
    #expect(LabPagedKVCache.livePages == before + 4, "trimmed pages are released")
    first = nil
    #expect(LabPagedKVCache.livePages == before + 3)
    #expect(LabPagedKVCache.pageCount([copy!, KVCacheSimple()]) == 3)
    #expect(LabPagedKVCache.pageCount([KVCacheSimple()]) == nil)
    copy = nil
    #expect(LabPagedKVCache.livePages == before)
  }

  @Test func loadSettingAndPortableLayoutTag() throws {
    func params(_ json: String) throws -> EngineControl.Params {
      try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8))
    }
    #expect(try EngineControl.loadProfile(params(#"{"pagedKVCache":true}"#)).pagedKVCache == true)
    #expect(try EngineControl.loadProfile(params(#"{"pagedKVCache":false}"#)).pagedKVCache == nil)
    #expect(try EngineControl.loadProfile(params("{}")).pagedKVCache == nil)
    #expect(throws: CoreFailure.self) {
      try EngineControl.validatePresetLoad(params(#"{"preset":"fast","pagedKVCache":true}"#))
    }
    let saved = try JSONEncoder().encode(NativeLoadProfile())
    #expect(try JSONDecoder().decode(NativeLoadProfile.self, from: saved).pagedKVCache == nil)
    var paging = NativeLoadProfile()
    paging.pagedKVCache = true
    #expect(paging != NativeLoadProfile(), "toggling paging is a different load")
    #expect(
      try JSONDecoder().decode(NativeLoadProfile.self, from: JSONEncoder().encode(paging)).pagedKVCache == true)

    let cache = LabPagedKVCache()
    let keys = MLXArray((0..<34).map { Float($0) }).reshaped([1, 1, 17, 2])
    _ = cache.update(keys: keys, values: keys)
    let portable = LabPagedKVModelAdapter.portable([cache, RotatingKVCache(maxSize: 8)])
    #expect(type(of: portable[0]) == KVCacheSimple.self && type(of: portable[1]) == RotatingKVCache.self)
    #expect(try NativeCachePersistenceCodec.layoutTag(portable[0]) == "KVCacheSimple")
    let encoded = try NativeCachePersistenceCodec.encode(portable.prefix(1).map { $0 }, compression: .none)
    #expect(encoded.metadata.isEmpty, "a flattened paged cache uses the upstream passthrough layout")
    let restored = LabPagedKVModelAdapter.paged(encoded.carriers)
    #expect((restored[0] as? LabPagedKVCache)?.pageCount == 2)
    #expect((restored[0] as! LabPagedKVCache).denseState[0].allClose(keys, rtol: 0, atol: 0).item(Bool.self))
  }

  /// The engine CLI reaches the paged cache and the long-chat benchmark (row 1121 user path).
  @Test func benchCommandTakesPagedCacheAndChatTurns() throws {
    let parsed = try EngineBenchCommand.parse(["--model", "m", "--paged-kv-cache", "--chat-turns", "12", "--context", "16384"])
    #expect(parsed.pagedKVCache && parsed.settings.chatTurns == 12 && parsed.contextTokens == 16384)
    #expect(try EngineBenchCommand.parse(["--model", "m"]).pagedKVCache == false)
    #expect(try EngineBenchCommand.parse(["--model", "m"]).settings.chatTurns == nil)
    for arguments in [["--model", "m", "--chat-turns", "1"], ["--model", "m", "--chat-turns", "65"],
      ["--model", "m", "--chat-turns", "4", "--follow-up"]] {
      #expect(throws: CoreFailure.self, "\(arguments)") { try EngineBenchCommand.parse(arguments) }
    }
    // The CLI's load parameters reach the same load-profile check as control `load`.
    let params = try JSONDecoder().decode(EngineControl.Params.self, from: Data(#"{"pagedKVCache":true}"#.utf8))
    #expect(try EngineControl.loadProfile(params).pagedKVCache == true)
  }
}
