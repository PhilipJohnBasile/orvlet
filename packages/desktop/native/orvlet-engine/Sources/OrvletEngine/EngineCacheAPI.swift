// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// What the cache, slot and parser routes need from the engine (the model host; a fixture in tests).
protocol EngineCacheControlling: Sendable {
  func promptCacheStats() async -> PromptCacheStats
  func clearPromptCache(_ partition: PromptCachePartition?) async throws -> (cleared: Int, tokens: Int)
  func wipePromptCache(_ partition: PromptCachePartition?) async throws -> EngineCacheWipeReceipt
  func listCacheSlots() async throws -> [PromptCacheSlots.Info]
  func saveCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> PromptCacheSlots.Info
  func restoreCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> Int
  func eraseCacheSlot(_ name: String) async throws
  func parsers() async -> EngineParsers
  func warmPromptCache(model: String?, _ request: LocalInferenceRequest) async throws -> (model: String, receipt: NativeAPIGeneration.WarmReceipt)
  /// Row 2019 (imprint): how much of one chat would resume from RAM and disk prompt state.
  func imprintQuery(model: String?, _ request: LocalInferenceRequest) async throws -> EngineImprint.Query
  /// Row 2019: preload that chat's cold snapshot into the kept RAM cache without serving a turn.
  func imprintPreload(model: String?, _ request: LocalInferenceRequest) async throws -> EngineImprint.Preload
  /// Row 2019: delete the stored (RAM and disk) prompt states of one chat's partition.
  func imprintDelete(_ partition: PromptCachePartition?) async throws -> EngineImprint.Delete
  /// Row 2161: the loaded Flint model's retained prefill checkpoints, nil for another model.
  func flintCheckpointStatus() async -> NativeFlintPrefixCheckpoints.Status?
  func configureFlintCheckpoints(enabled: Bool?, maximumCheckpoints: Int?, memoryCapBytes: UInt64?, clear: Bool)
    async throws -> NativeFlintPrefixCheckpoints.Status
}

/// A session wipe's measurements: the engine's own accounting plus the MLX process counter.
struct EngineCacheWipeReceipt: Sendable, Equatable {
  var result = NativeCacheWipeResult()
  /// Process-wide MLX active memory before and after; shared with every other session, so it is an
  /// observation of the release, never an attribution to one partition.
  var mlxActiveBytesBefore: Int?
  var mlxActiveBytesAfter: Int?

  /// The loopback reply: counts only, never a path, key, salt or partition id.
  var json: [String: Any] {
    var memory: [String: Any] = [
      "kept_entries_dropped": result.cleared,
      "kept_tokens_dropped": result.tokens,
      "retained_bytes_before": result.retainedBytesBefore,
      "retained_bytes_after": result.retainedBytesAfter,
      "zeroed_arrays": result.zeroedArrays,
      "zeroed_bytes": result.zeroedBytes,
      "verified_zero_arrays": result.verifiedZeroArrays,
      "skipped_shared": result.skippedShared,
      "skipped_noncontiguous": result.skippedNonContiguous,
      "skipped_in_use": result.skippedInUse,
      "gguf_zeroed": result.ggufZeroed,
      "gguf_not_zeroed": result.ggufNotZeroed,
      "overwritten": result.memoryOverwritten,
    ]
    if let mlxActiveBytesBefore { memory["mlx_active_bytes_before"] = mlxActiveBytesBefore }
    if let mlxActiveBytesAfter { memory["mlx_active_bytes_after"] = mlxActiveBytesAfter }
    let disk = result.disk
    return [
      "object": "orvlet.cache_wipe",
      "memory": memory,
      "disk": [
        "files": disk.files, "bytes": disk.bytes, "verified_zero": disk.verifiedZero,
        "failed": disk.failed, "shared": disk.shared, "scratch_files": disk.scratchFiles,
        "overwritten_and_verified": disk.failed == 0 && disk.verifiedZero == disk.files,
      ] as [String: Any],
    ]
  }
}

extension EngineCacheControlling {
  func flintCheckpointStatus() async -> NativeFlintPrefixCheckpoints.Status? { nil }

  func configureFlintCheckpoints(enabled: Bool?, maximumCheckpoints: Int?, memoryCapBytes: UInt64?, clear: Bool)
    async throws -> NativeFlintPrefixCheckpoints.Status {
    throw EngineAPIFailure.notFound("This engine keeps no Flint prefill checkpoints.")
  }

  func wipePromptCache(_ partition: PromptCachePartition?) async throws -> EngineCacheWipeReceipt {
    throw EngineAPIFailure.notFound("This engine cannot wipe its prompt cache.")
  }

  func warmPromptCache(model: String?, _ request: LocalInferenceRequest) async throws -> (model: String, receipt: NativeAPIGeneration.WarmReceipt) {
    throw EngineAPIFailure.notFound("This engine cannot warm its prompt cache.")
  }

  func imprintQuery(model: String?, _ request: LocalInferenceRequest) async throws -> EngineImprint.Query {
    throw EngineAPIFailure.notFound("This engine has no imprint API.")
  }

  func imprintPreload(model: String?, _ request: LocalInferenceRequest) async throws -> EngineImprint.Preload {
    throw EngineAPIFailure.notFound("This engine has no imprint API.")
  }

  func imprintDelete(_ partition: PromptCachePartition?) async throws -> EngineImprint.Delete {
    throw EngineAPIFailure.notFound("This engine has no imprint API.")
  }
}

/// The loopback routes of specs/orvlet-engine-cache-and-reasoning.md: cache statistics and
/// clearing, saved slots, reasoning control and parser diagnostics. They sit behind the server's
/// token, Host and `Origin` checks like every route, never load or unload a model and never change
/// a load setting. Keys and salts are turned into partition ids here and never echoed.
enum EngineCacheAPI {
  static let maximumBodyBytes = 4096
  static let statsRoute = "/v1/cache/stats"
  static let clearRoute = "/orvlet/cache/clear"
  /// Session wipe (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe").
  static let wipeRoute = "/orvlet/cache/wipe"
  static let partitionClearRoute = "/orvlet/cache/partitions/{id}/clear"
  static let slotsRoute = "/orvlet/cache/slots"
  static let slotRoute = "/orvlet/cache/slots/{name}"
  static let parsersRoute = "/orvlet/parsers"
  static let controlRoute = "/v1/chat/completions/control"
  /// Cache warming (specs/orvlet-engine-cache-and-reasoning.md, "Cache warming").
  static let warmRoute = "/orvlet/cache/warm"
  /// Draft read-ahead (row 2142): the message being typed, prefilled up to its last whitespace.
  static let draftRoute = "/v1/draft"
  /// The routes that carry a chat body (warming, imprint's chat routes and the draft read-ahead).
  static let chatBodyRoutes: Set<String> = [warmRoute, draftRoute, imprintRoute, imprintPreloadRoute]
  /// Imprint (row 2019): query, preload and delete of one chat's stored prompt state.
  static let imprintRoute = "/orvlet/cache/imprint"
  static let imprintPreloadRoute = "/orvlet/cache/imprint/preload"
  static let imprintDeleteRoute = "/orvlet/cache/imprint/delete"
  /// The imprint routes that carry a chat body (query and preload), like cache warming does.
  static let imprintChatRoutes: Set<String> = [imprintRoute, imprintPreloadRoute]
  /// Engine-owned compiled graphs (specs/orvlet-engine-compiled-graph-cache-row-1111.md); read-only.
  static let graphsRoute = "/orvlet/cache/graphs"
  /// Row 2161: the loaded Flint model's retained prefill checkpoints (`GET` status, `POST` caps and clear).
  static let flintCheckpointsRoute = "/orvlet/cache/flint-checkpoints"
  /// Read-only routes the request metrics do not record (like the monitor routes).
  static let readRoutes: Set<String> = [statsRoute, slotsRoute, parsersRoute, graphsRoute]
  static func checkpointJSON(_ status: NativeFlintPrefixCheckpoints.Status) -> [String: Any] {
    ["object": "orvlet.flint_checkpoints", "enabled": status.enabled, "count": status.count, "bytes": status.bytes,
     "governed_bytes": status.governedBytes, "memory_cap_bytes": status.capBytes,
     "maximum_checkpoints": status.maximumCheckpoints, "hits": status.hits, "misses": status.misses]
  }

  struct Reply {
    let status: Int
    let body: [String: Any]
  }

  /// The route name a path belongs to (slot names and partition ids replaced by placeholders), or
  /// nil when it is not one of these routes.
  static func route(for path: String) -> String? {
    let trimmed = path.count > 1 && path.hasSuffix("/") ? String(path.dropLast()) : path
    if [statsRoute, clearRoute, wipeRoute, slotsRoute, parsersRoute, controlRoute, warmRoute, draftRoute, graphsRoute,
      flintCheckpointsRoute, imprintRoute, imprintPreloadRoute, imprintDeleteRoute].contains(trimmed) { return trimmed }
    let parts = trimmed.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    // ["", "orvlet", "cache", "imprint", "preload" | "delete"]
    if parts.count == 5, parts[1] == "orvlet", parts[2] == "cache", parts[3] == "imprint",
      ["preload", "delete"].contains(parts[4]) {
      return parts[4] == "preload" ? imprintPreloadRoute : imprintDeleteRoute
    }
    // ["", "orvlet", "cache", "partitions", id, "clear"]
    if parts.count == 6, parts[1] == "orvlet", parts[2] == "cache", parts[3] == "partitions", parts[5] == "clear" {
      return partitionClearRoute
    }
    if parts.count == 5, parts[1] == "orvlet", parts[2] == "cache", parts[3] == "slots" { return slotRoute }
    if parts.count == 6, parts[1] == "orvlet", parts[2] == "cache", parts[3] == "slots",
      ["save", "restore", "erase"].contains(parts[5]) {
      return slotRoute + "/" + parts[5]
    }
    return nil
  }

  static func serve(method: String, path: String, route: String, body: Data,
    engine: (any EngineCacheControlling)?, controls: EngineRequestControls) async -> Reply {
    do {
      if route == warmRoute {
        guard method == "POST" else { return notAllowed(method) }
        guard let engine else { throw EngineAPIFailure.notFound("This engine has no prompt cache.") }
        return try await warm(body: body, engine: engine)
      }
      if route == draftRoute {
        guard method == "POST" else { return notAllowed(method) }
        guard let engine else { throw EngineAPIFailure.notFound("This engine has no prompt cache.") }
        return try await draft(body: body, engine: engine)
      }
      if imprintChatRoutes.contains(route) {
        guard method == "POST" else { return notAllowed(method) }
        guard let engine else { throw EngineAPIFailure.notFound("This engine has no prompt cache.") }
        return try await imprint(body: body, engine: engine, preload: route == imprintPreloadRoute)
      }
      guard body.count <= maximumBodyBytes else { throw EngineAPIFailure.invalid("The request body exceeds 4 KiB.") }
      if route == graphsRoute {
        guard method == "GET" else { return notAllowed(method) }
        return Reply(status: 200, body: EngineCompiledGraphCache.shared.json)
      }
      if route == controlRoute {
        guard method == "POST" else { return notAllowed(method) }
        return try control(body: body, controls: controls)
      }
      guard let engine else { throw EngineAPIFailure.notFound("This engine has no prompt cache.") }
      let parts = path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
      switch (method, route) {
      case ("GET", statsRoute):
        var object = EngineMonitor.json(await engine.promptCacheStats()) ?? [:]
        object["object"] = "orvlet.cache_stats"
        if let flint = await engine.flintCheckpointStatus() { object["flint_checkpoints"] = checkpointJSON(flint) }
        return Reply(status: 200, body: object)
      case ("GET", flintCheckpointsRoute):
        guard let status = await engine.flintCheckpointStatus() else {
          throw EngineAPIFailure.conflict("The loaded model is not a Flint model, so it keeps no prefill checkpoints.")
        }
        return Reply(status: 200, body: checkpointJSON(status))
      case ("POST", flintCheckpointsRoute):
        let fields = (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:]
        guard Set(fields.keys).isSubset(of: ["enabled", "maximum_checkpoints", "memory_cap_bytes", "clear"]) else {
          throw EngineAPIFailure.invalid("Flint checkpoints take enabled, maximum_checkpoints, memory_cap_bytes and clear.")
        }
        let maximum = fields["maximum_checkpoints"] as? Int
        let cap = (fields["memory_cap_bytes"] as? NSNumber).map { UInt64(truncating: $0) }
        if let maximum, !(1...NativeFlintPrefixCheckpoints.defaultMaximumCheckpoints).contains(maximum) {
          throw EngineAPIFailure.invalid("maximum_checkpoints must be between 1 and 64.")
        }
        if let cap, cap > 64 << 30 { throw EngineAPIFailure.invalid("memory_cap_bytes must be at most 64 GiB.") }
        let status = try await engine.configureFlintCheckpoints(enabled: fields["enabled"] as? Bool, maximumCheckpoints: maximum,
          memoryCapBytes: cap, clear: fields["clear"] as? Bool ?? false)
        return Reply(status: 200, body: checkpointJSON(status))
      case ("POST", clearRoute):
        let result = try await engine.clearPromptCache(try clearTarget(body))
        return Reply(status: 200, body: ["object": "orvlet.cache_clear", "cleared": result.cleared, "tokens": result.tokens])
      case ("POST", wipeRoute):
        let receipt = try await engine.wipePromptCache(try clearTarget(body))
        guard receipt.result.disk.failed == 0 else {
          // The receipt still reports what was measured; the files that failed were unlinked.
          var body = receipt.json
          body["error"] = ["type": "server_error", "code": "wipe_incomplete",
            "message": "\(receipt.result.disk.failed) cold prompt-cache file(s) could not be overwritten and verified; they were unlinked."]
          return Reply(status: 500, body: body)
        }
        return Reply(status: 200, body: receipt.json)
      case ("POST", partitionClearRoute):
        guard let partition = PromptCachePartition(id: parts[3]) else {
          throw EngineAPIFailure.invalid("A partition id is 'default' or 'pc-' followed by 16 hexadecimal characters.")
        }
        let result = try await engine.clearPromptCache(partition)
        return Reply(status: 200, body: ["object": "orvlet.cache_clear", "cleared": result.cleared, "tokens": result.tokens])
      case ("POST", imprintDeleteRoute):
        return try await imprintDelete(body: body, engine: engine)
      case ("GET", slotsRoute):
        let slots = try await engine.listCacheSlots()
        return Reply(status: 200, body: ["object": "list", "data": slots.compactMap { EngineMonitor.json($0) }])
      case ("POST", slotRoute + "/save"):
        let info = try await engine.saveCacheSlot(parts[3], partition: try partition(body))
        var object = EngineMonitor.json(info) ?? [:]
        object["object"] = "orvlet.cache_slot"
        return Reply(status: 200, body: object)
      case ("POST", slotRoute + "/restore"):
        let tokens = try await engine.restoreCacheSlot(parts[3], partition: try partition(body))
        return Reply(status: 200, body: ["object": "orvlet.cache_slot_restore", "name": parts[3], "tokens": tokens])
      case ("POST", slotRoute + "/erase"), ("DELETE", slotRoute):
        guard body.isEmpty || (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?.isEmpty == true else {
          throw EngineAPIFailure.invalid("Erasing a slot takes no fields.")
        }
        try await engine.eraseCacheSlot(parts[3])
        return Reply(status: 200, body: ["object": "orvlet.cache_slot_erase", "name": parts[3], "erased": true])
      case ("GET", parsersRoute):
        var object = EngineMonitor.json(await engine.parsers()) ?? [:]
        object["object"] = "orvlet.parsers"
        if object["loaded"] == nil { object["loaded"] = NSNull() }
        return Reply(status: 200, body: object)
      default:
        return notAllowed(method)
      }
    } catch let failure as EngineAPIFailure {
      return Reply(status: failure.status, body: ["error": ["type": failure.status == 400 ? "invalid_request_error" : failure.code,
        "code": failure.code, "message": failure.message]])
    } catch {
      let status = LocalModelServer.status(for: error)
      return Reply(status: status, body: ["error": ["type": status == 400 ? "invalid_request_error" : "server_error",
        "code": LocalModelServer.errorCode(for: error), "message": LocalModelServer.message(for: error)]])
    }
  }

  /// `POST /orvlet/cache/warm`: a chat body, prefilled into its partition's kept cache.
  private static func warm(body: Data, engine: any EngineCacheControlling) async throws -> Reply {
    guard body.count <= LocalAPIRequest.maximumBodyBytes else { throw EngineAPIFailure.invalid("The request body exceeds 8 MiB.") }
    if let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any], let stream = object["stream"] as? Bool, stream {
      throw EngineAPIFailure.invalid("Cache warming does not stream; send it without stream.")
    }
    var parsed = try LocalAPIRequest(body: body, anthropic: false)
    parsed.inference.allowsModelLoad = false
    let (model, receipt) = try await engine.warmPromptCache(model: parsed.model, parsed.inference)
    return Reply(status: 200, body: ["object": "orvlet.cache_warm", "model": model, "partition": parsed.inference.cachePartition.id,
      "prompt_tokens": receipt.promptTokens, "cached_tokens": receipt.cachedTokens, "kept_tokens": receipt.keptTokens,
      "output_tokens": 0])
  }

  /// `POST /v1/draft` (row 2142): the conversation plus the message being typed. The engine renders
  /// the draft up to its last whitespace and prefills it; it generates nothing and answers counts.
  private static func draft(body: Data, engine: any EngineCacheControlling) async throws -> Reply {
    guard body.count <= LocalAPIRequest.maximumBodyBytes else { throw EngineAPIFailure.invalid("The request body exceeds 8 MiB.") }
    guard var object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
      let draft = object["draft"] as? String else {
      throw EngineAPIFailure.invalid("A draft read-ahead carries the conversation in messages and the typed text in draft.")
    }
    guard draft.utf8.count <= EngineDraftPrefill.maximumBytes else {
      throw EngineAPIFailure.invalid("The draft exceeds 256 KiB; send it as the message instead.")
    }
    if let stream = object["stream"] as? Bool, stream {
      throw EngineAPIFailure.invalid("A draft read-ahead does not stream; send it without stream.")
    }
    object.removeValue(forKey: "draft")
    var parsed = try LocalAPIRequest(body: try JSONSerialization.data(withJSONObject: object), anthropic: false)
    parsed.inference.allowsModelLoad = false
    let partition = parsed.inference.cachePartition
    guard let trimmed = EngineDraftPrefill.trimmed(draft) else {
      return Reply(status: 200, body: ["object": "orvlet.draft", "partition": partition.id, "prefilled": false,
        "draft_tokens": 0, "prompt_tokens": 0, "cached_tokens": 0, "kept_tokens": 0])
    }
    var inference = parsed.inference
    inference.messages.append(LocalChatMessage(role: .user, content: trimmed))
    let (model, receipt) = try await engine.warmPromptCache(model: parsed.model, inference)
    return Reply(status: 200, body: ["object": "orvlet.draft", "model": model, "partition": partition.id,
      "prefilled": true, "draft_characters": trimmed.utf8.count, "prompt_tokens": receipt.promptTokens,
      "cached_tokens": receipt.cachedTokens, "kept_tokens": receipt.keptTokens, "output_tokens": 0])
  }

  /// `POST /orvlet/cache/imprint` and `.../preload` (row 2019): a chat body, answered without
  /// serving a turn — the facts of how much of it is already held, or a preload of its disk state.
  private static func imprint(body: Data, engine: any EngineCacheControlling, preload: Bool) async throws -> Reply {
    guard body.count <= LocalAPIRequest.maximumBodyBytes else { throw EngineAPIFailure.invalid("The request body exceeds 8 MiB.") }
    if let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any], let stream = object["stream"] as? Bool, stream {
      throw EngineAPIFailure.invalid("Imprint does not stream; send it without stream.")
    }
    var parsed = try LocalAPIRequest(body: body, anthropic: false)
    parsed.inference.allowsModelLoad = false
    if preload {
      let receipt = try await engine.imprintPreload(model: parsed.model, parsed.inference)
      return Reply(status: 200, body: receipt.json)
    }
    let query = try await engine.imprintQuery(model: parsed.model, parsed.inference)
    return Reply(status: 200, body: query.json)
  }

  /// `POST /orvlet/cache/imprint/delete` (row 2019): one chat's stored prompt states, by the same
  /// partition naming as clearing (`{}` is not enough here: the client must name the chat).
  private static func imprintDelete(body: Data, engine: any EngineCacheControlling) async throws -> Reply {
    let object = try self.object(body, allowed: ["prompt_cache_key", "cache_salt", "partition"])
    guard !object.isEmpty else {
      throw EngineAPIFailure.invalid("Name the chat to delete with a prompt_cache_key and cache_salt, or a partition id.")
    }
    let target: PromptCachePartition?
    if let id = object["partition"] {
      guard object.count == 1, let id = id as? String, let partition = PromptCachePartition(id: id) else {
        throw EngineAPIFailure.invalid("A partition id is 'default' or 'pc-' followed by 16 hexadecimal characters.")
      }
      target = partition
    } else {
      target = try LocalAPIRequest.cachePartition(object)
    }
    let receipt = try await engine.imprintDelete(target)
    return Reply(status: 200, body: receipt.json)
  }

  private static func notAllowed(_ method: String) -> Reply {
    Reply(status: 405, body: ["error": ["type": "invalid_request_error", "message": "\(method) is not allowed here."]])
  }

  /// A JSON object body (empty = `{}`) with only the named fields.
  static func object(_ body: Data, allowed: Set<String>) throws -> [String: Any] {
    guard !body.isEmpty else { return [:] }
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      throw EngineAPIFailure.invalid("The body must be a JSON object.")
    }
    let unknown = Set(object.keys).subtracting(allowed)
    guard unknown.isEmpty else {
      throw EngineAPIFailure.invalid("Unsupported field\(unknown.count == 1 ? "" : "s"): \(unknown.sorted().joined(separator: ", ")).")
    }
    return object
  }

  /// `{}` clears everything; a key, salt or partition id names one partition.
  static func clearTarget(_ body: Data) throws -> PromptCachePartition? {
    let object = try object(body, allowed: ["prompt_cache_key", "cache_salt", "partition"])
    if let id = object["partition"] {
      guard object.count == 1 else { throw EngineAPIFailure.invalid("Send partition alone, or a prompt_cache_key and cache_salt.") }
      guard let id = id as? String, let partition = PromptCachePartition(id: id) else {
        throw EngineAPIFailure.invalid("A partition id is 'default' or 'pc-' followed by 16 hexadecimal characters.")
      }
      return partition
    }
    return object.isEmpty ? nil : try LocalAPIRequest.cachePartition(object)
  }

  /// The partition a slot route names with `prompt_cache_key`/`cache_salt` (absent: default).
  static func partition(_ body: Data) throws -> PromptCachePartition {
    try LocalAPIRequest.cachePartition(try object(body, allowed: ["prompt_cache_key", "cache_salt"]))
  }

  /// `POST /v1/chat/completions/control` (llama.cpp-compatible `reasoning_end`).
  static func control(body: Data, controls: EngineRequestControls) throws -> Reply {
    let object = try object(body, allowed: ["id", "action", "prompt_cache_key", "cache_salt"])
    guard object["action"] as? String == "reasoning_end" else {
      throw EngineAPIFailure.invalid("Unknown control action. Supported: reasoning_end.")
    }
    let target: EngineReasoningControl?
    if let id = object["id"] {
      guard let id = id as? String, LocalAPIRequest.validID(id),
        object["prompt_cache_key"] == nil, object["cache_salt"] == nil else {
        throw EngineAPIFailure.invalid("Name the completion by its id, or by its prompt_cache_key and cache_salt, not both.")
      }
      target = controls.find(id: id)
    } else {
      guard object["prompt_cache_key"] != nil || object["cache_salt"] != nil else {
        throw EngineAPIFailure.invalid("Name the completion by its id, or by its prompt_cache_key or cache_salt.")
      }
      target = controls.find(partition: try LocalAPIRequest.cachePartition(object))
    }
    guard let target else { throw EngineAPIFailure.notFound("No running completion matches.") }
    let failed: String?
    switch target.requestEnd() {
    case .accepted: failed = nil
    case .notThinking: failed = "This completion is not thinking."
    case .notArmed: failed = "Reasoning control was not enabled for this completion (reasoning_control: false)."
    case .alreadyEnding: failed = "Its reasoning is already ending."
    case .alreadyOver: failed = "Its reasoning is already over."
    }
    if let failed {
      return Reply(status: 409, body: ["object": "orvlet.control", "action": "reasoning_end", "success": false,
        "error": ["type": "conflict", "code": "conflict", "message": failed]])
    }
    return Reply(status: 200, body: ["object": "orvlet.control", "id": target.completionID, "action": "reasoning_end", "success": true])
  }
}
