// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// A weakly indexed, per-branch snapshot owned by `NativePromptReuse`.
///
/// The tree must not extend the lifetime of KV arrays or their governor lease. The owning
/// partition cache keeps this object alive; taking, evicting or clearing that cache releases it
/// unless a lookup is already copying the prefix for an admitted request.
final class SharedPromptCacheCandidate: @unchecked Sendable {
  let identity: String
  let partition: PromptCachePartition
  let tokens: [Int]
  let cache: [KVCache]
  let boundary: NativePromptBoundaryRow?
  let lease: NativeMemoryLease

  init(
    identity: String, partition: PromptCachePartition, tokens: [Int], cache: [KVCache],
    boundary: NativePromptBoundaryRow?, lease: NativeMemoryLease
  ) {
    self.identity = identity
    self.partition = partition
    self.tokens = tokens
    self.cache = cache
    self.boundary = boundary
    self.lease = lease
  }
}

/// A small owner-local radix tree over retained prompt-cache branches.
///
/// Leaf payloads are weak references into each partition's `NativePromptReuse` entry. A lookup
/// takes an immutable KV copy and returns only a schedule-proved common prefix. The model gate
/// owns forward mutation. The cache owner serializes snapshot publication/installation; this lock
/// protects only the weak index and clear epochs.
final class SharedPromptPrefixTree: @unchecked Sendable {
  static let maximumBranches = NativePromptReuse.maximumEntries

  struct Admission: Sendable {
    fileprivate let partition: PromptCachePartition
    fileprivate let ownerLocal: Bool
    fileprivate let clearAllEpoch: UInt64
    fileprivate let partitionEpoch: UInt64
  }

  private struct BranchKey: Hashable {
    let identity: String
    let partition: PromptCachePartition
  }

  private final class WeakCandidate {
    weak var value: SharedPromptCacheCandidate?
    init(_ value: SharedPromptCacheCandidate?) { self.value = value }
  }

  private final class Node {
    var edge: [Int]
    var children: [Int: Node] = [:]
    var branches: Set<BranchKey> = []

    init(edge: [Int] = []) {
      self.edge = edge
    }
  }

  private struct Branch {
    let tokens: [Int]
    let main: WeakCandidate
    let draft: WeakCandidate?
    let partitionEpoch: UInt64
    var lastUsed: UInt64
  }

  private struct Choice {
    let key: BranchKey
    let main: SharedPromptCacheCandidate
    let draft: SharedPromptCacheCandidate?
    let matchedTokens: Int
    let partitionEpoch: UInt64
    let lastUsed: UInt64
  }

  private let lock = NSLock()
  private var roots: [String: Node] = [:]
  private var branches: [BranchKey: Branch] = [:]
  private var clearAllEpoch: UInt64 = 0
  private var partitionEpochs: [PromptCachePartition: UInt64] = [:]
  private var nextEpoch: UInt64 = 0
  private var accessClock: UInt64 = 0

  func begin(partition: PromptCachePartition, ownerLocal: Bool) -> Admission {
    lock.withLock {
      Admission(
        partition: partition, ownerLocal: ownerLocal, clearAllEpoch: clearAllEpoch,
        partitionEpoch: partitionEpochs[partition, default: 0])
    }
  }

  /// Detaches a branch before its private cache is taken and mutated. This is not a user clear and
  /// does not advance the epoch; a successful replacement cache can be indexed afterward.
  func detach(_ partition: PromptCachePartition) {
    lock.withLock {
      for key in branches.keys.filter({ $0.partition == partition }) { removeLocked(key) }
    }
  }

  /// Records one successfully retained main cache and, when applicable, its speculative partner.
  /// Candidate objects remain owned by the private partition stores; this tree owns only weak
  /// references and bounded token-path metadata.
  @discardableResult
  func publish(
    _ admission: Admission, identity: String, partition: PromptCachePartition,
    main: SharedPromptCacheCandidate?, draft: SharedPromptCacheCandidate? = nil
  ) -> Bool {
    lock.withLock {
      compactStaleLocked()
      guard admission.ownerLocal, admission.partition == partition,
        admission.clearAllEpoch == clearAllEpoch,
        admission.partitionEpoch == partitionEpochs[partition, default: 0],
        let main, main.identity == identity, main.partition == partition,
        main.boundary != nil, !main.tokens.isEmpty, !main.cache.isEmpty,
        main.cache.allSatisfy({ $0.offset == main.tokens.count }), canTrimPromptCache(main.cache)
      else { return false }
      if let draft {
        guard draft.identity == identity, draft.partition == partition, draft.tokens == main.tokens,
          draft.boundary != nil, !draft.cache.isEmpty,
          draft.cache.allSatisfy({ $0.offset == draft.tokens.count }),
          canTrimPromptCache(draft.cache)
        else { return false }
      }
      let key = BranchKey(identity: identity, partition: partition)
      removeLocked(key)
      insertLocked(key, identity: identity, tokens: main.tokens)
      accessClock &+= 1
      branches[key] = Branch(
        tokens: main.tokens, main: WeakCandidate(main), draft: draft.map { WeakCandidate($0) },
        partitionEpoch: admission.partitionEpoch, lastUsed: accessClock)
      while branches.count > Self.maximumBranches {
        guard
          let oldest = branches.min(by: {
            if $0.value.lastUsed == $1.value.lastUsed {
              return $0.key.partition.id < $1.key.partition.id
            }
            return $0.value.lastUsed < $1.value.lastUsed
          })?.key
        else { break }
        removeLocked(oldest)
      }
      return branches[key] != nil
    }
  }

  func take(
    _ admission: Admission, identity: String, partition: PromptCachePartition,
    prompt: [Int], schedule: NativePromptSchedule?
  ) -> NativePromptReuse.Prefix? {
    guard let choice = choice(admission, identity: identity, partition: partition, prompt: prompt)
    else { return nil }
    guard
      let prefix = Self.compatiblePrefix(
        source: choice.main, prompt: prompt, matchedTokens: choice.matchedTokens,
        schedule: schedule),
      let cache = Self.copyPrefix(
        choice.main.cache, sourceTokens: choice.main.tokens.count, prefixTokens: prefix.tokens)
    else { return nil }
    guard accept(choice, admission: admission) else { return nil }
    return NativePromptReuse.Prefix(cache: cache, tokens: prefix.tokens, boundary: prefix.boundary)
  }

  func takePaired(
    _ admission: Admission, identity: String, partition: PromptCachePartition,
    prompt: [Int], mainSchedule: NativePromptSchedule?, draftSchedule: NativePromptSchedule?
  ) -> NativePromptReuse.PairedPrefix? {
    guard let choice = choice(admission, identity: identity, partition: partition, prompt: prompt),
      let draftSource = choice.draft,
      let mainPrefix = Self.compatiblePrefix(
        source: choice.main, prompt: prompt, matchedTokens: choice.matchedTokens,
        schedule: mainSchedule),
      let draftPrefix = Self.compatiblePrefix(
        source: draftSource, prompt: prompt, matchedTokens: choice.matchedTokens,
        schedule: draftSchedule),
      mainPrefix.tokens == draftPrefix.tokens,
      (mainPrefix.boundary == nil) == (draftPrefix.boundary == nil),
      let mainCache = Self.copyPrefix(
        choice.main.cache, sourceTokens: choice.main.tokens.count, prefixTokens: mainPrefix.tokens),
      let draftCache = Self.copyPrefix(
        draftSource.cache, sourceTokens: draftSource.tokens.count, prefixTokens: draftPrefix.tokens)
    else { return nil }
    guard accept(choice, admission: admission) else { return nil }
    return NativePromptReuse.PairedPrefix(
      main: mainCache, draft: draftCache,
      mainBoundary: mainPrefix.boundary, draftBoundary: draftPrefix.boundary,
      tokens: mainPrefix.tokens)
  }

  func clear(_ partition: PromptCachePartition) {
    lock.withLock {
      nextEpoch &+= 1
      partitionEpochs[partition] = nextEpoch
      for key in branches.keys.filter({ $0.partition == partition }) { removeLocked(key) }
    }
  }

  func clear() {
    lock.withLock {
      nextEpoch &+= 1
      clearAllEpoch = nextEpoch
      roots.removeAll()
      branches.removeAll()
    }
  }

  var branchCount: Int {
    lock.withLock {
      compactStaleLocked()
      return branches.count
    }
  }

  var nodeCount: Int {
    lock.withLock {
      compactStaleLocked()
      var total = 0
      for root in roots.values {
        total += Self.countNodes(below: root)
      }
      return total
    }
  }

  private func insertLocked(_ key: BranchKey, identity: String, tokens: [Int]) {
    let root = roots[identity] ?? Node()
    roots[identity] = root
    var node = root
    var index = 0
    while index < tokens.count {
      let first = tokens[index]
      guard let child = node.children[first] else {
        let leaf = Node(edge: Array(tokens[index...]))
        leaf.branches.insert(key)
        node.children[first] = leaf
        return
      }
      let remaining = tokens.count - index
      let limit = min(child.edge.count, remaining)
      var common = 1
      while common < limit, child.edge[common] == tokens[index + common] {
        common += 1
      }
      if common == child.edge.count {
        index += common
        node = child
        if index == tokens.count {
          node.branches.insert(key)
          return
        }
      } else {
        let split = Node(edge: Array(child.edge[0..<common]))
        child.edge = Array(child.edge[common...])
        split.children[child.edge[0]] = child
        node.children[first] = split
        index += common
        if index == tokens.count {
          split.branches.insert(key)
        } else {
          let leaf = Node(edge: Array(tokens[index...]))
          leaf.branches.insert(key)
          split.children[leaf.edge[0]] = leaf
        }
        return
      }
    }
  }

  private func choice(
    _ admission: Admission, identity: String, partition: PromptCachePartition,
    prompt: [Int]
  ) -> Choice? {
    guard admission.ownerLocal, admission.partition == partition, !prompt.isEmpty else {
      return nil
    }
    return lock.withLock {
      compactStaleLocked()
      guard admission.clearAllEpoch == clearAllEpoch,
        admission.partitionEpoch == partitionEpochs[partition, default: 0],
        let root = roots[identity]
      else { return nil }
      let key = BranchKey(identity: identity, partition: partition)
      guard let branch = branches[key] else { return nil }
      guard branch.partitionEpoch == partitionEpochs[key.partition, default: 0],
        let main = branch.main.value, main.identity == identity, main.partition == key.partition
      else {
        removeLocked(key)
        return nil
      }
      // Walk compressed radix edges along the prompt where this partition's branch follows the
      // same edge, giving O(branches) traversal + O(1) direct branch lookup without scanning
      // descendant subtrees.
      var node = root
      var matchedTokens = 0
      let limit = min(prompt.count, branch.tokens.count)
      while matchedTokens < limit, prompt[matchedTokens] == branch.tokens[matchedTokens] {
        guard let child = node.children[prompt[matchedTokens]] else { break }
        let edgeLen = child.edge.count
        let remaining = prompt.count - matchedTokens
        let checkCount = min(edgeLen, remaining)
        let edgeMatches = child.edge.withUnsafeBufferPointer { edgeBuf in
          prompt.withUnsafeBufferPointer { promptBuf in
            guard let edgeBase = edgeBuf.baseAddress, let promptBase = promptBuf.baseAddress else {
              return 0
            }
            if checkCount > 1,
              memcmp(
                edgeBase.advanced(by: 1),
                promptBase.advanced(by: matchedTokens + 1),
                (checkCount - 1) * MemoryLayout<Int>.stride) == 0
            {
              return checkCount
            }
            var c = 1
            while c < checkCount, edgeBuf[c] == promptBuf[matchedTokens + c] { c += 1 }
            return c
          }
        }
        matchedTokens += edgeMatches
        if edgeMatches < edgeLen { break }
        node = child
      }
      guard matchedTokens > 0 else { return nil }
      accessClock &+= 1
      branches[key]?.lastUsed = accessClock
      return Choice(
        key: key, main: main, draft: branch.draft?.value, matchedTokens: matchedTokens,
        partitionEpoch: branch.partitionEpoch, lastUsed: branch.lastUsed)
    }
  }

  private func accept(_ choice: Choice, admission: Admission) -> Bool {
    lock.withLock {
      guard admission.clearAllEpoch == clearAllEpoch,
        admission.partitionEpoch == partitionEpochs[admission.partition, default: 0],
        branches[choice.key] != nil,
        choice.partitionEpoch == partitionEpochs[choice.key.partition, default: 0]
      else { return false }
      return true
    }
  }

  private func removeLocked(_ key: BranchKey) {
    guard let branch = branches.removeValue(forKey: key), let root = roots[key.identity] else {
      return
    }
    var node = root
    var index = 0
    var path: [(parent: Node, edgeFirst: Int, child: Node)] = []
    while index < branch.tokens.count {
      let first = branch.tokens[index]
      guard let child = node.children[first] else { return }
      let len = child.edge.count
      guard len > 0, index + len <= branch.tokens.count else { return }
      path.append((node, first, child))
      index += len
      node = child
    }
    node.branches.remove(key)
    for (parent, edgeFirst, child) in path.reversed() {
      if child.branches.isEmpty && child.children.isEmpty {
        parent.children.removeValue(forKey: edgeFirst)
      } else if child.branches.isEmpty && child.children.count == 1,
        let (_, grandChild) = child.children.first
      {
        grandChild.edge.insert(contentsOf: child.edge, at: 0)
        parent.children[edgeFirst] = grandChild
      } else {
        break
      }
    }
    if root.branches.isEmpty && root.children.isEmpty {
      roots.removeValue(forKey: key.identity)
    }
  }

  private func compactStaleLocked() {
    for key in branches.keys.filter({ branches[$0]?.main.value == nil }) { removeLocked(key) }
  }

  private static func countNodes(below root: Node) -> Int {
    var count = 0
    var pending = [root]
    while let node = pending.popLast() {
      count += 1
      pending.append(contentsOf: node.children.values)
    }
    return count
  }

  private static func compatiblePrefix(
    source: SharedPromptCacheCandidate, prompt: [Int], matchedTokens: Int,
    schedule: NativePromptSchedule?
  ) -> (tokens: Int, boundary: NativePromptBoundaryRow?)? {
    guard !source.tokens.isEmpty, source.cache.allSatisfy({ $0.offset == source.tokens.count }),
      canTrimPromptCache(source.cache)
    else { return nil }
    if matchedTokens == prompt.count, source.tokens.count == prompt.count,
      let boundary = source.boundary,
      let previous = boundary.schedule, let schedule,
      previous.tokens == source.tokens.count, schedule.tokens == prompt.count, previous == schedule
    {
      return (prompt.count, boundary)
    }
    guard !prompt.isEmpty, matchedTokens > 0 else { return nil }
    let limit = min(source.tokens.count, prompt.count - 1)
    guard let previous = source.boundary?.schedule,
      previous.tokens == source.tokens.count, let schedule, schedule.tokens == prompt.count
    else { return nil }
    let safe = previous.sharedPrefix(with: schedule, maximum: min(matchedTokens, limit))
    guard safe > 0, schedule.remaining(after: safe) != nil else { return nil }
    return (safe, nil)
  }

  private static func copyPrefix(_ source: [KVCache], sourceTokens: Int, prefixTokens: Int)
    -> [KVCache]?
  {
    guard prefixTokens > 0, prefixTokens <= sourceTokens,
      !source.isEmpty, source.allSatisfy({ $0.offset == sourceTokens })
    else { return nil }
    var copy = source.map { $0.copy() }
    let trim = sourceTokens - prefixTokens
    if trim > 0, trimPromptCache(copy, numTokens: trim) != trim { return nil }
    guard copy.allSatisfy({ $0.offset == prefixTokens }) else { return nil }
    // copy() is a view for KVCacheSimple in the pinned runtime; clone non-paged layers on-device
    // into independent contiguous buffers and submit them asynchronously with asyncEval so prefix
    // hits never stall the CPU on a synchronous GPU fence. LabPagedKVCache.copy() already allocates
    // independent page pools, so it needs no redundant dense clone.
    var clonedArrays: [MLXArray] = []
    clonedArrays.reserveCapacity(copy.count * 2)
    for index in copy.indices {
      if copy[index] is LabPagedKVCache {
        continue
      }
      let clonedState = copy[index].state.map {
        MLX.contiguous($0 + MLXArray(0, dtype: $0.dtype))
      }
      copy[index].state = clonedState
      clonedArrays.append(contentsOf: clonedState)
    }
    if !clonedArrays.isEmpty {
      asyncEval(clonedArrays)
    }
    return copy
  }
}
