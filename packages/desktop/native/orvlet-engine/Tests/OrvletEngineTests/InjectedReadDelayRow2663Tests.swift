// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2663: the injected-delay causal check on a real streamed-expert decode path.
///
/// `NativeGreenBitExpertStore` reads every routed expert record from `experts.bin`; this suite adds
/// a controlled wait after each completed read and measures the paired decode latency of the same
/// loaded model at two doses, in randomized complete blocks. The real GreenBitAI GLM-5.3-Flash
/// paged package is named in `ORVLET_ROW2663_FOLDER`; the arms JSON is written to
/// `ORVLET_ROW2663_OUT`. Without the folder the test skips.
@Suite(.serialized) struct InjectedReadDelayRow2663Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "6", count: 64)
  static let prompt = "Name the capital of France in one word."
  static let blocks = 4
  static let doses = [0, 24]
  static let maxTokens = 3

  struct Arm: Encodable {
    let block: Int
    let doseMs: Int
    let decodeSeconds: Double
    let ioP50Ms: Double
    let completionTokens: Int
    let order: Int
  }

  /// A seeded shuffle, so every block runs both doses in a different order and the order is
  /// reproducible from the seed.
  static func shuffled(_ values: [Int], seed: inout UInt64) -> [Int] {
    var out = values
    guard out.count > 1 else { return out }
    for index in stride(from: out.count - 1, to: 0, by: -1) {
      seed = seed &* 6364136223846793005 &+ 1442695040888963407
      let pick = Int((seed >> 33) % UInt64(index + 1))
      out.swapAt(index, pick)
    }
    return out
  }

  static func streamedCompletion(port: UInt16, model: String) async throws -> (decodeSeconds: Double, tokens: Int) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 1800
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "model": model, "temperature": 0, "max_tokens": maxTokens, "stream": true,
      "chat_template_kwargs": ["enable_thinking": true],
      "messages": [["role": "user", "content": prompt]],
    ])
    let started = Date()
    let (bytes, response) = try await streamingTestSession.bytes(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard status == 200 else {
      var body = ""
      for try await line in bytes.lines { body += line }
      throw CoreFailure(code: "test", message: "streamed completion answered \(status): \(body.prefix(300))")
    }
    var firstToken: Date?
    var lastToken = started
    var count = 0
    for try await line in bytes.lines {
      guard line.hasPrefix("data: "), line != "data: [DONE]",
        let chunk = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any],
        let choice = (chunk["choices"] as? [[String: Any]])?.first,
        let delta = choice["delta"] as? [String: Any] else { continue }
      let piece = (delta["content"] as? String) ?? (delta["reasoning_content"] as? String) ?? ""
      guard !piece.isEmpty else { continue }
      if firstToken == nil { firstToken = Date() }
      lastToken = Date()
      count += 1
    }
    guard let first = firstToken, count > 0 else {
      throw CoreFailure(code: "test", message: "the streamed completion emitted no token")
    }
    // Decode is measured from the first token to the last, so the prefill reads that happen before
    // generation do not enter the paired decode difference.
    return (lastToken.timeIntervalSince(first), count)
  }

  @Test func injectedExpertReadDelayRaisesDecodeLatency() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2663_FOLDER"] else {
      print("skipped: set ORVLET_ROW2663_FOLDER to the GreenBitAI paged package")
      return
    }
    guard let outFolder = ProcessInfo.processInfo.environment["ORVLET_ROW2663_OUT"] else {
      Issue.record("ORVLET_ROW2663_OUT must name the receipt folder for arms.json")
      return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "glm-paged-row2663", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    do {
      let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "glm-paged-row2663" }
      guard let id = models.first?.id else {
        Issue.record("the GreenBitAI paged package was not admitted: \(folder)")
        await host.shutdown()
        return
      }
      let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
      try server.start()
      defer { try? server.stop() }
      var profile = NativeLoadProfile()
      profile.context = .tokens(2048)
      _ = try await host.load(id, profile: profile)
      let port = UInt16(try #require(server.endpoint?.port))

      // One warm-up request outside the blocks: it fills the prompt cache and pays the first
      // page-in, so later arms compare the injected delay, not a cold disk.
      NativeGreenBitExpertStore.injectedReadDelayMicros = 0
      _ = try await Self.streamedCompletion(port: port, model: id)

      var seed: UInt64 = 2663
      var arms: [Arm] = []
      for block in 1...Self.blocks {
        for doseMs in Self.shuffled(Self.doses, seed: &seed) {
          NativeGreenBitExpertStore.injectedReadDelayMicros = UInt32(doseMs * 1000)
          NativeGreenBitExpertStore.resetReadLatency()
          let measured = try await Self.streamedCompletion(port: port, model: id)
          let p50 = NativeGreenBitExpertStore.readLatencyP50Ms
          arms.append(Arm(block: block, doseMs: doseMs, decodeSeconds: measured.decodeSeconds,
            ioP50Ms: p50, completionTokens: measured.tokens, order: arms.count))
          print("ROW2663 block \(block) dose \(doseMs) ms: decode \(String(format: "%.2f", measured.decodeSeconds)) s, "
            + "read p50 \(String(format: "%.2f", p50)) ms, \(measured.tokens) tokens")
        }
      }
      NativeGreenBitExpertStore.injectedReadDelayMicros = 0
      await host.shutdown()

      let report: [String: Any] = [
        "design": ["doses": Self.doses, "blocks": Self.blocks, "tokens": Self.maxTokens,
          "arm": "Orvlet Engine GreenBitAI paged experts (streamed decode)", "folder": "ORVLET_ROW2663_FOLDER"],
        "arms": try arms.map { arm -> [String: Any] in
          ["block": arm.block, "doseMs": arm.doseMs, "decodeSeconds": arm.decodeSeconds,
            "ioP50Ms": arm.ioP50Ms, "completionTokens": arm.completionTokens, "order": arm.order]
        },
      ]
      let data = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
      let directory = URL(fileURLWithPath: outFolder, isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      try data.write(to: directory.appendingPathComponent("arms.json"))
      #expect(arms.count == Self.blocks * Self.doses.count)
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
