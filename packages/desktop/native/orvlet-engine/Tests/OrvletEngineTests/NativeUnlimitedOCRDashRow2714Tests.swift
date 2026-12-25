// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Unlimited-OCR-2 on the native path (row 2714, specs/native-ocr-unlimited-row2412.md, "Unlimited-OCR-2"):
/// page layout, rotary coordinates, block routing and the decoding rules, without weights. The real
/// checkpoint is the separate proof in `NativeUnlimitedOCRDashRow2714RealWeightsTests`.
@Suite(.serialized) struct NativeUnlimitedOCRDashRow2714Tests {
  init() { MetalLibraryAnchor.register }

  private static var sparse: [String: Any] {
    [
      "use_sparse_attention": true, "training_stage": "dash", "dash_stage0": "head_cls", "sparse_rope_mode": "page2d",
      "sparse_main_rope_mode": "page2d", "sparse_rope_tok_freq_mode": "resample", "sparse_main_rope_tok_freq_mode": "resample",
      "image_bucket_constraint": true, "dash_image_only": true, "sparse_rope_page_span": 0, "sparse_block_size": 32,
      "sparse_local_block": 4, "sparse_index_dim": 128, "dash_topk_blocks": 12, "dash_sigma": 1.0, "page_token_id": 128_827,
      "image_token_id": 128_815, "sparse_rope_tok_theta": 10_000.0, "sparse_rope_page_theta": 256.0, "sparse_rope_page_pairs": 1,
      "sparse_rope_page_mod": 2, "dash_scaling_factor": 128.0, "dash_prior_floor": 0.0001,
      "sparse_attention_freq": [1, 1, 1], "dash_scale_per_layer": [128.0, 64.0, 32.0], "dash_floor_per_layer": [0.0001, 0.001, 0.01],
    ]
  }

  private func config(_ change: (inout [String: Any]) -> Void = { _ in }) throws -> NativeOCRDashConfig? {
    var sparse = Self.sparse
    change(&sparse)
    return try NativeOCRDashConfig.parse(["sparse_attention_config": sparse], layers: 3, headDim: 128)
  }

  @Test func theReviewedSparseConfigurationParsesAndAnythingElseIsRefused() throws {
    let parsed = try #require(try config())
    #expect(parsed.blockSize == 32 && parsed.localWindow == 128 && parsed.readBlocks == 12 && parsed.entmaxWindow == 16)
    #expect(parsed.scales == [128, 64, 32] && parsed.floors == [0.0001, 0.001, 0.01])
    #expect(parsed.pageModulo == 2 && parsed.pagePairs == 1 && parsed.pageTokenId == 128_827)
    #expect(try NativeOCRDashConfig.parse([:], layers: 3, headDim: 128) == nil, "a checkpoint without sparse attention is Unlimited-OCR 1")
    for (key, value) in [("training_stage", "sparse"), ("dash_stage0", "indexer"), ("sparse_main_rope_mode", "1d")] as [(String, Any)] {
      #expect(throws: CoreFailure.self) { _ = try config { $0[key] = value } }
    }
    #expect(throws: CoreFailure.self) { _ = try config { $0["sparse_index_dim"] = 64 } }
    #expect(throws: CoreFailure.self) { _ = try config { $0["sparse_attention_freq"] = [1, 0, 1] } }
  }

  /// <bos> <PAGE> img img img <PAGE> img img "Multi" "page": two pages, then the instruction.
  private func twoPageIds(_ dash: NativeOCRDashConfig) -> [Int] {
    [0, dash.pageTokenId, dash.imageTokenId, dash.imageTokenId, dash.imageTokenId, dash.pageTokenId, dash.imageTokenId, dash.imageTokenId, 77, 78]
  }

  @Test func promptTokensGetPageBucketsRunningOffsetsAndPageIds() throws {
    let dash = try #require(try config())
    let layout = try NativeOCRPageLayout(ids: twoPageIds(dash), config: dash)
    // Bucket 0 holds the first token and the instruction; pages are buckets 1 and 2.
    #expect(layout.pageBuckets == [0, 1, 1, 1, 1, 2, 2, 2, 0, 0])
    #expect(layout.tokenOffsets == [0, 0, 1, 2, 3, 0, 1, 2, 1, 2])
    #expect(layout.prefillCounts == [1, 4, 3])
    #expect(layout.queryPages == [-1, 0, 0, 0, 0, 1, 1, 1, -1, -1])
    #expect(layout.imagePages == [-1, -1, 0, 0, 0, -1, 1, 1, -1, -1])
    #expect(layout.promptPages == 2 && layout.markerCount == 2)
    #expect(throws: CoreFailure.self) { _ = try NativeOCRPageLayout(ids: [0, dash.imageTokenId, 5], config: dash) }
    #expect(throws: CoreFailure.self) { _ = try NativeOCRPageLayout(ids: [0, 5, 6], config: dash) }
  }

  @Test func theDecodeCursorContinuesEachPageFromItsPromptLength() throws {
    let dash = try #require(try config())
    let layout = try NativeOCRPageLayout(ids: twoPageIds(dash), config: dash)
    var cursor = NativeOCRPageCursor(layout: layout, config: dash)
    #expect(cursor.candidates(blocks: 1) == nil, "before the first response marker the page is unknown")
    // First response marker: page bucket 1, continuing after its 4 prompt tokens.
    func step(_ token: Int) -> [Int] {
      let coordinates = cursor.advance(token: token)
      return [coordinates.offset, coordinates.bucket]
    }
    #expect(step(dash.pageTokenId) == [4, 1])
    #expect(cursor.candidates(blocks: 2) == [true, false], "block 0 holds the images of page 0; later blocks hold none")
    #expect(step(500) == [5, 1])
    #expect(step(dash.pageTokenId) == [3, 2])
    #expect(step(501) == [4, 2])
    // A marker past the last page stays on it (the page guard ends the output instead).
    #expect(step(dash.pageTokenId) == [3, 2])
    #expect(cursor.candidates(blocks: 1) == nil, "a page with no image block opens every block")
  }

  @Test func candidateBlocksFollowTheQueryPage() throws {
    var dash = try #require(try config())
    dash.blockSize = 8
    // Page 0 images fill block 0; page 1 images sit in block 1.
    let ids = [0, dash.pageTokenId] + [Int](repeating: dash.imageTokenId, count: 6) + [dash.pageTokenId] + [Int](repeating: dash.imageTokenId, count: 5) + [77, 78]
    let layout = try NativeOCRPageLayout(ids: ids, config: dash)
    #expect(layout.imageBlocks(blockSize: 8) == [[true, false], [false, true]])
    let candidates = layout.prefillCandidates(blockSize: 8)
    #expect(candidates.shape == [16, 2])
    let rows = candidates.asType(.int32).asArray(Int32.self)
    #expect(Array(rows[0..<2]) == [1, 1], "the first token has no page: every block")
    #expect(Array(rows[4..<6]) == [1, 0], "a page-0 query reads page-0 image blocks only")
    #expect(Array(rows[20..<22]) == [0, 1], "a page-1 query reads page-1 image blocks only")
    #expect(Array(rows[30..<32]) == [1, 1], "the instruction has no page: every block")
  }

  @Test func rotaryTablesTurnTokenPairsWithTheOffsetAndThePagePairWithPageParity() throws {
    let dash = try #require(try config())
    let rotary = NativeOCRPageRotary(headDim: 128, config: dash)
    #expect(rotary.tokenFrequencies.count == 63 && rotary.pageFrequencies == [1])
    #expect(abs(rotary.tokenFrequencies[62] - 1 / powf(10_000, 62.0 / 63.0)) < 1e-9)
    let tables = rotary.tables(offsets: [0, 3, 3], buckets: [0, 1, 2])
    let cosines = tables.cos.asArray(Float.self)
    let sines = tables.sin.asArray(Float.self)
    #expect(cosines[0] == 1 && sines[0] == 0)
    #expect(abs(cosines[64] - cosf(3)) < 1e-6, "pair 0 turns one radian per token")
    #expect(abs(sines[64 + 63] - sinf(1)) < 1e-6, "an odd page turns the page pair by one radian")
    #expect(abs(sines[128 + 63]) < 1e-6, "an even page folds back to zero")
    // Rotation keeps the norm and pairs dimension j with j + 64.
    let x = MLXArray((0..<128).map { Float($0 % 7) - 3 }, [1, 128])
    let turned = ocrApplyPageRotary(x, cos: tables.cos[1..<2], sin: tables.sin[1..<2])
    #expect(abs((turned * turned).sum().item(Float.self) - (x * x).sum().item(Float.self)) < 1e-2)
    let values = turned.asArray(Float.self)
    let (first, second) = (Float(0 % 7) - 3, Float(64 % 7) - 3)
    #expect(abs(values[0] - (first * cosf(3) - second * sinf(3))) < 1e-5)
    #expect(abs(values[64] - (second * cosf(3) + first * sinf(3))) < 1e-5)
  }

  @Test func entmaxIsSparseAndSumsToOne() {
    let prior = NativeOCRDash.entmax15(sortedDescending: MLXArray([Float(1), 0, -1.0e4, 2, 0, -1.0e4], [2, 3])).asArray(Float.self)
    #expect(abs(prior[0] - 0.8307) < 1e-3 && abs(prior[1] - 0.1693) < 1e-3 && prior[2] == 0)
    #expect(abs(prior[3] - 1) < 1e-5 && prior[4] == 0 && prior[5] == 0, "a gap of two leaves one block")
    let even = NativeOCRDash.entmax15(sortedDescending: MLXArray([Float(-1.0e4), -1.0e4], [1, 2])).asArray(Float.self)
    #expect(abs(even[0] - 0.5) < 1e-5 && abs(even[1] - 0.5) < 1e-5)
  }

  @Test func routingReadsOnlyRemoteCandidateBlocksWithinTheBudget() throws {
    var dash = try #require(try config())
    dash.blockSize = 4
    dash.localBlocks = 1
    dash.readBlocks = 2
    dash.entmaxWindow = 3
    dash.scales = [Float(dash.indexDim).squareRoot(), 1, 1]  // entmax input = raw score on layer 0
    // One query at position 22 (block 5): blocks 0...4 are remote; block 5 and later are not.
    let floor = NativeOCRDash.scoreFloor
    let scores = MLXArray([Float(0.2), 1.0, 0.9, 0.1, 0.8, floor, floor], [1, 7])
    let free = NativeOCRDash.select(scores: scores, candidates: nil, layer: 0, config: dash)
    #expect(free.blocks.asType(.int32).asArray(Int32.self) == [1, 2])
    #expect(free.valid.asType(.int32).asArray(Int32.self) == [1, 1])
    let bias = free.bias.asArray(Float.self)
    #expect(bias[0] > 0 && bias[1] < 0 && abs(bias[0] + bias[1]) < 1e-5, "the bias is centred on the read set")
    // Only block 4 is a candidate: one valid slot, zero bias.
    let narrowed = NativeOCRDash.select(
      scores: scores, candidates: MLXArray([false, false, false, false, true, true, true], [1, 7]), layer: 0, config: dash)
    #expect(narrowed.blocks.asType(.int32).asArray(Int32.self)[0] == 4)
    #expect(narrowed.valid.asType(.int32).asArray(Int32.self) == [1, 0])
    #expect(narrowed.bias.asArray(Float.self) == [0, 0])
    // A candidate set with no remote block falls back to every remote block.
    let fallback = NativeOCRDash.select(
      scores: scores, candidates: MLXArray([false, false, false, false, false, true, true], [1, 7]), layer: 0, config: dash)
    #expect(fallback.blocks.asType(.int32).asArray(Int32.self) == [1, 2])
    // The mask: local window (positions 19...22) is zero, blocks 1 and 2 carry the bias, everything else is closed.
    let mask = NativeOCRDash.mask(free, positions: MLXArray([Int32(22)]), blocks: 7, keys: 26, config: dash).asArray(Float.self)
    #expect(mask[0] == floor && mask[3] == floor, "block 0 was not selected")
    #expect(mask[4] == bias[0] && mask[7] == bias[0] && mask[8] == bias[1] && mask[11] == bias[1])
    #expect(mask[12] == floor && mask[18] == floor)
    #expect(mask[19] == 0 && mask[22] == 0, "the local window has no bias")
    #expect(mask[23] == floor && mask[25] == floor, "later keys are never read")
  }

  @Test func blockScoresSkipLocalAndIncompleteBlocks() throws {
    var dash = try #require(try config())
    dash.blockSize = 4
    dash.localBlocks = 2
    let queries = MLXArray([Float](repeating: 1, count: 4), [1, 4])
    let keys = MLXArray((0..<40).map { Float($0 / 4) }, [10, 4])  // every dimension of token t's key is t
    let summaries = NativeOCRDash.summaries(keys: keys, headCls: MLXArray.zeros([4]), blockSize: 4)
    #expect(summaries.summary.shape == [3, 4], "ten keys make two full blocks and one partial block")
    let pooled = summaries.summary.asArray(Float.self)
    #expect(abs(pooled[0] - 1.5) < 1e-5 && abs(pooled[8] - 8.5) < 1e-5, "the partial block pools its two real keys only: (8 + 9) / 2")
    // The query sits in block 5; blocks 0...3 are remote, but only two summaries are known.
    let scores = NativeOCRDash.scores(
      queries: queries, summaries: summaries.summary[0..<2], positions: MLXArray([Int32(21)]), blocks: 6, config: dash
    ).asArray(Float.self)
    #expect(scores[0] > NativeOCRDash.scoreFloor && scores[1] > scores[0])
    #expect(scores[2...].allSatisfy { $0 == NativeOCRDash.scoreFloor })
    #expect(NativeOCRDash.scores(queries: queries, summaries: nil, positions: MLXArray([Int32(3)]), blocks: 1, config: dash)
      .asArray(Float.self) == [NativeOCRDash.scoreFloor])
  }

  @Test func theCacheKeepsRotatedKeysAndSummarisesCompleteBlocks() {
    let cache = NativeOCRDashCache()
    let head = MLXArray.zeros([4])
    func rows(_ count: Int, _ value: Float) -> (MLXArray, MLXArray) {
      (MLXArray.full([1, 2, count, 6], values: MLXArray(value)), MLXArray.full([count, 4], values: MLXArray(value)))
    }
    let (k, r) = rows(5, 1)
    cache.append(keys: k, values: k, router: r, headCls: head, blockSize: 4)
    #expect(cache.count == 5 && cache.summarised == 1 && cache.storedKeys.shape == [1, 2, 5, 6])
    for step in 0..<3 {
      let (key, router) = rows(1, Float(step + 2))
      cache.append(keys: key, values: key, router: router, headCls: head, blockSize: 4)
    }
    #expect(cache.count == 8 && cache.summarised == 2)
    let pooled = cache.summaries!.asArray(Float.self)
    #expect(pooled[0] == 1 && abs(pooled[4] - 2.5) < 1e-5, "the second block pools 1, 2, 3 and 4")
    #expect(cache.storedKeys[0, 0, 7, 0].item(Float.self) == 4)
  }

  @Test func thePageGuardKeepsOneSectionPerPage() {
    var pages = NativeOCRPageGuard(expectedPages: 2, pageToken: 9, endToken: 1, maximumPageTokens: 3)
    #expect(pages.rule == .forbidEnd)
    pages.accept(9)
    pages.accept(40)
    #expect(pages.rule == .forbidEnd, "one page is still owed")
    pages.accept(41)
    pages.accept(42)
    #expect(pages.rule == .force(9), "a page at its cap moves to the next page")
    pages.accept(9)
    #expect(pages.rule == .free, "the last page may end")
    for token in [50, 51, 52] { pages.accept(token) }
    #expect(pages.rule == .force(1), "the last page at its cap ends")
    pages.accept(9)
    #expect(pages.rule == .force(1), "an extra page marker ends the output")
    #expect(NativeOCRPageGuard(expectedPages: 0, pageToken: 9, endToken: 1, maximumPageTokens: 3).rule == .free)
  }

  @Test func theRepeatRuleBansTheTokenThatWouldRepeatAnNgram() {
    #expect(NativeOCRRepeatRule.banned([1, 2, 3, 1, 2], size: 3, window: 100, allowed: []) == [3])
    #expect(NativeOCRRepeatRule.banned([1, 2, 3, 1, 2], size: 3, window: 100, allowed: [3]).isEmpty)
    #expect(NativeOCRRepeatRule.banned([1, 2, 3, 9, 9, 9, 1, 2], size: 3, window: 4, allowed: []).isEmpty, "outside the window")
    #expect(NativeOCRRepeatRule.banned([1, 2], size: 3, window: 100, allowed: []).isEmpty)
    #expect(NativeOCRRepeatRule.banned([1, 2, 3], size: 0, window: 100, allowed: []).isEmpty)
  }

  @Test func decodedTextBecomesMarkdownPerPage() {
    // The reference's decoded output for the fixture page (row 2714 receipt), shortened to two table rows.
    let raw =
      "<PAGE><BLOCK>title<LEVEL1>[73, 72, 669, 109]<FORK>Orchard Harvest Summary\n<BLOCK>text[73, 136, 778, 163]<FORK>The table lists the fruit.\n"
      + "<BLOCK>table[77, 192, 891, 428]<FORK><table><tr><td>Site</td><td>Apples (kg)</td></tr><tr><td>Hillside</td><td>1,240</td></tr></table>\n"
      + "<BLOCK>image[1, 2, 3, 4]<FORK>\n<PAGE><BLOCK>title<LEVEL2>[1, 2, 3, 4]<FORK>Second \\coloneqq page\n<BLOCK>table[0, 0, 9, 9]<FORK><table><tr><td colspan=\"2\">A</td></tr></table>"
    let pages = NativeOCRMarkdown.pages(raw)
    #expect(pages == [
      "# Orchard Harvest Summary\n\nThe table lists the fruit.\n\n| Site | Apples (kg) |\n| --- | --- |\n| Hillside | 1,240 |",
      "## Second := page\n\n<table><tr><td colspan=\"2\">A</td></tr></table>",
    ])
    #expect(NativeOCRMarkdown.pages("no markers") == ["no markers"])
    #expect(NativeOCRMarkdown.table("<table><tr><td>a|b</td></tr><tr><td>1</td><td>2</td></tr></table>") == "| a\\|b |  |\n| --- | --- |\n| 1 | 2 |")
  }

  @Test func theTileGridHonoursTheCheckpointLimitAndCropsCanBeTurnedOff() throws {
    let budget = NativeOCRPageBudget()
    let single = try NativeOCRPagePlan.admit(width: 1240, height: 1754, budget: budget, maximumCrops: 16)
    #expect(single.cropGrid.width * single.cropGrid.height <= 16 && single.cropCount > 0)
    let plain = try NativeOCRPagePlan.admit(width: 1240, height: 1754, budget: budget, crops: false, maximumCrops: 16)
    #expect(plain.cropCount == 0 && plain.imageTokens == 273)
    let wide = NativeOCRPagePlan.closestRatio(width: 6400, height: 640, maximumCrops: 16)
    #expect(wide.width * wide.height <= 16)
  }

  @Test func pageViewsResampleAndCentreLikePillow() throws {
    // Expected values come from Pillow 13.0.0: Image.resize(size, BICUBIC) and ImageOps.contain/pad offsets.
    let (width, height) = (7, 5)
    var rgb = [UInt8]()
    for y in 0..<height { for x in 0..<width { for c in 0..<3 { rgb.append(UInt8((x * 37 + y * 91 + c * 53) % 256)) } } }
    let down = try NativeCLIPImagePreprocessor.pillowBicubicResize(rgb, width: width, height: height, toWidth: 3, toHeight: 4)
    #expect(down == [
      42, 103, 148, 136, 179, 179, 170, 130, 95, 146, 154, 128, 135, 137, 84, 84, 111, 182, 89, 92, 112, 85, 145, 161,
      185, 178, 122, 119, 178, 193, 146, 114, 90, 76, 105, 124,
    ])
    let up = try NativeCLIPImagePreprocessor.pillowBicubicResize(rgb, width: width, height: height, toWidth: 11, toHeight: 9)
    #expect(Array(up.prefix(30)) == [0, 43, 96, 6, 59, 110, 33, 86, 140, 57, 110, 179, 80, 132, 208, 104, 157, 230, 126, 195, 255, 155, 233, 215, 194, 255, 40, 224, 113, 36])
    #expect(NativeOCRPageReader.globalFit(width: 1240, height: 1754, base: 1024) == (724, 1024, 150, 0))
    #expect(NativeOCRPageReader.globalFit(width: 681, height: 1024, base: 1024) == (681, 1024, 172, 0), "171.5 rounds to the even 172")
    #expect(NativeOCRPageReader.globalFit(width: 1754, height: 1240, base: 1024) == (1024, 724, 0, 150))
    #expect(NativeOCRPageReader.globalFit(width: 1023, height: 1024, base: 1024) == (1023, 1024, 0, 0), "0.5 rounds to the even 0")
  }

  /// The published tokenizer.json (ORVLET_ENGINE_TEST_UNLIMITED_OCR2_FOLDER): ids from the reference `tokenizers` 0.21.4.
  @Test func thePublishedTokenizerEncodesLikeTheReference() throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_UNLIMITED_OCR2_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_UNLIMITED_OCR2_FOLDER to the baidu--Unlimited-OCR-2 folder"); return
    }
    let tokenizer = try NativeOCRTokenizer(directory: URL(fileURLWithPath: folder, isDirectory: true))
    #expect(tokenizer.encode("Multi page parsing.") == [37460, 4366, 76466, 16])
    #expect(tokenizer.encode("Free OCR.") == [21431, 126041, 16])
    #expect(tokenizer.encode("<PAGE>") == [128_827])
    #expect(tokenizer.encode("Site 1,240 kg") == [50702, 223, 19, 14, 9186, 4711], "digit runs of up to three")
    #expect(tokenizer.encode("| Old Mill | 3,755 |\n\n<table>") == [94, 11726, 7613, 369, 223, 21, 14, 27481, 25830, 114761, 32])
    #expect(tokenizer.decode([37460, 4366, 76466, 16]) == "Multi page parsing.")
  }

  @Test func thePublishedWeightLayoutMapsOntoTheModuleTree() {
    var config = NativeUnlimitedOCRConfig()
    config.routedExperts = 2
    let one = MLXArray.ones([3, 5])
    let mapped = NativeUnlimitedOCRLoader.remapPublishedLayout(
      [
        "lm_head.weight": one, "model.embed_tokens.weight": one, "model.view_seperator": one, "model.image_newline": one,
        "model.sam_model.pos_embed": one, "model.vision_model.embeddings.position_ids": one, "model.projector.layers.weight": one,
        "model.layers.1.self_attn.indexer.q_proj.weight": one, "model.layers.1.self_attn.dash_router.head_cls": one,
        "model.layers.1.mlp.experts.0.gate_proj.weight": one, "model.layers.1.mlp.experts.1.gate_proj.weight": one * 2,
        "model.layers.1.mlp.shared_experts.gate_proj.weight": one,
      ], config: config)
    #expect(Set(mapped.keys) == [
      "language_model.lm_head.weight", "language_model.model.embed_tokens.weight", "view_separator", "image_newline",
      "sam_model.pos_embed", "projector.layers.weight", "language_model.model.layers.1.self_attn.dash_router.head_cls",
      "language_model.model.layers.1.mlp.switch_mlp.gate_proj.weight", "language_model.model.layers.1.mlp.shared_experts.gate_proj.weight",
    ])
    let stacked = mapped["language_model.model.layers.1.mlp.switch_mlp.gate_proj.weight"]!
    #expect(stacked.shape == [2, 3, 5] && stacked[1, 0, 0].item(Float.self) == 2)
  }
}
