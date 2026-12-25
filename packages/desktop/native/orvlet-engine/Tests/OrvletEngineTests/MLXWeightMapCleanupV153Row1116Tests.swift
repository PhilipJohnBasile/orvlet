// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

@Suite struct MLXWeightMapCleanupV153Row1116Tests {
  private func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-clone-sweep-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  /// A real APFS clone, made the way the patched loader makes it.
  private func clone(_ source: URL, to destination: URL) throws {
    guard clonefile(source.path, destination.path, 0) == 0 else {
      throw CoreFailure(code: "test", message: "clonefile failed: \(String(cString: strerror(errno)))")
    }
  }

  @Test func aFreshCloneOfAnOldModelFileSurvivesAndAStaleOneIsRemoved() throws {
    let folder = try folder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = folder.appendingPathComponent("model.safetensors")
    try Data(repeating: 7, count: 4096).write(to: model)
    // The source is months old, as a downloaded model is; the clone inherits that mtime.
    try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-90 * 86_400)], ofItemAtPath: model.path)
    let fresh = folder.appendingPathComponent(".orvlet-mlx-weight-map-" + String(repeating: "a1", count: 16))
    try clone(model, to: fresh)
    let inherited = try #require(try FileManager.default.attributesOfItem(atPath: fresh.path)[.modificationDate] as? Date)
    #expect(Date().timeIntervalSince(inherited) > 86_400, "the clone keeps its source's old mtime")

    #expect(MLXWeightMapCleanup.removeStale(in: [folder]).isEmpty, "a clone made moments ago is not stale")
    #expect(FileManager.default.fileExists(atPath: fresh.path))
    #expect(FileManager.default.fileExists(atPath: model.path))

    // The same clone, judged from two minutes later, is a leftover and is removed; the model stays.
    let removed = MLXWeightMapCleanup.removeStale(in: [folder, folder], now: Date().addingTimeInterval(120))
    #expect(removed == [fresh.path])
    #expect(!FileManager.default.fileExists(atPath: fresh.path))
    #expect(FileManager.default.fileExists(atPath: model.path))
  }

  @Test func onlyExactRegularCloneNamesAreEverRemoved() throws {
    let folder = try folder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let hex = String(repeating: "a1", count: 16)
    let model = folder.appendingPathComponent("model.safetensors")
    let lookalike = folder.appendingPathComponent(".orvlet-mlx-weight-map-" + hex + "x")
    // A distinct uppercase name: the default APFS volume is case-insensitive.
    let upper = folder.appendingPathComponent(".orvlet-mlx-weight-map-" + String(repeating: "DE", count: 16))
    let link = folder.appendingPathComponent(".orvlet-mlx-weight-map-" + String(repeating: "bc", count: 16))
    for url in [model, lookalike, upper] { try Data("x".utf8).write(to: url) }
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: model)

    #expect(MLXWeightMapCleanup.removeStale(in: [folder], now: Date().addingTimeInterval(3600)).isEmpty)
    for url in [model, lookalike, upper] { #expect(FileManager.default.fileExists(atPath: url.path)) }
    #expect((try? FileManager.default.destinationOfSymbolicLink(atPath: link.path)) != nil, "symlinks are never removed")
  }
}
