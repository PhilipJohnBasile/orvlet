// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3377 QLSA reference contracts in
// `packages/shared/src/wave-a4/ragged-kv-radix-topk-and-qlsa.ts`:
// Ward-512 and e-means-4096 latent clustering, the immutable
// FlashIndexer, and LSA Metal capability admission. No Metal
// kernel is built or run; admission only decides CPU fallback.

import Foundation

private func bounded3377(_ value: Int, minimum: Int, maximum: Int = Int.max) throws -> Int {
  guard value >= minimum, value <= maximum else {
    throw CoreFailure(code: "invalid_qlsa", message: "Value outside admitted integer bounds")
  }
  return value
}

private func squaredDistance3377(_ left: [Double], _ right: [Double]) throws -> Double {
  var distance = 0.0
  for (value, other) in zip(left, right) {
    distance += (value - other) * (value - other)
  }
  guard distance.isFinite else {
    throw CoreFailure(code: "invalid_qlsa", message: "Latent distance overflow")
  }
  return distance
}

private func validateVector3377(_ vector: [Double], dimensions: Int) throws {
  guard vector.count == dimensions, dimensions >= 1 else {
    throw CoreFailure(code: "invalid_qlsa", message: "Invalid latent dimensions")
  }
  for value in vector where !value.isFinite {
    throw CoreFailure(code: "invalid_qlsa", message: "Non-finite latent value")
  }
}

enum QlsaMethod: String, Sendable {
  case ward512 = "Ward-512"
  case eMeans4096 = "e-means-4096"

  var clusterLimit: Int {
    switch self {
    case .ward512: return 512
    case .eMeans4096: return 4096
    }
  }
}

struct QlsaPoint: Sendable {
  let token: Int
  let key: [Double]
}

struct QlsaCluster: Sendable {
  var centroid: [Double]
  var tokens: [Int]
}

private func ward3377(_ points: [QlsaPoint], target: Int) throws -> [QlsaCluster] {
  var clusters = points.map { QlsaCluster(centroid: $0.key, tokens: [$0.token]) }
  while clusters.count > target {
    var cost = Double.infinity
    var best = (0, 1)
    for i in clusters.indices {
      for j in (i + 1)..<clusters.count {
        let left = clusters[i]
        let right = clusters[j]
        let a = Double(left.tokens.count)
        let b = Double(right.tokens.count)
        let distance = try squaredDistance3377(left.centroid, right.centroid)
        let candidate = a / (a + b) * b * distance
        guard candidate.isFinite else {
          throw CoreFailure(code: "invalid_qlsa", message: "Ward merge cost overflow")
        }
        if candidate < cost {
          cost = candidate
          best = (i, j)
        }
      }
    }
    let (i, j) = best
    let left = clusters[i]
    let right = clusters[j]
    let weight = Double(left.tokens.count) / Double(left.tokens.count + right.tokens.count)
    clusters[i] = QlsaCluster(
      centroid: zip(left.centroid, right.centroid).map { $0 * weight + $1 * (1 - weight) },
      tokens: left.tokens + right.tokens
    )
    clusters.remove(at: j)
  }
  return clusters
}

private func eMeans3377(_ points: [QlsaPoint], target: Int, iterations: Int) throws -> [QlsaCluster] {
  guard let first = points.first else {
    throw CoreFailure(code: "invalid_qlsa", message: "Empty e-means input")
  }
  var centroids: [[Double]] = [first.key]
  var nearest = [Double](repeating: .infinity, count: points.count)
  while centroids.count < target {
    let newest = centroids[centroids.count - 1]
    var farthest = 0.0
    var seed: QlsaPoint?
    for (index, point) in points.enumerated() {
      let distance = min(nearest[index], try squaredDistance3377(point.key, newest))
      nearest[index] = distance
      if distance > farthest {
        farthest = distance
        seed = point
      }
    }
    guard let seed else { break }
    centroids.append(seed.key)
  }
  var groups: [QlsaCluster] = []
  for _ in 0..<iterations {
    var accumulators = centroids.map { centroid in
      QlsaCluster(centroid: [Double](repeating: 0, count: centroid.count), tokens: [])
    }
    for point in points {
      var best = 0
      var distance = Double.infinity
      for (index, centroid) in centroids.enumerated() {
        let candidate = try squaredDistance3377(point.key, centroid)
        if candidate < distance {
          best = index
          distance = candidate
        }
      }
      var group = accumulators[best]
      group.tokens.append(point.token)
      let count = Double(group.tokens.count)
      for (d, value) in point.key.enumerated() {
        group.centroid[d] = group.centroid[d] * ((count - 1) / count) + value / count
      }
      accumulators[best] = group
    }
    for (index, group) in accumulators.enumerated() where !group.tokens.isEmpty {
      centroids[index] = group.centroid
    }
    groups = accumulators
  }
  return groups.filter { !$0.tokens.isEmpty }
}

/// Immutable latent index. Clusters are deep-copied at construction,
/// so later mutation of caller arrays cannot change routing.
struct FlashIndexer: Sendable {
  private let owned: [QlsaCluster]
  private let dimensions: Int

  init(method: QlsaMethod, context: Int, clusters: [QlsaCluster]) throws {
    _ = try bounded3377(context, minimum: 1, maximum: 1_000_000)
    _ = try bounded3377(clusters.count, minimum: 1, maximum: method.clusterLimit)
    let dimensions = clusters.first?.centroid.count ?? 0
    var seen = Set<Int>()
    var copied: [QlsaCluster] = []
    for cluster in clusters {
      try validateVector3377(cluster.centroid, dimensions: dimensions)
      _ = try bounded3377(cluster.tokens.count, minimum: 1, maximum: context)
      for token in cluster.tokens {
        _ = try bounded3377(token, minimum: 0, maximum: context - 1)
        guard seen.insert(token).inserted else {
          throw CoreFailure(code: "invalid_qlsa", message: "Duplicate latent token")
        }
      }
      copied.append(QlsaCluster(centroid: cluster.centroid, tokens: cluster.tokens))
    }
    self.owned = copied
    self.dimensions = dimensions
  }

  func route(query: [Double], topClusters: Int) throws -> (clusterIds: [Int], tokens: [Int], pages: [Int]) {
    try validateVector3377(query, dimensions: dimensions)
    _ = try bounded3377(topClusters, minimum: 1, maximum: owned.count)
    let ranked = try owned.enumerated()
      .map { (index: $0.offset, distance: try squaredDistance3377(query, $0.element.centroid)) }
      .sorted { $0.distance != $1.distance ? $0.distance < $1.distance : $0.index < $1.index }
    let clusterIds = ranked.prefix(topClusters).map(\.index)
    let tokens = clusterIds.flatMap { owned[$0].tokens }
    var pages: [Int] = []
    for token in tokens where !pages.contains(token / 256) {
      pages.append(token / 256)
    }
    return (clusterIds: clusterIds, tokens: tokens, pages: pages)
  }
}

func buildQlsaIndex(
  method: QlsaMethod, context: Int, points: [QlsaPoint],
  target: Int? = nil, iterations: Int = 8
) throws -> FlashIndexer {
  _ = try bounded3377(context, minimum: 1, maximum: 1_000_000)
  _ = try bounded3377(
    points.count, minimum: 1,
    maximum: method == .ward512 ? min(context, 1024) : context
  )
  let admittedTarget = try bounded3377(
    target ?? min(method.clusterLimit, points.count), minimum: 1,
    maximum: min(method.clusterLimit, points.count)
  )
  _ = try bounded3377(iterations, minimum: 1, maximum: 100)
  let dimensions = points.first?.key.count ?? 0
  var seen = Set<Int>()
  for point in points {
    _ = try bounded3377(point.token, minimum: 0, maximum: context - 1)
    try validateVector3377(point.key, dimensions: dimensions)
    guard seen.insert(point.token).inserted else {
      throw CoreFailure(code: "invalid_qlsa", message: "Duplicate latent token")
    }
  }
  let clusters = try method == .ward512
    ? ward3377(points, target: admittedTarget)
    : eMeans3377(points, target: admittedTarget, iterations: iterations)
  return try FlashIndexer(method: method, context: context, clusters: clusters)
}

enum LsaAdmission: Equatable, Sendable {
  case admitted
  case fallbackCPU(reason: String)
}

func lsaMetalSafety(
  chip: String, compilerVerified: Bool, warBarrierVerified: Bool, simdWidth: Int,
  threads: Int, maxThreads: Int, sharedBytes: Int, maxSharedBytes: Int
) -> LsaAdmission {
  guard ["M4", "M5", "Apple10", "Apple11"].contains(chip) else {
    return .fallbackCPU(reason: "Chip family requires the CPU LSA reference")
  }
  guard compilerVerified, warBarrierVerified, simdWidth == 32,
        threads >= 32, threads % 32 == 0, threads <= maxThreads,
        sharedBytes >= 1, sharedBytes <= maxSharedBytes else {
    return .fallbackCPU(reason: "Compiler, barrier or threadgroup geometry is unverified")
  }
  return .admitted
}
