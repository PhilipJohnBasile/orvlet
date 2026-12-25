// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import AVFoundation
import Foundation
import Testing
@testable import OrvletEngine

struct VideoDocumentReaderTests {
  @Test func longVideoCanBeInspectedAndItsFinalSectionRead() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("video-document-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("long.mp4")
    try await videoTestClip(seconds: 612, fps: 1, width: 64, height: 64).write(to: source)
    let info = try await VideoDocumentReader.inspect(source)
    #expect(info.durationSeconds > 600)
    #expect(!info.hasAudio)
    let start = info.durationSeconds - 1.5
    let section = try await VideoDocumentReader.section(source, expectedRevision: info.revision,
      start: start, duration: 1.5, audioSeconds: 0, directory: directory)
    #expect(section.startSeconds == start)
    #expect(section.endSeconds == info.durationSeconds)
    #expect(section.transcript == nil)
    let output = AVURLAsset(url: directory.appendingPathComponent("clip.mp4"))
    let duration = try await output.load(.duration).seconds
    #expect(abs(duration - 1.5) < 0.1)
    await #expect(throws: (any Error).self) {
      _ = try await VideoDocumentReader.section(source, expectedRevision: "old-revision", start: 0, duration: 1, audioSeconds: 0, directory: directory)
    }
    await #expect(throws: (any Error).self) {
      _ = try await VideoDocumentReader.section(source, expectedRevision: info.revision, start: 0, duration: 11, audioSeconds: 0, directory: directory)
    }
  }

  @Test func extractPixelBuffersProducesIOSurfaceFramesWithoutTempMp4() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("video-pixelbuffer-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let source = directory.appendingPathComponent("sample.mp4")
    try await videoTestClip(seconds: 3, fps: 4, width: 128, height: 128).write(to: source)
    let info = try await VideoDocumentReader.inspect(source)
    let beforeItems = Set(try FileManager.default.contentsOfDirectory(atPath: directory.path))
    let seq = try await VideoDocumentReader.extractPixelBuffers(
      source, expectedRevision: info.revision, start: 0, duration: 2.0, sampleRateFps: 2.0, maxFrames: 4)
    let afterItems = Set(try FileManager.default.contentsOfDirectory(atPath: directory.path))
    #expect(beforeItems == afterItems, "zero-copy frame extraction creates no intermediate temp MP4 files")
    #expect(!seq.frames.isEmpty)
    #expect(seq.frames.allSatisfy { $0.isIOSurfaceBacked }, "all extracted CVPixelBuffers are IOSurface-backed")
    await #expect(throws: (any Error).self) {
      _ = try await VideoDocumentReader.extractPixelBuffers(
        source, expectedRevision: "stale-revision", start: 0, duration: 1.0, sampleRateFps: 2.0, maxFrames: 2)
    }
  }

  @Test func corruptFilesAndNonFilesAreRejected() async throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("bad-video-\(UUID().uuidString).mp4")
    try Data("not a movie".utf8).write(to: file)
    defer { try? FileManager.default.removeItem(at: file) }
    await #expect(throws: (any Error).self) { _ = try await VideoDocumentReader.inspect(file) }
    #expect(throws: (any Error).self) { _ = try VideoDocumentReader.revision(FileManager.default.temporaryDirectory) }
  }
}
