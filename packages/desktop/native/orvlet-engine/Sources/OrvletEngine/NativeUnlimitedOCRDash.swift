// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN

/// Reviewed DASH settings of the Unlimited-OCR-2 checkpoint (specs/native-ocr-unlimited-row2412.md,
/// "Unlimited-OCR-2"). The language model reads a bounded set of key blocks per query: the newest
/// `localWindow` tokens plus at most `readBlocks` routed blocks of `blockSize` tokens.
struct NativeOCRDashConfig: Sendable, Equatable {
  var blockSize = 32
  var localBlocks = 4
  var indexDim = 128
  /// Hard read budget of routed blocks per query (`dash_topk_blocks`).
  var readBlocks = 12
  /// The entmax window: the prior is computed over the best `entmaxWindow` block scores.
  var entmaxWindow = 16
  var scales = [Float](repeating: 128, count: 12)
  var floors = [Float](repeating: 1e-4, count: 12)
  var sigma: Float = 1
  var pageTokenId = 128_827
  var imageTokenId = 128_815
  var tokenTheta: Float = 10_000
  var pageTheta: Float = 256
  var pagePairs = 1
  var pageModulo = 2
  /// Tile limit of a single page read with crops.
  var maximumCrops = 16

  var localWindow: Int { blockSize * localBlocks }

  /// Parses `sparse_attention_config`. Returns nil when the checkpoint has no sparse attention (Unlimited-OCR 1).
  static func parse(_ root: [String: Any], layers: Int, headDim: Int) throws -> Self? {
    guard let sparse = root["sparse_attention_config"] as? [String: Any], (sparse["use_sparse_attention"] as? Bool) == true
    else { return nil }
    func refuse(_ what: String) -> CoreFailure {
      CoreFailure(
        code: "unsupported_model",
        message: "This unlimited-ocr sparse attention configuration is outside the reviewed shape: \(what).")
    }
    func int(_ key: String) -> Int? { (sparse[key] as? NSNumber)?.intValue }
    func float(_ key: String) -> Float? { (sparse[key] as? NSNumber)?.floatValue }
    func string(_ key: String) -> String? { (sparse[key] as? String)?.lowercased() }
    func floats(_ key: String) -> [Float]? { (sparse[key] as? [NSNumber])?.map(\.floatValue) }
    guard string("training_stage") == "dash" else { throw refuse("training_stage must be dash") }
    guard string("dash_stage0") == "head_cls" else { throw refuse("dash_stage0 must be head_cls") }
    guard string("sparse_rope_mode") == "page2d", string("sparse_main_rope_mode") == "page2d" else {
      throw refuse("both rotary modes must be page2d")
    }
    guard string("sparse_rope_tok_freq_mode") ?? "resample" == "resample",
      string("sparse_main_rope_tok_freq_mode") == "resample"
    else { throw refuse("token frequencies must be resampled") }
    guard (sparse["image_bucket_constraint"] as? Bool) == true, (sparse["dash_image_only"] as? Bool) ?? true else {
      throw refuse("routing must be restricted to same-page image blocks")
    }
    guard (int("sparse_rope_page_span") ?? 0) == 0 else { throw refuse("sparse_rope_page_span must be 0") }
    if let frequency = sparse["sparse_attention_freq"] as? [NSNumber] {
      guard frequency.count >= layers, frequency.prefix(layers).allSatisfy({ $0.intValue == 1 }) else {
        throw refuse("every layer must use sparse attention")
      }
    }
    var config = Self()
    config.blockSize = int("sparse_block_size") ?? config.blockSize
    config.localBlocks = max(1, int("sparse_local_block") ?? config.localBlocks)
    config.indexDim = int("sparse_index_dim") ?? headDim
    config.readBlocks = int("dash_topk_blocks") ?? config.readBlocks
    config.sigma = float("dash_sigma") ?? config.sigma
    config.pageTokenId = int("page_token_id") ?? config.pageTokenId
    config.imageTokenId = int("image_token_id") ?? config.imageTokenId
    config.tokenTheta = float("sparse_rope_tok_theta") ?? config.tokenTheta
    config.pageTheta = float("sparse_rope_page_theta") ?? config.pageTheta
    config.pagePairs = int("sparse_rope_page_pairs") ?? config.pagePairs
    config.pageModulo = int("sparse_rope_page_mod") ?? config.pageModulo
    let scale = float("dash_scaling_factor") ?? 128
    let floor = float("dash_prior_floor") ?? 1e-4
    let perLayerScale = floats("dash_scale_per_layer") ?? []
    let perLayerFloor = floats("dash_floor_per_layer") ?? []
    config.scales = (0..<layers).map { $0 < perLayerScale.count ? perLayerScale[$0] : scale }
    config.floors = (0..<layers).map { $0 < perLayerFloor.count ? perLayerFloor[$0] : floor }
    guard config.indexDim == headDim, headDim % 2 == 0, (1..<(headDim / 2)).contains(config.pagePairs),
      (8...1024).contains(config.blockSize), (1...4096).contains(config.readBlocks), config.sigma > 0,
      config.pageModulo >= 0, config.floors.allSatisfy({ $0 > 0 }), config.scales.allSatisfy({ $0 > 0 })
    else { throw refuse("block, index or rotary sizes") }
    return config
  }
}

// MARK: - Page layout

/// Where every prompt token sits: its page bucket, its running offset inside that bucket and the
/// page ids that restrict routing. Pages follow the `<PAGE>` markers; bucket 0 holds the tokens
/// outside any page (the first token and the instruction after the last image).
struct NativeOCRPageLayout: Sendable, Equatable {
  /// Rotary coordinates of the prompt.
  let tokenOffsets: [Int]
  let pageBuckets: [Int]
  /// Prompt tokens per page bucket up to the last image token; a response page continues from it.
  let prefillCounts: [Int]
  /// Page of each prompt token as a query (0-based), or -1 when it is not tied to a page.
  let queryPages: [Int]
  /// Page of each image token (0-based), -1 for every other token.
  let imagePages: [Int]
  let promptPages: Int
  let markerCount: Int

  init(ids: [Int], config: NativeOCRDashConfig) throws {
    guard let lastImage = ids.lastIndex(of: config.imageTokenId) else {
      throw CoreFailure(code: "invalid_input", message: "The OCR prompt has no image tokens.")
    }
    var cumulative = [Int](repeating: 0, count: ids.count)
    var markers = 0
    for (index, id) in ids.enumerated() {
      if id == config.pageTokenId { markers += 1 }
      cumulative[index] = markers
    }
    let pages = cumulative[lastImage]
    guard pages > 0 else {
      throw CoreFailure(code: "invalid_input", message: "Every page image must follow a page marker.")
    }
    var buckets = [Int](repeating: 0, count: ids.count)
    var offsets = [Int](repeating: 0, count: ids.count)
    var queries = [Int](repeating: -1, count: ids.count)
    var images = [Int](repeating: -1, count: ids.count)
    var running = [Int](repeating: 0, count: markers + 2)
    var prefill = [Int](repeating: 0, count: markers + 2)
    var highest = 0
    for index in ids.indices {
      let inPrefill = index <= lastImage
      let bucket = max(0, inPrefill ? cumulative[index] : cumulative[index] - pages)
      buckets[index] = bucket
      offsets[index] = running[bucket]
      running[bucket] += 1
      if inPrefill { prefill[bucket] += 1 }
      highest = max(highest, bucket)
      let query = inPrefill ? cumulative[index] - 1 : cumulative[index] - 1 - pages
      queries[index] = query >= 0 ? query : -1
      if ids[index] == config.imageTokenId { images[index] = cumulative[index] - 1 }
    }
    tokenOffsets = offsets
    pageBuckets = buckets
    prefillCounts = Array(prefill[0...highest])
    queryPages = queries
    imagePages = images
    promptPages = pages
    markerCount = markers
  }

  /// Blocks of the prompt that hold an image token of each page: `[page][block]`.
  func imageBlocks(blockSize: Int) -> [[Bool]] {
    let blocks = (imagePages.count + blockSize - 1) / blockSize
    var table = [[Bool]](repeating: [Bool](repeating: false, count: blocks), count: promptPages)
    for (index, page) in imagePages.enumerated() where page >= 0 && page < promptPages { table[page][index / blockSize] = true }
    return table
  }

  /// Candidate blocks of every prompt query, (tokens, blocks): the image blocks of the query's own page, or
  /// every block when the query has no page or its page has no image block.
  func prefillCandidates(blockSize: Int) -> MLXArray {
    let table = imageBlocks(blockSize: blockSize)
    let blocks = (imagePages.count + blockSize - 1) / blockSize
    var rows = [Bool](repeating: true, count: blocks)
    for row in table { rows.append(contentsOf: row.contains(true) ? row : [Bool](repeating: true, count: blocks)) }
    let lookup = MLXArray(rows, [table.count + 1, blocks])
    let indices = queryPages.map { Int32($0 >= 0 && $0 < table.count ? $0 + 1 : 0) }
    return lookup.take(MLXArray(indices), axis: 0)
  }
}

/// Follows the page of the token being decoded: the rotary coordinates and the blocks routing may read.
struct NativeOCRPageCursor: Sendable {
  private let config: NativeOCRDashConfig
  private let prefillCounts: [Int]
  private let pageRanges: [(low: Int, high: Int)]
  private let promptPages: Int
  private var bucket: Int
  private var offset: Int
  private var markers: Int

  init(layout: NativeOCRPageLayout, config: NativeOCRDashConfig) {
    self.config = config
    prefillCounts = layout.prefillCounts
    promptPages = layout.promptPages
    bucket = layout.pageBuckets.last ?? 0
    offset = layout.tokenOffsets.last ?? 0
    markers = layout.markerCount
    // The lowest and highest image page inside each prompt block (-1 when the block holds no image token).
    let blocks = (layout.imagePages.count + config.blockSize - 1) / config.blockSize
    var ranges = [(low: Int, high: Int)](repeating: (-1, -1), count: blocks)
    for (index, page) in layout.imagePages.enumerated() where page >= 0 {
      let block = index / config.blockSize
      ranges[block] = (ranges[block].low < 0 ? page : min(ranges[block].low, page), max(ranges[block].high, page))
    }
    pageRanges = ranges
  }

  /// Advances over one decoded token and returns its rotary coordinates.
  mutating func advance(token: Int) -> (offset: Int, bucket: Int) {
    if token == config.pageTokenId {
      markers += 1
      bucket = min(bucket + 1, prefillCounts.count - 1)
      offset = prefillCounts[max(bucket, 0)]
    } else {
      offset += 1
    }
    return (offset, bucket)
  }

  /// Blocks the current query may route to among `blocks` cached blocks; nil means every block.
  func candidates(blocks: Int) -> [Bool]? {
    let page = markers - 1 - promptPages
    guard page >= 0 else { return nil }
    var allow = [Bool](repeating: false, count: blocks)
    var found = false
    for (block, range) in pageRanges.enumerated() where block < blocks && range.low >= 0 && range.low <= page && range.high >= page {
      allow[block] = true
      found = true
    }
    return found ? allow : nil
  }
}

// MARK: - Rotary positions

/// Two-axis rotary embedding: the last `pagePairs` frequency pairs turn with the page (folded by
/// `pageModulo`), the others with the token's offset inside its page.
struct NativeOCRPageRotary: Sendable {
  let tokenFrequencies: [Float]
  let pageFrequencies: [Float]
  let pageModulo: Int

  init(headDim: Int, config: NativeOCRDashConfig) {
    let tokenPairs = headDim / 2 - config.pagePairs
    tokenFrequencies = (0..<tokenPairs).map { 1 / powf(config.tokenTheta, Float($0) / Float(tokenPairs)) }
    pageFrequencies = (0..<config.pagePairs).map { 1 / powf(config.pageTheta, Float($0) / Float(config.pagePairs)) }
    pageModulo = config.pageModulo
  }

  /// Cosine and sine tables of shape (tokens, headDim / 2).
  func tables(offsets: [Int], buckets: [Int]) -> (cos: MLXArray, sin: MLXArray) {
    let half = tokenFrequencies.count + pageFrequencies.count
    var cosines = [Float](repeating: 0, count: offsets.count * half)
    var sines = [Float](repeating: 0, count: offsets.count * half)
    for index in offsets.indices {
      let token = Float(offsets[index])
      let page = Float(pageModulo > 0 ? ((buckets[index] % pageModulo) + pageModulo) % pageModulo : buckets[index])
      for pair in 0..<half {
        let angle =
          pair < tokenFrequencies.count ? token * tokenFrequencies[pair] : page * pageFrequencies[pair - tokenFrequencies.count]
        cosines[index * half + pair] = cosf(angle)
        sines[index * half + pair] = sinf(angle)
      }
    }
    return (MLXArray(cosines, [offsets.count, half]), MLXArray(sines, [offsets.count, half]))
  }
}

/// Rotates (…, tokens, dim) with half-split pairs: dimension j pairs with j + dim / 2.
func ocrApplyPageRotary(_ x: MLXArray, cos: MLXArray, sin: MLXArray) -> MLXArray {
  let half = x.dim(-1) / 2
  let (c, s) = (cos.asType(x.dtype), sin.asType(x.dtype))
  let first = x[.ellipsis, ..<half]
  let second = x[.ellipsis, half...]
  return concatenated([first * c - second * s, second * c + first * s], axis: -1)
}

// MARK: - Router

/// RMS norm with a zero-initialised gain (scale = 1 + weight), computed in float32.
final class NativeOCRDashNorm: Module {
  var weight: MLXArray
  let eps: Float
  init(dimensions: Int, eps: Float) {
    weight = zeros([dimensions])
    self.eps = eps
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let value = x.asType(.float32)
    let normed = clip(value * rsqrt(mean(square(value), axis: -1, keepDims: true) + eps), min: -NativeOCRDash.clamp, max: NativeOCRDash.clamp)
    return clip(normed * (1 + weight.asType(.float32)), min: -NativeOCRDash.clamp, max: NativeOCRDash.clamp).asType(x.dtype)
  }
}

/// The index projections that score key blocks for a query.
final class NativeOCRDashRouter: Module {
  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: NativeOCRDashNorm
  @ModuleInfo(key: "k_norm") var kNorm: NativeOCRDashNorm
  @ParameterInfo(key: "head_cls") var headCls: MLXArray

  init(hidden: Int, indexDim: Int, eps: Float) {
    _qProj.wrappedValue = Linear(hidden, indexDim, bias: false)
    _kProj.wrappedValue = Linear(hidden, indexDim, bias: false)
    _qNorm.wrappedValue = NativeOCRDashNorm(dimensions: indexDim, eps: eps)
    _kNorm.wrappedValue = NativeOCRDashNorm(dimensions: indexDim, eps: eps)
    _headCls.wrappedValue = zeros([indexDim])
  }
}

/// One forward call of the DASH language model: positions and routing limits shared by every layer.
struct NativeOCRDashStep {
  /// Rotary tables of the tokens in this call, (tokens, headDim / 2).
  let cos: MLXArray
  let sin: MLXArray
  /// Sequence position of the first token of this call.
  let position: Int
  /// Prefill: (tokens, blocks) boolean. Decode: (blocks) boolean, or nil when every block is a candidate.
  let candidates: MLXArray?
}

/// Keys and values of one layer (after rotation, float32), the router keys and one summary per complete block.
final class NativeOCRDashCache {
  static let growth = 256
  private(set) var count = 0
  private var capacity = 0
  private var keys: MLXArray?
  private var values: MLXArray?
  private var routerKeys: MLXArray?
  private(set) var summaries: MLXArray?
  private(set) var summarised = 0

  var arrays: [MLXArray] { [keys, values, routerKeys, summaries].compactMap { $0 } }
  var storedKeys: MLXArray { keys![0..., 0..., ..<count, 0...] }
  var storedValues: MLXArray { values![0..., 0..., ..<count, 0...] }

  /// Appends tokens: `k`, `v` are (1, heads, n, dim); `router` is (n, indexDim).
  func append(keys k: MLXArray, values v: MLXArray, router: MLXArray, headCls: MLXArray, blockSize: Int) {
    let added = k.dim(2)
    if count + added > capacity {
      let extra = ((count + added - capacity + Self.growth - 1) / Self.growth) * Self.growth
      func grown(_ existing: MLXArray?, like sample: MLXArray, axis: Int) -> MLXArray {
        var shape = sample.shape
        shape[axis] = extra
        let room = zeros(shape, dtype: .float32)
        guard let existing else { return room }
        return concatenated([existing, room], axis: axis)
      }
      keys = grown(keys, like: k, axis: 2)
      values = grown(values, like: v, axis: 2)
      routerKeys = grown(routerKeys, like: router, axis: 0)
      capacity += extra
    }
    keys![0..., 0..., count..<(count + added), 0...] = k.asType(.float32)
    values![0..., 0..., count..<(count + added), 0...] = v.asType(.float32)
    routerKeys![count..<(count + added), 0...] = router.asType(.float32)
    count += added
    let complete = count / blockSize
    if complete > summarised {
      let fresh = NativeOCRDash.summaries(
        keys: routerKeys![(summarised * blockSize)..<(complete * blockSize), 0...], headCls: headCls, blockSize: blockSize
      ).summary
      summaries = summaries.map { concatenated([$0, fresh], axis: 0) } ?? fresh
      summarised = complete
    }
  }
}

// MARK: - Routing and attention math

enum NativeOCRDash {
  /// Score of a block that is not a remote candidate, and the mask of a key that is not read.
  static let scoreFloor: Float = -1.0e9
  /// Entmax input of a block outside the candidate set.
  static let entmaxFloor: Float = -1.0e4
  static let clamp: Float = 1.0e4

  struct Selection {
    /// (queries, budget) block indices, their additive bias and whether each slot holds a real candidate.
    let blocks: MLXArray
    let bias: MLXArray
    let valid: MLXArray
  }

  /// 1.5-entmax of rows sorted in descending order: a sparse probability over the row.
  static func entmax15(sortedDescending x: MLXArray) -> MLXArray {
    let width = x.dim(-1)
    let shifted = (x - x[.ellipsis, 0..<1]) / 2
    let rank = MLXArray((1...width).map { Float($0) })
    let mean = cumsum(shifted, axis: -1) / rank
    let meanSquare = cumsum(shifted * shifted, axis: -1) / rank
    let spread = rank * (meanSquare - mean * mean)
    let tau = mean - sqrt(maximum((1 - spread) / rank, 0))
    let support = maximum((tau .<= shifted).asType(.int32).sum(axis: -1, keepDims: true), 1)
    let threshold = takeAlong(tau, support - 1, axis: -1)
    return square(maximum(shifted - threshold, 0))
  }

  /// One summary key per block: softmax pooling of the block's router keys against the learned `head_cls`.
  /// `keys` is (tokens, dim) float32; a last partial block pools only its real keys.
  static func summaries(keys: MLXArray, headCls: MLXArray, blockSize: Int) -> (summary: MLXArray, valid: MLXArray) {
    let (count, dim) = (keys.dim(0), keys.dim(1))
    let blocks = (count + blockSize - 1) / blockSize
    let padding = blocks * blockSize - count
    let filled = padding > 0 ? padded(keys, widths: [[0, padding], [0, 0]]) : keys
    let grouped = filled.reshaped(blocks, blockSize, dim)
    let real = (MLXArray(0..<Int32(blocks * blockSize)) .< Int32(count)).reshaped(blocks, blockSize)
    let logits = clip(
      (grouped * headCls.asType(.float32).reshaped(1, 1, dim)).sum(axis: -1) / Float(dim).squareRoot(), min: -clamp, max: clamp)
    let highest = which(real, logits, MLXArray(-Float.greatestFiniteMagnitude)).max(axis: -1, keepDims: true)
    let weights = exp(logits - highest) * real.asType(.float32)
    let normalised = weights / maximum(weights.sum(axis: -1, keepDims: true), 1e-6)
    return ((normalised.expandedDimensions(axis: -1) * grouped).sum(axis: 1), real.any(axis: -1))
  }

  /// Remote block scores (queries, blocks): a block scores only when it lies at least `localBlocks` before the query's block.
  /// `summaries` may cover fewer than `blocks` blocks (decode keeps complete blocks only); the rest never score.
  static func scores(
    queries: MLXArray, summaries: MLXArray?, positions: MLXArray, blocks: Int, config: NativeOCRDashConfig
  ) -> MLXArray {
    guard let summaries else { return full([queries.dim(0), blocks], values: MLXArray(scoreFloor)) }
    let known = summaries.dim(0)
    var z = clip(matmul(queries, summaries.T) / Float(queries.dim(-1)).squareRoot(), min: -clamp, max: clamp)
    if known < blocks { z = padded(z, widths: [[0, 0], [0, blocks - known]], value: MLXArray(scoreFloor)) }
    let blockIds = MLXArray(0..<Int32(blocks)).reshaped(1, blocks)
    let queryBlock = floorDivide(positions, Int32(config.blockSize)).reshaped(-1, 1)
    let keep = (blockIds .<= (queryBlock - Int32(config.localBlocks))) .&& (blockIds .< Int32(known))
    return which(keep, z, MLXArray(scoreFloor))
  }

  /// Picks the blocks each query reads: 1.5-entmax over the best `entmaxWindow` scores, then the first
  /// `readBlocks` of them with a mean-centred log-prior bias.
  static func select(scores: MLXArray, candidates: MLXArray?, layer: Int, config: NativeOCRDashConfig) -> Selection {
    let blocks = scores.dim(-1)
    let remote = scores .> (scoreFloor * 0.5)
    var allowed = remote
    if let candidates {
      let narrowed = remote .&& candidates
      allowed = which(narrowed.any(axis: -1, keepDims: true), narrowed, remote)
    }
    let scale = config.scales[layer] / Float(config.indexDim).squareRoot()
    var x = which(allowed, scores * scale, MLXArray(entmaxFloor))
    x = which(isNaN(x), MLXArray(entmaxFloor), x)
    let window = config.entmaxWindow > 0 ? max(1, min(config.entmaxWindow, blocks)) : blocks
    let order = argSort(-x, axis: -1)[.ellipsis, ..<window]
    let prior = entmax15(sortedDescending: takeAlong(x, order, axis: -1))
    let isCandidate = takeAlong(allowed, order, axis: -1)
    let budget = max(1, min(config.readBlocks, window))
    let valid = isCandidate[.ellipsis, ..<budget]
    let logPrior = log(maximum(prior[.ellipsis, ..<budget], config.floors[layer]))
    let count = maximum(valid.asType(.float32).sum(axis: -1, keepDims: true), 1)
    let centre = which(valid, logPrior, MLXArray(Float(0))).sum(axis: -1, keepDims: true) / count
    let bias = which(valid, (logPrior - centre) / config.sigma, MLXArray(Float(0)))
    return Selection(blocks: order[.ellipsis, ..<budget], bias: bias, valid: valid)
  }

  /// Additive attention mask (queries, keys): zero inside the local window, the routed bias on selected
  /// blocks, `scoreFloor` on every other key. The local window wins where it overlaps a selected block.
  static func mask(_ selection: Selection, positions: MLXArray, blocks: Int, keys: Int, config: NativeOCRDashConfig) -> MLXArray {
    let blockIds = MLXArray(0..<Int32(blocks)).reshaped(1, 1, blocks)
    let hit = (selection.blocks.asType(.int32).expandedDimensions(axis: -1) .== blockIds) .&& selection.valid.expandedDimensions(axis: -1)
    let blockBias = which(
      hit.any(axis: 1), (hit.asType(.float32) * selection.bias.expandedDimensions(axis: -1)).sum(axis: 1), MLXArray(scoreFloor))
    let base = repeated(blockBias, count: config.blockSize, axis: 1)[0..., ..<keys]
    let keyIds = MLXArray(0..<Int32(keys)).reshaped(1, keys)
    let query = positions.reshaped(-1, 1)
    let causal = keyIds .<= query
    let local = causal .&& (keyIds .> (query - Int32(config.localWindow)))
    let keep = causal .&& (local .|| (base .> (scoreFloor * 0.5)))
    return which(keep, which(local, MLXArray(Float(0)), base), MLXArray(scoreFloor))
  }
}
