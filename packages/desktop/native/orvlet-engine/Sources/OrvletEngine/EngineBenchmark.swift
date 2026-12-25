// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import Metal
import MLX
import MLXLLM
import MLXVLM

/// Measures a model in the engine process, without HTTP (specs/orvlet-engine-runtime-parity.md,
/// "Benchmark"): a warm-up request, then `runs` requests of a fixed synthetic prompt with a unique
/// prefix each (so no run reuses another's cache), at temperature 0. The receipt holds numbers and
/// settings only by default; explicit token qualification adds sensitive literal IDs.
enum EngineBenchmark {
  struct Settings: Sendable, Equatable {
    var promptTokens = 512
    var maxTokens = 128
    var runs = 3
    /// Also measure a follow-up that repeats each run's prompt with one more user line (prompt reuse).
    var followUp = false
    /// Sensitive, instrumented receipt only on explicit local control request.
    var qualificationTokenIDs = false
    var qualificationInputTokenIDs: [Int]? = nil
    /// `summarize` (default) or `copy`: repeat the text, the kind of output a draft model predicts well.
    var task = "summarize"
    /// Skip the warm-up request so run 1 is the process's first request (`--first-request`).
    var firstRequest = false
    /// A growing chat of this many turns instead of independent runs (`--chat-turns`): each turn adds
    /// a user message of about `promptTokens` tokens to the same conversation and keeps the reply, so
    /// later turns reuse the kept prefix, and each turn records MLX memory (specs/orvlet-engine-paged-kv-row-1121.md).
    var chatTurns: Int? = nil
    /// Run 1 is the process's first request after the model load (cold), later runs are resident and
    /// each run gets a key/value-reusing follow-up (`--pairs`): the cold/resident and fresh/reused
    /// cache pairs of specs/orvlet-engine-runtime-parity.md, "Benchmark stages".
    var pairs = false
    /// Deterministic prompt nonces (`<label> run <n>`) so another path can pin the same workload.
    var workload: String? = nil
    /// Owned scenario: cancel the request after this many output chunks and record the cancellation.
    var cancelAfterChunks: Int? = nil
    /// Owned scenario: fail the raw-token pump after this many raw tokens (declared injected fault).
    var producerFaultAfterTokens: Int? = nil
    /// Row 2243: replay this recorded agent fixture instead of the synthetic prompt loop — one
    /// request per recorded turn, two interleaved conversations on their own cache partitions.
    var agentReplayFixture: String? = nil

    static let promptRange = 16...131_072
    static let outputRange = 1...4_096
    static let runRange = 1...20
    static let chatTurnRange = 2...64
    static let scenarioTokenRange = 1...4_096

    func validated() throws -> Self {
      if let ids = qualificationInputTokenIDs {
        _ = try NativeQualificationInput.validated(ids, maxTokens: maxTokens)
        guard qualificationTokenIDs, runs == 1, !followUp, promptTokens == ids.count else {
          throw invalid("Literal input qualification needs token capture, one run, no follow-up and exact input count.")
        }
      } else {
        guard Self.promptRange.contains(promptTokens) else { throw invalid("promptTokens must be from 16 to 131072.") }
      }
      guard Self.outputRange.contains(maxTokens) else { throw invalid("maxTokens must be from 1 to 4096.") }
      guard Self.runRange.contains(runs) else { throw invalid("runs must be from 1 to 20.") }
      guard ["summarize", "copy"].contains(task) else { throw invalid("task must be summarize or copy.") }
      guard !qualificationTokenIDs || !followUp else { throw invalid("Token identity qualification does not support follow-up runs.") }
      if let chatTurns {
        guard Self.chatTurnRange.contains(chatTurns) else { throw invalid("chatTurns must be from 2 to 64.") }
        guard !followUp, !qualificationTokenIDs, qualificationInputTokenIDs == nil else {
          throw invalid("A chat benchmark does not combine with follow-up runs or token qualification.")
        }
      }
      guard !pairs || (qualificationInputTokenIDs == nil && chatTurns == nil && !followUp) else {
        throw invalid("The cold/resident pairs run generated prompts only: no literal input, chat turns or separate follow-up flag.")
      }
      if let cancelAfterChunks {
        guard Self.scenarioTokenRange.contains(cancelAfterChunks) else { throw invalid("cancelAfterChunks must be from 1 to 4096.") }
        guard chatTurns == nil, qualificationInputTokenIDs == nil else {
          throw invalid("The cancellation scenario does not combine with chat turns or literal input.")
        }
      }
      if let producerFaultAfterTokens {
        guard Self.scenarioTokenRange.contains(producerFaultAfterTokens) else { throw invalid("producerFaultAfterTokens must be from 1 to 4096.") }
        guard chatTurns == nil, qualificationInputTokenIDs == nil else {
          throw invalid("The producer-fault scenario does not combine with chat turns or literal input.")
        }
      }
      if agentReplayFixture != nil {
        guard !pairs, !followUp, chatTurns == nil, qualificationInputTokenIDs == nil, !qualificationTokenIDs,
          cancelAfterChunks == nil, producerFaultAfterTokens == nil else {
          throw invalid("An agent replay runs the recorded trace alone: it does not combine with pairs, follow-up runs, chat turns, token qualification or scenarios.")
        }
      }
      return self
    }
  }

  struct Run: Codable, Sendable, Equatable {
    let promptTokens: Int
    let cachedTokens: Int
    let outputTokens: Int
    /// End to end: request accepted to the first visible text. Never labeled pure prefill.
    let timeToFirstTokenMs: Double
    /// Prompt tokens per second of the pure prompt-processing stage only (`stages.prefillMs`); nil
    /// when that stage was not observed on this path (specs/orvlet-engine-runtime-parity.md,
    /// "Benchmark stages").
    let promptTokensPerSecond: Double?
    /// Answer-text delivery rate after the first text delta (the text window). `decodeTokensPerSecond`
    /// is the raw-token decode rate when the raw-token stages were observed.
    let generationTokensPerSecond: Double?
    let durationMs: Double
    /// The independently observed stage clocks of this run (row 1541); nil when the request observed
    /// none (then `unobservedStages` on the receipt's cell says why).
    var stages: LocalGenerationStageTimings? = nil
    /// "fresh_kv" (no prompt-cache reuse) or "reused_kv" (the kept prefix served cachedTokens).
    var cachePolicy: String? = nil
    /// "cold" (the process's first request after the model load) or "resident".
    var residency: String? = nil
    /// SHA-256 of the exact prompt messages (see the receipt's `workload`), pinning the workload.
    var promptSHA256: String? = nil
    /// True when the run's cache policy contradicts its cell (for example a fresh-KV run that reused
    /// the kept prefix); the raw sample is kept and never silently re-labeled.
    var cachePolicyMismatch: Bool? = nil
    /// The raw-token decode rate from `stages.decodeMs`; nil when the decode stage is unobserved.
    var decodeTokensPerSecond: Double? = nil
    var followUp: Bool? = nil
    var qualificationTokenIDs: [Int]? = nil
    /// Prompt-lookup speculation on this request: tokens proposed and accepted (nil when the route did not speculate).
    var promptLookupProposedTokens: Int? = nil
    var promptLookupAcceptedTokens: Int? = nil
    var tokenIdentityScope: String? = nil
    var tokenIdentityFinishReason: String? = nil
    var qualificationInputTokenIDs: [Int]? = nil
    var inputTokenIdentityScope: String? = nil
    /// Memory after the run (specs/metal-flash-attention-toggle.md): the engine process's physical
    /// footprint and what Metal reports allocated for it, so settings can be compared.
    var processFootprintBytes: UInt64? = nil
    var metalAllocatedBytes: UInt64? = nil
    /// Chat benchmarks (`chatTurns`): the turn, MLX's active, buffer-cache and peak bytes over that turn
    /// (the peak is reset before it), and the key/value pages held when the model pages its cache.
    var turn: Int? = nil
    var mlxActiveBytes: Int? = nil
    var mlxCacheBytes: Int? = nil
    var mlxPeakBytes: Int? = nil
    var kvLivePages: Int? = nil
    /// Index pages the paged cache reserved for the whole serving context at load; committed
    /// key/value blocks grow with written tokens, never with this reservation (row 2401).
    var kvReservedPages: Int? = nil
    /// The largest key/value block commit this run reached in the whole process, sampled from the
    /// paged caches themselves: written blocks, not the load reservation (row 2401).
    var kvPeakCommittedPages: Int? = nil
    var kvPeakCommittedBytes: Int? = nil
    /// Chat benchmarks: SHA-256 of the reply text, so two cache settings can be compared turn by
    /// turn for identical greedy output (with `--workload`, the prompts are identical too).
    var replySHA256: String? = nil
    /// Rows 2246/2275/2277: the middle-of-stream rate, the distinct 4-gram ratio, the loop flag and the drafter.
    var trimmedDecodeTokensPerSecond: Double? = nil
    var trimBasis: String? = nil
    var distinctFourGramRatio: Double? = nil
    var repetitionLoop: Bool? = nil
    var drafter: String? = nil
    var draftProposedTokens: Int? = nil
    var draftAcceptedTokens: Int? = nil
    var draftCycles: Int? = nil
    var textWindowMs: Double? = nil
    var visibleOutputCharacters: Int? = nil
  }

  struct Summary: Codable, Sendable, Equatable {
    let medianTimeToFirstTokenMs: Double
    /// Median of the pure-prefill prompt rates; nil when no run observed pure prefill.
    let medianPromptTokensPerSecond: Double?
    var medianGenerationTokensPerSecond: Double?
    var medianFollowUpTimeToFirstTokenMs: Double? = nil
    var medianFollowUpCachedTokens: Double? = nil
    var peakProcessFootprintBytes: UInt64? = nil
    var peakMetalAllocatedBytes: UInt64? = nil
    /// The largest paged key/value block commit across the runs (row 2401).
    var peakKVCommittedPages: Int? = nil
    var peakKVCommittedBytes: Int? = nil
    var medianPrepareMs: Double? = nil
    var medianPrefillMs: Double? = nil
    var medianRawFirstTokenMs: Double? = nil
    var medianDecodeMs: Double? = nil
    var medianDecodeTokensPerSecond: Double? = nil
    var medianProducerJoinMs: Double? = nil
    /// Median trimmed decode rate over runs that are not repetition loops (rows 2246/2275).
    var headlineDecodeTokensPerSecond: Double? = nil
    var loopRuns: Int? = nil
    var headlineNote: String? = nil
  }

  /// A scenario measurement (cancellation or a declared injected producer fault): kept beside the
  /// completed runs as a raw sample, never folded into their medians.
  struct ScenarioRun: Codable, Sendable, Equatable {
    /// "cancellation" or "producer_error".
    let scenario: String
    /// "cancelled" or "producer_error" when the scenario ran as declared; "completed_unexpectedly"
    /// when the request finished on its own (the cancel threshold or injected fault was never
    /// reached) and "engine_error" when it failed without the benchmark's doing. Only the first two
    /// are usable samples.
    let outcome: String
    /// True when the run's failure was injected by the benchmark's own declared instrumentation.
    var injectedFault: Bool? = nil
    var promptTokens: Int? = nil
    var cachedTokens: Int? = nil
    /// Raw sampled tokens the collector saw before the scenario ended.
    var rawTokensObserved: Int = 0
    var stages: LocalGenerationStageTimings? = nil
    /// Wall time from request accepted to the producer join (or to the cancellation wait ending).
    var durationMs: Double
    var promptSHA256: String? = nil
    var note: String? = nil
  }

  /// One cold/resident × fresh/reused-KV cell of the `--pairs` matrix and the runs that fill it.
  struct PairCell: Codable, Sendable, Equatable {
    let label: String
    var runIndices: [Int] = []
    var note: String? = nil
  }

  /// Row 2172: the context-window view of a `--pairs` run — three repetitions of an uncached
  /// first token beside a cached follow-up's first token, the new-token input rate over the
  /// follow-ups (counting only tokens the run actually prefetched), and the cached-token counts
  /// that rate came from. A rate whose counts or stage clock are missing is null with its name
  /// and reason in `unavailable`; nothing is estimated.
  struct ContextWindowSummary: Codable, Sendable, Equatable {
    /// The window the runs really used (the loaded model's serving context after any clamp).
    let contextTokens: Int
    /// Fresh-KV repetitions measured (the `--pairs` runs).
    let repetitions: Int
    /// Median end-to-end time to first text over the fresh-KV runs; nil without a run.
    var uncachedTimeToFirstTokenMs: Double? = nil
    /// Median end-to-end time to first text over the cached follow-up runs; nil without one.
    var cachedFollowUpTimeToFirstTokenMs: Double? = nil
    /// Median pure-prefill input rate over the cached follow-ups, counting only the uncached
    /// (new) prompt tokens; nil when no follow-up observed pure prefill.
    var newTokenInputTokensPerSecond: Double? = nil
    /// Each follow-up run's `cachedTokens` exactly as usage reported them, in run order.
    var cachedTokensFromUsage: [Int] = []
    /// `"<name>: <reason>"` for every rate reported null.
    var unavailable: [String] = []
  }

  struct Receipt: Codable, Sendable, Equatable {
    struct Machine: Codable, Sendable, Equatable {
      let chip: String
      let memoryBytes: UInt64
      let osVersion: String
      /// The Metal device and the newest Apple GPU family it supports (for example apple10), so
      /// receipts from different Apple Silicon generations can be compared.
      var gpu: String? = nil
      var gpuFamily: String? = nil
      /// Measured sustained DRAM read bandwidth of this Mac (row 2279).
      var sustainedReadBandwidth: EngineMemoryBandwidth.Result? = nil
    }
    struct Model: Codable, Sendable, Equatable {
      let id: String
      let format: String
      let weightsBytes: UInt64
      let contextTokens: Int
      let kvBits: Int
      var flashAttention: String? = nil
      /// The kernel that setting resolved to in an executed graph (GGUF).
      var attentionKernel: NativeAttentionKernel? = nil
      var prefillChunk: Int? = nil
      let draftModel: String?
      let draftTokens: Int?
      /// GGUF performance controls and adaptive draft length
      /// (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
      var gpuLayers: Int? = nil
      var offloadedLayers: Int? = nil
      var cpuThreads: Int? = nil
      var mmap: String? = nil
      var mlock: Bool? = nil
      var draftMinContinueProbability: Double? = nil
      var draftMinTokens: Int? = nil
      var draftMeanTokens: Double? = nil
      /// The MLX cache is paged (specs/orvlet-engine-paged-kv-row-1121.md).
      var pagedKVCache: Bool? = nil
      /// In-situ quantization applied at load (specs/orvlet-engine-in-situ-quantization-row-1207.md).
      var isq: NativeInSituQuantization.Report? = nil
    }
    struct RunSettings: Codable, Sendable, Equatable {
      let promptTokens: Int
      let maxTokens: Int
      let runs: Int
      let temperature: Double
      let followUp: Bool
      var task: String? = nil
      var chatTurns: Int? = nil
    }
    var object = "orvlet.benchmark"
    let version: String
    let createdAt: String
    let machine: Machine
    let model: Model
    let settings: RunSettings
    let runs: [Run]
    let summary: Summary
    let draftAcceptance: Double?
    var receiptPath: String? = nil
    var planEvidence: EnginePlanMeasurements.Evidence? = nil
    var planCalibration: EnginePlanCalibration.Record? = nil
    var planEvidenceUnavailableReason: String? = nil
    var tokenIdentityInstrumented: Bool? = nil
    var warmupRequests: Int? = nil
    /// Wall time of the model load, including its pipeline warm (set by the CLI command).
    var loadMs: Double? = nil
    /// What each stage clock measures, so no end-to-end interval is ever read as a stage
    /// (specs/orvlet-engine-runtime-parity.md, "Benchmark stages"; row 1541).
    var stageBoundaries: [String: String]? = nil
    /// Where the counted tokens and clocks end (terminal EOS/stop handling; row 1541).
    var terminalBoundary: String? = nil
    /// The pinned workload's identity: generator, nonce scheme and the prompt hash rule.
    var workload: [String: String]? = nil
    /// The cold/resident × fresh-KV/reused-KV cells of a `--pairs` run.
    var pairCells: [PairCell]? = nil
    /// Row 2172: the context-window cold/cached first-token pairs of a `--pairs` run.
    var contextWindow: ContextWindowSummary? = nil
    /// Row 2175: the quiet-GPU wait, the 2-second machine samples and the contention flag of a
    /// CLI `bench` run; nil on the control-channel `benchmark` request (no wait, no sampling).
    var environment: EngineBenchmarkEnvironment? = nil
    /// Row 2243: the agent replay's per-turn report (cached share, first token, cache-miss flags);
    /// present exactly when the run replayed a fixture, beside that run's ordinary `runs`.
    var agentReplay: EngineBenchmarkAgentReplay.Report? = nil
    /// Raw cancellation and injected-producer-fault samples, kept beside the completed runs.
    var scenarioRuns: [ScenarioRun]? = nil
    var drafter: EngineBenchmarkQuality.Drafter? = nil
    var bandwidth: EngineBenchmarkQuality.Bandwidth? = nil
  }

  static func invalid(_ message: String) -> CoreFailure { CoreFailure(code: "invalid_input", message: message) }

  /// Row 2172: the context-window view of a `--pairs` run, computed only from the runs themselves.
  /// Fresh-KV runs supply the uncached first token, follow-up runs the cached first token, the
  /// new-token input rate (uncached prompt tokens over the pure-prefill stage) and the cached
  /// counts from usage. A rate with no usable sample is null and named in `unavailable`.
  static func contextWindowSummary(runs: [Run], contextTokens: Int) -> ContextWindowSummary {
    let fresh = runs.filter { $0.followUp != true }
    let followUps = runs.filter { $0.followUp == true }
    var summary = ContextWindowSummary(contextTokens: contextTokens, repetitions: fresh.count)
    summary.uncachedTimeToFirstTokenMs = median(fresh.map(\.timeToFirstTokenMs))
    summary.cachedFollowUpTimeToFirstTokenMs = median(followUps.map(\.timeToFirstTokenMs))
    // The input rate counts only tokens the follow-up actually prefetched (never the cached
    // ones); it exists only for a follow-up whose pure-prefill stage was observed.
    let newTokenRates = followUps.compactMap(\.promptTokensPerSecond)
    summary.newTokenInputTokensPerSecond = median(newTokenRates)
    summary.cachedTokensFromUsage = followUps.map(\.cachedTokens)
    if fresh.isEmpty {
      summary.unavailable.append("uncachedTimeToFirstTokenMs: no fresh-KV run measured")
    }
    if followUps.isEmpty {
      summary.unavailable.append("cachedFollowUpTimeToFirstTokenMs: no cached follow-up run measured")
      summary.unavailable.append("newTokenInputTokensPerSecond: no cached follow-up run measured")
    } else {
      if newTokenRates.count < followUps.count {
        summary.unavailable.append(
          "newTokenInputTokensPerSecond: \(followUps.count - newTokenRates.count) of \(followUps.count) follow-up runs observed no pure-prefill stage; the rate is the median of the \(newTokenRates.count) that did")
      }
      if followUps.allSatisfy({ $0.cachedTokens == 0 }) {
        summary.unavailable.append(
          "cachedTokensFromUsage: every follow-up reused no cached tokens; the counts show no reuse and no rate may be derived from them")
      }
    }
    if summary.uncachedTimeToFirstTokenMs == nil, !fresh.isEmpty {
      summary.unavailable.append("uncachedTimeToFirstTokenMs: no run produced a first token")
    }
    if summary.cachedFollowUpTimeToFirstTokenMs == nil, !followUps.isEmpty {
      summary.unavailable.append("cachedFollowUpTimeToFirstTokenMs: no follow-up produced a first token")
    }
    return summary
  }

  /// A prompt of about `tokens` tokens: a unique first line, then fixed English text.
  static func prompt(tokens: Int, nonce: String, task: String = "summarize") -> String {
    let words = ("The engine measures how quickly a local model reads a long prompt and writes an answer. "
      + "Each paragraph repeats plain sentences about rivers, mountains, libraries, markets, clocks and gardens, "
      + "so the text is ordinary and the tokenizer sees common words. ").split(separator: " ")
    var text = "Benchmark \(nonce).\n"
    var count = 0
    // About 1.4 tokens per word for these words with common tokenizers.
    let budget = max(4, (tokens - 24) * 10 / 14)
    while count < budget {
      text += words[count % words.count] + " "
      count += 1
    }
    return text + (task == "copy" ? "\nRepeat the text above word for word." : "\nSummarize the text above in a few sentences.")
  }

  static func median(_ values: [Double]) -> Double? {
    guard !values.isEmpty else { return nil }
    let sorted = values.sorted()
    return sorted.count % 2 == 1 ? sorted[sorted.count / 2] : (sorted[sorted.count / 2 - 1] + sorted[sorted.count / 2]) / 2
  }

  static func milliseconds(_ from: ContinuousClock.Instant, _ to: ContinuousClock.Instant) -> Double {
    let value = from.duration(to: to).components
    return Double(value.seconds) * 1000 + Double(value.attoseconds) / 1e15
  }

  /// SHA-256 of a measured request's exact prompt messages, pinning the same workload across the
  /// engine and application paths: `role\ncontent` lines of every message in order, joined by `\n`.
  static func promptSHA256(_ messages: [LocalChatMessage]) -> String {
    let joined = messages.map { "\($0.role.rawValue)\n\($0.content)" }.joined(separator: "\n")
    return SHA256.hash(data: Data(joined.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  /// A rate only when its clock is a real positive interval and it covers at least one token.
  static func rate(tokens: Int, milliseconds ms: Double?) -> Double? {
    guard let ms, ms > 0, ms.isFinite, tokens > 0 else { return nil }
    return Double(tokens) / (ms / 1000)
  }

  /// One measured request through the host's normal request path. `tools` is the recorded tool
  /// list the request carries (row 2243's agent replay); ordinary benchmark runs pass none.
  static func measure(host: EngineModelHost, model: String, messages: [LocalChatMessage], maxTokens: Int,
    qualificationTokenIDs: Bool = false, qualificationInputTokenIDs: [Int]? = nil,
    stageClocks: NativeStageClocks? = nil, residency: String? = nil, expectedCachePolicy: String? = nil,
    thinking: Bool? = nil, cachePartitionKey: String? = nil,
    tools: [LocalToolDefinition] = [], includeReasoning: Bool = false) async throws -> (run: Run, text: String) {
    var request = LocalInferenceRequest(messages: messages, tools: tools, toolChoice: tools.isEmpty ? .none : .auto, parallelTools: true,
      maxTokens: maxTokens, temperature: 0)
    request.qualificationTokenIDsRequested = qualificationTokenIDs
    if let thinking { request.thinking = thinking }
    if let cachePartitionKey { request.cachePartition = PromptCachePartition.forCaller(key: cachePartitionKey, salt: nil) }
    let stages = stageClocks ?? NativeStageClocks()
    request.stageClocks = stages
    if let ids = qualificationInputTokenIDs {
      request.qualificationInputTokenIDs = try NativeQualificationInput.validated(ids, maxTokens: maxTokens)
      request.rawPrompt = "" // Raw-cache policy marker; this branch never tokenizes it.
      request.requiresFullContext = true
      request.allowsModelLoad = false
    }
    if EngineSelfTuning.isInternalProbe {
      request.allowsModelLoad = false
    }
    let started = ContinuousClock.now
    LabPagedKVCache.resetCommitPeak()
    MLX.Memory.peakMemory = 0
    let stream = try await host.stream(model: model, request: request)
    var first: ContinuousClock.Instant?, last = started
    var deltas: [(timeMs: Double, characters: Int)] = []
    var completion: LocalChatCompletion?
    do {
      for try await event in stream.events {
        switch event {
        case .text(let delta) where !delta.isEmpty:
          if first == nil { first = .now }
          last = .now
          deltas.append((milliseconds(started, last), delta.count))
        case .completion(let value): completion = value
        default: break
        }
      }
    } catch { stream.cancel(); await stream.wait(); throw error }
    await stream.wait()
    let finished = ContinuousClock.now
    guard let completion else { throw CoreFailure(code: "provider_failure", message: "The benchmark request ended without an answer.") }
    let firstTime = first ?? finished
    let ttft = milliseconds(started, firstTime)
    let uncached = max(0, completion.promptTokens - completion.cachedPromptTokens)
    let generation = completion.outputTokens > 1 && first != nil && milliseconds(firstTime, last) > 0
      ? Double(completion.outputTokens - 1) / (milliseconds(firstTime, last) / 1000) : nil
    let observed = stages.derive()
    // Prompt rate from the pure prompt-processing stage only; never from end-to-end time to first
    // text (specs/orvlet-engine-runtime-parity.md, "Benchmark stages").
    let prefillRate = rate(tokens: uncached, milliseconds: observed.prefillMs)
    let decodeRate = rate(tokens: observed.decodeTokens ?? 0, milliseconds: observed.decodeMs)
    var run = Run(promptTokens: completion.promptTokens, cachedTokens: completion.cachedPromptTokens,
      outputTokens: completion.outputTokens, timeToFirstTokenMs: ttft,
      promptTokensPerSecond: prefillRate,
      generationTokensPerSecond: generation, durationMs: milliseconds(started, finished))
    run.visibleOutputCharacters = completion.text.count
    run.stages = observed
    run.decodeTokensPerSecond = decodeRate
    run.promptLookupProposedTokens = completion.promptLookupUsage?.proposedTokens
    run.promptLookupAcceptedTokens = completion.promptLookupUsage?.acceptedTokens
    let policy = completion.cachedPromptTokens == 0 ? "fresh_kv" : "reused_kv"
    run.cachePolicy = policy
    if let expectedCachePolicy, expectedCachePolicy != policy { run.cachePolicyMismatch = true }
    run.residency = residency
    run.promptSHA256 = promptSHA256(messages)
    if LabPagedKVCache.peakCommittedPages > 0 {
      run.kvPeakCommittedPages = LabPagedKVCache.peakCommittedPages
      run.kvPeakCommittedBytes = LabPagedKVCache.peakCommittedBytes
    }
    applyQuality(to: &run, completion: completion, stages: stages, started: started, deltas: deltas, window: first != nil ? milliseconds(firstTime, last) : nil)
    if qualificationTokenIDs {
      guard let ids = completion.qualificationTokenIDs, ids.count == completion.outputTokens, !ids.isEmpty else {
        throw invalid("The selected generation route does not provide literal output token IDs.")
      }
      run.qualificationTokenIDs = ids
      run.tokenIdentityScope = "emitted_nonterminal_token_ids"
      run.tokenIdentityFinishReason = completion.finishReason
    }
    if let ids = qualificationInputTokenIDs {
      guard completion.promptTokens == ids.count, completion.cachedPromptTokens == 0 else {
        throw invalid("Literal input was rewritten or reused a prompt cache.")
      }
      run.qualificationInputTokenIDs = ids
      run.inputTokenIdentityScope = "literal_input_token_ids_no_template"
    }
    let measuredText: String
    if includeReasoning, let reasoning = completion.reasoning, !reasoning.isEmpty {
      measuredText = "\(reasoning)\u{0}\(completion.text)"
    } else {
      measuredText = completion.text
    }
    return (run, measuredText)
  }

  /// What each stage clock measures, so no end-to-end interval is ever read as a stage (row 1541).
  static let stageBoundaries: [String: String] = [
    "prepare": "Request accepted to prompt tokens prepared (tokenize and chat template applied). Never includes weight loading; a cold run reports its model load as loadMs beside the receipt.",
    "prefill": "Prompt tokens prepared to prompt processing complete: pure prompt processing only. This clock is never the end-to-end time to first text.",
    "rawFirstToken": "Prompt processing complete to the first raw sampled token, before detokenization.",
    "decode": "Raw first token to raw last token; decodeTokens counts the raw tokens after the first. Decode rates use this clock only.",
    "producerJoin": "Raw last token to the producer task joined (GPU work synchronized). The request releases its admission only after this join.",
    "endToEndFirstText": "Request accepted to the first visible text delta: end-to-end. Reported as timeToFirstTokenMs and never labeled pure prefill.",
    "total": "Request accepted to completion, after the producer join.",
    "residency": "cold = the process's first request after the model load (no warm-up request ran before it); resident = a later request of the same loaded process. loadMs (weight load wall time) is reported beside the receipt and is never folded into a stage clock.",
    "cachePolicy": "fresh_kv = the run's prompt reused no key/value cache (cachedTokens 0); reused_kv = the follow-up reused the kept prefix (cachedTokens > 0). A run whose observed policy contradicts its cell keeps cachePolicyMismatch and its raw sample.",
    "warmup": "warmupRequests counts the unmeasured warm-up requests that ran before the measured runs.",
  ]

  static let terminalBoundary = "Counts (promptTokens, outputTokens) and every stage clock end at the producer join. The default token stream excludes a terminal end-of-sequence or unknown token from outputTokens, and a stop-sequence answer keeps the stop sequence outside the text. Token identity qualification, when enabled, lists emitted_nonterminal_token_ids whose count equals outputTokens. The decode clock ends at the last raw sampled token the sampler produced."

  /// What a scenario run observed, classified into an honest outcome. A cancellation sample is
  /// `cancelled` only when the benchmark actually cancelled the stream; a request that finished
  /// on its own before reaching the chunk threshold is `completed_unexpectedly`, and one that
  /// failed without the benchmark's doing is `engine_error` (never a cancellation or
  /// producer-error sample). A producer-error sample is `producer_error` only when the declared
  /// injected fault fired.
  struct ScenarioObservation: Sendable, Equatable {
    var scenario: String
    var cancelAfterChunks: Int? = nil
    /// True when the benchmark called `cancel()` on the stream (the threshold was reached).
    var cancelRequested = false
    var chunks = 0
    /// The error the event stream ended with, when it did not end cleanly.
    var streamError: String? = nil
    /// True when the declared injected producer fault fired.
    var producerFault = false
    /// The error thrown before a stream existed (for example, the model failed to start).
    var startError: String? = nil
  }

  static func classifyScenario(_ seen: ScenarioObservation) -> (outcome: String, note: String) {
    if let startError = seen.startError {
      if seen.scenario == "producer_error", seen.producerFault {
        return ("producer_error", "The declared injected producer fault failed the request before it streamed: \(startError); stages carry the clocks observed until the producer joined.")
      }
      return ("engine_error", "The request ended with \(startError) before the benchmark acted; this scenario is not usable as a \(seen.scenario == "cancellation" ? "cancellation" : "producer-error") sample.")
    }
    if seen.scenario == "cancellation" {
      let threshold = seen.cancelAfterChunks.map(String.init) ?? "unset"
      if seen.cancelRequested {
        return ("cancelled", "The request was cancelled after \(seen.chunks) output chunks; stages carry the clocks observed until the producer joined.")
      }
      if let streamError = seen.streamError {
        return ("engine_error", "The request failed after \(seen.chunks) output chunks, before reaching the cancel threshold (\(threshold)) and without the benchmark cancelling it: \(streamError); this scenario is not usable as a cancellation sample.")
      }
      return ("completed_unexpectedly", "The request completed on its own after \(seen.chunks) output chunks, before reaching the cancel threshold (\(threshold)); it was never cancelled and this scenario is not usable as a cancellation sample.")
    }
    if seen.producerFault {
      return ("producer_error", "The declared injected producer fault failed the raw-token pump; stages carry the clocks observed until the producer joined, before the error was released.")
    }
    if let streamError = seen.streamError {
      return ("engine_error", "The request failed without the injected fault firing: \(streamError); this scenario is not usable as a producer-error sample.")
    }
    return ("completed_unexpectedly", "The injected producer fault did not fire and the request completed; this scenario is not usable as a producer-error sample.")
  }

  /// One cancellation or producer-fault scenario: cancels after `cancelAfterChunks` output chunks, or
  /// lets the declared injected pump fault fail the request after `producerFaultAfterTokens` raw
  /// tokens. Either way the collector's marks record what ran until the producer joined, and the
  /// outcome says what actually happened (`classifyScenario`): a request that completed before the
  /// cancel threshold is never presented as a cancellation sample.
  static func measureScenario(host: EngineModelHost, model: String, settings: Settings,
    scenario: String) async -> ScenarioRun {
    let messages: [LocalChatMessage] = [.init(role: .user, content: prompt(tokens: settings.promptTokens,
      nonce: (settings.workload.map { "\($0) " } ?? "") + scenario + " " + UUID().uuidString, task: settings.task))]
    let stages = NativeStageClocks()
    var request = LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: true,
      maxTokens: settings.maxTokens, temperature: 0)
    request.stageClocks = stages
    if scenario == "producer_error" { request.producerFaultAfterTokens = settings.producerFaultAfterTokens }
    let started = ContinuousClock.now
    var seen = ScenarioObservation(scenario: scenario, cancelAfterChunks: settings.cancelAfterChunks)
    do {
      let stream = try await host.stream(model: model, request: request)
      do {
        for try await event in stream.events {
          if case .text(let delta) = event, !delta.isEmpty {
            seen.chunks += 1
            if scenario == "cancellation", seen.chunks >= (settings.cancelAfterChunks ?? Int.max) {
              seen.cancelRequested = true
              stream.cancel()
              break
            }
          }
        }
      } catch { seen.streamError = String(describing: error) }
      await stream.wait()
    } catch {
      seen.startError = String(describing: error)
    }
    stages.finished()
    seen.producerFault = stages.producerFault
    let (outcome, note) = classifyScenario(seen)
    var run = ScenarioRun(scenario: scenario, outcome: outcome, durationMs: milliseconds(started, .now))
    run.injectedFault = scenario == "producer_error"
    run.rawTokensObserved = stages.snapshot.rawTokensObserved
    run.stages = stages.derive()
    run.promptSHA256 = promptSHA256(messages)
    run.note = note
    return run
  }

  /// Runs the benchmark on `model` (a catalog id or alias) or, when nil, the loaded model.
  /// `environment`, when given (row 2175), marks each measured request in flight so its samples
  /// are never read as another app's GPU work.
  static func run(host: EngineModelHost, model name: String?, settings raw: Settings,
    environment: EngineBenchmarkEnvironmentMonitor? = nil) async throws -> Receipt {
    // Row 2452: a benchmark measures the uncapped GPU, whatever cap its model's preset carries.
    EngineGPUPowerLimit.shared.beginBenchmark()
    defer { EngineGPUPowerLimit.shared.endBenchmark() }
    let settings = try raw.validated()
    let status = await host.status()
    guard let model = name ?? status.model?.id else {
      throw invalid("No model is loaded. Load one, or name the model to benchmark.")
    }
    let planSnapshot: EnginePlanMeasurements.Snapshot?
    var planUnavailable: String?
    do {
      planSnapshot = try await host.preparePlanBenchmark(model)
      if planSnapshot == nil { planUnavailable = "Exact installed-file and loaded-slot provenance could not be established." }
    }
    catch is CancellationError { throw CancellationError() }
    catch {
      planSnapshot = nil
      planUnavailable = (error as? CoreFailure)?.code == "plan_measurement_unqualified"
        ? (error as? CoreFailure)?.message : "Installed files could not be verified for plan-speed evidence."
    }
    // Run 1 is the process's first request (cold) for pairs/first-request/literal-input cells; the
    // default benchmark warms up first so every measured run is resident.
    // Row 2175: each measured request (and warm-up) marks the engine busy, so a sample taken while
    // nothing of ours is in flight can honestly be read as another app's GPU work.
    func busy<T>(_ work: () async throws -> T) async rethrows -> T {
      environment?.beginEngineWork()
      defer { environment?.endEngineWork() }
      return try await work()
    }
    func isolated<T>(_ work: (String) async throws -> T) async throws -> T {
      try await EngineBenchmarkCacheScope.run(clear: { partition in _ = try await host.clearPromptCache(partition) }, work: work)
    }
    let coldFirst = settings.pairs || settings.firstRequest || settings.qualificationInputTokenIDs != nil
      || settings.agentReplayFixture != nil
    if settings.qualificationInputTokenIDs == nil, !coldFirst {
      _ = try await busy {
        try await isolated { key in
          try await measure(host: host, model: model,
            messages: [.init(role: .user, content: prompt(tokens: 32, nonce: "warm-up " + UUID().uuidString))], maxTokens: 8, cachePartitionKey: key)
        }
      }
    }
    var runs: [Run] = []
    var agentReplayReport: EngineBenchmarkAgentReplay.Report?
    if let fixture = settings.agentReplayFixture {
      // Row 2243: the recorded trace replaces the synthetic loop; its per-turn report rides the
      // same receipt beside the ordinary runs it produced.
      let replayed = try await EngineBenchmarkAgentReplay.replay(host: host, model: model, settings: settings,
        fixturePath: fixture, environment: environment)
      runs = replayed.runs
      agentReplayReport = replayed.report
    } else if let turns = settings.chatTurns {
      runs = try await busy { try await chat(host: host, model: model, turns: turns, settings: settings) }
    }
    for index in 0..<((settings.chatTurns == nil && settings.agentReplayFixture == nil) ? settings.runs : 0) {
      let nonce = settings.workload.map { "\($0) run \(index + 1)" } ?? "run \(index + 1) " + UUID().uuidString
      let messages: [LocalChatMessage] = settings.qualificationInputTokenIDs == nil
        ? [.init(role: .user, content: prompt(tokens: settings.promptTokens, nonce: nonce, task: settings.task))] : []
      let residency = coldFirst && index == 0 ? "cold" : "resident"
      let pairRuns = try await isolated { key in
        let measured = try await busy {
          try await measure(host: host, model: model, messages: messages, maxTokens: settings.maxTokens,
            qualificationTokenIDs: settings.qualificationTokenIDs, qualificationInputTokenIDs: settings.qualificationInputTokenIDs,
            residency: residency, expectedCachePolicy: "fresh_kv", cachePartitionKey: key)
        }
        var pair = [withMemory(measured.run)]
        if settings.followUp || settings.pairs {
          var followUp = try await busy {
            try await measure(host: host, model: model,
              messages: messages + [.init(role: .assistant, content: measured.text), .init(role: .user, content: "Now say it in one sentence.")],
              maxTokens: settings.maxTokens, residency: "resident", expectedCachePolicy: "reused_kv", cachePartitionKey: key).run
          }
          followUp.followUp = true
          pair.append(withMemory(followUp))
        }
        return pair
      }
      runs.append(contentsOf: pairRuns)
      // The pairs' resident cell follows an explicit warm-up after the cold run's follow-up: it
      // runs after the follow-up so it cannot evict the kept prefix the follow-up reuses (the
      // reuse store's `take` removes the entry either way; row 1541).
      if settings.pairs, index == 0, settings.runs > 1, settings.qualificationInputTokenIDs == nil {
        _ = try await busy {
          try await isolated { key in
            try await measure(host: host, model: model,
              messages: [.init(role: .user, content: prompt(tokens: 32, nonce: "warm-up " + UUID().uuidString))], maxTokens: 8, cachePartitionKey: key)
          }
        }
      }
    }
    var scenarioRuns: [ScenarioRun] = []
    if settings.cancelAfterChunks != nil {
      scenarioRuns.append(await busy {
        await measureScenario(host: host, model: model, settings: settings, scenario: "cancellation") })
    }
    if settings.producerFaultAfterTokens != nil {
      scenarioRuns.append(await busy {
        await measureScenario(host: host, model: model, settings: settings, scenario: "producer_error") })
    }
    let after = await host.status()
    guard let loaded = after.model else { throw CoreFailure(code: "provider_failure", message: "The model did not stay loaded.") }
    let measured = runs.filter { $0.followUp != true }
    let followUps = runs.filter { $0.followUp == true }
    var summary = Summary(
      medianTimeToFirstTokenMs: median(measured.map(\.timeToFirstTokenMs)) ?? 0,
      medianPromptTokensPerSecond: median(measured.compactMap(\.promptTokensPerSecond)),
      medianGenerationTokensPerSecond: median(measured.compactMap(\.generationTokensPerSecond)))
    summary.peakProcessFootprintBytes = runs.compactMap(\.processFootprintBytes).max()
    summary.peakMetalAllocatedBytes = runs.compactMap(\.metalAllocatedBytes).max()
    summary.peakKVCommittedPages = runs.compactMap(\.kvPeakCommittedPages).max()
    summary.peakKVCommittedBytes = runs.compactMap(\.kvPeakCommittedBytes).max()
    summary.medianPrepareMs = median(measured.compactMap { $0.stages?.prepareMs })
    summary.medianPrefillMs = median(measured.compactMap { $0.stages?.prefillMs })
    summary.medianRawFirstTokenMs = median(measured.compactMap { $0.stages?.rawFirstTokenMs })
    summary.medianDecodeMs = median(measured.compactMap { $0.stages?.decodeMs })
    summary.medianDecodeTokensPerSecond = median(measured.compactMap(\.decodeTokensPerSecond))
    summary.medianProducerJoinMs = median(measured.compactMap { $0.stages?.producerJoinMs })
    if !followUps.isEmpty {
      summary.medianFollowUpTimeToFirstTokenMs = median(followUps.map(\.timeToFirstTokenMs))
      summary.medianFollowUpCachedTokens = median(followUps.map { Double($0.cachedTokens) })
    }
    applyHeadline(to: &summary, measured: measured)
    let ceiling = await Task.detached { EngineMemoryBandwidth.measureSustained() }.value
    let catalog = await host.models(refresh: false)
    let target = catalog.first { $0.id == loaded.id || $0.id == loaded.alias }
    let formatter = ISO8601DateFormatter()
    var receipt = Receipt(version: OrvletEngineMain.version, createdAt: formatter.string(from: Date()),
      machine: .init(chip: Self.chip(), memoryBytes: ProcessInfo.processInfo.physicalMemory,
        osVersion: ProcessInfo.processInfo.operatingSystemVersionString,
        gpu: EngineSystemMemory.device?.name, gpuFamily: gpuFamily(), sustainedReadBandwidth: ceiling),
      model: .init(id: loaded.alias ?? loaded.id, format: loaded.format, weightsBytes: loaded.weightsBytes,
        contextTokens: loaded.contextTokens, kvBits: loaded.kvBits ?? 16, flashAttention: loaded.flashAttention,
        attentionKernel: loaded.attentionKernel, prefillChunk: loaded.prefillChunk,
        draftModel: loaded.draftModel, draftTokens: loaded.draftTokens, gpuLayers: loaded.gpuLayers,
        offloadedLayers: loaded.offloadedLayers, cpuThreads: loaded.cpuThreads, mmap: loaded.mmap, mlock: loaded.mlock,
        draftMinContinueProbability: loaded.draftMinContinueProbability, draftMinTokens: loaded.draftMinTokens,
        draftMeanTokens: loaded.draftMeanTokens, pagedKVCache: loaded.pagedKVCache,
        isq: loaded.isq),
      settings: .init(promptTokens: settings.promptTokens,
        maxTokens: settings.agentReplayFixture != nil
          ? EngineBenchmarkAgentReplay.effectiveMaxTokens(settings) : settings.maxTokens,
        runs: settings.runs,
        temperature: 0, followUp: settings.followUp, task: settings.task, chatTurns: settings.chatTurns),
      runs: runs, summary: summary, draftAcceptance: loaded.draftAcceptance)
    if let planSnapshot {
      receipt.planEvidence = await host.finishPlanBenchmark(planSnapshot)
      if receipt.planEvidence == nil { planUnavailable = "The loaded model, files or execution conditions changed during the benchmark." }
    }
    receipt.planEvidenceUnavailableReason = planUnavailable
    if settings.qualificationTokenIDs { receipt.tokenIdentityInstrumented = true }
    receipt.warmupRequests = (settings.qualificationInputTokenIDs == nil && !coldFirst) ? 1 : 0
    receipt.stageBoundaries = Self.stageBoundaries
    receipt.terminalBoundary = Self.terminalBoundary
    if let agentReplayReport {
      receipt.agentReplay = agentReplayReport
      receipt.workload = [
        "promptGenerator": "recorded fixture \(agentReplayReport.fixture) (\(agentReplayReport.name))",
        "nonceScheme": "none: the fixture's recorded message lists are replayed verbatim",
        "promptSHA256Rule": "sha256 over the UTF-8 of every message's 'role\\ncontent' line, joined by '\\n'",
        "temperature": "0",
      ]
    } else {
      receipt.workload = [
        "promptGenerator": "EngineBenchmark.prompt(tokens:nonce:task:)",
        "nonceScheme": settings.workload.map { "\($0) run <n>" } ?? "run <n> <fresh UUID>",
        "promptSHA256Rule": "sha256 over the UTF-8 of every message's 'role\\ncontent' line, joined by '\\n'",
        "temperature": "0",
      ]
    }
    if settings.pairs {
      var cells: [PairCell] = []
      let coldFresh = runs.indices.filter { runs[$0].residency == "cold" && runs[$0].followUp != true }
      let residentFresh = runs.indices.filter { runs[$0].residency == "resident" && runs[$0].followUp != true }
      let reused = runs.indices.filter { runs[$0].followUp == true }
      cells.append(PairCell(label: "cold_fresh_kv", runIndices: coldFresh,
        note: "The process's first request after the model load; loadMs is beside this receipt and is not folded into any stage clock."))
      cells.append(PairCell(label: "resident_fresh_kv", runIndices: residentFresh,
        note: "Later requests of the same loaded process, each with a unique prompt prefix (cachedTokens 0)."))
      cells.append(PairCell(label: "resident_reused_kv", runIndices: reused,
        note: "Follow-ups that repeat their run's conversation plus one user line and reuse the kept prefix."))
      cells.append(PairCell(label: "cold_reused_kv", runIndices: [],
        note: "Unavailable by construction: a process that has not run a request has no key/value cache to reuse. The pair is declared, not silently omitted."))
      receipt.pairCells = cells
      // Row 2172: the same runs, read as a context-window report (three cold/cached first-token
      // pairs, new-token input rate excluding cached tokens, counts from usage).
      receipt.contextWindow = contextWindowSummary(runs: runs, contextTokens: loaded.contextTokens)
    }
    if !scenarioRuns.isEmpty { receipt.scenarioRuns = scenarioRuns }
    receipt.drafter = EngineBenchmarkQuality.drafterReport(runs: runs, draftTokens: loaded.draftTokens,
      discoverable: target.map { EngineBenchmarkQuality.discoverableDrafters(target: $0, catalog: catalog) } ?? [])
    receipt.bandwidth = EngineBenchmarkQuality.bandwidthReport(weightsBytes: loaded.weightsBytes,
      tokensPerSecond: summary.headlineDecodeTokensPerSecond, ceilingGBps: ceiling?.sustainedReadGBps)
    return receipt
  }

  /// One conversation of `turns` turns. Every turn's user message is new text of about
  /// `promptTokens` tokens; the assistant replies stay in the history, as in a real chat.
  static func chat(host: EngineModelHost, model: String, turns: Int, settings: Settings) async throws -> [Run] {
    var messages: [LocalChatMessage] = []
    var runs: [Run] = []
    // `--workload` pins the nonce, so two runs of the same chat send the same first prompt.
    let nonce = settings.workload ?? UUID().uuidString
    for turn in 1...turns {
      messages.append(.init(role: .user, content: prompt(tokens: settings.promptTokens,
        nonce: "chat \(nonce) turn \(turn)", task: settings.task)))
      MLX.Memory.peakMemory = 0
      let measured = try await measure(host: host, model: model, messages: messages, maxTokens: settings.maxTokens)
      messages.append(.init(role: .assistant, content: measured.text))
      var run = withMemory(measured.run)
      let status = await host.status()
      run.turn = turn
      run.mlxActiveBytes = MLX.Memory.activeMemory
      run.mlxCacheBytes = MLX.Memory.cacheMemory
      run.mlxPeakBytes = MLX.Memory.peakMemory
      run.kvLivePages = status.model?.kvLivePages
      run.kvReservedPages = status.model?.kvReservedPages
      run.replySHA256 = SHA256.hash(data: Data(measured.text.utf8)).map { String(format: "%02x", $0) }.joined()
      runs.append(run)
    }
    return runs
  }

  static func withMemory(_ run: Run) -> Run {
    var run = run
    run.processFootprintBytes = EngineModelHost.processFootprint()
    run.metalAllocatedBytes = EngineSystemMemory.device.map { UInt64($0.currentAllocatedSize) }
    run.mlxActiveBytes = MLX.Memory.activeMemory
    run.mlxCacheBytes = MLX.Memory.cacheMemory
    run.mlxPeakBytes = MLX.Memory.peakMemory
    return run
  }

  /// The newest `MTLGPUFamily.appleN` the default device supports, by raw value (apple1 is 1001).
  static func gpuFamily() -> String? {
    guard let device = EngineSystemMemory.device else { return nil }
    for raw in stride(from: 1020, through: 1001, by: -1) {
      if let family = MTLGPUFamily(rawValue: raw), device.supportsFamily(family) { return "apple\(raw - 1000)" }
    }
    return nil
  }

  static func chip() -> String {
    var size = 0
    guard sysctlbyname("machdep.cpu.brand_string", nil, &size, nil, 0) == 0, size > 0 else { return "unknown" }
    var bytes = [CChar](repeating: 0, count: size)
    guard sysctlbyname("machdep.cpu.brand_string", &bytes, &size, nil, 0) == 0 else { return "unknown" }
    return String(decoding: bytes.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) }, as: UTF8.self)
  }

  static func encoded(_ receipt: Receipt) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    return try encoder.encode(receipt)
  }

  /// Writes a receipt to `{stateDirectory}/benchmarks/<UTC time>-<model>-<uuid>.json` (folder 0700, file 0600).
  static func save(_ receipt: Receipt, stateDirectory: String) throws -> URL {
    let folder = URL(fileURLWithPath: stateDirectory, isDirectory: true).appendingPathComponent("benchmarks", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let stamp = receipt.createdAt.replacingOccurrences(of: ":", with: "")
    let model = String(receipt.model.id.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "." ? $0 : "_" }.prefix(96))
    let id = UUID().uuidString.lowercased()
    let url = folder.appendingPathComponent("\(stamp)-\(model)-\(id).json")
    let temporary = folder.appendingPathComponent(".benchmark-\(id)")
    let descriptor = Darwin.open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else { throw CoreFailure(code: "provider_failure", message: "The benchmark receipt staging file could not be created.") }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close(); _ = Darwin.unlink(temporary.path) }
    var saved = receipt
    saved.receiptPath = nil
    try handle.write(contentsOf: encoded(saved))
    guard Darwin.fsync(descriptor) == 0, Darwin.link(temporary.path, url.path) == 0 else {
      throw CoreFailure(code: "provider_failure", message: "The benchmark receipt could not be published without replacing existing data.")
    }
    return url
  }
}

/// `orvlet-engine bench`: loads a model in this process and prints a benchmark receipt.
enum EngineBenchCommand {
  static let usage = """
    usage: orvlet-engine bench --model <id> [--prompt-tokens N] [--max-tokens N] [--runs N | --chat-turns N] [--follow-up] [--first-request] [--task summarize|copy]
                               [--pairs] [--workload <label>] [--cancel-after-chunks N] [--producer-fault-after-tokens N]
                               [--token-ids] [--input-token-ids <file>]
                               [--context N] [--kv-bits 16|8|4] [--paged-kv-cache] [--flash-attention auto|on|off|compare] [--prefill-chunk N] [--draft <id>] [--draft-tokens N]
                               [--gpu-layers N|max] [--cpu-threads N] [--mmap auto|on|off] [--mlock]
                               [--draft-min-probability P] [--draft-min-tokens N] [--weight-bits 16|8|4]
                               [--no-quiet-gpu] [--agent-replay <fixture.json>]
                               [--home <dir>] [--models-dir <dir>] [--state-dir <dir>] [--output <file>]
           orvlet-engine bench --list [--home <dir>] [--models-dir <dir>]
           orvlet-engine bench --list-model-types [--home <dir>] [--models-dir <dir>]
           orvlet-engine bench --quantization-matrix <Q4_K_M id>,<Q8_0 id>,<BF16 id> [benchmark and load options]
    """

  struct Arguments: Equatable {
    var model: String?
    var list = false
    /// Whether to print the model types the engine's runtimes really admit (row 1721).
    var listModelTypes = false
    /// specs/quantization-matrix-v153-row-1097.md
    var quantizationMatrix: [String]?
    var settings = EngineBenchmark.Settings()
    var contextTokens: Int?
    var kvBits: Int?
    var flashAttention: String?
    var prefillChunk: Int?
    var draftModel: String?
    var draftTokens: Int?
    var gpuLayers: Int?
    var cpuThreads: Int?
    var mmap: String?
    var mlock = false
    var draftMinContinueProbability: Double?
    var draftMinTokens: Int?
    /// `--paged-kv-cache`: load with `pagedKVCache` (specs/orvlet-engine-paged-kv-row-1121.md).
    var pagedKVCache = false
    /// `--kv-hot-cache-mb`: the paged cache's hot tier (row 2532).
    var kvHotCacheMB: Int?
    var weightBits: Int?
    /// `--no-quiet-gpu`: skip the quiet-GPU wait before the load (row 2175).
    var noQuietGPU = false
    /// `--agent-replay <fixture.json>`: replay a recorded agent trace (row 2243).
    var agentReplay: String?
    var home: String?
    /// Where kv-needle records are read, so an 8-bit bench of a long-window model can run once it qualified.
    var stateDirectory: String?
    var modelsDirectory: String?
    var output: String?
  }

  static func parse(_ arguments: [String]) throws -> Arguments {
    var result = Arguments()
    var index = 0
    func value() throws -> String {
      index += 1
      guard index < arguments.count else { throw EngineBenchmark.invalid("\(arguments[index - 1]) needs a value.\n\(usage)") }
      return arguments[index]
    }
    func number() throws -> Int {
      let text = try value()
      guard let number = Int(text) else { throw EngineBenchmark.invalid("\(arguments[index - 1]) needs a number, not \(text).") }
      return number
    }
    while index < arguments.count {
      switch arguments[index] {
      case "--model": result.model = try value()
      case "--list": result.list = true
      case "--list-model-types": result.listModelTypes = true
      case "--quantization-matrix": result.quantizationMatrix = try value().split(separator: ",").map(String.init)
      case "--prompt-tokens": result.settings.promptTokens = try number()
      case "--max-tokens": result.settings.maxTokens = try number()
      case "--runs": result.settings.runs = try number()
      case "--follow-up": result.settings.followUp = true
      case "--first-request": result.settings.firstRequest = true
      case "--pairs": result.settings.pairs = true
      case "--workload": result.settings.workload = try value()
      case "--cancel-after-chunks": result.settings.cancelAfterChunks = try number()
      case "--producer-fault-after-tokens": result.settings.producerFaultAfterTokens = try number()
      // Explicit local token-identity qualification (specs/orvlet-engine-performance-qualification.md):
      // sensitive literal IDs land only in this bench's receipt output, never in HTTP or status.
      case "--token-ids": result.settings.qualificationTokenIDs = true
      case "--input-token-ids":
        let path = try value()
        let data = try Data(contentsOf: URL(fileURLWithPath: path))
        guard let ids = try? JSONDecoder().decode([Int].self, from: data) else {
          throw EngineBenchmark.invalid("--input-token-ids needs a file holding a JSON array of integers.")
        }
        result.settings.qualificationInputTokenIDs = ids
        result.settings.qualificationTokenIDs = true
        result.settings.promptTokens = ids.count
        result.settings.runs = 1
      case "--chat-turns": result.settings.chatTurns = try number()
      case "--paged-kv-cache": result.pagedKVCache = true
      case "--kv-hot-cache-mb": result.kvHotCacheMB = try number()
      case "--task": result.settings.task = try value()
      case "--context": result.contextTokens = try number()
      case "--kv-bits": result.kvBits = try number()
      case "--flash-attention":
        let text = try value()
        guard ["auto", "on", "off", "compare"].contains(text) else {
          throw EngineBenchmark.invalid("--flash-attention must be auto, on, off or compare.")
        }
        result.flashAttention = text
      case "--prefill-chunk": result.prefillChunk = try number()
      case "--draft": result.draftModel = try value()
      case "--draft-tokens": result.draftTokens = try number()
      case "--gpu-layers":
        let text = try value()
        if text != "max" {
          guard let layers = Int(text) else { throw EngineBenchmark.invalid("--gpu-layers needs a number or max, not \(text).") }
          result.gpuLayers = layers
        }
      case "--cpu-threads": result.cpuThreads = try number()
      case "--mmap": result.mmap = try value()
      case "--mlock": result.mlock = true
      case "--draft-min-probability":
        let text = try value()
        guard let probability = Double(text) else { throw EngineBenchmark.invalid("--draft-min-probability needs a number, not \(text).") }
        result.draftMinContinueProbability = probability
      case "--draft-min-tokens": result.draftMinTokens = try number()
      case "--weight-bits": result.weightBits = try number()
      case "--no-quiet-gpu": result.noQuietGPU = true
      case "--agent-replay":
        result.agentReplay = try value()
        result.settings.agentReplayFixture = result.agentReplay
      case "--home": result.home = try value()
      case "--state-dir": result.stateDirectory = try value()
      case "--models-dir": result.modelsDirectory = try value()
      case "--output": result.output = try value()
      default: throw EngineBenchmark.invalid("Unknown option \(arguments[index]).\n\(usage)")
      }
      index += 1
    }
    guard result.list || result.listModelTypes || result.model != nil || result.quantizationMatrix != nil else { throw EngineBenchmark.invalid("Name a model with --model.\n\(usage)") }
    _ = try result.settings.validated()
    return result
  }

  /// Runs the command and returns the process exit status. `write` receives the receipt (or list).
  static func run(_ arguments: [String], write: @Sendable (String) -> Void) async -> Int32 {
    do {
      let parsed = try parse(arguments)
      var options = EngineOptions()
      options.home = parsed.home
      options.stateDirectory = parsed.stateDirectory
      options.modelsDirectory = parsed.modelsDirectory
      options.idleUnloadSeconds = 0
      // The same process-wide MLX memory controls `serve` applies at startup
      // (256 MiB buffer-cache limit by default), so receipts match the app.
      let governor = EngineGovernor()
      try EngineMLXMemoryControlsV153Row1186(
        memoryLimitBytes: options.memoryLimitBytes, cacheLimitBytes: options.cacheLimitBytes,
        wiredLimitBytes: options.wiredLimitBytes
      ).apply(to: governor)
      let host = EngineModelHost(governor: governor, options: options)
      if parsed.listModelTypes {
        // Row 1721: print the model types the runtimes really admit, from the registries themselves
        // (not a source scan). The lazy native registrations run first so they appear in the list.
        await NativeQwenArchitectureRegistration.register()
        await NativeNaiveN05ArchitectureRegistration.register()
        await NativeSpark25ArchitectureRegistration.register()
        await NativeDeepseekV4ArchitectureRegistration.register()
        await NativeQwen4ExpArchitectureRegistration.register()
        await NativeCloverMoeArchitectureRegistration.register()
        await NativeDreamDiffusionArchitectureRegistration.register()
        await NativeGlm5NextArchitectureRegistration.register()
        await NativePrismHadamardRegistration.register()
        await NativeDoryArchitectureRegistration.register()
        await NativeMiniMaxM2ArchitectureRegistration.register()
        await NativeLagunaArchitectureRegistration.register()
        let receipt = ["mlxChat": await LLMTypeRegistry.shared.registeredTypes(),
          "mlxVision": await VLMTypeRegistry.shared.registeredTypes()]
        write(String(decoding: try JSONEncoder().encode(receipt), as: UTF8.self))
        return 0
      }
      if parsed.list {
        let models = await host.models(refresh: true).filter { $0.kind == "chat" }
        write(models.map { "\($0.id)\t\($0.format)\t\($0.sizeBytes)" }.joined(separator: "\n"))
        return 0
      }
      var params: [String: Any] = [:]
      if let context = parsed.contextTokens { params["contextTokens"] = context }
      if let bits = parsed.kvBits { params["kvBits"] = bits }
      let compare = parsed.flashAttention == "compare"
      if let flash = parsed.flashAttention, !compare { params["flashAttention"] = flash }
      if let chunk = parsed.prefillChunk { params["prefillChunk"] = chunk }
      if let draft = parsed.draftModel { params["draftModel"] = draft }
      if let tokens = parsed.draftTokens { params["draftTokens"] = tokens }
      if let layers = parsed.gpuLayers { params["gpuLayers"] = layers }
      if let threads = parsed.cpuThreads { params["cpuThreads"] = threads }
      if let mmap = parsed.mmap { params["mmap"] = mmap }
      if parsed.mlock { params["mlock"] = true }
      if let probability = parsed.draftMinContinueProbability { params["draftMinContinueProbability"] = probability }
      if let tokens = parsed.draftMinTokens { params["draftMinTokens"] = tokens }
      if parsed.pagedKVCache { params["pagedKVCache"] = true }
      if let megabytes = parsed.kvHotCacheMB { params["kvHotCacheMB"] = megabytes }
      if let bits = parsed.weightBits { params["weightBits"] = bits }
      let decoded = try JSONDecoder().decode(EngineControl.Params.self, from: JSONSerialization.data(withJSONObject: params))
      let profile = try EngineControl.loadProfile(decoded)
      if let ids = parsed.quantizationMatrix {
        var receipt = try await host.quantizationMatrix(modelIDs: ids, settings: parsed.settings, profile: profile)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        if let output = parsed.output {
          try encoder.encode(receipt).write(to: URL(fileURLWithPath: output), options: .atomic)
          receipt.receiptPath = output
        }
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
        await host.shutdown()
        return 0
      }
      guard let model = parsed.model else { return 2 }
      if compare {
        // Loads the model once per setting (specs/metal-flash-attention-toggle.md).
        let comparison = try await EngineFlashAttentionComparison.run(host: host, model: model,
          base: profile, settings: parsed.settings)
        let data = try EngineFlashAttentionComparison.encoded(comparison)
        if let output = parsed.output { try data.write(to: URL(fileURLWithPath: output), options: .atomic) }
        write(String(decoding: data, as: UTF8.self))
        await host.shutdown()
        return 0
      }
      // Row 2175: the performance run waits for a quiet GPU before it loads (unless
      // --no-quiet-gpu), then samples the machine every 2 seconds until the last measured
      // request. The wait never fails the benchmark; it and the samples land in the receipt.
      let monitor = EngineBenchmarkEnvironmentMonitor.live()
      if !parsed.noQuietGPU {
        let wait = await monitor.waitForQuietGPU()
        try? FileHandle.standardError.write(contentsOf: Data(
          "orvlet-engine bench: quiet-GPU wait ended after \(Int(wait.waitedSeconds)) s (timedOut: \(wait.timedOut))\n".utf8))
      }
      monitor.start()
      let loadStarted = ContinuousClock.now
      monitor.beginEngineWork()
      _ = try await host.load(model, profile: profile)
      monitor.endEngineWork()
      let loadElapsed = loadStarted.duration(to: .now).components
      var receipt = try await EngineBenchmark.run(host: host, model: model, settings: parsed.settings, environment: monitor)
      receipt.environment = monitor.stop()
      receipt.loadMs = Double(loadElapsed.seconds) * 1000 + Double(loadElapsed.attoseconds) / 1e15
      let data = try EngineBenchmark.encoded(receipt)
      if let output = parsed.output {
        try data.write(to: URL(fileURLWithPath: output), options: .atomic)
        receipt.receiptPath = output
      }
      write(String(decoding: data, as: UTF8.self))
      await host.shutdown()
      return 0
    } catch {
      try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine bench: \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }
}
