// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

/// specs/orvlet-engine-user-directories.md: an isolated home never writes the account's caches.
@Suite("Engine user directories")
struct EngineUserDirectoriesTests {
  /// The account's real caches folder, which Foundation resolves without `HOME`.
  private static let accountCaches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    .standardizedFileURL

  private static func isolatedHome(_ label: String) throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-user-dirs-\(label)-\(UUID().uuidString)", isDirectory: true)
      .resolvingSymlinksInPath()
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private static func isInside(_ child: URL, _ parent: URL) -> Bool {
    child.standardizedFileURL.path.hasPrefix(parent.standardizedFileURL.path + "/")
  }

  @Test func homeFollowsConfiguredHomeThenHOME() {
    #expect(EngineUserDirectories.home(configured: "/iso/a", environment: ["HOME": "/iso/b"]).path == "/iso/a")
    #expect(EngineUserDirectories.home(configured: nil, environment: ["HOME": "/iso/b"]).path == "/iso/b")
    #expect(EngineUserDirectories.home(configured: "  ", environment: ["HOME": "/iso/b"]).path == "/iso/b")
    #expect(EngineUserDirectories.caches(configured: nil, environment: ["HOME": "/iso/b"]).path == "/iso/b/Library/Caches")
    // A missing or relative HOME falls back to the account's home, Foundation's default.
    let account = URL(fileURLWithPath: NSHomeDirectory()).standardizedFileURL.path
    #expect(EngineUserDirectories.home(configured: nil, environment: [:]).path == account)
    #expect(EngineUserDirectories.home(configured: nil, environment: ["HOME": "relative"]).path == account)
  }

  @Test func defaultMatchesFoundationWhenHOMEIsTheAccountHome() {
    let account = NSHomeDirectory()
    #expect(EngineUserDirectories.caches(configured: nil, environment: ["HOME": account]) == Self.accountCaches)
  }

  @Test func isolatedHomeIdentityCacheNeverWritesAccountCaches() throws {
    let realFile = Self.accountCaches.appendingPathComponent(LocalMLXIdentityCache.relativePath)
    let home = try Self.isolatedHome("env")
    let otherHome = try Self.isolatedHome("configured")
    defer {
      try? FileManager.default.removeItem(at: home)
      try? FileManager.default.removeItem(at: otherHome)
    }
    let key = "isolation-\(UUID().uuidString)"

    // Resolved from the process environment, as `LocalMLXIdentityCache.shared` is at startup.
    let cache = LocalMLXIdentityCache(caches: EngineUserDirectories.caches(environment: ["HOME": home.path]))
    #expect(Self.isInside(cache.fileURL, home))
    #expect(!Self.isInside(cache.fileURL, Self.accountCaches))
    cache.store(key, identity: "digest-a")
    let written = home.appendingPathComponent("Library/Caches/" + LocalMLXIdentityCache.relativePath)
    let decoded = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: written))
    #expect(decoded[key] == "digest-a")
    #expect(LocalMLXIdentityCache(caches: home.appendingPathComponent("Library/Caches")).lookup(key) == "digest-a")

    // The engine's configured home moves the cache; nothing is copied from the previous home.
    cache.use(home: otherHome.path)
    #expect(Self.isInside(cache.fileURL, otherHome))
    #expect(cache.lookup(key) == nil)
    cache.store(key, identity: "digest-b")
    #expect(FileManager.default.fileExists(atPath: cache.fileURL.path))

    // The account's real file, if it exists, never received this test's unique key. (Its bytes are
    // not compared: another engine on the machine may legitimately rewrite it meanwhile.)
    if let realAfter = try? Data(contentsOf: realFile) {
      #expect(!String(decoding: realAfter, as: UTF8.self).contains(key))
    }
  }
}
