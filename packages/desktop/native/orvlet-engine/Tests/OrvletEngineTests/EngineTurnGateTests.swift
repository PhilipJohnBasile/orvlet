// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Turns (specs/orvlet-engine-serving.md): priorities with aging, shared turns up to capacity, and an
/// exclusive turn that waits for shared holders without being passed.
@Suite(.serialized) struct EngineTurnGateTests {
  init() { MetalLibraryAnchor.register }

  private func host() -> EngineModelHost {
    EngineModelHost(governor: EngineGovernor(observeSystem: false), options: EngineOptions())
  }

  private func waitFor(_ host: EngineModelHost, waiting count: Int) async throws {
    for _ in 0..<500 where await host.status().requestsWaiting < count { try await Task.sleep(for: .milliseconds(2)) }
    #expect(await host.status().requestsWaiting == count)
  }

  @Test func interactiveRequestsGoBeforeBackgroundOnes() async throws {
    let host = host()
    try await host.acquire()
    let order = RecordList()
    let background = Task {
      try await EngineRequestPriority.$current.withValue(.background) {
        try await host.acquire(); order.add("background"); await host.release()
      }
    }
    try await waitFor(host, waiting: 1)
    #expect(await host.status().waitingBackground == 1)
    let interactive = Task { try await host.acquire(); order.add("interactive"); await host.release() }
    try await waitFor(host, waiting: 2)
    await host.release()
    try await background.value
    try await interactive.value
    #expect(order.all == ["interactive", "background"])
  }

  @Test func aWaitingBackgroundRequestAgesAheadOfLaterInteractiveOnes() async throws {
    let host = host()
    await host.configureTurnsForTesting(sharedCapacity: 1, agingSeconds: 0.1)
    try await host.acquire()
    let order = RecordList()
    let background = Task {
      try await EngineRequestPriority.$current.withValue(.background) {
        try await host.acquire(); order.add("background"); await host.release()
      }
    }
    try await waitFor(host, waiting: 1)
    try await Task.sleep(for: .milliseconds(350))
    let interactive = Task { try await host.acquire(); order.add("interactive"); await host.release() }
    try await waitFor(host, waiting: 2)
    await host.release()
    try await background.value
    try await interactive.value
    #expect(order.all == ["background", "interactive"], "waiting three aging steps outranks one class")
  }

  @Test func sharedTurnsUpToCapacityAndExclusiveTurnsWaitWithoutBeingPassed() async throws {
    let host = host()
    await host.configureTurnsForTesting(sharedCapacity: 2)
    try await host.acquire(shared: true)
    try await host.acquire(shared: true)
    #expect(await host.status().requestsWaiting == 0, "two shared turns run together")
    let order = RecordList()
    let exclusive = Task { try await host.acquire(); order.add("exclusive"); await host.release() }
    try await waitFor(host, waiting: 1)
    // A shared request arriving now queues behind the exclusive one, although a slot is free later.
    let late = Task { try await host.acquire(shared: true); order.add("shared"); await host.release(shared: true) }
    try await waitFor(host, waiting: 2)
    await host.release(shared: true)
    try await Task.sleep(for: .milliseconds(30))
    #expect(order.all.isEmpty, "the exclusive turn still waits for the other shared holder")
    await host.release(shared: true)
    try await exclusive.value
    try await late.value
    #expect(order.all == ["exclusive", "shared"])
  }

  @Test func arrivalOrderWithinAClassAndACancelledWaiterGivesItsTurnBack() async throws {
    let host = host()
    try await host.acquire()
    let order = RecordList()
    let first = Task { try await host.acquire(); order.add("first"); await host.release() }
    try await waitFor(host, waiting: 1)
    let cancelled = Task { try await host.acquire(); order.add("cancelled"); await host.release() }
    try await waitFor(host, waiting: 2)
    let second = Task { try await host.acquire(); order.add("second"); await host.release() }
    try await waitFor(host, waiting: 3)
    cancelled.cancel()
    await host.release()
    try await first.value
    await #expect(throws: CancellationError.self) { try await cancelled.value }
    try await second.value
    #expect(order.all == ["first", "second"])
    #expect(await host.gateBusy == false, "the cancelled waiter released the turn it was given")
  }

  @Test func theServerRefusesAnInvalidPriorityAndAcceptsValidOnes() async throws {
    let token = String(repeating: "7", count: 64)
    let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-priority-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: temporary) }
    var options = EngineOptions(); options.home = temporary.path; options.stateDirectory = temporary.appendingPathComponent("state").path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = try #require(server.endpoint?.port)
    func post(_ path: String, _ body: String, priority: String? = nil) async throws -> (Int, String) {
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
      request.httpMethod = "POST"; request.timeoutInterval = 30
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      if let priority { request.setValue(priority, forHTTPHeaderField: "X-Orvlet-Priority") }
      request.httpBody = Data(body.utf8)
      let (data, response) = try await sessionData(for: request)
      return ((response as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: data, as: UTF8.self))
    }
    let chat = #""model":"none","messages":[{"role":"user","content":"hi"}]"#
    let refusedHeader = try await post("/v1/chat/completions", "{\(chat)}", priority: "urgent")
    #expect(refusedHeader.0 == 400 && refusedHeader.1.contains("X-Orvlet-Priority"), "\(refusedHeader)")
    let refusedBody = try await post("/v1/chat/completions", "{\(chat),\"priority\":\"high\"}")
    #expect(refusedBody.0 == 400 && refusedBody.1.contains("priority"), "\(refusedBody)")
    // Valid priorities pass admission on every generation route (then no model is available).
    for (path, body) in [("/v1/chat/completions", "{\(chat),\"priority\":3}"),
      ("/v1/messages", #"{"model":"none","max_tokens":8,"priority":-1,"messages":[{"role":"user","content":"hi"}]}"#),
      ("/v1/completions", #"{"model":"none","prompt":"hi","priority":1}"#),
      ("/v1/responses", #"{"model":"none","input":"hi","priority":0}"#)] {
      let answer = try await post(path, body, priority: "background")
      #expect(answer.0 == 400 && answer.1.contains("No model") && !answer.1.contains("priority"), "\(path): \(answer)")
    }
    await host.shutdown()
  }

  @Test func gatewayCallersLeaveTheOwnerASlotAndNeverBlockOthers() async throws {
    let host = host()
    await host.configureTurnsForTesting(sharedCapacity: 4)
    func take(_ caller: String?) async throws { try await EngineCallerScope.$current.withValue(caller) { try await host.acquire(shared: true) } }
    func give(_ caller: String?) async { await EngineCallerScope.$current.withValue(caller) { await host.release(shared: true) } }
    // One LAN peer takes at most 2 of the 3 gateway slots.
    try await take("lan:10.0.0.2"); try await take("lan:10.0.0.2")
    let order = RecordList()
    let third = Task { try await take("lan:10.0.0.2"); order.add("lan third") }
    try await waitFor(host, waiting: 1)
    // Another caller gets the third gateway slot; its second waits for the gateway total.
    try await take("key:k1")
    let keySecond = Task { try await take("key:k1"); order.add("key second") }
    try await waitFor(host, waiting: 2)
    // The owner is not held back by the waiting gateway requests: it gets the last slot at once.
    let owner = Task { try await take(nil); order.add("owner") }
    try await owner.value
    #expect(order.all == ["owner"])
    // A slot of the peer frees: its own waiting request goes in (still within both caps).
    await give(nil)
    await give("lan:10.0.0.2")
    try await third.value
    #expect(order.all == ["owner", "lan third"])
    #expect(await host.status().requestsWaiting == 1, "the key's second request still waits for the gateway total")
    await give("key:k1")
    try await keySecond.value
    for caller in ["lan:10.0.0.2", "lan:10.0.0.2", "key:k1"] { await give(caller) }
    #expect(await host.gateBusy == false)
  }

  @Test func backgroundTurnsLeaveABatchSlotForInteractiveOnes() async throws {
    let host = host()
    await host.configureTurnsForTesting(sharedCapacity: 3)
    func take(_ priority: EngineRequestPriority) async throws {
      try await EngineRequestPriority.$current.withValue(priority) { try await host.acquire(shared: true) }
    }
    func give(_ priority: EngineRequestPriority) async {
      await EngineRequestPriority.$current.withValue(priority) { await host.release(shared: true) }
    }
    // Background work takes two of the three slots; a third background request waits for one of them.
    try await take(.background); try await take(.background)
    let order = RecordList()
    let third = Task { try await take(.background); order.add("background third") }
    try await waitFor(host, waiting: 1)
    #expect(await host.status().waitingBackground == 1, "a third background request waits although a slot is free")
    // The waiting background request does not hold back an interactive one: it takes the free slot at once.
    try await take(.interactive)
    order.add("interactive")
    #expect(await host.status().requestsWaiting == 1)
    // A background turn ends: the waiting background request takes that slot.
    await give(.background)
    try await third.value
    #expect(order.all == ["interactive", "background third"])
    await give(.background); await give(.background); await give(.interactive)
    #expect(await host.gateBusy == false)
    // With one slot the cap does not apply.
    await host.configureTurnsForTesting(sharedCapacity: 1)
    try await take(.background)
    #expect(await host.status().requestsWaiting == 0, "with one slot a background request takes it")
    await give(.background)
    #expect(await host.gateBusy == false)
  }

  @Test func callersScopePartitionsAndOnlyTheSecretMakesACallerTrusted() {
    let owner = PromptCachePartition.forCaller(key: nil, salt: nil)
    #expect(owner == .default)
    let peer = EngineCallerScope.$current.withValue("lan:10.0.0.2") { PromptCachePartition.forCaller(key: nil, salt: nil) }
    let key = EngineCallerScope.$current.withValue("key:k1") { PromptCachePartition.forCaller(key: nil, salt: nil) }
    let keyed = EngineCallerScope.$current.withValue("key:k1") { PromptCachePartition.forCaller(key: "t", salt: nil) }
    #expect(peer != .default && key != .default && peer != key && keyed != key)
    #expect(keyed != PromptCachePartition(key: "t", salt: nil), "a gateway caller never reaches the owner's partitions")
    #expect(PromptCachePartition(id: peer.id) != nil)
    let secret = String(repeating: "s", count: 64)
    var headers = ["x-orvlet-caller": "lan:10.0.0.2", "x-orvlet-gateway-secret": secret, "x-orvlet-model-load": "never"]
    #expect(EngineCallerScope.caller(headers: headers, secret: secret) == "lan:10.0.0.2")
    headers["x-orvlet-gateway-secret"] = String(repeating: "x", count: 64)
    #expect(EngineCallerScope.caller(headers: headers, secret: secret) == "gateway", "a forged caller is only 'gateway'")
    #expect(EngineCallerScope.caller(headers: ["x-orvlet-caller": "lan:1.2.3.4"], secret: secret) == nil)
    #expect(EngineCallerScope.caller(headers: ["x-orvlet-api-key-id": "k9", "x-orvlet-gateway-secret": secret], secret: secret) == "key:k9")
  }

  @Test func priorityIsReadOnlyOnInferenceRoutesAndFromLargeBodies() async throws {
    #expect(EngineRequestPriority.readsPriority(method: "POST", path: "/v1/chat/completions/"))
    #expect(!EngineRequestPriority.readsPriority(method: "GET", path: "/v1/models"))
    #expect(!EngineRequestPriority.readsPriority(method: "POST", path: "/v1/cache/clear"))
    let big = Data(("{\"messages\":[],\"pad\":\"" + String(repeating: "a", count: 9 << 20) + "\",\"priority\":7}").utf8)
    #expect(big.count > LocalAPIRequest.maximumBodyBytes)
    #expect(try EngineRequestPriority.requested(headers: [:], body: big) == .background)
    let token = String(repeating: "7", count: 64)
    let server = LocalModelServer(responder: host(), port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    let port = try #require(server.endpoint?.port)
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/models")!)
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("urgent", forHTTPHeaderField: "X-Orvlet-Priority")
    let (_, response) = try await sessionData(for: request)
    #expect((response as? HTTPURLResponse)?.statusCode == 200, "a non-inference route ignores the priority header")
  }

  @Test func priorityFromHeadersAndBodies() throws {
    #expect(try EngineRequestPriority.requested(headers: ["x-orvlet-priority": "Background"], body: nil) == .background)
    #expect(try EngineRequestPriority.requested(headers: [:], body: Data(#"{"priority":5}"#.utf8)) == .background)
    #expect(try EngineRequestPriority.requested(headers: [:], body: Data(#"{"priority":-1}"#.utf8)) == .interactive)
    #expect(try EngineRequestPriority.requested(headers: [:], body: Data(#"{"model":"x"}"#.utf8)) == nil)
    #expect(throws: LocalAPIInputError.self) { try EngineRequestPriority.requested(headers: ["x-orvlet-priority": "urgent"], body: nil) }
    #expect(throws: LocalAPIInputError.self) { try EngineRequestPriority.requested(headers: [:], body: Data(#"{"priority":"high"}"#.utf8)) }
    #expect(throws: LocalAPIInputError.self) { try EngineRequestPriority.requested(headers: [:], body: Data(#"{"priority":1.5}"#.utf8)) }
  }
}
