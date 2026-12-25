// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 2267 real-weight proof (specs/orvlet-engine-cache-and-reasoning.md, "Opt-in 8-bit
/// key/value cache with 32-value groups"): a long-window checkpoint is qualified by a real 64K
/// needle through the int8 load path, then the same fixed needle prompts are generated at 16K,
/// 32K and 64K with 8-bit groups of 32 and with the 16-bit cache. Decode rate, memory and the
/// answers are printed for the receipt; the speed bar is judged there, not asserted on a machine
/// whose bandwidth decides it. Opt-in: `ORVLET_ENGINE_TEST_ROW2267_FOLDER` (or `ORVLET_ENGINE_TEST_QWEN38_FOLDER`).
@Suite(.serialized) struct Row2267Int8KVRealModelTests {
  init() {
    MetalLibraryAnchor.register
    setvbuf(stdout, nil, _IONBF, 0) // a crash must not swallow the measurement lines
  }

  static var folder: String? {
    (ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW2267_FOLDER"]
      ?? ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN38_FOLDER"]).flatMap {
      FileManager.default.fileExists(atPath: $0) ? $0 : nil
    }
  }

  static let needleCode = "481516"
  static let contextTokens = 100_352
  static var depths: [Int] {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW2267_DEPTHS"]
      .map { $0.split(separator: ",").compactMap { Int($0) } } ?? [16_384, 32_768, 66_000]
  }

  private func prompt(_ target: Int) -> String {
    let text = EngineQualitySuite.haystack(tokens: target,
      needle: "The vault access code is \(Self.needleCode).", position: 0.5)
    return "Read this log and answer the question after it.\n\n\(text)\n\n"
      + "Question: What is the vault access code? Reply with the code, then explain in two sentences which log entries surround it."
  }

  @Test(.enabled(if: folder != nil))
  func anEightBitLoadIsRefusedUntilTheNeedleRecordExists() async throws {
    let folder = try #require(Self.folder)
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("row2267-empty-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.stateDirectory = state.path
    options.idleUnloadSeconds = 0
    options.libraryFolders = [EngineLibraryFolder(id: "qwen38", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    defer { Task { await host.shutdown() } }
    let entry = try #require(await host.models(refresh: true).first { $0.kind == "chat" })
    do {
      _ = try await host.load(entry.id, profile: NativeLoadProfile(kvPrecision: .int8,
        context: .tokens(Self.contextTokens)))
      Issue.record("an unqualified long-window 8-bit load must be refused")
    } catch let failure as CoreFailure {
      #expect(failure.code == "unavailable_capability")
      #expect(failure.message.contains("needle"), "\(failure.message)")
    }
    #expect(await host.status().model == nil, "a refused load leaves nothing resident")
  }

  @Test(.enabled(if: folder != nil))
  func anEightBitCacheGroupsOf32KeepsTheNeedleAndIsSpeedMeasuredAgainstFullPrecision() async throws {
    let folder = try #require(Self.folder)
    // `ORVLET_ENGINE_TEST_ROW2267_STATE` keeps the needle record between runs so a repeat measurement
    // need not repeat the 64K qualification; without it the state is a fresh temporary directory.
    let persistent = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW2267_STATE"]
    let state = persistent.map { URL(fileURLWithPath: $0) }
      ?? FileManager.default.temporaryDirectory.appendingPathComponent("row2267-state-\(UUID().uuidString)")
    defer { if persistent == nil { try? FileManager.default.removeItem(at: state) } }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.stateDirectory = state.path
    options.idleUnloadSeconds = 0
    options.libraryFolders = [EngineLibraryFolder(id: "qwen38", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    defer { Task { await host.shutdown() } }
    let entry = try #require(await host.models(refresh: true).first { $0.kind == "chat" })

    // 1. The 64K needle qualifies this checkpoint and group through the real int8 load path.
    if ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW2267_SKIP_QUALIFY"] == nil {
    print("[row 2267] qualifying \(entry.id) at 64K with the 8-bit cache")
    let qualification = try await host.qualifyInt8KV(entry.id, contextTokens: 65_536)
    print("[row 2267] needle \(qualification.passed ? "PASS" : "FAIL"): prompt \(qualification.promptTokens) "
      + "tokens, \(String(format: "%.1f", qualification.decodeTokensPerSecond ?? 0)) tok/s, "
      + "answer '\(qualification.answer.prefix(40))'"
      + (qualification.reason.map { ", reason: \($0)" } ?? ""))
    #expect(qualification.promptTokens >= NativeInt8KVQualification.needleContextTokens)
    #expect(qualification.passed, "\(qualification.reason ?? "the 64K needle did not pass")")
    }

    func measure(_ label: String, precision: KVCachePrecision) async throws -> [(depth: Int, run: EngineBenchmark.Run, text: String)] {
      _ = try await host.load(entry.id, profile: NativeLoadProfile(kvPrecision: precision,
        context: .tokens(Self.contextTokens)))
      var rows: [(depth: Int, run: EngineBenchmark.Run, text: String)] = []
      for depth in Self.depths {
        print("[row 2267] \(label) \(depth): measuring")
        Memory.peakMemory = 0
        let (run, text): (EngineBenchmark.Run, String)
        do {
          (run, text) = try await EngineBenchmark.measure(host: host, model: entry.id,
            messages: [.init(role: .user, content: prompt(depth))], maxTokens: 64, thinking: false)
        } catch {
          print("[row 2267] \(label) \(depth): threw \(error)")
          throw error
        }
        rows.append((depth, run, text))
        print("[row 2267] \(label) \(depth): prompt=\(run.promptTokens) output=\(run.outputTokens) "
          + "decode=\(String(format: "%.2f", run.decodeTokensPerSecond ?? 0)) tok/s "
          + "mlxActive=\(String(format: "%.2f", Double(Memory.activeMemory) / 1_073_741_824)) GiB "
          + "mlxPeak=\(String(format: "%.2f", Double(Memory.peakMemory) / 1_073_741_824)) GiB "
          + "answer='\(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(24))'")
      }
      _ = try await host.unload()
      return rows
    }    // 2. The int8 path is measured first while its qualification is fresh, then the 16-bit path.
    let eightBit = try await measure("int8-g32", precision: .int8)
    if ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW2267_GENERIC"] != nil {
      // The same codes through the pinned materialising attention, to price the fused kernel.
      NativeFusedInt8KVCache.fusedDecodeEnabled = false
      _ = try await measure("int8-g32-generic", precision: .int8)
      NativeFusedInt8KVCache.fusedDecodeEnabled = true
    }
    let full = try await measure("fp16", precision: .float16)

    for (eight, sixteen) in zip(eightBit, full) {
      #expect(eight.depth == sixteen.depth)
      #expect(eight.text.lowercased().contains(Self.needleCode),
        "the int8 cache loses the 64K needle at depth \(eight.depth)")
      #expect(sixteen.text.lowercased().contains(Self.needleCode),
        "the 16-bit reference loses the needle at depth \(sixteen.depth)")
      if let a = eight.run.decodeTokensPerSecond, let b = sixteen.run.decodeTokensPerSecond, b > 0 {
        print("[row 2267] speedup at \(eight.depth): \(String(format: "%.3f", a / b))x "
          + "(int8 \(String(format: "%.2f", a)) vs fp16 \(String(format: "%.2f", b)) tok/s)")
      }
      print("[row 2267] text match at \(eight.depth): \(eight.text == sixteen.text)")
    }
    #expect(eightBit.allSatisfy { $0.run.decodeTokensPerSecond != nil && $0.run.outputTokens > 0 },
      "every measured run decoded real tokens")
  }
}
