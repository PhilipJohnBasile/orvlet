// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3377
// QLSA Ward/e-means clustering, FlashIndexer routing, and LSA Metal
// capability admission, mirroring the shared TypeScript reference
// tests in `council-r4-seat1-wave-a4a.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct QlsaFlashIndexerRow3377Tests {

  private let plantedPoints: [QlsaPoint] = [
    QlsaPoint(token: 0, key: [0, 0]),
    QlsaPoint(token: 256, key: [1, 1]),
    QlsaPoint(token: 500_000, key: [100, 100]),
    QlsaPoint(token: 999_998, key: [200, 200]),
    QlsaPoint(token: 500_256, key: [101, 101]),
    QlsaPoint(token: 999_999, key: [201, 201]),
  ]

  @Test func wardAndEMeansRetrieveEachPlantedGroupAcrossMillionTokenOffsets() throws {
    for method in [QlsaMethod.ward512, .eMeans4096] {
      let index = try buildQlsaIndex(method: method, context: 1_000_000, points: plantedPoints, target: 3)
      for (coordinate, expected) in [(0, [0, 256]), (100, [500_000, 500_256]), (200, [999_998, 999_999])] {
        let result = try index.route(query: [Double(coordinate), Double(coordinate)], topClusters: 1)
        #expect(result.tokens == expected)
        var expectedPages: [Int] = []
        for token in expected where !expectedPages.contains(token / 256) {
          expectedPages.append(token / 256)
        }
        #expect(result.pages == expectedPages)
      }
      #expect(throws: CoreFailure.self) { _ = try index.route(query: [.nan, 0], topClusters: 1) }
    }
    var tokens = [999_999]
    let sidecar = try FlashIndexer(
      method: .ward512, context: 1_000_000,
      clusters: [QlsaCluster(centroid: [1], tokens: tokens)]
    )
    tokens[0] = 0
    #expect(try sidecar.route(query: [1], topClusters: 1).tokens == [999_999])
    #expect(throws: CoreFailure.self) {
      _ = try FlashIndexer(method: .ward512, context: 1, clusters: [QlsaCluster(centroid: [1], tokens: [0, 0])])
    }
    #expect(throws: CoreFailure.self) {
      _ = try buildQlsaIndex(method: .ward512, context: 1_000_000, points: plantedPoints, target: 7)
    }
  }

  @Test func flashIndexerRoutesFullMillionTokenSidecarToMatchingPage() throws {
    let width = 256
    let context = 1_000_000
    let clusters = (0..<Int(ceil(Double(context) / Double(width)))).map { cluster in
      QlsaCluster(
        centroid: [Double(cluster)],
        tokens: (0..<min(width, context - cluster * width)).map { cluster * width + $0 }
      )
    }
    let index = try FlashIndexer(method: .eMeans4096, context: context, clusters: clusters)
    let result = try index.route(query: [3906], topClusters: 1)
    #expect(result.pages == [3906])
    #expect(result.tokens == clusters[3906].tokens)
  }

  @Test func lsaCapabilityAdmissionRequiresChipCompilerBarrierAndResources() {
    func admit(
      chip: String = "M4", compilerVerified: Bool = true, warBarrierVerified: Bool = true,
      simdWidth: Int = 32, threads: Int = 128, maxThreads: Int = 128,
      sharedBytes: Int = 8192, maxSharedBytes: Int = 8192
    ) -> LsaAdmission {
      lsaMetalSafety(
        chip: chip, compilerVerified: compilerVerified, warBarrierVerified: warBarrierVerified,
        simdWidth: simdWidth, threads: threads, maxThreads: maxThreads,
        sharedBytes: sharedBytes, maxSharedBytes: maxSharedBytes
      )
    }
    for chip in ["M1", "M2", "M3", "M6"] {
      #expect(admit(chip: chip) != .admitted)
    }
    #expect(admit() == .admitted)
    #expect(admit(chip: "M5") == .admitted)
    #expect(admit(chip: "Apple11") == .admitted)
    for rejected in [
      admit(warBarrierVerified: false), admit(compilerVerified: false),
      admit(simdWidth: 16), admit(threads: 129), admit(sharedBytes: 8193),
    ] {
      if case .fallbackCPU = rejected {
        // Expected: CPU fallback.
      } else {
        Issue.record("Expected CPU fallback, got \(rejected)")
      }
    }
  }
}
