// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// CPU index handles scoped by a Local Host workspace capability and a canonical target.
final class WorkspaceFIMIndexes: @unchecked Sendable {
  private struct Entry {
    let index: NativeFIMRetriever.Index
    var files: [String: String]
  }

  private struct Key: Hashable { let owner: String; let target: String }
  private let lock = NSLock()
  private var entries = [Key: Entry]()
  private var recent = [Key]()
  private let capacity = 32

  enum Invalid: Error { case snapshot }

  func header(snapshot: Any, prefix: String, suffix: String) throws -> LocalFIMWorkspaceHeader {
    guard let body = snapshot as? [String: Any], Set(body.keys).isSubset(of: ["owner", "target", "files", "repo"]),
      body["repo"] == nil || body["repo"] as? String == "workspace",
      let owner = body["owner"] as? String, owner.utf8.count == 64,
      owner.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
      let target = body["target"] as? String, Self.validPath(target),
      let files = body["files"] as? [String: String], files.count <= 2,
      files.allSatisfy({ Self.validPath($0.key) && $0.key != target && $0.value.utf8.count <= 768 })
    else { throw Invalid.snapshot }

    let repo = body["repo"] as? String ?? "workspace"
    let snapshotParts = [owner, repo, target] + files.keys.sorted().flatMap { [$0, files[$0]!] }
    let digest = SHA256.hash(data: try JSONEncoder().encode(snapshotParts))
    let identity = digest.map { String(format: "%02x", $0) }.joined()
    func header(_ siblings: [NativeFIMRetriever.Sibling]) -> LocalFIMWorkspaceHeader {
      LocalFIMWorkspaceHeader(repo: repo, target: target, siblings: siblings, identity: identity)
    }
    let key = Key(owner: owner, target: target)
    return lock.withLock {
      recent.removeAll { $0 == key }
      guard !files.isEmpty else { entries[key] = nil; return header([]) }
      do {
        var entry = try entries[key] ?? Entry(index: .init(targetPath: target, visiblePrefix: prefix), files: [:])
        var changes = [String: String?]()
        for path in entry.files.keys where files[path] == nil { changes.updateValue(nil, forKey: path) }
        for (path, text) in files where entry.files[path] != text { changes[path] = text }
        if !changes.isEmpty { try entry.index.update(changes) }
        entry.files = files
        entries[key] = entry
        recent.append(key)
        if recent.count > capacity { entries[recent.removeFirst()] = nil }
        let ranked = try entry.index.retrieve(prefix: prefix, suffix: suffix, options: .init(
          maxSiblings: 2, tokenizerDialect: .qwen25Coder
        ))
        return header(ranked.status == "ok" ? Array(ranked.siblingPairs.prefix(2)) : [])
      } catch {
        entries[key] = nil
        recent.removeAll { $0 == key }
        return header([])
      }
    }
  }

  private static func validPath(_ path: String) -> Bool {
    !path.isEmpty && path.utf8.count <= 4096 && !path.contains("\\") &&
      !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) &&
      NativeFIMRetriever.neutralizeUserText(path) == path &&
      path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
  }
}
