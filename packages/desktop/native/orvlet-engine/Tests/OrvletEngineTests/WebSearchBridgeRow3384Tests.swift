// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for rows 3384/3388,
// mirroring the shared TypeScript reference in
// `packages/shared/src/wave-a/websearch-bridge-and-live-switch.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct WebSearchBridgeRow3384Tests {
  private func policy(_ backend: WebSearchBackend3384 = .searxng) -> SearchPolicy3384 {
    .init(localModel: true, optedIn: true, airGapped: false, backend: backend)
  }

  @Test func searchToolAdmitsOnceAndEnforcesBudget() throws {
    let tool = try LocalWebSearchTool3384(policy: policy(), declaration: .init(maxUses: 1, allowedDomains: nil, blockedDomains: nil))
    let use = SearchUse3384(type: "tool_use", name: "web_search", id: "call-1", query: "orvlet")
    let request = try tool.admit(currentPolicy: policy(), use: use)
    #expect(request.name == "WebSearch" && request.serverUse.type == "server_tool_use")
    #expect(throws: CoreFailure.self) { _ = try tool.admit(currentPolicy: policy(), use: use) }
    #expect(throws: CoreFailure.self) {
      _ = try tool.admit(currentPolicy: policy(.brave),
                         use: .init(type: "tool_use", name: "web_search", id: "call-2", query: "other"))
    }
  }

  @Test func translateFiltersBlockedDomainsAndSeals() throws {
    let tool = try LocalWebSearchTool3384(policy: policy(),
                                          declaration: .init(maxUses: nil, allowedDomains: nil, blockedDomains: ["blocked.example"]))
    let request = try tool.admit(currentPolicy: policy(),
                                 use: .init(type: "tool_use", name: "web_search", id: "call-1", query: "orvlet"))
    let output = SearchOutput3384(query: "orvlet", results: [
      .init(url: "https://good.example/a", title: "Good", snippet: nil, pageAge: nil),
      .init(url: "https://blocked.example/a", title: "Bad", snippet: nil, pageAge: nil),
    ])
    let translated = try translateWebSearchResponse3384(request: request, toolUseId: "call-1", output: output) { "sealed:\($0.url)" }
    #expect(translated.serverResult.content.count == 1)
    #expect(translated.serverResult.content[0].encryptedContent == "sealed:https://good.example/a")
    #expect(throws: CoreFailure.self) {
      _ = try translateWebSearchResponse3384(request: request, toolUseId: "other", output: output) { _ in "x" }
    }
  }

  @Test func pageFetchPinsPublicAndRejectsPrivate() throws {
    #expect(try planPageFetch3384(raw: "https://example.com/a", hostname: "example.com",
                                   addresses: ["93.184.216.34"]) == .direct(url: "https://example.com/a", pinnedAddresses: ["93.184.216.34"]))
    #expect(throws: CoreFailure.self) {
      _ = try planPageFetch3384(raw: "https://example.com/a", hostname: "example.com", addresses: ["10.0.0.5"])
    }
    #expect(throws: CoreFailure.self) {
      _ = try planPageFetch3384(raw: "https://example.com/a", hostname: "other.example", addresses: ["93.184.216.34"])
    }
    let proxy = FakeIpMapping3384(proxyId: "proxy-1", hostname: "example.com",
                                  fakeAddresses: ["198.18.0.7"], enforcesPublicUpstream: true)
    #expect(try planPageFetch3384(raw: "https://example.com/a", hostname: "example.com",
                                   addresses: ["198.18.0.7"], proxy: proxy)
            == .proxy(url: "https://example.com/a", proxyId: "proxy-1"))
  }

  @Test func liveRouteSwitchesOnlyWithinCatalog() throws {
    let initial = LocalModelTarget3384(modelId: "model-a", endpoint: "http://127.0.0.1:11434/v1", headers: [:])
    let alternative = LocalModelTarget3384(modelId: "model-b", endpoint: "http://127.0.0.1:11434/v1", headers: [:])
    let route = try LiveLocalModelRoute3384(initial: initial, alternatives: [alternative])
    #expect(try route.beginTurn(alias: "orvlet-local").modelId == "model-a")
    #expect(try route.switchTo(alternative, expectedRevision: 0) == .init(alias: "orvlet-local", modelId: "model-b", revision: 1))
    #expect(throws: CoreFailure.self) { _ = try route.switchTo(initial, expectedRevision: 0) }
    #expect(throws: CoreFailure.self) {
      _ = try LiveLocalModelRoute3384(initial: .init(modelId: "m", endpoint: "http://example.com/v1", headers: [:]))
    }
  }

  @Test func claudeEnvAndPrefixRestoreQueue() throws {
    #expect(claudeSessionEnvironment3384(["A": "1"], localClaudeCode: true)["CLAUDE_CODE_AUTO_MODE_SERVER"] == "0")
    #expect(claudeSessionEnvironment3384(["A": "1"], localClaudeCode: false)["CLAUDE_CODE_AUTO_MODE_SERVER"] == nil)
    let queue = try PrefixRestoreQueue3384(targetStream: "stream-1")
    let lease = try queue.enqueue(job: "job-1")
    #expect(try queue.acquire(stream: "stream-1") === lease)
    #expect(try queue.acquire(stream: "stream-1") == nil)
    try queue.acknowledge(lease: lease, stream: "stream-1", phase: "reconstruct")
    try queue.acknowledge(lease: lease, stream: "stream-1", phase: "bind")
    #expect(throws: CoreFailure.self) { _ = try PrefixRestoreQueue3384(targetStream: "default") }
  }
}
