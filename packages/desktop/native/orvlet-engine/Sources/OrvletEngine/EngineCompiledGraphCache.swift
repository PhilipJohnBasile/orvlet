// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// Engine-owned compiled MLX graphs (specs/orvlet-engine-compiled-graph-cache-row-1111.md).
///
/// A caller names a graph and supplies its unchanged reference function. On the first eligible call
/// for an exact key (graph, loaded model, device, input shapes and dtypes) the engine compiles the
/// function with `MLX.compile`, evaluates the compiled and reference outputs on the same inputs and
/// keeps the compiled function only when every output matches within the graph's tolerance. Later
/// calls with that key reuse the entry. A mismatch or compile failure is kept as a rejected entry
/// whose reason is reported, and that key runs the reference function. Ineligible calls (no loaded
/// model, a CPU default device, an unsupported dtype, memory pressure, a full reservation cap) run
/// the reference function too. Unloading a model releases only that model's entries.
final class EngineCompiledGraphCache: @unchecked Sendable {
  /// Models opt in with the `compiledGraphs` load option. The process environment
  /// `ORVLET_ENGINE_COMPILED_GRAPHS` is a test override: `1` turns them on for every MLX load, `0` off.
  static let shared = EngineCompiledGraphCache(
    override: ProcessInfo.processInfo.environment["ORVLET_ENGINE_COMPILED_GRAPHS"].flatMap { ["1": true, "0": false][$0] },
    allowsGraph: isFusionExact)

  /// The loaded model a graph belongs to: its identity and the engine instance that loaded it.
  struct Owner: Hashable, Sendable {
    let model: String
    let load: UUID
  }

  /// The model whose generation is running on this task; set by the MLX engine around generation
  /// only for a model loaded with compiled graphs.
  @TaskLocal static var owner: Owner?

  /// Whether the sampling chain on this task runs through compiled graphs.
  static var chainActive: Bool { owner != nil && shared.isEnabled }

  struct Key: Hashable, Sendable {
    let graph: String
    let owner: Owner
    let device: String
    let shapes: [[Int]]
    let dtypes: [String]
  }

  enum Outcome: String, Sendable, Equatable {
    /// A qualified compiled entry ran.
    case hit
    /// This call compiled and qualified a new entry (its output is the reference output).
    case qualified
    /// This call compiled, but the compiled output or the compilation failed; the key is rejected.
    case rejected
    /// The reference function ran; `reason` says why.
    case fallback
  }

  struct Limits: Sendable, Equatable {
    var maximumEntries = 64
    /// Accounting bound on the bytes one entry's inputs describe, summed over entries.
    var maximumReservedBytes = 256 * 1024 * 1024
    /// Shapes kept per graph and model before the oldest is invalidated.
    var maximumShapesPerGraph = 4
    var maximumElementsPerInput = 64 * 1024 * 1024
  }

  struct Counters: Sendable, Equatable {
    var hits = 0
    var qualified = 0
    var rejected = 0
    var fallbacks = 0
    var evictions = 0
    var invalidations = 0
    var released = 0
    var cancelled = 0
  }

  struct EntryView: Sendable, Equatable {
    let graph: String
    let model: String
    let device: String
    let shapes: [[Int]]
    let dtypes: [String]
    let state: String
    let reason: String?
    let hits: Int
    let reservedBytes: Int
  }

  struct Snapshot: Sendable, Equatable {
    let enabled: Bool
    let memoryPressure: UInt32
    let limits: Limits
    let reservedBytes: Int
    let pendingReservations: Int
    let counters: Counters
    let lastFallbackReason: String?
    /// Loaded models using compiled graphs.
    let models: [String]
    let entries: [EntryView]
  }

  private final class Entry {
    let compiled: (@Sendable ([MLXArray]) -> [MLXArray])?
    let reason: String?
    let bytes: Int
    var lastUse: UInt64
    var hits = 0
    init(compiled: (@Sendable ([MLXArray]) -> [MLXArray])?, reason: String?, bytes: Int, lastUse: UInt64) {
      self.compiled = compiled; self.reason = reason; self.bytes = bytes; self.lastUse = lastUse
    }
  }

  private let lock = NSLock()
  private var entries: [Key: Entry] = [:]
  /// A key being qualified. `id` identifies the request that reserved it, so a request whose
  /// reservation was dropped never consumes a later request's reservation for the same key.
  private struct Reservation { let bytes: Int; let id: UInt64 }
  private var pending: [Key: Reservation] = [:]
  private var nextReservation: UInt64 = 0
  /// Why a reservation was dropped before its qualification ended (pressure or off); unload is the default.
  private var droppedReasons: [UInt64: String] = [:]
  private var clock: UInt64 = 0
  private var counters = Counters()
  private var lastFallbackReason: String?
  private var pressure: UInt32 = 0
  private var limits: Limits
  private var enabled = true

  /// Memory pressure arrives from `EngineGovernor.record`, which `NativeResourceMonitor` calls on
  /// every macOS pressure, thermal or power observation.
  /// Production graphs: only graphs whose operations MLX's kernel fusion cannot round differently from
  /// the op-by-op reference (gather, scatter, select and a single add or subtract per element). A graph
  /// with a multiply-add, a division or a transcendental can qualify on one input and diverge on a later
  /// one (observed on a real model), so it is never compiled.
  static func isFusionExact(_ graph: String) -> Bool {
    graph == EngineLogitRulesProcessor.biasGraph || graph.hasPrefix("sampling.penalties.presence.")
  }

  private let allowsGraph: @Sendable (String) -> Bool

  init(limits: Limits = Limits(), enabled: Bool = true, override: Bool? = nil,
    allowsGraph: @escaping @Sendable (String) -> Bool = { _ in true }) {
    self.allowsGraph = allowsGraph
    self.limits = limits
    self.enabled = enabled && override != false
    self.override = override
  }

  /// The process test override, nil when unset.
  let override: Bool?
  private var models: Set<Owner> = []

  /// Whether a model loaded with `loadOption` uses compiled graphs.
  func allows(loadOption: Bool) -> Bool { isEnabled && (override ?? loadOption) }

  /// A loaded model that uses compiled graphs (reported until `release(owner:)`).
  func register(owner: Owner) { lock.withLock { _ = models.insert(owner) } }

  /// The default device's kind and the Metal GPU architecture, read once.
  private static let gpuArchitecture: String = GPU.deviceInfo().architecture

  static func deviceKey(_ device: Device = Device.defaultDevice()) -> (key: String, gpu: Bool) {
    switch device.deviceType {
    case .gpu: return ("gpu:\(gpuArchitecture)", true)
    case .cpu: return ("cpu", false)
    default: return ("unknown", false)
    }
  }

  static let supportedDTypes: Set<DType> = [.float32, .float16, .bfloat16]
  /// Later inputs may also be token ids, counts or PRNG keys.
  static let supportedAuxiliaryDTypes: Set<DType> = [.float32, .float16, .bfloat16, .int32, .uint32]

  /// Runs `graph` on `inputs` through the cache. `reference` is the unchanged uncompiled function;
  /// it must be pure (no captured mutable state), because the compiled form is reused for the key.
  func run(_ graph: String, inputs: [MLXArray], rtol: Double = 0, atol: Double = 0,
    reference: @escaping @Sendable ([MLXArray]) -> [MLXArray]) -> (outputs: [MLXArray], outcome: Outcome, reason: String?) {
    func fallback(_ reason: String) -> (outputs: [MLXArray], outcome: Outcome, reason: String?) {
      lock.withLock { counters.fallbacks += 1; lastFallbackReason = reason }
      return (reference(inputs), .fallback, reason)
    }
    guard allowsGraph(graph) else { return fallback("This graph is not fusion-exact, so it is not compiled.") }
    guard let owner = Self.owner else { return fallback("No loaded model owns this graph.") }
    let device = Self.deviceKey()
    guard device.gpu else { return fallback("The default MLX device is not the Apple Silicon GPU.") }
    guard let first = inputs.first, Self.supportedDTypes.contains(first.dtype),
      inputs.dropFirst().allSatisfy({ Self.supportedAuxiliaryDTypes.contains($0.dtype) }) else {
      return fallback("Only float32, float16 and bfloat16 graphs (with int32 or uint32 auxiliary inputs) are compiled.")
    }
    guard inputs.allSatisfy({ $0.size > 0 && $0.size <= limits.maximumElementsPerInput }) else {
      return fallback("An input is empty or larger than the compiled-graph element limit.")
    }
    let key = Key(graph: graph, owner: owner, device: device.key, shapes: inputs.map(\.shape),
      dtypes: inputs.map { String(describing: $0.dtype) })
    let bytes = inputs.reduce(0) { $0 + $1.nbytes }

    enum Plan { case use(Entry), compile(UInt64), refuse(String) }
    let plan: Plan = lock.withLock {
      guard enabled else { return .refuse("Compiled graphs are disabled.") }
      if let entry = entries[key] {
        clock += 1; entry.lastUse = clock
        return .use(entry)
      }
      guard pressure == 0 else { return .refuse("macOS reports memory pressure; no new graph is compiled.") }
      guard pending[key] == nil else { return .refuse("This graph is being qualified by another request.") }
      guard bytes <= limits.maximumReservedBytes else { return .refuse("This graph's inputs exceed the compiled-graph reservation cap.") }
      invalidateStaleKeys(for: key)
      while !entries.isEmpty, entries.count + pending.count >= limits.maximumEntries
        || reserved() + bytes > limits.maximumReservedBytes {
        evictLeastRecentlyUsed()
      }
      guard entries.count + pending.count < limits.maximumEntries, reserved() + bytes <= limits.maximumReservedBytes else {
        return .refuse("The compiled-graph reservation cap is held by graphs being qualified.")
      }
      nextReservation += 1
      pending[key] = Reservation(bytes: bytes, id: nextReservation)
      return .compile(nextReservation)
    }

    switch plan {
    case .refuse(let reason):
      return fallback(reason)
    case .use(let entry):
      guard let compiled = entry.compiled else {
        return fallback(entry.reason ?? "This graph was rejected.")
      }
      let outputs = compiled(inputs)
      lock.withLock { entry.hits += 1; counters.hits += 1 }
      return (outputs, .hit, nil)
    case .compile(let reservation):
      return qualify(key, reservation: reservation, bytes: bytes, inputs: inputs, rtol: rtol, atol: atol, reference: reference)
    }
  }

  private func qualify(_ key: Key, reservation: UInt64, bytes: Int, inputs: [MLXArray], rtol: Double, atol: Double,
    reference: @escaping @Sendable ([MLXArray]) -> [MLXArray]) -> (outputs: [MLXArray], outcome: Outcome, reason: String?) {
    let expected = reference(inputs)
    eval(expected)
    let function = compile(shapeless: false, reference)
    var reason: String?
    do {
      let actual = try withError { function(inputs) }
      if actual.count != expected.count {
        reason = "The compiled graph returned \(actual.count) outputs; the reference returned \(expected.count)."
      } else {
        try withError { eval(actual) }
        for (index, (lhs, rhs)) in zip(actual, expected).enumerated() {
          guard lhs.shape == rhs.shape, lhs.dtype == rhs.dtype else {
            reason = "Compiled output \(index) has a different shape or dtype than the reference."
            break
          }
          let close = try withError { allClose(lhs, rhs, rtol: rtol, atol: atol, equalNaN: true).item(Bool.self) }
          guard close else {
            reason = "Compiled output \(index) differs from the reference beyond rtol \(rtol), atol \(atol)."
            break
          }
        }
      }
    } catch {
      reason = "MLX could not compile this graph: \(String(describing: error).prefix(240))"
    }
    if Task.isCancelled {
      // The request ended while qualifying: release the reservation, keep nothing.
      lock.withLock {
        if pending[key]?.id == reservation { pending[key] = nil }
        droppedReasons[reservation] = nil
        counters.cancelled += 1
      }
      return (expected, .fallback, "The request was cancelled while its graph was qualified.")
    }
    return lock.withLock {
      // Unload, a pressure event or switching the cache off drops the reservation; nothing is kept.
      // The pressure and enabled checks also refuse a store if a reservation ever survived them.
      let held = pending[key]?.id == reservation
      if held { pending[key] = nil }
      guard held, pressure == 0, enabled else {
        counters.cancelled += 1
        let reason = droppedReasons.removeValue(forKey: reservation)
          ?? (pressure != 0 ? Self.pressureDuringQualification : !enabled ? Self.disabledDuringQualification
            : "The model was unloaded while its graph was qualified.")
        lastFallbackReason = reason
        return (expected, .fallback, reason)
      }
      clock += 1
      if let reason {
        entries[key] = Entry(compiled: nil, reason: reason, bytes: 0, lastUse: clock)
        counters.rejected += 1
        lastFallbackReason = reason
        return (expected, .rejected, reason)
      }
      entries[key] = Entry(compiled: function, reason: nil, bytes: bytes, lastUse: clock)
      counters.qualified += 1
      return (expected, .qualified, nil)
    }
  }

  // MARK: Ownership (lock held)

  private func reserved() -> Int {
    entries.values.reduce(0) { $0 + $1.bytes } + pending.values.reduce(0) { $0 + $1.bytes }
  }

  /// A key for another device, or the oldest shape beyond the per-graph bound, is invalidated.
  private func invalidateStaleKeys(for key: Key) {
    let siblings = entries.filter { $0.key.graph == key.graph && $0.key.owner == key.owner }
    for (other, _) in siblings where other.device != key.device {
      entries[other] = nil; counters.invalidations += 1
    }
    let sameDevice = siblings.filter { $0.key.device == key.device }.sorted { $0.value.lastUse < $1.value.lastUse }
    if sameDevice.count >= limits.maximumShapesPerGraph {
      for (other, _) in sameDevice.prefix(sameDevice.count - limits.maximumShapesPerGraph + 1) {
        entries[other] = nil; counters.invalidations += 1
      }
    }
  }

  private func evictLeastRecentlyUsed() {
    guard let oldest = entries.min(by: { $0.value.lastUse < $1.value.lastUse })?.key else { return }
    entries[oldest] = nil
    counters.evictions += 1
  }

  // MARK: Lifecycle

  /// Releases every entry and pending reservation one loaded model owns; other models keep theirs.
  @discardableResult
  func release(owner: Owner) -> Int {
    lock.withLock {
      models.remove(owner)
      let owned = entries.keys.filter { $0.owner == owner }
      for key in owned { entries[key] = nil }
      let reservations = pending.keys.filter { $0.owner == owner }
      for key in reservations { pending[key] = nil }
      counters.released += owned.count + reservations.count
      return owned.count + reservations.count
    }
  }

  /// Warning or critical pressure releases every entry and stops new compilation until normal.
  func recordPressure(_ level: UInt32) {
    lock.withLock {
      pressure = level
      guard level > 0 else { return }
      counters.released += entries.count
      entries.removeAll()
      // A graph being qualified when pressure arrives is never stored, even if pressure is back to
      // normal when its qualification ends.
      dropPending(reason: Self.pressureDuringQualification)
    }
  }

  static let pressureDuringQualification = "macOS reported memory pressure while this graph was qualified."
  static let disabledDuringQualification = "Compiled graphs were turned off while this graph was qualified."

  /// Lock held: releases every reservation being qualified and remembers why for its request.
  private func dropPending(reason: String) {
    for reservation in pending.values { droppedReasons[reservation.id] = reason }
    pending.removeAll()
  }

  /// Off: callers keep their pinned (uncompiled) implementation instead of these graphs.
  var isEnabled: Bool { lock.withLock { enabled } }

  func setEnabled(_ value: Bool) {
    lock.withLock {
      enabled = value
      if !value {
        counters.released += entries.count; entries.removeAll()
        dropPending(reason: Self.disabledDuringQualification)
      }
    }
  }

  func snapshot() -> Snapshot {
    lock.withLock {
      Snapshot(enabled: enabled, memoryPressure: pressure, limits: limits, reservedBytes: reserved(),
        pendingReservations: pending.count, counters: counters, lastFallbackReason: lastFallbackReason,
        models: models.map(\.model).sorted(),
        entries: entries.sorted { $0.value.lastUse < $1.value.lastUse }.map { key, entry in
          EntryView(graph: key.graph, model: key.owner.model, device: key.device, shapes: key.shapes, dtypes: key.dtypes,
            state: entry.compiled == nil ? "rejected" : "qualified", reason: entry.reason, hits: entry.hits,
            reservedBytes: entry.bytes)
        })
    }
  }

  /// The loopback reply for `GET /orvlet/cache/graphs`: model ids, never prompts or values.
  var json: [String: Any] {
    let value = snapshot()
    return [
      "object": "orvlet.compiled_graph_cache",
      "enabled": value.enabled,
      "default": "off",
      "override": override.map { $0 ? "on" : "off" } as Any? ?? NSNull(),
      "models": value.models,
      "memory_pressure": Int(value.memoryPressure),
      "limits": ["max_entries": value.limits.maximumEntries, "max_reserved_bytes": value.limits.maximumReservedBytes,
        "max_shapes_per_graph": value.limits.maximumShapesPerGraph],
      "reserved_bytes": value.reservedBytes,
      "pending_reservations": value.pendingReservations,
      "counters": ["hits": value.counters.hits, "qualified": value.counters.qualified, "rejected": value.counters.rejected,
        "fallbacks": value.counters.fallbacks, "evictions": value.counters.evictions,
        "invalidations": value.counters.invalidations, "released": value.counters.released,
        "cancelled": value.counters.cancelled],
      "last_fallback_reason": value.lastFallbackReason as Any? ?? NSNull(),
      "entries": value.entries.map { entry -> [String: Any] in
        ["graph": entry.graph, "model": entry.model, "device": entry.device, "shapes": entry.shapes, "dtypes": entry.dtypes,
          "state": entry.state, "reason": entry.reason as Any? ?? NSNull(), "hits": entry.hits,
          "reserved_bytes": entry.reservedBytes]
      },
    ]
  }

  /// Tests only: replace the limits and drop everything.
  func resetForTesting(limits: Limits = Limits()) {
    lock.withLock {
      self.limits = limits
      entries.removeAll(); pending.removeAll(); droppedReasons.removeAll(); models.removeAll()
      counters = Counters(); lastFallbackReason = nil; pressure = 0; enabled = true
    }
  }
}
