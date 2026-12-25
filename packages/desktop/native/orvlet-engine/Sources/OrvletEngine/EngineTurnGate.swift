// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A request's place in line (specs/orvlet-engine-serving.md, "Priorities"): `interactive` by default,
/// `background` from `X-Orvlet-Priority: background` or a positive vLLM `priority`.
enum EngineRequestPriority: Int, Sendable, Comparable {
  case interactive = 0
  case background = 1

  static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }

  /// The priority of the request being served (set by the loopback server for each request).
  @TaskLocal static var current: EngineRequestPriority = .interactive

  static let header = "x-orvlet-priority"
  static let invalidHeaderMessage = "X-Orvlet-Priority must be interactive or background."

  /// The POST routes that take a model turn; only these read a priority (specs/orvlet-engine-serving.md).
  static let inferenceRoutes: Set<String> = [
    "/v1/chat/completions", "/v1/completions", "/v1/responses", "/v1/messages", "/api/v1/chat", "/api/chat",
    "/api/generate", "/v1/embeddings", "/api/embed", "/api/embeddings", "/v1/rerank", "/rerank", "/reranking",
    "/v1/reranking", "/v1/images/generations", "/v1/3d/generations",
    "/v1/multimodal/embeddings", "/v1/multimodal/rerank",
  ]

  /// Whether a request to `path` reads a priority (trailing slash ignored).
  static func readsPriority(method: String, path: String) -> Bool {
    guard method == "POST" else { return false }
    let route = path.count > 1 && path.hasSuffix("/") ? String(path.dropLast()) : path
    return inferenceRoutes.contains(route)
  }

  /// The header's value: nil when absent; throws when it is not interactive or background.
  static func header(_ headers: [String: String]) throws -> EngineRequestPriority? {
    guard let value = headers[header] else { return nil }
    switch value.lowercased() {
    case "interactive": return .interactive
    case "background": return .background
    default: throw LocalAPIInputError.invalid(invalidHeaderMessage)
    }
  }

  /// From the header, else vLLM's integer body field; nil when neither is given. Throws on an
  /// unknown header value or a non-integer `priority`. Any body size the route accepted is read; only
  /// a body holding the text `"priority"` is parsed for it.
  static func requested(headers: [String: String], body: Data?) throws -> EngineRequestPriority? {
    if let value = try header(headers) { return value }
    guard let body, body.range(of: Data("\"priority\"".utf8)) != nil,
      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any], let value = object["priority"],
      !(value is NSNull) else { return nil }
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue == number.doubleValue.rounded(), abs(number.doubleValue) <= 1_000_000 else {
      throw LocalAPIInputError.invalid("priority must be an integer (0 or less: interactive; more: background).")
    }
    return number.intValue > 0 ? .background : .interactive
  }
}

/// Who is calling (specs/orvlet-engine-serving.md, "Prefix sharing"): nil for the owner's loopback
/// clients, `key:<id>` for an API key of the key gateway, `lan:<address>` for a LAN peer, `gateway`
/// for gateway traffic without a verified caller. Set by the loopback server for each request.
enum EngineCallerScope {
  @TaskLocal static var current: String?

  static let header = "x-orvlet-caller"

  /// The caller a request names: the gateway's caller header only with the in-process secret, else
  /// `gateway` for a request the gateways forwarded (they always send `X-Orvlet-Model-Load: never`),
  /// else the owner (nil).
  static func caller(headers: [String: String], secret: String?) -> String? {
    let trusted = APIMCPTools.trustedHeaders(headers, secret: secret)
    let verified: Bool = {
      guard let secret, let supplied = headers[APIMCPTools.secretHeader], supplied.utf8.count == secret.utf8.count else { return false }
      return zip(supplied.utf8, secret.utf8).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }()
    if verified, let named = trusted[header], valid(named) { return named }
    if verified, let key = trusted[APIMCPTools.keyHeader], !key.isEmpty, key.utf8.count <= 64 { return "key:" + key }
    if headers[LANGateway.noLoadHeader]?.lowercased() == "never" { return "gateway" }
    return nil
  }

  static func valid(_ value: String) -> Bool {
    (value.hasPrefix("key:") || value.hasPrefix("lan:")) && (5...128).contains(value.utf8.count)
      && !value.unicodeScalars.contains { $0.value < 33 || $0.value == 127 }
  }
}

/// Who gets the engine next (specs/orvlet-engine-serving.md). Exclusive turns (loads, unloads, MLX
/// requests, a one-at-a-time model) take the engine alone; shared turns (requests for a model loaded
/// with `parallel` slots) run together up to that capacity. Waiters are served by priority, improved
/// one step per `agingSeconds` of waiting, then by arrival. The best waiter is never passed by a later
/// one that could enter while it cannot (an exclusive turn waits for the shared holders to drain, and
/// new shared turns queue behind it). Background shared turns leave one slot to interactive ones.
struct EngineTurnGate {
  struct Waiter {
    let id: UInt64
    let priority: EngineRequestPriority
    let shared: Bool
    /// The gateway caller (nil for the owner's loopback clients).
    let caller: String?
    let arrival: ContinuousClock.Instant
    let continuation: CheckedContinuation<Void, Never>
  }

  /// A waiting request's class improves one step per this many seconds (tests shorten it).
  var agingSeconds: Double = 30

  private(set) var exclusive = false
  private(set) var shared = 0
  var sharedCapacity = 1
  private(set) var waiters: [Waiter] = []
  private var nextID: UInt64 = 0

  /// Shared turns held by gateway callers, in all and per caller.
  private(set) var gatewayShared = 0
  private(set) var sharedByCaller: [String: Int] = [:]
  /// Shared turns held by background requests.
  private(set) var backgroundShared = 0

  /// Gateway callers take at most `capacity - 1` slots together (the owner keeps one), and one caller
  /// at most half of those, rounded up.
  var gatewayCapacity: Int { max(0, sharedCapacity - 1) }
  var callerCapacity: Int { max(1, (gatewayCapacity + 1) / 2) }
  /// Background requests take at most `capacity - 1` shared slots together, so an interactive turn
  /// can join a running batch at once instead of waiting for a background answer to finish.
  var backgroundCapacity: Int { max(1, sharedCapacity - 1) }

  var isIdle: Bool { !exclusive && shared == 0 }
  var hasWaiters: Bool { !waiters.isEmpty }
  var waitingBackground: Int { waiters.filter { $0.priority == .background }.count }

  private func canEnter(shared wantsShared: Bool) -> Bool {
    if exclusive { return false }
    return wantsShared ? shared < max(1, sharedCapacity) : shared == 0
  }

  /// A gateway caller over its caps waits (only for shared turns of a batched model).
  private func withinGatewayCaps(shared wantsShared: Bool, caller: String?) -> Bool {
    guard wantsShared, let caller, sharedCapacity > 1 else { return true }
    return gatewayShared < gatewayCapacity && sharedByCaller[caller, default: 0] < callerCapacity
  }

  /// A background request over the background cap waits (only for shared turns of a batched model).
  private func withinBackgroundCap(shared wantsShared: Bool, priority: EngineRequestPriority) -> Bool {
    guard wantsShared, priority == .background, sharedCapacity > 1 else { return true }
    return backgroundShared < backgroundCapacity
  }

  /// Enters at once when nobody waits and the gate allows it; otherwise the caller must wait.
  mutating func tryEnter(shared wantsShared: Bool, caller: String? = nil,
    priority: EngineRequestPriority = .interactive) -> Bool {
    guard waiters.isEmpty, canEnter(shared: wantsShared), withinGatewayCaps(shared: wantsShared, caller: caller),
      withinBackgroundCap(shared: wantsShared, priority: priority) else { return false }
    enter(shared: wantsShared, caller: caller, priority: priority)
    return true
  }

  private mutating func enter(shared wantsShared: Bool, caller: String?, priority: EngineRequestPriority) {
    guard wantsShared else { exclusive = true; return }
    shared += 1
    if let caller, sharedCapacity > 1 { gatewayShared += 1; sharedByCaller[caller, default: 0] += 1 }
    if priority == .background { backgroundShared += 1 }
  }

  @discardableResult
  mutating func enqueue(priority: EngineRequestPriority, shared wantsShared: Bool, caller: String? = nil,
    now: ContinuousClock.Instant, continuation: CheckedContinuation<Void, Never>) -> UInt64 {
    nextID += 1
    let id = nextID
    waiters.append(Waiter(id: id, priority: priority, shared: wantsShared, caller: caller, arrival: now,
      continuation: continuation))
    return id
  }

  /// Removes a cancelled queued request and admits the next eligible waiter in the same order.
  mutating func cancelWaiter(_ id: UInt64, now: ContinuousClock.Instant) -> (
    removed: CheckedContinuation<Void, Never>?, resumed: [CheckedContinuation<Void, Never>]
  ) {
    guard let index = waiters.firstIndex(where: { $0.id == id }) else { return (nil, []) }
    let removed = waiters.remove(at: index).continuation
    return (removed, admit(now: now))
  }

  /// Waiter indices in serving order: best effective priority, then earliest arrival.
  private func order(now: ContinuousClock.Instant) -> [Int] {
    let agingSeconds = max(0.001, self.agingSeconds)
    func rank(_ waiter: Waiter) -> Double {
      let waited = Double(now - waiter.arrival) / agingSeconds
      return Double(waiter.priority.rawValue) - waited.rounded(.down)
    }
    return waiters.indices.sorted { left, right in
      let (a, b) = (rank(waiters[left]), rank(waiters[right]))
      return a != b ? a < b : waiters[left].id < waiters[right].id
    }
  }

  /// Leaves a turn; returns the waiters to resume now.
  mutating func leave(shared wasShared: Bool, caller: String? = nil, priority: EngineRequestPriority = .interactive,
    now: ContinuousClock.Instant) -> [CheckedContinuation<Void, Never>] {
    leaveWithoutAdmit(shared: wasShared, caller: caller, priority: priority)
    return admit(now: now)
  }

  /// Decrements held turn counts without admitting waiting requests (used by `EngineStepScheduler`
  /// when draining a model lane ahead of a queued exclusive control turn).
  mutating func leaveWithoutAdmit(shared wasShared: Bool, caller: String? = nil, priority: EngineRequestPriority = .interactive) {
    if wasShared {
      shared = max(0, shared - 1)
      if let caller, let held = sharedByCaller[caller] {
        gatewayShared = max(0, gatewayShared - 1)
        sharedByCaller[caller] = held > 1 ? held - 1 : nil
      }
      if priority == .background { backgroundShared = max(0, backgroundShared - 1) }
    } else { exclusive = false }
  }

  /// Lets waiters in, in serving order, until one cannot enter. A waiter held back only by its gateway
  /// caps or by the background cap is skipped (it waits for a turn of its own kind to end), so it never
  /// holds back the others.
  mutating func admit(now: ContinuousClock.Instant) -> [CheckedContinuation<Void, Never>] {
    var resumed: [CheckedContinuation<Void, Never>] = []
    var admittedIDs = Set<UInt64>()
    for index in order(now: now) {
      let waiter = waiters[index]
      guard canEnter(shared: waiter.shared) else { break }
      guard withinGatewayCaps(shared: waiter.shared, caller: waiter.caller),
        withinBackgroundCap(shared: waiter.shared, priority: waiter.priority) else { continue }
      enter(shared: waiter.shared, caller: waiter.caller, priority: waiter.priority)
      admittedIDs.insert(waiter.id)
      resumed.append(waiter.continuation)
    }
    waiters.removeAll { admittedIDs.contains($0.id) }
    return resumed
  }
}

private extension Double {
  init(_ duration: Duration) {
    let parts = duration.components
    self = Double(parts.seconds) + Double(parts.attoseconds) / 1e18
  }
}
