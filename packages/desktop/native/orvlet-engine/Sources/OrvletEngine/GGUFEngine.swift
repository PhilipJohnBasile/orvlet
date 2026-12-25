// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: structured chat only, limits sized for agent clients, token
// log-probabilities (specs/orvlet-engine-structured-output.md); thinking, reasoning control and
// parser diagnostics (specs/orvlet-engine-cache-and-reasoning.md).

import CLabGGUF
import Foundation

/// The C++ owner is never exposed outside the serialized native engine. This
/// object's lifetime also owns its governor lease, including detached producers.
final class NativeGGUFModel: @unchecked Sendable {
  static let revision = "llama.cpp-e50c254a22c590c9d2a60db86690d48d42497e2b/metal-tools-v4"
  /// The context a GGUF gets unless a load names one: llama.cpp allocates it whole for every turn.
  static let defaultContextTokens = 32768
  let pointer: OpaquePointer
  private let lease: NativeMemoryLease
  let weightsBytes: UInt64
  let supportsTools: Bool
  let supportsThinking: Bool
  /// Sibling `mmproj*.gguf` vision projector currently attached to this model, if any.
  private(set) var visionProjectorURL: URL?
  /// True when an `mtmd` vision projector is attached and ready for multimodal chat turns.
  var supportsVision: Bool { lab_gguf_model_has_vision(pointer) }
  /// The prompt media marker expected by the attached `mtmd` context (`<__media__>` by default).
  var visionMarker: String {
    guard let marker = lab_gguf_model_vision_marker(pointer) else { return GGUFVisionSupport.defaultMarker }
    let value = String(cString: marker)
    return value.isEmpty ? GGUFVisionSupport.defaultMarker : value
  }
  /// Attaches an `mmproj*.gguf` vision projector to this loaded GGUF model via llama.cpp `mtmd`.
  func attachVision(projector: URL, useGPU: Bool = true, threads: Int? = nil) throws {
    var error = [CChar](repeating: 0, count: 2048)
    let ok = projector.path.withCString { path in
      lab_gguf_model_attach_vision(pointer, path, useGPU, Int32(threads ?? 0), &error, error.count)
    }
    guard ok else {
      throw CoreFailure(code: "provider_failure", message: decodeGGUFError(error))
    }
    visionProjectorURL = projector
  }
  /// Detaches any attached `mmproj*.gguf` vision projector back to 0 resident bytes without
  /// touching the active text KV cache or warm KV slots (`specs/on-demand-vision-residency.md`).
  func detachVision() {
    lab_gguf_model_detach_vision(pointer)
    visionProjectorURL = nil
  }
  /// Whether tool results reach this model's template as is (`NativeChatInput.passesRawToolResults`).
  private(set) var passesRawToolResults = false
  /// Muse Glimmer's Onyx protocol (specs/meta-open-models.md): the request sets the reasoning
  /// strength, and a constrained answer starts after the answer-frame header.
  var isOnyx: Bool { description["architecture"] as? String == "muse-glimmer" }
  /// gpt-oss Harmony: the template reads `reasoning_effort` from its chat template kwargs
  /// (specs/orvlet-engine-harmony-and-tokenizer-repairs.md); the request sets it like the MLX path.
  var isHarmony: Bool { description["architecture"] as? String == "gpt-oss" }
  /// Step templates always open a reasoning span, independently of a request switch.
  var alwaysStreamsStepReasoning: Bool { description["architecture"] as? String == "step35" }
  var vocabularySize: Int { Int(lab_gguf_vocab_size(pointer)) }
  /// The template's chat format and thinking tags (`GET /orvlet/parsers`).
  let description: [String: Any]
  private let isolatedTemplate: ChatTemplateValidation.Input?
  private init(pointer: OpaquePointer, lease: NativeMemoryLease, isolatedTemplate: ChatTemplateValidation.Input? = nil,
    descriptionJSON: String? = nil) {
    self.pointer = pointer; self.lease = lease
    self.isolatedTemplate = isolatedTemplate
    weightsBytes = lab_gguf_weights_bytes(pointer)
    var buffer = [CChar](repeating: 0, count: 8192)
    let count = lab_gguf_describe(pointer, &buffer, buffer.count)
    let data = Data(buffer.prefix(count).map { UInt8(bitPattern: $0) })
    let custom = descriptionJSON.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
    description = custom ?? (count > 0 ? ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]) : [:])
    supportsTools = custom?["supportsTools"] as? Bool ?? lab_gguf_supports_tools(pointer)
    supportsThinking = custom?["supportsThinking"] as? Bool ?? lab_gguf_supports_thinking(pointer)
  }
  deinit { clusterTunnel?.stop(); lab_gguf_free(pointer) }

  private let batchingLock = NSLock()
  private var batchingSlots = 0
  private var batchingAllocated: UInt64 = 0
  private var batchingPool: Int?
  /// The page pool the batched load asked for (nil: `slots × context`).
  var kvPoolTokens: Int? { batchingLock.withLock { batchingPool } }

  /// Continuous batching (specs/orvlet-engine-serving.md): requests of this model then share one
  /// context of `slots` sequences, each limited to `contextTokens`.
  /// Returns what creating the batched context added to the process footprint (measured).
  @discardableResult
  func startBatching(contextTokens: Int, slots: Int, poolTokens: Int? = nil) throws -> UInt64 {
    var error = [CChar](repeating: 0, count: 2048)
    var allocated: UInt64 = 0
    guard lab_gguf_batching_start(pointer, UInt32(contextTokens), Int32(slots), UInt32(poolTokens ?? 0), &allocated,
      &error, error.count) else {
      throw CoreFailure(code: "resource_pressure", message: decodeGGUFError(error))
    }
    batchingLock.withLock { batchingSlots = slots; batchingAllocated = allocated; batchingPool = poolTokens }
    return allocated
  }

  /// The rolling prompt cache (specs/orvlet-engine-context-shift.md): tokens of the context kept after
  /// the last request, nil when none is kept.
  var keptTokens: Int? { batchingLock.withLock { keptCount } }
  private var keptCount: Int?

  struct CacheSlotStateInfo: Sendable, Equatable {
    let bytes: Int
    let tokens: Int
    let contextTokens: Int
    let batchTokens: Int
  }

  /// The single rolling sequence that a user-named slot may preserve. Batched models own sequence
  /// state in their batcher and cannot be exported through this one-at-a-time cache contract.
  func cacheSlotStateInfo(partition: String) throws -> CacheSlotStateInfo {
    var bytes = 0, tokens = 0, contextTokens: UInt32 = 0, batchTokens: Int32 = 0
    let status = partition.withCString {
      lab_gguf_kept_cache_info(pointer, $0, &bytes, &tokens, &contextTokens, &batchTokens)
    }
    switch status {
    case 1: throw EngineAPIFailure.notFound("This partition has no kept GGUF cache. Send a request with its prompt_cache_key or cache_salt first.")
    case 2: throw EngineAPIFailure.conflict("Saved cache slots are unavailable for batched GGUF models.")
    case 0: break
    default: throw CoreFailure(code: "provider_failure", message: "The kept GGUF cache could not be inspected.")
    }
    guard bytes > 0, UInt64(bytes) <= PromptCacheSlots.maximumSlotBytes, tokens > 0, tokens <= 32768,
      contextTokens >= 128, contextTokens <= 32768, batchTokens >= 512, batchTokens <= 32768 else {
      throw EngineAPIFailure.invalid("The kept GGUF cache has unsupported context dimensions.")
    }
    return CacheSlotStateInfo(bytes: bytes, tokens: tokens, contextTokens: Int(contextTokens), batchTokens: Int(batchTokens))
  }

  /// Copies one kept sequence and its token history after the caller has reserved the transient
  /// memory needed for this snapshot.
  func exportCacheSlotState(partition: String, info: CacheSlotStateInfo) throws -> (state: Data, tokens: [Int32]) {
    var state = Data(count: info.bytes)
    var tokens = [Int32](repeating: 0, count: info.tokens)
    let status = partition.withCString { partitionPointer in
      state.withUnsafeMutableBytes { stateBuffer in
        tokens.withUnsafeMutableBufferPointer { tokenBuffer in
          lab_gguf_kept_cache_export(pointer, partitionPointer,
            stateBuffer.baseAddress!.assumingMemoryBound(to: UInt8.self), stateBuffer.count,
            tokenBuffer.baseAddress!, tokenBuffer.count)
        }
      }
    }
    guard status == 0 else {
      throw EngineAPIFailure.conflict("The kept GGUF cache changed during save; no slot was written.")
    }
    return (state, tokens)
  }

  /// Restores into a new llama.cpp context and adopts it only after the bridge validates the full
  /// sequence state and token-position boundary. The old kept context is not touched on failure.
  func restoreCacheSlotState(partition: String, contextTokens: Int, batchTokens: Int,
    state: Data, tokens: [Int32]) throws {
    guard !state.isEmpty, !tokens.isEmpty, (128...32768).contains(contextTokens),
      (512...32768).contains(batchTokens), tokens.count < contextTokens, tokens.count <= 32768 else {
      throw EngineAPIFailure.invalid("The saved GGUF cache has invalid state dimensions.")
    }
    var error = [CChar](repeating: 0, count: 2048)
    let status = partition.withCString { partitionPointer in
      state.withUnsafeBytes { stateBuffer in
        tokens.withUnsafeBufferPointer { tokenBuffer in
          lab_gguf_kept_cache_restore(pointer, partitionPointer, UInt32(contextTokens), Int32(batchTokens),
            stateBuffer.baseAddress!.assumingMemoryBound(to: UInt8.self), stateBuffer.count,
            tokenBuffer.baseAddress!, tokenBuffer.count, &error, error.count)
        }
      }
    }
    switch status {
    case 0: batchingLock.withLock { keptCount = tokens.count }
    case 2: throw EngineAPIFailure.conflict("Saved cache slots are unavailable for batched GGUF models.")
    case 4: throw CoreFailure(code: "resource_pressure", message: decodeGGUFError(error))
    case 1, 3: throw EngineAPIFailure.invalid(decodeGGUFError(error))
    default: throw CoreFailure(code: "provider_failure", message: decodeGGUFError(error))
    }
  }

  /// Frees the kept context; returns the tokens it held.
  @discardableResult
  func releaseKept() -> Int {
    batchingLock.withLock { keptCount = nil }
    return Int(lab_gguf_release_kept(pointer))
  }

  /// Releases the kept context after zeroing its data buffers; `zeroed` is nil when nothing was kept.
  func wipeKept() -> (tokens: Int, zeroed: Bool?) {
    batchingLock.withLock { keptCount = nil }
    var zeroed: Int32 = -1
    let tokens = Int(lab_gguf_wipe_kept(pointer, &zeroed))
    return (tokens, zeroed < 0 ? nil : zeroed == 1)
  }

  /// Releases and zeroes a single partition from both the active kept context and warm KV slots.
  func releaseKeptPartition(_ partition: String) -> (tokens: Int, zeroed: Bool?) {
    var zeroed: Int32 = -1
    let tokens = Int(partition.withCString { lab_gguf_release_partition(pointer, $0, &zeroed) })
    return (tokens, zeroed < 0 ? nil : zeroed == 1)
  }

  /// Trims stashed in-memory warm KV slots under memory pressure without touching the active kept
  /// context or bumping `kept_epoch` (safe even while a turn is in-flight). `keeping` is the number
  /// of most-recently-used warm slots to keep (0 evicts all stashed warm slots).
  @discardableResult
  func trimWarmSlots(keeping keepSlots: Int = 0) -> (evicted: Int, bytes: UInt64) {
    var evicted: Int32 = 0
    let bytes = lab_gguf_trim_warm_slots(pointer, max(0, keepSlots), &evicted)
    return (Int(evicted), UInt64(bytes))
  }

  /// Whether llama.cpp can shift this model's memory (context shift needs it).
  var canContextShift: Bool { lab_gguf_can_context_shift(pointer) }

  /// Tests only: the next batched decode holding a request of this partition fails.
  func failNextBatchForTesting(partition: String) -> Bool {
    partition.withCString { lab_gguf_batching_fail_partition(pointer, $0) }
  }

  /// Tests only: each page-in is read back and compared with its paged-out copy.
  func verifyPagesForTesting(_ on: Bool) -> Bool { lab_gguf_batching_verify_pages(pointer, on) }

  var isBatched: Bool { batchingLock.withLock { batchingSlots > 1 } }

  /// Flash attention for this model's contexts (specs/orvlet-engine-runtime-parity.md).
  func setFlashAttention(_ mode: NativeFlashAttention) {
    if lab_gguf_set_flash_attention(pointer, mode.llamaType) { batchingLock.withLock { flashMode = mode } }
  }

  /// The kernel the current flash-attention setting resolves to (specs/metal-flash-attention-toggle.md):
  /// probed after each setting change; nil when the probe could not run.
  private var probedKernel: NativeAttentionKernel?
  var attentionKernel: NativeAttentionKernel? { batchingLock.withLock { probedKernel } }

  /// Decodes one token in a small context with the current setting and records the kernel it ran.
  @discardableResult
  func probeAttentionKernel() -> NativeAttentionKernel? {
    var buffer = [CChar](repeating: 0, count: 512)
    let count = lab_gguf_probe_attention(pointer, &buffer, buffer.count)
    let object = count > 0
      ? (try? JSONSerialization.jsonObject(with: Data(buffer.prefix(count).map { UInt8(bitPattern: $0) }))) as? [String: Any]
      : nil
    let kernel = object.flatMap { NativeAttentionKernel(probe: $0) }
    batchingLock.withLock { probedKernel = kernel }
    return kernel
  }

  private var flashMode = NativeFlashAttention.auto
  /// The flash-attention setting this model's contexts use.
  var flashAttention: NativeFlashAttention { batchingLock.withLock { flashMode } }
  /// Sequences served at once: 1 without batching.
  var slots: Int { batchingLock.withLock { max(1, batchingSlots) } }

  func batchingStatus() -> EngineBatchingStatus? {
    guard isBatched else { return nil }
    var buffer = [CChar](repeating: 0, count: 2048)
    let count = lab_gguf_batching_stats(pointer, &buffer, buffer.count)
    guard count > 0, let object = try? JSONSerialization.jsonObject(with: Data(buffer.prefix(count).map { UInt8(bitPattern: $0) })) as? [String: Any]
    else { return nil }
    func int(_ key: String) -> Int { (object[key] as? NSNumber)?.intValue ?? 0 }
    return EngineBatchingStatus(slots: int("slots"), running: int("running"), waiting: int("waiting"), peak: int("peak"),
      steps: int("steps"), sharedSteps: int("sharedSteps"), sharedPromptTokens: int("sharedPromptTokens"),
      sharesPrefixes: object["sharesPrefixes"] as? Bool ?? false, allocatedBytes: batchingLock.withLock { batchingAllocated },
      kvPool: (object["kvPool"] as? [String: Any]).flatMap(EngineKVPoolStatus.init(json:)))
  }

  /// The attached GGUF draft model (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md). This
  /// target holds it strongly, so the draft is freed only after the target that points to it.
  private var attachedDraft: NativeGGUFModel?
  var draft: NativeGGUFModel? { batchingLock.withLock { attachedDraft } }

  /// Pairs `draft` with this target once llama.cpp's draft-simple initialization accepts the pair, or
  /// detaches the current draft (nil). The owner calls it only while no request runs on this model.
  func attachDraft(_ draft: NativeGGUFModel?) throws {
    var error = [CChar](repeating: 0, count: 2048)
    let status = lab_gguf_attach_draft(pointer, draft?.pointer, &error, error.count)
    switch status {
    case 0: batchingLock.withLock { attachedDraft = draft }
    case 1: throw CoreFailure(code: "invalid_input", message: decodeGGUFError(error))
    case 3: throw CoreFailure(code: "resource_pressure", message: decodeGGUFError(error))
    default: throw CoreFailure(code: "unavailable_capability", message: decodeGGUFError(error))
    }
  }

  /// Active GGUF LoRA adapters currently attached to this model via llama.cpp.
  private var activeLoraAdapters: [(path: String, scale: Float)] = []
  var activeLoraCount: Int { Int(lab_gguf_active_lora_count(pointer)) }

  /// Atomically replaces the active GGUF LoRA adapter stack (0–4 adapters) on this loaded model.
  /// When the `(path, scale)` list changes, `CLabGGUF` wipes the kept KV cache and warm slots.
  func setLoraAdapters(_ adapters: [(path: String, scale: Float)]) throws {
    var error = [CChar](repeating: 0, count: 2048)
    let status: Int32
    if adapters.isEmpty {
      status = lab_gguf_set_lora_adapters(pointer, nil, nil, 0, &error, error.count)
    } else {
      let paths = adapters.map(\.path)
      let scales = adapters.map(\.scale)
      status = withArrayOfCStrings(paths) { cPaths in
        scales.withUnsafeBufferPointer { cScales in
          lab_gguf_set_lora_adapters(pointer, cPaths, cScales.baseAddress, adapters.count, &error, error.count)
        }
      }
    }
    switch status {
    case 0:
      let normalized = adapters.filter { $0.scale != 0 }
      batchingLock.withLock {
        let same = activeLoraAdapters.count == normalized.count
          && zip(activeLoraAdapters, normalized).allSatisfy { $0.path == $1.path && $0.scale == $1.scale }
        if !same {
          activeLoraAdapters = normalized
          keptCount = nil
        }
      }
    case 1:
      throw CoreFailure(code: "invalid_input", message: decodeGGUFError(error))
    default:
      throw CoreFailure(code: "invalid_input", message: decodeGGUFError(error))
    }
  }

  func clearLoraAdapters() {
    lab_gguf_clear_lora_adapters(pointer)
    batchingLock.withLock {
      if !activeLoraAdapters.isEmpty {
        activeLoraAdapters = []
        keptCount = nil
      }
    }
  }

  /// The checkpoint's own MTP (nextn) layers its metadata declares, and those loaded with it
  /// (specs/orvlet-engine-mtp-speculation.md, "GGUF target-native MTP").
  var declaredMTPLayers: Int { Int(lab_gguf_declared_mtp_layers(pointer)) }
  var loadedMTPLayers: Int { Int(lab_gguf_loaded_mtp_layers(pointer)) }
  /// Recurrent or hybrid: speculative rollback keeps recurrent-state snapshots.
  var isRecurrent: Bool { lab_gguf_is_recurrent(pointer) }

  /// The performance controls this model was loaded with
  /// (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
  private(set) var performance = NativeGGUFPerformance()
  /// Repeating layers on Metal and in the model, as llama.cpp placed them.
  var offload: (offloaded: Int, layers: Int) {
    var offloaded: Int32 = 0, layers: Int32 = 0
    lab_gguf_offload(pointer, &offloaded, &layers)
    return (Int(offloaded), Int(layers))
  }
  /// The worker threads this model's contexts use.
  var cpuThreads: Int { Int(lab_gguf_cpu_threads(pointer)) }
  /// Host and Metal weight buffer bytes llama.cpp allocated at load, and the decoder layers placed
  /// on CPU buffers (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md).
  var placement: (hostBytes: UInt64, metalBytes: UInt64, cpuLayers: Int) {
    var host: UInt64 = 0, metal: UInt64 = 0, layers: Int32 = 0
    lab_gguf_placement(pointer, &host, &metal, &layers)
    return (host, metal, Int(layers))
  }
  /// The leader's tunnels of a cluster load (row 502); they close with the model.
  var clusterTunnel: ClusterLeaderTunnel? {
    didSet { if oldValue !== clusterTunnel { oldValue?.stop() } }
  }
  /// llama.cpp's own per-device placement report of a cluster load, JSON; nil for a local load.
  var clusterPlacementJSON: String? {
    var buffer = [CChar](repeating: 0, count: 16_384)
    let length = lab_gguf_cluster_placement(pointer, &buffer, buffer.count)
    return length > 0 ? String(cString: buffer) : nil
  }
  func closeCluster() { clusterTunnel?.stop(); clusterTunnel = nil }

  static func load(_ selected: LocalMLXModel, lease: NativeMemoryLease,
    performance: NativeGGUFPerformance = NativeGGUFPerformance(), loadMTP: Bool = false,
    attachVisionOnDemand: Bool = false) async throws -> NativeGGUFModel {
    let isolated = selected.chatTemplate.flatMap { binding in
      binding.custom ? ChatTemplateValidation.Input(modelPath: selected.directory.path, format: "gguf",
        sources: binding.sources, checkTools: false, mode: "info") : nil
    }
    let info: String?
    if let isolated { info = try await ChatTemplateValidation.gguf(isolated).info } else { info = nil }
    let control = try GGUFControl()
    // llama.cpp's own load progress (specs/orvlet-engine-load-progress.md), reported as (done, 10000).
    let loadProgress = EngineLoadFractionSink.current.map { sink in
      GGUFProgressBridge(report: { update in sink.report(Double(update.processed) / Double(max(1, update.total)), false) })
    }
    if let loadProgress {
      lab_gguf_control_set_progress(control.pointer, { done, total, user in
        guard let user else { return }
        Unmanaged<GGUFProgressBridge>.fromOpaque(user).takeUnretainedValue().receive(done: Int(done), total: Int(total))
      }, Unmanaged.passUnretained(loadProgress).toOpaque())
    }
    let producer = Task.detached(priority: .userInitiated) {
      defer { withExtendedLifetime(loadProgress) {} }
      var error = [CChar](repeating: 0, count: 2048)
      let pointer: OpaquePointer? = selected.directory.path.withCString { path -> OpaquePointer? in
        // User-edited Jinja is evaluated only in the isolated helper. The resident model needs
        // weights/vocabulary; each custom request brings its already rendered parser/grammar plan.
        var options = performance.nativeOptions
        // The topology's CPU layers and the cluster entrances stay valid for the whole synchronous
        // native load.
        return (performance.cpuLayers ?? []).withUnsafeBufferPointer { cpuLayers -> OpaquePointer? in
          options.cpu_layers = cpuLayers.baseAddress
          options.cpu_layer_count = Int32(cpuLayers.count)
          let endpoints = performance.clusterEndpoints ?? []
          let split = performance.tensorSplit ?? []
          return withArrayOfCStrings(endpoints) { entrances -> OpaquePointer? in
            split.withUnsafeBufferPointer { shares -> OpaquePointer? in
              if !endpoints.isEmpty {
                options.rpc_endpoints = entrances
                options.rpc_endpoint_count = Int32(endpoints.count)
                options.tensor_split = shares.baseAddress
              }
              if loadMTP { return lab_gguf_load_mtp_with_options(path, &options, control.pointer, &error, error.count) }
              if performance.isDefault { return lab_gguf_load(path, control.pointer, &error, error.count) }
              return lab_gguf_load_with_options(path, &options, control.pointer, &error, error.count)
            }
          }
        }
      }
      guard let pointer else {
        throw CoreFailure(code: "provider_failure", message: decodeGGUFError(error))
      }
      let model = NativeGGUFModel(pointer: pointer, lease: lease, isolatedTemplate: isolated, descriptionJSON: info)
      model.performance = performance
      let template = isolated.map { [$0.sources.default, $0.sources.tool_use].compactMap { $0 }.joined(separator: "\n") }
        ?? selected.gguf?.template ?? ""
      model.passesRawToolResults = NativeChatInput.passesRawToolResults(ggufTemplate: template)
      if !attachVisionOnDemand,
        let projector = selected.ggufVisionProjector ?? GGUFVisionSupport.discoverProjector(for: selected.directory) {
        do {
          try model.attachVision(
            projector: projector,
            useGPU: performance.gpuLayers != 0,
            threads: performance.cpuThreads
          )
        } catch {
          fputs("orvlet-engine: ignoring incompatible GGUF vision projector \(projector.lastPathComponent): \(error.localizedDescription)\n", stderr)
        }
      }
      return model
    }
    return try await withTaskCancellationHandler {
      do {
        let model = try await producer.value
        try Task.checkCancellation()
        return model
      } catch {
        try Task.checkCancellation()
        throw error
      }
    } onCancel: { control.cancel() }
  }

  /// Adds `_orvlet_keep_prompt`: the isolated renderer's text for the leading system messages and
  /// tools, when the request shifts its context without n_keep.
  private func withKeepPrompt(_ prepared: String) async throws -> String {
    guard var body = try JSONSerialization.jsonObject(with: Data(prepared.utf8)) as? [String: Any],
      let sampling = body["sampling"] as? [String: Any], sampling["context_shift"] as? Bool == true, sampling["n_keep"] == nil,
      let messages = body["messages"] as? [[String: Any]] else { return prepared }
    let system = Array(messages.prefix { $0["role"] as? String == "system" })
    var keepBody: [String: Any] = ["messages": system, "tools": body["tools"] ?? [], "tool_choice": body["tool_choice"] ?? "auto"]
    if let thinking = body["enable_thinking"] { keepBody["enable_thinking"] = thinking }
    if let kwargs = body["chat_template_kwargs"] { keepBody["chat_template_kwargs"] = kwargs }
    var prompt = ""
    if !system.isEmpty || !((body["tools"] as? [Any])?.isEmpty ?? true) {
      let rendered = try await preparedRequest(String(decoding: try JSONSerialization.data(withJSONObject: keepBody), as: UTF8.self))
      if let object = try JSONSerialization.jsonObject(with: Data(rendered.utf8)) as? [String: Any],
        let plan = object["_orvlet_template_plan"] as? [String: Any], let text = plan["prompt"] as? String { prompt = text }
    }
    body["_orvlet_keep_prompt"] = prompt
    return String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
  }

  func preparedRequest(_ request: String) async throws -> String {
    guard var input = isolatedTemplate else { return request }
    input.mode = "render"; input.renderJSON = request
    guard let plan = try await ChatTemplateValidation.gguf(input).plan,
      var body = try JSONSerialization.jsonObject(with: Data(request.utf8)) as? [String: Any] else {
      throw CoreFailure(code: "invalid_input", message: "The isolated GGUF renderer did not return a chat plan.")
    }
    body["_orvlet_template_plan"] = try JSONSerialization.jsonObject(with: Data(plan.utf8))
    let data = try JSONSerialization.data(withJSONObject: body)
    guard data.count <= 48 * 1024 * 1024 else { throw CoreFailure(code: "invalid_input", message: "The isolated GGUF chat plan exceeds 48 MiB.") }
    return String(decoding: data, as: UTF8.self)
  }

  /// A chat turn. A template that rejects adjacent same-role messages gets them merged once; the
  /// template renders before any token is generated, and a turn that already streamed text is never
  /// repeated (specs/orvlet-engine.md, "Role alternation").
  func generateChat(request: String, contextTokens: Int, maximumTokens: Int, temperature: Double, raw: Bool = false,
    images: [LocalImageInput] = [],
    onPromptProgress: (@Sendable (LocalPromptProgress) -> Void)? = nil,
    control reasoningControl: EngineReasoningControl? = nil, thinking: Bool = false, armed: Bool = false,
    onLogprobs: (@Sendable ([LocalTokenLogprob]) async -> Void)? = nil,
    onReasoning: (@Sendable (String) async -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void
  ) async throws -> (json: Data, usage: NativeMLXEngine.TurnUsage, logprobs: [LocalTokenLogprob]) {
    if !images.isEmpty && !supportsVision {
      throw GGUFVisionSupport.unsupportedFailure()
    }
    let streamed = LockedBox(false)
    let attempt = { [self] (request: String) in
      try await generateChatAttempt(request: request, contextTokens: contextTokens, maximumTokens: maximumTokens,
        temperature: temperature, raw: raw, images: images, onPromptProgress: onPromptProgress, control: reasoningControl,
        thinking: thinking, armed: armed, onLogprobs: onLogprobs, onReasoning: onReasoning,
        onSnapshot: { text in streamed.value = true; await onSnapshot(text) })
    }
    if raw { return try await attempt(request) }
    return try await NativeChatInput.retryingStages(request, stages: [
      { streamed.value ? nil : NativeChatInput.laterSystemInPlace(json: $0) },
      { streamed.value ? nil : NativeChatInput.mergingAdjacentRoles(json: $0) },
    ], attempt)
  }

  /// High-level chat turn from a `LocalInferenceRequest`: refuses images on text-only GGUF models,
  /// hoists tool-result images, injects the attached projector's media markers in order, and
  /// evaluates text + RGB24 image chunks through `lab_gguf_generate_chat_multimodal`.
  func generateChat(inference request: LocalInferenceRequest, contextTokens: Int, maximumTokens: Int,
    temperature: Double,
    onPromptProgress: (@Sendable (LocalPromptProgress) -> Void)? = nil,
    control reasoningControl: EngineReasoningControl? = nil, thinking: Bool = false, armed: Bool = false,
    onLogprobs: (@Sendable ([LocalTokenLogprob]) async -> Void)? = nil,
    onReasoning: (@Sendable (String) async -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void
  ) async throws -> (json: Data, usage: NativeMLXEngine.TurnUsage, logprobs: [LocalTokenLogprob]) {
    let prepared = try GGUFVisionSupport.prepareRequest(request, supportsVision: supportsVision, marker: visionMarker)
    let json = try NativeChatInput.ggufRequest(
      prepared.request,
      rawToolResults: passesRawToolResults,
      onyx: isOnyx,
      harmony: isHarmony
    )
    return try await generateChat(
      request: json,
      contextTokens: contextTokens,
      maximumTokens: maximumTokens,
      temperature: temperature,
      raw: false,
      images: prepared.images,
      onPromptProgress: onPromptProgress,
      control: reasoningControl,
      thinking: thinking,
      armed: armed,
      onLogprobs: onLogprobs,
      onReasoning: onReasoning,
      onSnapshot: onSnapshot
    )
  }

  private func generateChatAttempt(request: String, contextTokens: Int, maximumTokens: Int, temperature: Double, raw: Bool,
    images: [LocalImageInput],
    onPromptProgress: (@Sendable (LocalPromptProgress) -> Void)?,
    control reasoningControl: EngineReasoningControl?, thinking: Bool, armed: Bool,
    onLogprobs: (@Sendable ([LocalTokenLogprob]) async -> Void)?,
    onReasoning: (@Sendable (String) async -> Void)?,
    onSnapshot: @escaping @Sendable (String) async -> Void
  ) async throws -> (json: Data, usage: NativeMLXEngine.TurnUsage, logprobs: [LocalTokenLogprob]) {
    guard request.utf8.count <= 8 * 1024 * 1024, !request.contains("\0") else {
      throw CoreFailure(code: "invalid_input", message: "The GGUF tool request exceeds supported limits.")
    }
    var rgbImages: [GGUFVisionImage] = []
    if !images.isEmpty {
      guard supportsVision else { throw GGUFVisionSupport.unsupportedFailure() }
      guard images.count <= EngineImageLimits.maximumImages else { throw EngineImageInput.tooMany() }
      let totalBytes = images.reduce(0) { $0 + $1.data.count }
      guard totalBytes <= EngineImageLimits.maximumTotalImageBytes else {
        throw LocalAPIInputError.invalid(
          "The images in this request exceed the total size limit (\(totalBytes >> 20) MiB); at most \(EngineImageLimits.maximumTotalImageBytes >> 20) MiB are accepted."
        )
      }
      rgbImages = try images.map { try GGUFVisionSupport.encodeRGB24(from: $0) }
    }
    let encodedImages = rgbImages
    // A raw completion has no chat template, so no isolated template renders it.
    let prepared = raw ? request : try await preparedRequest(request)
    // Context shift without n_keep keeps the system prompt and tools: with an edited template, the
    // isolated renderer renders them too (specs/orvlet-engine-context-shift.md).
    let request = !raw && isolatedTemplate != nil ? try await withKeepPrompt(prepared) : prepared
    let control = try GGUFControl()
    // Prompt progress from the prefill loop (GGUF keeps no prompt cache, so nothing is cached).
    let progress = onPromptProgress.map { GGUFProgressBridge(report: $0) }
    if let progress {
      lab_gguf_control_set_progress(control.pointer, { done, total, user in
        guard let user else { return }
        Unmanaged<GGUFProgressBridge>.fromOpaque(user).takeUnretainedValue().receive(done: Int(done), total: Int(total))
      }, Unmanaged.passUnretained(progress).toOpaque())
    }
    let (stream, continuation) = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingNewest(1))
    let bridge = GGUFStreamBridge(continuation: continuation)
    // The control route ends the reasoning through llama.cpp's reasoning-budget sampler.
    reasoningControl?.begin(thinking: thinking, armed: armed, onEnd: { [control] in control.endReasoning() })
    // The C call blocks until the whole answer is generated (up to `parallel` at once on a batched
    // model): it runs on its own thread, never on Swift's cooperative pool (specs/orvlet-engine-serving.md).
    let producer = Task.detached(priority: .userInitiated) { [self] in try await GGUFThreads.run { [self] in
      defer { continuation.finish() }
      let result = UnsafeMutablePointer<CChar>.allocate(capacity: 5 * 1024 * 1024 + 1)
       result[0] = 0
       defer { result.deallocate() }
      var usage = lab_gguf_usage(), error = [CChar](repeating: 0, count: 2048)
      let status: Int32 = request.withCString { json in
        if encodedImages.isEmpty {
          return lab_gguf_generate_chat(pointer, json, UInt32(contextTokens), Int32(maximumTokens), Float(temperature),
            control.pointer, { bytes, count, user in
              guard let user, count == 0 || bytes != nil else { return false }
              let bridge = Unmanaged<GGUFStreamBridge>.fromOpaque(user).takeUnretainedValue()
              return bridge.receive(count == 0 ? Data() : Data(bytes: bytes!, count: count))
            }, { json, count, user in
              guard let user, let json else { return false }
              let bridge = Unmanaged<GGUFStreamBridge>.fromOpaque(user).takeUnretainedValue()
              return bridge.receiveLogprobs(Data(bytes: json, count: count))
            }, { bytes, count, user in
              guard let user, count == 0 || bytes != nil else { return false }
              let bridge = Unmanaged<GGUFStreamBridge>.fromOpaque(user).takeUnretainedValue()
              return bridge.receiveReasoning(count == 0 ? Data() : Data(bytes: bytes!, count: count))
            }, Unmanaged.passUnretained(bridge).toOpaque(), &usage, result, 5 * 1024 * 1024 + 1, &error, error.count)
        }
        return withGGUFImageBuffers(encodedImages) { imagePtr, imageCount in
          lab_gguf_generate_chat_multimodal(pointer, json, imagePtr, imageCount,
            UInt32(contextTokens), Int32(maximumTokens), Float(temperature),
            control.pointer, { bytes, count, user in
              guard let user, count == 0 || bytes != nil else { return false }
              let bridge = Unmanaged<GGUFStreamBridge>.fromOpaque(user).takeUnretainedValue()
              return bridge.receive(count == 0 ? Data() : Data(bytes: bytes!, count: count))
            }, { json, count, user in
              guard let user, let json else { return false }
              let bridge = Unmanaged<GGUFStreamBridge>.fromOpaque(user).takeUnretainedValue()
              return bridge.receiveLogprobs(Data(bytes: json, count: count))
            }, { bytes, count, user in
              guard let user, count == 0 || bytes != nil else { return false }
              let bridge = Unmanaged<GGUFStreamBridge>.fromOpaque(user).takeUnretainedValue()
              return bridge.receiveReasoning(count == 0 ? Data() : Data(bytes: bytes!, count: count))
            }, Unmanaged.passUnretained(bridge).toOpaque(), &usage, result, 5 * 1024 * 1024 + 1, &error, error.count)
        }
      }
      batchingLock.withLock { keptCount = usage.kept_cache ? Int(usage.kept_tokens) : nil }
      if status == 1 { throw CancellationError() }
      // A banned-string rollback returns its JSON in `result` (EngineControlledGeneration.swift).
      guard status == 0 || status == EngineControlledGeneration.ggufRollbackStatus else {
        let code = status == 2 ? "context_too_large" : status == 3 ? "incomplete_response" : "provider_failure"
        throw CoreFailure(code: code, message: decodeGGUFError(error))
      }
      return (json: Data(String(cString: result).utf8),
        usage: NativeMLXEngine.TurnUsage(promptTokens: Int(usage.prompt_tokens), outputTokens: Int(usage.output_tokens),
          cachedTokens: Int(usage.cached_tokens), contextShift: LocalContextShift(shifts: Int(usage.context_shifts),
            discarded: Int(usage.discarded_tokens), truncated: Int(usage.truncated_tokens)),
          speculation: NativeGGUFSelfSpeculation.Usage(usage)))
    } }
    return try await withTaskCancellationHandler {
      do {
        var logprobs: [LocalTokenLogprob] = []
        for await text in stream {
          try Task.checkCancellation()
          // Log-probabilities go first, so a streamed delta carries its tokens' entries.
          let entries = bridge.takeLogprobs()
          if !entries.isEmpty { logprobs += entries; await onLogprobs?(entries) }
          if let reasoning = bridge.takeReasoning() { await onReasoning?(reasoning) }
          await onSnapshot(text)
        }
        if let reasoning = bridge.takeReasoning() { await onReasoning?(reasoning) }
        let result = try await producer.value
        withExtendedLifetime(progress) {}
        try Task.checkCancellation()
        let rest = bridge.takeLogprobs()
        if !rest.isEmpty { logprobs += rest; await onLogprobs?(rest) }
        return (result.json, result.usage, logprobs)
      } catch { control.cancel(); _ = await producer.result; withExtendedLifetime(progress) {}; throw error }
    } onCancel: { control.cancel() }
  }
}

private func withGGUFImageBuffers<R>(
  _ images: [GGUFVisionImage],
  _ body: (UnsafePointer<lab_gguf_image>?, Int) -> R
) -> R {
  guard !images.isEmpty else { return body(nil, 0) }
  func recurse(_ index: Int, _ accumulated: inout [lab_gguf_image]) -> R {
    if index == images.count {
      return accumulated.withUnsafeBufferPointer { buffer in
        body(buffer.baseAddress, buffer.count)
      }
    }
    let image = images[index]
    return image.rgb.withUnsafeBytes { rawBuffer in
      let ptr = rawBuffer.baseAddress?.assumingMemoryBound(to: UInt8.self)
      accumulated.append(lab_gguf_image(rgb: ptr, width: image.width, height: image.height))
      return recurse(index + 1, &accumulated)
    }
  }
  var accumulated: [lab_gguf_image] = []
  accumulated.reserveCapacity(images.count)
  return recurse(0, &accumulated)
}

private func decodeGGUFError(_ bytes: [CChar]) -> String {
  String(decoding: bytes.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) }, as: UTF8.self)
}

final class GGUFControl: @unchecked Sendable {
  let pointer: OpaquePointer
  init() throws {
    guard let pointer = lab_gguf_control_create() else {
      throw CoreFailure(code: "resource_exhausted", message: "Cannot allocate GGUF cancellation control.")
    }
    self.pointer = pointer
  }
  func cancel() { lab_gguf_control_cancel(pointer) }
  func endReasoning() { lab_gguf_control_end_reasoning(pointer) }
  deinit { lab_gguf_control_free(pointer) }
}

private final class GGUFStreamBridge: @unchecked Sendable {
  let continuation: AsyncStream<String>.Continuation
  // Accessed only by the C++ producer and read after it returns, never by the UI.
  var finalBytes = Data()
  private let lock = NSLock()
  private var logprobs: [LocalTokenLogprob] = []
  init(continuation: AsyncStream<String>.Continuation) { self.continuation = continuation }

  /// One token's C++ entry: chosen log-probability, optional normalized entropy, and top alternatives.
  func receiveLogprobs(_ data: Data) -> Bool {
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
    func entry(_ value: [String: Any]) -> (bytes: [UInt8], logprob: Double)? {
      guard let bytes = value["b"] as? [Int], let logprob = (value["l"] as? NSNumber)?.doubleValue else { return nil }
      return (bytes.map { UInt8(truncatingIfNeeded: $0) }, logprob)
    }
    guard let chosen = entry(object) else { return false }
    let top = (object["top"] as? [[String: Any]] ?? []).compactMap(entry).map { LocalTokenLogprob.Alternative(bytes: $0.bytes, logprob: $0.logprob) }
    let entropy = (object["entropy"] as? NSNumber)?.doubleValue
    lock.lock(); logprobs.append(.init(bytes: chosen.bytes, logprob: chosen.logprob, top: top, entropy: entropy)); lock.unlock()
    return true
  }

  private var reasoning: String?
  private var reasoningChanged = false

  /// The cumulative reasoning text from the C++ producer.
  func receiveReasoning(_ data: Data) -> Bool {
    guard data.count <= 4 * 1024 * 1024 else { return false }
    guard let text = String(data: data, encoding: .utf8) else { return true }
    lock.lock()
    if text != reasoning { reasoning = text; reasoningChanged = true }
    lock.unlock()
    // Wake the consumer even when no answer text has arrived yet.
    if case .terminated = continuation.yield(finalText()) { return false }
    return true
  }

  /// The latest reasoning text when it changed since the last call.
  func takeReasoning() -> String? {
    lock.lock(); defer { lock.unlock() }
    guard reasoningChanged else { return nil }
    reasoningChanged = false
    return reasoning
  }

  private func finalText() -> String {
    lock.lock(); defer { lock.unlock() }
    return answer
  }
  private var answer = ""

  func takeLogprobs() -> [LocalTokenLogprob] {
    lock.lock(); defer { lock.unlock() }
    let taken = logprobs
    logprobs.removeAll()
    return taken
  }
  func receive(_ data: Data) -> Bool {
    guard data.count <= 4 * 1024 * 1024 else { return false }
    finalBytes = data
    // A token can end part way through a Unicode scalar. Wait for its next
    // bytes, rather than permanently replacing it with a replacement character.
    if let text = String(data: data, encoding: .utf8) {
      lock.lock(); answer = text; lock.unlock()
      if case .terminated = continuation.yield(text) { return false }
    }
    return true
  }
}

/// Forwards llama.cpp prefill progress to a request's progress callback.
private final class GGUFProgressBridge: @unchecked Sendable {
  let report: @Sendable (LocalPromptProgress) -> Void
  let started = ContinuousClock.now
  init(report: @escaping @Sendable (LocalPromptProgress) -> Void) { self.report = report }
  func receive(done: Int, total: Int) {
    let elapsed = started.duration(to: .now).components
    report(LocalPromptProgress(processed: done, total: total, cached: 0,
      elapsedMs: Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000)))
  }
}

/// Blocking llama.cpp generation on dedicated threads (specs/orvlet-engine-serving.md): a request
/// waiting inside llama.cpp never holds one of Swift's cooperative threads, so `status`, cancellation
/// and the server keep answering while every batching slot is busy.
enum GGUFThreads {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var running = 0
  /// Generation threads running now (tests).
  static var active: Int { lock.withLock { running } }

  private static let maxIdleWorkers = 4
  nonisolated(unsafe) private static var idleWorkers: [Worker] = []

  private final class Worker: @unchecked Sendable {
    private let condition = NSCondition()
    private var pending: (() -> Void)?

    init(initialWork: @escaping () -> Void) {
      self.pending = initialWork
      let thread = Thread { [self] in
        while true {
          self.condition.lock()
          while self.pending == nil {
            self.condition.wait()
          }
          let work = self.pending!
          self.pending = nil
          self.condition.unlock()
          work()
          let keepAlive = GGUFThreads.recycle(self)
          if !keepAlive { return }
        }
      }
      thread.name = "orvlet-gguf-generate"
      thread.stackSize = 16 << 20
      thread.qualityOfService = .userInitiated
      thread.start()
    }

    func dispatch(_ work: @escaping () -> Void) {
      condition.lock()
      pending = work
      condition.signal()
      condition.unlock()
    }
  }

  private static func recycle(_ worker: Worker) -> Bool {
    lock.withLock {
      guard idleWorkers.count < maxIdleWorkers else { return false }
      idleWorkers.append(worker)
      return true
    }
  }

  static func run<T: Sendable>(_ body: @escaping @Sendable () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
      let task: () -> Void = {
        lock.withLock { running += 1 }
        let result = Result { try body() }
        lock.withLock { running -= 1 }
        continuation.resume(with: result)
      }
      let reused = lock.withLock { idleWorkers.popLast() }
      if let reused {
        reused.dispatch(task)
      } else {
        _ = Worker(initialWork: task)
      }
    }
  }
}

/// Calls `body` with a NULL-terminated array of C strings that lives for the call.
private func withArrayOfCStrings<R>(_ strings: [String], _ body: (UnsafePointer<UnsafePointer<CChar>?>) -> R) -> R {
  let copies = strings.map { strdup($0) }
  defer { for copy in copies { free(copy) } }
  var pointers: [UnsafePointer<CChar>?] = copies.map { UnsafePointer($0) }
  pointers.append(nil)
  return pointers.withUnsafeBufferPointer { body($0.baseAddress!) }
}
