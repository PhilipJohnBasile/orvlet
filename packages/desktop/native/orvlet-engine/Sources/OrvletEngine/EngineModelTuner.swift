// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Per-model, per-Mac tuning (rows 2303 and tuner v2, specs/engine-model-tuning.md): a tune space of every
// per-load engine knob, a staged search (coarse sweep, coordinate descent, interleaved confirmation with noise
// bands) inside a user-chosen time budget, a greedy-token guard that rejects any candidate whose output differs
// from the default's, a Pareto front, and one chosen setting per goal saved locally and applied at load.
// Nothing is uploaded. The search, guard, ranking and store are pure or file-only; the host supplies the reload
// and the measurement, which keeps them testable without a model.
import CryptoKit
import Foundation

enum EngineModelTuner {
  enum Goal: String, Codable, Sendable, CaseIterable { case fastest, balanced, longestContext, bestQuality }

  /// How long the user lets the search run (specs/engine-model-tuning.md, "Staged search").
  enum Budget: String, Codable, Sendable, CaseIterable {
    case quick, standard, deep
    var seconds: Double { switch self { case .quick: 120; case .standard: 600; case .deep: 1_800 } }
    /// Probe contexts: 1K and 16K always; 64K only when deep.
    var contexts: [Int] { self == .deep ? [1_024, 16_384, 65_536] : self == .quick ? [1_024] : [1_024, 16_384] }
  }

  enum Safety: String, Codable, Sendable { case exact, numeric, quality }
  enum Format: String, Codable, Sendable { case mlx, gguf }

  /// The load settings the tuner may change. Every field is an existing `NativeLoadProfile` setting.
  struct Knobs: Codable, Equatable, Sendable {
    var prefillChunk: Int?
    var kvPrecision: KVCachePrecision?
    var mtpDepth: Int?
    var parallel: Int?
    var turboQuant: Bool?
    var compiledGraphs: Bool?
    var pagedKV: Bool?
    var flashAttention: NativeFlashAttention?
    var cpuThreads: Int?
    var mmap: NativeMmapMode?
    var mlock: Bool?
    /// Speculative modes (specs/engine-model-tuning.md, "Speculative modes"): prompt-lookup tokens per round (0 off, 1 to 8) and,
    /// on Flint, false to decode on the native path (which prompt lookup needs) instead of the resident kernel.
    var promptLookupTokens: Int?
    var flintKernel: Bool?
    /// A compatible draft model on disk (catalog id) and its tokens per verification round.
    var draftModel: String?
    var draftTokens: Int?
    /// GGUF prompt batch (`-b`) and micro-batch (`-ub`) sizes (specs/vision-ocr-preset-and-gguf-batching.md).
    var ggufBatchSize: Int?
    var ggufMicroBatchSize: Int?
    /// VLM visual token ceiling (`max_image_tokens`) for multimodal checkpoints.
    var maxImageTokens: Int?
    /// Explicit asymmetric KV-cache precision (specs/asymmetric-kv-and-snapmla.md).
    var kvKeyBits: Int?
    var kvValueBits: Int?
    var kvValueMode: KVValueQuantMode?

    var isDefault: Bool { self == Knobs() }

    /// The folder name of a catalog id (`library/extra0/_root` shows its model folder's parent).
    static func shortName(_ id: String) -> String {
      let parts = id.split(separator: "/").map(String.init)
      return parts.last == "_root" && parts.count >= 2 ? parts[parts.count - 2] : (parts.last ?? id)
    }

    var summary: String {
      if isDefault { return "defaults" }
      let asymmetricKV: String? = (kvKeyBits != nil || kvValueBits != nil || kvValueMode != nil)
        ? AsymmetricKVPrecision(
            keyBits: kvKeyBits ?? 16,
            valueBits: kvValueBits ?? (kvValueMode == .turboQuant ? 4 : 16),
            valueQuantMode: kvValueMode ?? .affine
          ).label
        : nil
      let ggufBatchSummary: String? = {
        switch (ggufBatchSize, ggufMicroBatchSize) {
        case let (b?, ub?): return "GGUF -b \(b) -ub \(ub)"
        case let (b?, nil): return "GGUF -b \(b)"
        case let (nil, ub?): return "GGUF -ub \(ub)"
        case (nil, nil): return nil
        }
      }()
      return [prefillChunk.map { "prefill chunk \($0)" }, kvPrecision.map { "KV \($0.rawValue)" },
        asymmetricKV.map { "KV \($0)" },
        turboQuant == true ? "TurboQuant KV" : nil, compiledGraphs == true ? "compiled graphs" : nil,
        pagedKV == true ? "paged KV" : nil, mtpDepth.map { "MTP depth \($0)" }, parallel.map { "batch \($0)" },
        flashAttention.map { "flash attention \($0.rawValue)" }, cpuThreads.map { "\($0) threads" },
        ggufBatchSummary, maxImageTokens.map { "max image tokens \($0)" },
        mmap.map { "mmap \($0.rawValue)" }, mlock == true ? "mlock" : nil,
        promptLookupTokens.map { $0 == 0 ? "prompt lookup off" : "prompt lookup \($0) tokens" },
        flintKernel.map { $0 ? "Flint kernel on" : "Flint kernel off" },
        draftModel.map { "draft \(Self.shortName($0))\(draftTokens.map { " × \($0)" } ?? "")" }].compactMap { $0 }.joined(separator: ", ")
    }

    /// `profile` with these knobs filled in where the profile still has the default value.
    func filling(defaultsOf profile: NativeLoadProfile) -> NativeLoadProfile {
      var next = profile
      if next.prefillChunk == nil, let prefillChunk { next.prefillChunk = prefillChunk }
      if next.kvPrecision == .float16, next.kvCacheMode == nil, next.explicitAsymmetricKVPrecision == nil,
        let kvPrecision { next.kvPrecision = kvPrecision }
      if next.explicitAsymmetricKVPrecision == nil, next.kvPrecision == .float16, next.kvCacheMode == nil,
        kvKeyBits != nil || kvValueBits != nil || kvValueMode != nil {
        next.kvKeyBits = kvKeyBits
        next.kvValueBits = kvValueBits
        next.kvValueMode = kvValueMode
      }
      if next.mtpDepth == nil, next.draftModel == nil, let mtpDepth { next.mtpDepth = mtpDepth }
      if next.parallel == nil, let parallel { next.parallel = parallel }
      if next.kvCacheMode == nil, next.kvPrecision == .float16, next.explicitAsymmetricKVPrecision == nil,
        turboQuant == true { next.kvCacheMode = .turboQuantBalanced }
      if next.compiledGraphs == nil, let compiledGraphs { next.compiledGraphs = compiledGraphs }
      if next.pagedKVCache == nil, pagedKV == true { next.pagedKVCache = true }
      if next.flashAttention == nil, let flashAttention { next.flashAttention = flashAttention }
      if next.cpuThreads == nil, let cpuThreads { next.cpuThreads = cpuThreads }
      if next.ggufBatchSize == nil, let ggufBatchSize { next.ggufBatchSize = ggufBatchSize }
      if next.ggufMicroBatchSize == nil, let ggufMicroBatchSize { next.ggufMicroBatchSize = ggufMicroBatchSize }
      if next.maxImageTokens == nil, let maxImageTokens { next.maxImageTokens = maxImageTokens }
      if next.mmap == nil, let mmap { next.mmap = mmap }
      if next.mlock == nil, let mlock { next.mlock = mlock }
      if next.promptLookupTokens == nil, let promptLookupTokens { next.promptLookupTokens = promptLookupTokens }
      if next.flintKernel == nil, let flintKernel { next.flintKernel = flintKernel }
      if next.draftModel == nil, next.mtpDepth == nil, next.promptLookupTokens == nil, let draftModel {
        next.draftModel = draftModel; next.draftTokens = draftTokens
      }
      return next
    }

    func applied(to profile: NativeLoadProfile) -> NativeLoadProfile {
      var next = profile
      if let prefillChunk { next.prefillChunk = prefillChunk }
      if let kvPrecision { next.kvPrecision = kvPrecision }
      if let kvKeyBits { next.kvKeyBits = kvKeyBits }
      if let kvValueBits { next.kvValueBits = kvValueBits }
      if let kvValueMode { next.kvValueMode = kvValueMode }
      if let mtpDepth { next.mtpDepth = mtpDepth }
      if let parallel { next.parallel = parallel }
      if turboQuant == true { next.kvCacheMode = .turboQuantBalanced }
      if let compiledGraphs { next.compiledGraphs = compiledGraphs }
      if pagedKV == true { next.pagedKVCache = true }
      if let flashAttention { next.flashAttention = flashAttention }
      if let cpuThreads { next.cpuThreads = cpuThreads }
      if let ggufBatchSize { next.ggufBatchSize = ggufBatchSize }
      if let ggufMicroBatchSize { next.ggufMicroBatchSize = ggufMicroBatchSize }
      if let maxImageTokens { next.maxImageTokens = maxImageTokens }
      if let mmap { next.mmap = mmap }
      if let mlock { next.mlock = mlock }
      if let promptLookupTokens { next.promptLookupTokens = promptLookupTokens }
      if let flintKernel { next.flintKernel = flintKernel }
      if let draftModel { next.draftModel = draftModel; next.draftTokens = draftTokens }
      return next
    }
  }

  struct Capabilities: Sendable, Equatable {
    var format: Format = .mlx
    var supportsKVPrecision = true
    var supportsMTP = false
    var supportsBatching = false
    var logicalCores = ProcessInfo.processInfo.activeProcessorCount
    /// A plain MLX text model with no MTP head or draft model: prompt lookup can run (other speculative modes own the decode otherwise).
    var supportsPromptLookup = false
    /// Flint with the resident kernel verified on this Mac: the kernel and prompt lookup are alternatives, so both are measured.
    var hasFlintKernel = false
    /// Catalog ids of compatible draft models on disk (smaller MLX chat models of the same family).
    var drafters: [String] = []
    /// Multimodal VLM capability (MLX VLM or GGUF with attached mmproj vision projector).
    var supportsVision = false
    init(format: Format = .mlx, supportsKVPrecision: Bool = true, supportsMTP: Bool = false, supportsBatching: Bool = false,
      logicalCores: Int = ProcessInfo.processInfo.activeProcessorCount, supportsPromptLookup: Bool = false, hasFlintKernel: Bool = false, drafters: [String] = [],
      supportsVision: Bool = false) {
      self.format = format; self.supportsKVPrecision = supportsKVPrecision; self.supportsMTP = supportsMTP
      self.supportsBatching = supportsBatching; self.logicalCores = logicalCores
      self.supportsPromptLookup = supportsPromptLookup; self.hasFlintKernel = hasFlintKernel; self.drafters = drafters
      self.supportsVision = supportsVision
    }
  }

  /// One searchable setting: its id, the alternatives (each a complete `Knobs` that changes only this knob),
  /// the formats it applies to, and how safe it is (specs/engine-model-tuning.md, "Engine knob inventory").
  struct Knob: Sendable {
    let id: String
    let label: String
    let appliesTo: Set<Format>
    let safety: Safety
    /// Relative cost of trying it (1 cheap … 3 expensive: a reload that rebuilds caches or graphs).
    let cost: Int
    let alternatives: [Knobs]
  }

  /// Every knob that can apply to this model and Mac, most valuable first. Nothing the model or hardware rejects
  /// by capability is listed.
  static func space(_ capabilities: Capabilities) -> [Knob] {
    var out: [Knob] = []
    func add(_ id: String, _ label: String, _ formats: Set<Format>, _ safety: Safety, _ cost: Int, _ alternatives: [Knobs]) {
      guard formats.contains(capabilities.format), !alternatives.isEmpty else { return }
      out.append(Knob(id: id, label: label, appliesTo: formats, safety: safety, cost: cost, alternatives: alternatives))
    }
    add("prefillChunk", "Prefill chunk", [.mlx, .gguf], .numeric, 1, [128, 256, 512, 1024, 2048].map { Knobs(prefillChunk: $0) })
    add("ggufBatch", "GGUF batch / micro-batch", [.gguf], .numeric, 1, [
      Knobs(ggufBatchSize: 512, ggufMicroBatchSize: 128),
      Knobs(ggufBatchSize: 1024, ggufMicroBatchSize: 256),
      Knobs(ggufBatchSize: 2048, ggufMicroBatchSize: 512),
      Knobs(ggufBatchSize: 4096, ggufMicroBatchSize: 512),
    ])
    if capabilities.supportsVision {
      add("maxImageTokens", "Max image tokens", [.mlx, .gguf], .numeric, 1, [512, 1024, 2048].map { Knobs(maxImageTokens: $0) })
    }
    add("flashAttention", "Flash attention", [.gguf], .numeric, 1, [NativeFlashAttention.on, .off].map { Knobs(flashAttention: $0) })
    add("compiledGraphs", "Compiled graphs", [.mlx], .exact, 2, [Knobs(compiledGraphs: true)])
    if capabilities.supportsKVPrecision {
      add("kvPrecision", "KV-cache precision", [.mlx], .numeric, 2, [KVCachePrecision.int8, .int4].map { Knobs(kvPrecision: $0) })
      add("turboQuant", "TurboQuant KV cache", [.mlx], .numeric, 2, [Knobs(turboQuant: true)])
      let asymmetricAlternatives: [Knobs] = capabilities.format == .gguf
        ? [Knobs(kvKeyBits: 8, kvValueBits: 4, kvValueMode: .affine)]
        : [
            Knobs(kvKeyBits: 8, kvValueBits: 4, kvValueMode: .turboQuant),
            Knobs(kvKeyBits: 8, kvValueBits: 3, kvValueMode: .turboQuant),
          ]
      add("asymmetricKV", "Asymmetric KV cache", [.mlx, .gguf], .numeric, 2, asymmetricAlternatives)
    }
    add("pagedKV", "Paged KV cache", [.mlx], .numeric, 2, [Knobs(pagedKV: true)])
    if capabilities.supportsMTP { add("mtpDepth", "MTP depth", [.mlx, .gguf], .exact, 3, [1, 2, 3].map { Knobs(mtpDepth: $0) }) }
    if capabilities.supportsBatching { add("parallel", "Batch slots", [.mlx, .gguf], .exact, 3, [Knobs(parallel: 2)]) }
    // Speculative modes never change greedy output; the guard still checks that. On Flint the kernel and prompt
    // lookup are alternatives, so lookup is measured with the kernel off against the kernel baseline.
    if capabilities.supportsPromptLookup {
      let alternatives = capabilities.hasFlintKernel
        ? [2, 4, 8].map { Knobs(promptLookupTokens: $0, flintKernel: false) }
        : [0, 2, 8].map { Knobs(promptLookupTokens: $0) }
      add("promptLookup", "Prompt lookup", [.mlx], .exact, 2, alternatives)
    }
    // A draft model drafts for the target and the target verifies: greedy output is unchanged (the guard checks it).
    if capabilities.supportsPromptLookup && !capabilities.hasFlintKernel {
      add("draftModel", "Draft model", [.mlx], .exact, 3, capabilities.drafters.flatMap { id in [2, 4].map { Knobs(draftModel: id, draftTokens: $0) } })
    }
    let cores = max(2, capabilities.logicalCores)
    add("cpuThreads", "CPU threads", [.gguf], .exact, 1, Array(Set([max(1, cores / 2), cores])).sorted().map { Knobs(cpuThreads: $0) })
    add("mmap", "Memory mapping", [.gguf], .exact, 1, [Knobs(mmap: NativeMmapMode.off)])
    add("mlock", "Lock memory", [.gguf], .exact, 1, [Knobs(mlock: true)])
    // Most valuable first, so a short budget still tries the settings that matter most: speculative decoding can
    // multiply decode speed; the prefill chunk and the rest move it by percents.
    let priority = ["promptLookup", "draftModel", "mtpDepth", "prefillChunk", "ggufBatch", "maxImageTokens", "compiledGraphs", "flashAttention", "cpuThreads"]
    return out.enumerated().sorted { a, b in
      let ra = priority.firstIndex(of: a.element.id) ?? priority.count, rb = priority.firstIndex(of: b.element.id) ?? priority.count
      return ra != rb ? ra < rb : a.offset < b.offset
    }.map(\.element)
  }

  /// `a` and `b` combined; nil when they set the same knob differently or exclude each other.
  static func merged(_ a: Knobs, _ b: Knobs) -> Knobs? {
    func pick<T: Equatable>(_ x: T?, _ y: T?) -> (T?, Bool) { x == nil ? (y, true) : y == nil ? (x, true) : (x, x == y) }
    var out = Knobs()
    var ok = true
    func take<T: Equatable>(_ path: WritableKeyPath<Knobs, T?>) { let r = pick(a[keyPath: path], b[keyPath: path]); out[keyPath: path] = r.0; ok = ok && r.1 }
    take(\.prefillChunk); take(\.kvPrecision); take(\.mtpDepth); take(\.parallel); take(\.turboQuant); take(\.compiledGraphs)
    take(\.pagedKV); take(\.flashAttention); take(\.cpuThreads); take(\.mmap); take(\.mlock)
    take(\.promptLookupTokens); take(\.flintKernel); take(\.draftModel); take(\.draftTokens)
    take(\.ggufBatchSize); take(\.ggufMicroBatchSize); take(\.maxImageTokens)
    take(\.kvKeyBits); take(\.kvValueBits); take(\.kvValueMode)
    // TurboQuant, asymmetric KV, and a separate KV precision exclude each other; paged KV cannot combine with quantized/TurboQuant KV.
    let hasAsymmetric = out.kvKeyBits != nil || out.kvValueBits != nil || out.kvValueMode != nil
    if out.turboQuant == true, out.kvPrecision != nil || out.pagedKV == true || hasAsymmetric { return nil }
    if hasAsymmetric, out.kvPrecision != nil || out.pagedKV == true { return nil }
    if let batch = out.ggufBatchSize, let micro = out.ggufMicroBatchSize, micro > batch { return nil }
    // One speculative mode at a time: lookup, a draft model and MTP each own the decode.
    if [out.promptLookupTokens != nil, out.draftModel != nil, out.mtpDepth != nil].filter({ $0 }).count > 1 { return nil }
    return ok ? out : nil
  }

  /// What a measurement covers.
  struct Plan: Sendable, Equatable {
    var contexts: [Int]
    var outputTokens = 64
  }

  struct Point: Codable, Equatable, Sendable {
    var context: Int
    var prefillTokensPerSecond: Double?
    var decodeTokensPerSecond: Double?
    var firstTokenMs: Double?
    /// Greedy output token ids; empty for the unguarded long probe.
    var tokens: [Int]
    var guarded: Bool { !tokens.isEmpty }
  }

  struct Measurement: Codable, Equatable, Sendable {
    var shortPrefillTokensPerSecond: Double?
    var shortDecodeTokensPerSecond: Double?
    var longPrefillTokensPerSecond: Double?
    var longDecodeTokensPerSecond: Double?
    /// Greedy output token ids per guarded probe, in order (1K, 16K).
    var tokens: [[Int]]
    /// Every probe (1K, 16K, 64K when run), with first-token latency.
    var points: [Point]?
    var peakMemoryBytes: Int64?
    /// Decode rates on two real chat prompts: a near-copy of code in the prompt (prompt lookup's best case) and an
    /// open question (its worst); nil in a profile saved before speculative modes.
    var editDecodeTokensPerSecond: Double?
    var chatDecodeTokensPerSecond: Double?

    /// Builds a measurement from probe points: the first is the short probe, the largest guarded one the long probe.
    init(points: [Point], peakMemoryBytes: Int64?) {
      let short = points.first
      let long = points.last { $0.guarded && $0.context > (short?.context ?? 0) } ?? points.last
      shortPrefillTokensPerSecond = short?.prefillTokensPerSecond; shortDecodeTokensPerSecond = short?.decodeTokensPerSecond
      longPrefillTokensPerSecond = long?.prefillTokensPerSecond; longDecodeTokensPerSecond = long?.decodeTokensPerSecond
      tokens = points.map(\.tokens)
      self.points = points; self.peakMemoryBytes = peakMemoryBytes
    }

    init(shortPrefillTokensPerSecond: Double?, shortDecodeTokensPerSecond: Double?, longPrefillTokensPerSecond: Double?,
      longDecodeTokensPerSecond: Double?, tokens: [[Int]]) {
      self.shortPrefillTokensPerSecond = shortPrefillTokensPerSecond; self.shortDecodeTokensPerSecond = shortDecodeTokensPerSecond
      self.longPrefillTokensPerSecond = longPrefillTokensPerSecond; self.longDecodeTokensPerSecond = longDecodeTokensPerSecond
      self.tokens = tokens
    }
  }

  struct Candidate: Codable, Equatable, Sendable {
    enum Status: String, Codable, Sendable { case baseline, passed, rejected, unsupported }
    var knobs: Knobs
    var status: Status
    var measurement: Measurement?
    /// Why a candidate was rejected or unsupported.
    var reason: String?
    /// The search stage that measured it: coarse, descent or confirm.
    var stage: String?
  }

  /// A candidate passes the guard when its greedy tokens equal the baseline's on every guarded probe
  /// (the exact-match rule; a recorded `tolerance` is the number of differing tokens allowed per probe).
  static func passesGuard(candidate: [[Int]], baseline: [[Int]], tolerance: Int = 0) -> Bool {
    guard candidate.count == baseline.count else { return false }
    var compared = 0
    for (got, want) in zip(candidate, baseline) {
      // A probe one side could not run with literal token ids (a draft model needs the chat path) has no ids to compare.
      if got.isEmpty || want.isEmpty { continue }
      compared += 1
      guard got.count == want.count else { return false }
      if zip(got, want).reduce(0, { $0 + ($1.0 == $1.1 ? 0 : 1) }) > tolerance { return false }
    }
    return compared > 0
  }

  /// Higher is better: the inverse of the estimated seconds for a representative workload at each probe (a
  /// 256-token answer after a prompt of the probe's size); `longestContext` uses the deepest guarded probe alone.
  static func score(_ m: Measurement, goal: Goal) -> Double {
    func seconds(_ tokens: Double, _ rate: Double?) -> Double { rate.map { $0 > 0 ? tokens / $0 : .infinity } ?? .infinity }
    let total: Double
    if let points = m.points, !points.isEmpty {
      let used = goal == .longestContext ? [points.last!] : points
      total = used.reduce(0) { $0 + seconds(Double($1.context), $1.prefillTokensPerSecond) + seconds(256, $1.decodeTokensPerSecond) }
    } else {
      let long = seconds(16_384, m.longPrefillTokensPerSecond) + seconds(256, m.longDecodeTokensPerSecond)
      let short = seconds(512, m.shortPrefillTokensPerSecond) + seconds(256, m.shortDecodeTokensPerSecond)
      total = goal == .longestContext ? long : long + short
    }
    // Speculative modes pay off on copy-heavy answers and cost on open ones, so both enter the workload.
    var weighted = total
    if goal != .longestContext, m.editDecodeTokensPerSecond != nil || m.chatDecodeTokensPerSecond != nil {
      weighted += seconds(256, m.editDecodeTokensPerSecond) + seconds(256, m.chatDecodeTokensPerSecond)
    }
    return weighted.isFinite && weighted > 0 ? 1 / weighted : 0
  }

  static func median(_ values: [Double]) -> Double? {
    guard !values.isEmpty else { return nil }
    let sorted = values.sorted()
    return sorted.count % 2 == 1 ? sorted[sorted.count / 2] : (sorted[sorted.count / 2 - 1] + sorted[sorted.count / 2]) / 2
  }

  /// Relative range of repeated scores: (max - min) / median.
  static func noiseBand(_ scores: [Double]) -> Double {
    guard let mid = median(scores), mid > 0, let lo = scores.min(), let hi = scores.max() else { return 0 }
    return (hi - lo) / mid
  }

  /// The median of repeated measurements, field by field (tokens from the first).
  static func medianMeasurement(_ runs: [Measurement]) -> Measurement? {
    guard let first = runs.first else { return nil }
    func med(_ path: KeyPath<Measurement, Double?>) -> Double? { median(runs.compactMap { $0[keyPath: path] }) }
    var points: [Point]?
    if let base = first.points {
      points = base.enumerated().map { index, point in
        var merged = point
        let same = runs.compactMap { $0.points?[safe: index] }
        merged.prefillTokensPerSecond = median(same.compactMap(\.prefillTokensPerSecond))
        merged.decodeTokensPerSecond = median(same.compactMap(\.decodeTokensPerSecond))
        merged.firstTokenMs = median(same.compactMap(\.firstTokenMs))
        return merged
      }
    }
    var out = Measurement(shortPrefillTokensPerSecond: med(\.shortPrefillTokensPerSecond), shortDecodeTokensPerSecond: med(\.shortDecodeTokensPerSecond),
      longPrefillTokensPerSecond: med(\.longPrefillTokensPerSecond), longDecodeTokensPerSecond: med(\.longDecodeTokensPerSecond), tokens: first.tokens)
    out.points = points
    out.peakMemoryBytes = runs.compactMap(\.peakMemoryBytes).max()
    out.editDecodeTokensPerSecond = med(\.editDecodeTokensPerSecond)
    out.chatDecodeTokensPerSecond = med(\.chatDecodeTokensPerSecond)
    return out
  }

  /// The fastest passing candidate for the goal, or the baseline when none beats it by at least `margin` (3 %).
  static func pick(_ candidates: [Candidate], goal: Goal, margin: Double = 0.03) -> Candidate? {
    guard let baseline = candidates.first(where: { $0.status == .baseline }), let base = baseline.measurement else { return nil }
    let floor = score(base, goal: goal) * (1 + margin)
    var pool = candidates.filter { $0.status == .passed }
    if goal == .balanced, let baseMemory = base.peakMemoryBytes {
      pool = pool.filter { ($0.measurement?.peakMemoryBytes ?? 0) <= Int64(Double(baseMemory) * 1.1) }
    }
    if goal == .bestQuality { return baseline }
    let best = pool.compactMap { c in c.measurement.map { (c, score($0, goal: goal)) } }.max { $0.1 < $1.1 }
    if let best, best.1 >= floor { return best.0 }
    return baseline
  }

  /// Indices of candidates (baseline and passed) that no other candidate beats on every objective: decode and
  /// prefill rate at the deepest guarded probe (higher), peak memory and first-token latency (lower).
  static func paretoFront(_ candidates: [Candidate]) -> [Int] {
    struct Objectives { let decode: Double; let prefill: Double; let memory: Double; let latency: Double }
    func objectives(_ c: Candidate) -> Objectives? {
      guard c.status == .passed || c.status == .baseline, let m = c.measurement else { return nil }
      let point = m.points?.last { $0.guarded } ?? m.points?.last
      return Objectives(decode: point?.decodeTokensPerSecond ?? m.longDecodeTokensPerSecond ?? 0,
        prefill: point?.prefillTokensPerSecond ?? m.longPrefillTokensPerSecond ?? 0,
        memory: Double(m.peakMemoryBytes ?? 0), latency: point?.firstTokenMs ?? 0)
    }
    let all = candidates.enumerated().compactMap { index, c in objectives(c).map { (index, $0) } }
    return all.filter { (index, a) in
      !all.contains { (other, b) in
        other != index && b.decode >= a.decode && b.prefill >= a.prefill && b.memory <= a.memory && b.latency <= a.latency
          && (b.decode > a.decode || b.prefill > a.prefill || b.memory < a.memory || b.latency < a.latency)
      }
    }.map(\.0)
  }

  /// A stable name for the model files: path-independent, from file names and sizes of the weights and config
  /// (a changed or replaced checkpoint gets another revision, so its old profile is ignored).
  static func revision(of directory: URL, id: String) async -> String {
    await Task.detached(priority: .utility) {
      let fm = FileManager.default
      var lines = [id]
      let root = directory.resolvingSymlinksInPath()
      let names = ((try? fm.contentsOfDirectory(atPath: root.path)) ?? []).filter {
        $0.hasSuffix(".safetensors") || $0.hasSuffix(".gguf") || $0 == "config.json" || $0 == "flint-int4.json"
      }.sorted()
      for name in names {
        let size = (try? fm.attributesOfItem(atPath: root.appendingPathComponent(name).resolvingSymlinksInPath().path)[.size] as? NSNumber)??.int64Value ?? 0
        lines.append("\(name):\(size)")
      }
      let digest = SHA256.hash(data: Data(lines.joined(separator: "\n").utf8))
      return digest.map { String(format: "%02x", $0) }.joined()
    }.value
  }

  // MARK: Profile and store

  struct Key: Codable, Equatable, Sendable {
    var modelIdentity: String
    var chip: String
    var engineVersion: String
    var fileName: String {
      let digest = SHA256.hash(data: Data("\(modelIdentity)\n\(chip)\n\(engineVersion)".utf8))
      return digest.map { String(format: "%02x", $0) }.joined() + ".json"
    }
  }

  // MARK: Profile

  struct Profile: Codable, Equatable, Sendable {
    var key: Key
    var goal: Goal
    var chosen: Knobs
    var baseline: Measurement
    var result: Measurement
    var candidates: [Candidate]
    var createdAt: String
    var budget: Budget?
    /// The chosen setting for every goal, and the Pareto front as indices into `candidates`.
    var byGoal: [String: Knobs]?
    var pareto: [Int]?
    /// Confirmation: relative noise band of the repeats and whether the chosen setting beat it.
    var noiseBand: Double?
    var significant: Bool?
    var budgetExhausted: Bool?
    var elapsedSeconds: Double?
    var skippedContexts: [Int]?
    /// Identity for stale detection (`EngineModelTuner+Apply.swift`): the model id and macOS version at tuning time.
    var modelID: String?
    var osVersion: String?
    /// Set when the profile is read back (never stored): the engine, model files or macOS changed since it was made.
    var stale: Bool?
    var staleReasons: [String]?
  }

  struct Store: Sendable {
    let directory: URL
    init(stateDirectory: String) { directory = URL(fileURLWithPath: stateDirectory, isDirectory: true).appendingPathComponent("tuning", isDirectory: true) }

    func load(_ key: Key) -> Profile? {
      guard let data = try? Data(contentsOf: directory.appendingPathComponent(key.fileName)),
        let profile = try? JSONDecoder().decode(Profile.self, from: data), profile.key == key else { return nil }
      return profile
    }

    func save(_ profile: Profile) throws {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
      try encoder.encode(profile).write(to: directory.appendingPathComponent(profile.key.fileName), options: .atomic)
    }

    @discardableResult
    func revert(_ key: Key) -> Bool {
      (try? FileManager.default.removeItem(at: directory.appendingPathComponent(key.fileName))) != nil
    }
  }

  // MARK: Job

  struct Progress: Codable, Equatable, Sendable {
    enum Phase: String, Codable, Sendable { case idle, running, done, failed, cancelled }
    var phase: Phase = .idle
    var index = 0
    var total = 0
    var current: String?
    var candidates: [Candidate] = []
    var error: String?
    var profile: Profile?
    var stage: String?
    var budgetSeconds: Double?
    var elapsedSeconds: Double?
  }

  /// Runs the staged search. `measure` reloads the model with the knobs (applied to the caller's base profile) and
  /// measures one repeat of the plan; it throws for a candidate the model cannot run. The default must succeed.
  static func run(goal: Goal, budget: Budget, capabilities: Capabilities, key: Key, plan: Plan,
    now: () -> Date = Date.init, clock: () -> Double = { ProcessInfo.processInfo.systemUptime },
    progress: @Sendable (Progress) -> Void, measure: @Sendable (Knobs, Plan) async throws -> Measurement) async throws -> Profile {
    let started = clock()
    var state = Progress(phase: .running, budgetSeconds: budget.seconds)
    let knobs = space(capabilities)
    state.total = 1 + knobs.reduce(0) { $0 + $1.alternatives.count }
    var candidates: [Candidate] = []
    var lastCost = 0.0
    var exhausted = false
    func report(_ stage: String, _ current: String) {
      state.stage = stage; state.current = current; state.index = candidates.count; state.candidates = candidates
      state.elapsedSeconds = clock() - started
      progress(state)
    }
    func timed(_ knobs: Knobs, _ stage: String) async throws -> Measurement {
      report(stage, knobs.summary)
      let t0 = clock()
      defer { lastCost = clock() - t0 }
      return try await measure(knobs, plan)
    }
    // Only the next measurement has to fit the budget. The six confirmation measurements of stage 3 run
    // after exploration, so reserving them here would end the search right after an expensive baseline:
    // fast 27B-class models showed "Trying setting 1 of 14: defaults" on the Standard and Deep budgets,
    // applied the defaults and produced no gains row (row 2309).
    func canStartAnother() -> Bool {
      let remaining = budget.seconds - (clock() - started)
      return remaining > 0 && lastCost <= remaining
    }

    // Stage 1: the default, then each knob alone.
    try Task.checkCancellation()
    let baseline = try await timed(Knobs(), "coarse")
    candidates.append(Candidate(knobs: Knobs(), status: .baseline, measurement: baseline, stage: "coarse"))
    func evaluate(_ candidate: Knobs, _ stage: String) async throws -> Candidate {
      do {
        let m = try await timed(candidate, stage)
        if passesGuard(candidate: m.tokens, baseline: baseline.tokens) {
          return Candidate(knobs: candidate, status: .passed, measurement: m, stage: stage)
        }
        return Candidate(knobs: candidate, status: .rejected, measurement: m, reason: "greedy tokens differ from the default setting", stage: stage)
      } catch is CancellationError {
        throw CancellationError()
      } catch {
        return Candidate(knobs: candidate, status: .unsupported, reason: (error as? CoreFailure)?.message ?? "\(error)", stage: stage)
      }
    }
    stage1: for knob in knobs {
      for alternative in knob.alternatives {
        try Task.checkCancellation()
        guard canStartAnother() else { exhausted = true; break stage1 }
        candidates.append(try await evaluate(alternative, "coarse"))
        report("coarse", alternative.summary)
      }
    }

    // Stage 2: combine the three knobs with the best passing single gain, greedily; refine the prefill chunk.
    let baseScore = score(baseline, goal: goal)
    let singles = candidates.filter { $0.status == .passed && ($0.measurement.map { score($0, goal: goal) } ?? 0) > baseScore }
      .sorted { score($0.measurement!, goal: goal) > score($1.measurement!, goal: goal) }
    var best = singles.first
    var used: [Knobs] = best.map { [$0.knobs] } ?? []
    if !exhausted {
      for next in singles.dropFirst().prefix(2) {
        try Task.checkCancellation()
        guard canStartAnother() else { exhausted = true; break }
        guard let current = best, let combined = merged(current.knobs, next.knobs), !candidates.contains(where: { $0.knobs == combined }) else { continue }
        let trial = try await evaluate(combined, "descent")
        candidates.append(trial)
        if trial.status == .passed, let m = trial.measurement, let b = current.measurement, score(m, goal: goal) >= score(b, goal: goal) * 1.01 {
          best = trial; used.append(next.knobs)
        }
      }
      if !exhausted, let chunk = best?.knobs.prefillChunk ?? singles.first?.knobs.prefillChunk {
        for neighbour in [chunk / 2, chunk * 2] where (32...2048).contains(neighbour) && neighbour % 32 == 0 {
          try Task.checkCancellation()
          guard canStartAnother() else { exhausted = true; break }
          var changed = best?.knobs ?? Knobs()
          changed.prefillChunk = neighbour
          guard !candidates.contains(where: { $0.knobs == changed }) else { continue }
          let trial = try await evaluate(changed, "descent")
          candidates.append(trial)
          if trial.status == .passed, let m = trial.measurement, score(m, goal: goal) > (best?.measurement.map { score($0, goal: goal) } ?? baseScore) * 1.01 { best = trial }
        }
      }
    }

    // Stage 3: confirm the leader against the default, interleaved, three repeats each.
    var chosenKnobs = Knobs()
    var result = baseline
    var finalBaseline = baseline
    var noise = 0.0
    var significant = false
    var confirmedChunks: [Goal: Knobs] = [:]
    if let leader = best, leader.knobs != Knobs() {
      var baseRuns = [baseline], leadRuns = [leader.measurement!]
      var confirmed = true
      for _ in 0..<3 {
        try Task.checkCancellation()
        guard canStartAnother() else { exhausted = true; confirmed = false; break }
        do {
          let b = try await timed(Knobs(), "confirm")
          try Task.checkCancellation()
          guard canStartAnother() else { exhausted = true; confirmed = false; break }
          let l = try await timed(leader.knobs, "confirm")
          guard clock() - started < budget.seconds else { exhausted = true; confirmed = false; break }
          baseRuns.append(b); leadRuns.append(l)
          if !passesGuard(candidate: l.tokens, baseline: baseline.tokens) { confirmed = false; break }
        } catch is CancellationError { throw CancellationError() } catch { confirmed = false; break }
      }
      if confirmed, let bm = medianMeasurement(baseRuns), let lm = medianMeasurement(leadRuns) {
        func confirmation(for goal: Goal) -> (gain: Double, noise: Double) {
          let base = baseRuns.map { score($0, goal: goal) }
          let candidate = leadRuns.map { score($0, goal: goal) }
          let gain = (median(candidate) ?? 0) / max(median(base) ?? 1, 1e-12) - 1
          return (gain, max(noiseBand(base), noiseBand(candidate)))
        }
        let comparison = confirmation(for: goal)
        noise = comparison.noise
        func prefillRates(_ measurement: Measurement) -> [Double] {
          let rates = measurement.points?.map(\.prefillTokensPerSecond)
            ?? [measurement.shortPrefillTokensPerSecond, measurement.longPrefillTokensPerSecond]
          return rates.compactMap { $0 }.filter { $0.isFinite && $0 > 0 }
        }
        let contexts = bm.points?.map(\.context)
        let expectedCount = contexts?.count ?? 2
        let complete = expectedCount > 0 && (baseRuns + leadRuns).allSatisfy {
          $0.points?.map(\.context) == contexts && prefillRates($0).count == expectedCount
        }
        let preservesPrefill = complete && zip(prefillRates(bm), prefillRates(lm)).allSatisfy { $0 <= $1 }
        significant = comparison.gain > max(0.03, noise) && (leader.knobs.prefillChunk == nil || preservesPrefill)
        if leader.knobs.prefillChunk != nil, preservesPrefill {
          for g in Goal.allCases {
            let result = confirmation(for: g)
            if result.gain > max(0.03, result.noise) {
              confirmedChunks[g] = leader.knobs
            }
          }
        }
        finalBaseline = bm
        if significant { chosenKnobs = leader.knobs; result = lm }
        if let index = candidates.firstIndex(where: { $0.knobs == leader.knobs }) {
          candidates[index].measurement = lm
          candidates[index].stage = "confirm"
          if leader.knobs.prefillChunk != nil && !preservesPrefill {
            candidates[index].reason = "prefill throughput did not match the default at each probed context"
          } else if !significant {
            candidates[index].reason = "gain \(String(format: "%.1f", comparison.gain * 100)) % is within the noise band \(String(format: "%.1f", noise * 100)) %"
          }
        }
        if let index = candidates.firstIndex(where: { $0.status == .baseline }) { candidates[index].measurement = bm }
      }
    }

    var byGoal: [String: Knobs] = [:]
    for g in Goal.allCases {
      let eligible = candidates.filter { $0.knobs.prefillChunk == nil || $0.knobs == confirmedChunks[g] }
      byGoal[g.rawValue] = g == goal ? chosenKnobs : (pick(eligible, goal: g)?.knobs ?? Knobs())
    }
    return Profile(key: key, goal: goal, chosen: chosenKnobs, baseline: finalBaseline, result: result, candidates: candidates,
      createdAt: ISO8601DateFormatter().string(from: now()), budget: budget, byGoal: byGoal, pareto: paretoFront(candidates),
      noiseBand: noise, significant: significant, budgetExhausted: exhausted, elapsedSeconds: clock() - started)
  }
}

extension Array {
  subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}
