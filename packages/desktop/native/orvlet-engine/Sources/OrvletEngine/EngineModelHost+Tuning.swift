// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The host side of model tuning (row 2303, specs/engine-model-tuning.md): start, status, cancel, result and
// revert of one tuning job for the loaded model, and the saved profile applied at load.
import Foundation
import MLX

extension EngineModelHost {
  static let tuningShortTokens = 512
  static let tuningLongTokens = 16_384
  static let tuningOutputTokens = 64
  static let tuningRepeats = 2

  func tuningKey(_ entry: EngineCatalogEntry) async -> EngineModelTuner.Key {
    EngineModelTuner.Key(modelIdentity: await EngineModelTuner.revision(of: entry.location, id: entry.id), chip: EngineBenchmark.chip(), engineVersion: OrvletEngineMain.version)
  }

  /// The saved profile for this Mac, this engine version and the model's files, or nil.
  func savedTuning(for entry: EngineCatalogEntry) async -> EngineModelTuner.Profile? {
    guard let directory = options.stateDirectory else { return nil }
    return EngineModelTuner.Store(stateDirectory: directory).load(await tuningKey(entry))
  }

  func tuningSlot(_ name: String?) throws -> EngineModelSlot {
    guard let name, !name.isEmpty, name.utf8.count <= 2048 else {
      throw CoreFailure(code: "invalid_input", message: "Tuning needs the loaded model.")
    }
    guard let slot = slots.values.first(where: { $0.entry.id == name || $0.alias == name }) else {
      throw CoreFailure(code: "model_not_found", message: "Load the model first, then tune it.")
    }
    return slot
  }

  func startModelTuning(model: String?, goal rawGoal: String?, budget rawBudget: String? = nil) async throws -> EngineModelTuner.Progress {
    guard modelTuning.phase != .running else { throw CoreFailure(code: "busy_service", message: "A tuning job is already running.") }
    guard let directory = options.stateDirectory else {
      throw CoreFailure(code: "unavailable_capability", message: "Tuning needs the engine's state folder.")
    }
    let goal = try rawGoal.map { raw -> EngineModelTuner.Goal in
      guard let goal = EngineModelTuner.Goal(rawValue: raw) else { throw CoreFailure(code: "invalid_input", message: "goal must be fastest, balanced, longestContext or bestQuality.") }
      return goal
    } ?? .fastest
    let budget = try rawBudget.map { raw -> EngineModelTuner.Budget in
      guard let budget = EngineModelTuner.Budget(rawValue: raw) else { throw CoreFailure(code: "invalid_input", message: "budget must be quick, standard or deep.") }
      return budget
    } ?? .standard
    let slot = try tuningSlot(model)
    let key = await tuningKey(slot.entry)
    let id = slot.entry.id, alias = slot.alias, callerProfile = slot.callerProfile, original = slot.profile
    let contextTokens = await residentSlots().first { $0.id == id }?.contextTokens
    let acceptsImages = await slot.engine.acceptsImageInput()
    let supportsVision = slot.entry.capabilities?.contains("vision") == true && acceptsImages
    var capabilities = EngineModelTuner.Capabilities(format: slot.entry.format == "gguf" ? .gguf : .mlx,
      supportsKVPrecision: slot.entry.format != "gguf", supportsMTP: false, supportsBatching: false,
      supportsVision: supportsVision)
    capabilities.supportsMTP = slot.entry.format != "gguf" && Self.mentionsMTPHead(slot.entry.location)
    let plainMLX = slot.entry.format != "gguf" && !capabilities.supportsMTP && callerProfile.draftModel == nil && callerProfile.mtpDepth == nil
    capabilities.supportsPromptLookup = plainMLX
    if plainMLX { capabilities.drafters = await compatibleDrafters(for: slot.entry) }
    let kernelActive = plainMLX ? await residentFlintKernelActive(id: slot.entry.id) : false
    capabilities.hasFlintKernel = kernelActive
    // A probe larger than the loaded context window is skipped and recorded.
    let fits = budget.contexts.filter { $0 + Self.tuningOutputTokens + 64 <= (contextTokens ?? Int.max) }
    let skipped = budget.contexts.filter { !fits.contains($0) }
    guard !fits.isEmpty else { throw CoreFailure(code: "context_too_small", message: "The loaded context window is too small for a tuning probe; load the model with at least 2K tokens of context.") }
    let plan = EngineModelTuner.Plan(contexts: fits, outputTokens: Self.tuningOutputTokens)
    autoSelfTuningRunning = false
    modelTuning = EngineModelTuner.Progress(phase: .running, total: 1, budgetSeconds: budget.seconds)
    let store = EngineModelTuner.Store(stateDirectory: directory)
    modelTuningTask = Task { [self] in
      do {
        let profile = try await EngineSelfTuning.$isInternalProbe.withValue(true) {
          var measured = try await EngineModelTuner.run(goal: goal, budget: budget, capabilities: capabilities, key: key, plan: plan,
            progress: { value in Task { await self.setTuningProgress(value) } },
            measure: { knobs, plan in try await self.measureTuningCandidate(id: id, alias: alias, base: callerProfile, knobs: knobs, plan: plan) })
          measured.skippedContexts = skipped.isEmpty ? nil : skipped
          measured.modelID = id
          measured.osVersion = EngineModelTuner.currentOSVersion
          try store.save(measured)
          return measured
        }
        let history = EngineSelfTuning.HistoryStore(stateDirectory: directory).load(modelIdentity: key.modelIdentity)
        let applied = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: profile.chosen, history: history)
        await finishTuning(id: id, alias: alias, callerProfile: callerProfile, profile: applied,
          progress: .init(phase: .done, index: profile.candidates.count, total: profile.candidates.count, candidates: profile.candidates, profile: profile))
      } catch is CancellationError {
        await finishTuning(id: id, alias: alias, callerProfile: callerProfile, profile: original,
          progress: .init(phase: .cancelled, total: modelTuning.total, candidates: modelTuning.candidates))
      } catch {
        await finishTuning(id: id, alias: alias, callerProfile: callerProfile, profile: original,
          progress: .init(phase: .failed, total: modelTuning.total, candidates: modelTuning.candidates, error: (error as? CoreFailure)?.message ?? "\(error)"))
      }
    }
    return modelTuning
  }

  func setTuningProgress(_ value: EngineModelTuner.Progress) {
    guard modelTuning.phase == .running else { return }
    modelTuning = value
  }

  private func finishTuning(id: String, alias: String?, callerProfile: NativeLoadProfile, profile: NativeLoadProfile, progress: EngineModelTuner.Progress) async {
    await EngineSelfTuning.$isInternalProbe.withValue(true) {
      try? await reloadPreservingCallerProfile(id: id, callerProfile: callerProfile, effectiveProfile: profile, alias: alias)
    }
    modelTuning = progress
    modelTuningTask = nil
  }

  func cancelModelTuning() -> Bool {
    guard let task = modelTuningTask, modelTuning.phase == .running else { return false }
    task.cancel()
    return true
  }

  func modelTuningResult(model: String?) async throws -> EngineModelTuner.Progress {
    let slot = try tuningSlot(model)
    var out = EngineModelTuner.Progress(phase: .idle)
    let key = await tuningKey(slot.entry)
    if var profile = await savedTuning(for: slot.entry) {
      let reasons = EngineModelTuner.staleReasons(of: profile, key: key, osVersion: EngineModelTuner.currentOSVersion)
      if !reasons.isEmpty { profile.stale = true; profile.staleReasons = reasons }
      out.phase = .done
      out.candidates = profile.candidates
      out.profile = profile
    } else if let directory = options.stateDirectory,
      let profile = EngineModelTuner.Store(stateDirectory: directory).loadStale(modelID: slot.entry.id, chip: key.chip, current: key, osVersion: EngineModelTuner.currentOSVersion) {
      // A stale profile is shown (so the user can Re-tune) but never applied at load: its key does not match.
      out.phase = .done
      out.candidates = profile.candidates
      out.profile = profile
    }
    return out
  }

  /// Row 2763: the A/B history (adopted, rejected, rolled back), active self-tuning setting, live slot profile, and
  /// captured user-turn count of the loaded model.
  func selfTuningHistory(model: String?) async throws -> EngineSelfTuning.HistoryView {
    let slot = try tuningSlot(model)
    let saved = await savedTuning(for: slot.entry)?.chosen ?? EngineModelTuner.Knobs()
    guard let directory = options.stateDirectory else {
      return EngineSelfTuning.HistoryView(entries: [], inForce: saved, liveProfile: slot.profile,
        callerProfile: slot.callerProfile, capturedTurns: 0)
    }
    let key = await tuningKey(slot.entry)
    let entries = EngineSelfTuning.HistoryStore(stateDirectory: directory).load(modelIdentity: key.modelIdentity)
    let captured = EngineSelfTuning.WorkloadStore(stateDirectory: directory).loadTurns(modelIdentity: key.modelIdentity).count
    return EngineSelfTuning.HistoryView(
      entries: entries,
      inForce: EngineSelfTuning.inForce(entries, base: saved),
      liveProfile: slot.profile,
      callerProfile: slot.callerProfile,
      capturedTurns: captured
    )
  }

  /// Tuner v2: choose another goal's measured pick from the saved profile and reload the model with it.
  func applyModelTuning(model: String?, goal rawGoal: String?) async throws -> EngineModelTuner.Progress {
    guard modelTuning.phase != .running else { throw CoreFailure(code: "busy_service", message: "Wait for the tuning job or cancel it first.") }
    guard let raw = rawGoal, let goal = EngineModelTuner.Goal(rawValue: raw) else {
      throw CoreFailure(code: "invalid_input", message: "goal must be fastest, balanced, longestContext or bestQuality.")
    }
    let slot = try tuningSlot(model)
    guard let directory = options.stateDirectory else { throw CoreFailure(code: "unavailable_capability", message: "Tuning needs the engine's state folder.") }
    guard let saved = await savedTuning(for: slot.entry) else { throw CoreFailure(code: "model_not_found", message: "This model has no saved tuning to apply.") }
    let updated: EngineModelTuner.Profile
    do { updated = try EngineModelTuner.applying(goal: goal, to: saved) } catch EngineModelTuner.ApplyFailure.noPickForGoal(let name) {
      throw CoreFailure(code: "invalid_input", message: "The saved tuning has no pick for \(name).")
    } catch {
      throw CoreFailure(code: "invalid_input", message: "That goal's pick was not measured on this Mac; tune again.")
    }
    try EngineModelTuner.Store(stateDirectory: directory).save(updated)
    _ = try? await load(slot.entry.id, profile: slot.callerProfile, alias: slot.alias)
    return try await modelTuningResult(model: model)
  }

  func revertModelTuning(model: String?) async throws -> [String: Bool] {
    guard modelTuning.phase != .running else { throw CoreFailure(code: "busy_service", message: "Wait for the tuning job or cancel it first.") }
    let slot = try tuningSlot(model)
    guard let directory = options.stateDirectory else { return ["reverted": false] }
    let removed = EngineModelTuner.Store(stateDirectory: directory).revert(await tuningKey(slot.entry))
    _ = try? await load(slot.entry.id, profile: slot.callerProfile, alias: slot.alias)
    return ["reverted": removed]
  }

  /// One candidate: reload with the knobs, then time each probe of the plan. Probes up to 32K use literal token
  /// ids (no template, no cache, greedy tokens recorded for the guard); a larger probe uses a text prompt with a
  /// unique first line so no cache is reused, and records rates only.
  func measureTuningCandidate(id: String, alias: String?, base: NativeLoadProfile, knobs: EngineModelTuner.Knobs, plan: EngineModelTuner.Plan) async throws -> EngineModelTuner.Measurement {
    // The engine stops without a report when a draft-model load serves a 16K prompt after two shorter ones (found by the
    // tv2-spec2 probe, tests EngineDraftLongPromptProbeTests); until that is fixed a draft candidate is not measured on long
    // probes, and a partial measurement would not be comparable, so it is recorded as unsupported.
    if knobs.draftModel != nil, plan.contexts.contains(where: { $0 > 4_096 }) {
      throw CoreFailure(code: "unavailable_capability", message: "Draft models are not measured with probes above 4K tokens: the engine stops on a long prompt with a draft model loaded.")
    }
    try await reloadPreservingCallerProfile(id: id, callerProfile: base, effectiveProfile: knobs.applied(to: base), alias: alias)
    func prompt(_ count: Int) -> [Int] { (0..<count).map { 100 + ($0 &* 7919 &+ 13) % 900 } }
    // A warm-up pass keeps first-use kernel compilation out of the timed runs.
    if knobs.draftModel == nil {
      _ = try await EngineBenchmark.measure(host: self, model: id, messages: [], maxTokens: 4, qualificationTokenIDs: true, qualificationInputTokenIDs: prompt(64))
    } else {
      _ = try await EngineBenchmark.measure(host: self, model: id, messages: [LocalChatMessage(role: .user, content: "Say hello.")], maxTokens: 4, cachePartitionKey: UUID().uuidString)
    }
    MLX.Memory.peakMemory = 0
    var points: [EngineModelTuner.Point] = []
    for context in plan.contexts {
      try Task.checkCancellation()
      var prefill: [Double] = [], decode: [Double] = [], first: [Double] = []
      var tokens: [Int] = []
      for index in 0..<(context > 32_768 ? 1 : Self.tuningRepeats) {
        try Task.checkCancellation()
        let run: EngineBenchmark.Run
        // A draft model cannot run the literal-token path (it needs a serial turn), so its probes use the chat path
        // and carry no token ids; the real chat prompts below still guard its output.
        if context <= 32_768 && knobs.draftModel == nil {
          run = try await EngineBenchmark.measure(host: self, model: id, messages: [], maxTokens: plan.outputTokens, qualificationTokenIDs: true, qualificationInputTokenIDs: prompt(context)).run
          if index == 0 { tokens = run.qualificationTokenIDs ?? [] }
          else if (run.qualificationTokenIDs ?? []) != tokens { throw CoreFailure(code: "nondeterministic", message: "Greedy output changed between identical runs, so the setting cannot be compared.") }
        } else {
          let text = EngineBenchmark.prompt(tokens: context, nonce: UUID().uuidString)
          run = try await EngineBenchmark.measure(host: self, model: id, messages: [LocalChatMessage(role: .user, content: text)], maxTokens: plan.outputTokens, cachePartitionKey: UUID().uuidString).run
        }
        // A draft-model request reports no stage clocks; its prompt rate is then estimated from the time to first text
        // (which includes one token), the same estimate for every candidate that lacks the clocks.
        if let value = run.promptTokensPerSecond ?? (run.timeToFirstTokenMs > 0 ? Double(max(1, run.promptTokens - run.cachedTokens)) / (run.timeToFirstTokenMs / 1000) : nil) { prefill.append(value) }
        if let value = run.decodeTokensPerSecond ?? run.generationTokensPerSecond { decode.append(value) }
        first.append(run.timeToFirstTokenMs)
      }
      points.append(EngineModelTuner.Point(context: context, prefillTokensPerSecond: EngineBenchmark.median(prefill),
        decodeTokensPerSecond: EngineBenchmark.median(decode), firstTokenMs: EngineBenchmark.median(first), tokens: tokens))
    }
    var measurement = EngineModelTuner.Measurement(points: points, peakMemoryBytes: Int64(MLX.Memory.peakMemory))
    // Two real chat prompts: a near-copy of code in the prompt and an open question (speculative modes' best and worst cases).
    let thinking: Bool? = await alwaysReasons(model: id) ? nil : false
    let edit = try await timedChat(id: id, prompt: Self.tuningEditPrompt, thinking: thinking)
    let chat = try await timedChat(id: id, prompt: Self.tuningChatPrompt, thinking: thinking)
    measurement.editDecodeTokensPerSecond = edit.decode
    measurement.chatDecodeTokensPerSecond = chat.decode
    measurement.tokens += [edit.tokens, chat.tokens]
    return measurement
  }

  /// Smaller MLX chat models of the same architecture as the target, largest first, at most two. An incompatible
  /// tokenizer is refused at load and recorded as unsupported, so this is a filter, not a guarantee.
  func compatibleDrafters(for target: EngineCatalogEntry) async -> [String] {
    func modelType(_ directory: URL) -> String? {
      guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")), data.count <= (16 << 20),
        let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
      return json["model_type"] as? String
    }
    guard let family = modelType(target.location) else { return [] }
    let candidates = await models().filter { $0.kind == "chat" && $0.format == "mlx" && $0.id != target.id && $0.sizeBytes * 3 < target.sizeBytes }
    return candidates.filter { modelType($0.location) == family }.sorted { $0.sizeBytes > $1.sizeBytes }.prefix(2).map(\.id)
  }

  func residentFlintKernelActive(id: String) async -> Bool {
    guard let slot = slots.values.first(where: { $0.entry.id == id }) else { return false }
    return await slot.engine.flintKernelActive()
  }

  /// A request that asks for a near-copy of code in the prompt: the case prompt lookup is built for.
  static let tuningEditPrompt = """
    Here is a Swift function:

    func totalPrice(of items: [Item], taxRate: Double) -> Double {
      var total = 0.0
      for item in items {
        total += item.price * Double(item.quantity)
      }
      let tax = total * taxRate
      return total + tax
    }

    Repeat the function exactly, but rename the variable `total` to `subtotal` everywhere.
    """
  /// An open question: the case where prompt lookup finds little to copy.
  static let tuningChatPrompt = "In three sentences, explain why the sky looks blue during the day and red at sunset."

  /// One real chat prompt, greedy, timed `tuningRepeats` times (median decode rate; token ids of the first run).
  private func timedChat(id: String, prompt: String, thinking: Bool?) async throws -> (decode: Double?, tokens: [Int]) {
    var decode: [Double] = [], tokens: [Int] = []
    for index in 0..<Self.tuningRepeats {
      try Task.checkCancellation()
      let (run, text) = try await EngineBenchmark.measure(host: self, model: id, messages: [.init(role: .user, content: prompt)],
        maxTokens: 160, thinking: thinking,
        // A fresh cache partition per run: a kept prefix from the previous run would switch prompt lookup off.
        cachePartitionKey: UUID().uuidString)
      // The guard compares the generated text (as Unicode scalars): a route with a draft model gives no token ids.
      let scalars = text.unicodeScalars.map { Int($0.value) }
      if index == 0 { tokens = scalars }
      else if scalars != tokens { throw CoreFailure(code: "nondeterministic", message: "Greedy output changed between identical runs, so the setting cannot be compared.") }
      if let value = run.decodeTokensPerSecond ?? run.generationTokensPerSecond { decode.append(value) }
    }
    return (EngineBenchmark.median(decode), tokens)
  }

  /// Whether a checkpoint's safetensors index (when present) actually stores MTP weights or a
  /// sidecar `mtp.safetensors` exists. Returns `nil` when no index exists (e.g. single-file or
  /// metadata-only fixtures) so callers fall back to config declarations.
  nonisolated static func indexedCheckpointHasMTPTensors(_ directory: URL, config: [String: Any]? = nil) -> Bool? {
    if FileManager.default.fileExists(atPath: directory.appendingPathComponent(NativeMTPModel.sidecarName).path) {
      return true
    }
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    guard let data = try? Data(contentsOf: indexURL), data.count <= 64 << 20,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let weightMap = root["weight_map"] as? [String: String], !weightMap.isEmpty
    else { return nil }
    if weightMap.keys.contains(where: { $0.hasPrefix("mtp.") || $0.hasPrefix("language_model.mtp.") }) {
      return true
    }
    // GLM-5.x stores its MTP head as extra decoder layer(s) starting at `num_hidden_layers`.
    if let config {
      let text = (config["text_config"] as? [String: Any])
        ?? (config["llm_config"] as? [String: Any]) ?? config
      let modelType = ((text["model_type"] as? String) ?? (config["model_type"] as? String) ?? "").lowercased()
      if (modelType == "glm5_next" || modelType == "glm5_next_text"),
        let layers = text["num_hidden_layers"] as? Int, layers > 0 {
        let prefixes = [
          "model.language_model.layers.\(layers).",
          "language_model.model.layers.\(layers).",
          "model.layers.\(layers).",
        ]
        if weightMap.keys.contains(where: { key in prefixes.contains(where: { key.hasPrefix($0) }) }) {
          return true
        }
      }
    }
    return false
  }

  /// True when the checkpoint's config names a next-token-prediction head and, if a safetensors
  /// index is present, its weight shards (or `mtp.safetensors` sidecar) actually carry MTP weights.
  nonisolated static func mentionsMTPHead(_ directory: URL) -> Bool {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")), data.count <= 16 << 20,
      let text = String(data: data, encoding: .utf8)?.lowercased() else { return false }
    guard text.contains("num_nextn_predict_layers") || text.contains("\"mtp") || text.contains("num_mtp") else {
      return false
    }
    let config = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    if let hasTensors = indexedCheckpointHasMTPTensors(directory, config: config) {
      return hasTensors
    }
    return true
  }
}
