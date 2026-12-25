// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A control line over 64 KiB is refused alone; the next line is read normally (review H2).
struct ControlLineTests {
  @Test func anOversizedLineIsSkippedAndReadingGoesOn() throws {
    let pipe = Pipe()
    let reader = LineReader(handle: pipe.fileHandleForReading)
    let writer = pipe.fileHandleForWriting
    Thread.detachNewThread {
      writer.write(Data(String(repeating: "x", count: 200_000).utf8) + Data([0x0A]))
      writer.write(Data(#"{"type":"request","id":"1","method":"status"}"#.utf8) + Data([0x0A]))
      writer.write(Data(String(repeating: "y", count: 70_000).utf8) + Data([0x0A]) + Data("small".utf8) + Data([0x0A]))
      try? writer.close()
    }
    #expect(throws: LineReader.Oversized.self) { _ = try reader.next() }
    #expect(String(decoding: try #require(try reader.next()), as: UTF8.self).contains("status"))
    #expect(throws: LineReader.Oversized.self) { _ = try reader.next() }
    #expect(try reader.next() == Data("small".utf8))
    #expect(try reader.next() == nil)
  }
}
