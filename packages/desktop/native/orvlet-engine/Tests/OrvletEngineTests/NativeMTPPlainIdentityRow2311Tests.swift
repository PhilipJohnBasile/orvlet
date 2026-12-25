// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 2311 identity probe: is a native MTP reply the plain reply, bit for bit?
/// Both arms run the production routes through `EngineModelHost` (plain load, then the same
/// folder loaded with `mtpDepth`). `NativeRouteIdentityProbe` reads, per request, one SHA-256 per
/// cache layer at the prompt's end and one SHA-256 per logits row a token was sampled from, so the
/// comparison is over cache bytes and whole logit vectors, never over argmax alone.
///
/// Opt-in, never downloads:
/// - `ORVLET_ROW2311_FOLDER`: a hybrid Qwen3.8 MLX folder carrying its MTP sidecar.
/// - `ORVLET_ROW2311_CONTEXTS` (default `1024,4096`): prompt budgets, in the referee's units
///   (`scripts/qwen38-engine-compare.mjs`, four characters per budget token).
/// - `ORVLET_ROW2311_TOKENS` (default 256), `ORVLET_ROW2311_DEPTH` (default 3).
/// - `ORVLET_ROW2311_REUSE` (`0` or `1`, default both): the engine's `promptReuse` option. Off is
///   the referee's configuration (requests stay on the vision container); on is the app default
///   (media-free turns run on the paired text container).
/// - `ORVLET_ROW2311_RECEIPT`: a JSON file that receives every comparison.
/// Set `ORVLET_MTP_MAX_PROMPT_TOKENS=0` to keep MTP active past the long-prompt plain fallback.
@Suite(.serialized) struct NativeMTPPlainIdentityRow2311Tests {
  init() { MetalLibraryAnchor.register }

  /// The referee's filler prompt (`promptOfTokens`), so the probe and the timed table read the same text.
  static func prompt(budget: Int, tag: String) -> String {
    let characters = budget * 4
    var text = "Run \(tag). Read the notes below, then write a long, detailed essay about how a city could improve its public transport.\n\n"
    var n = 0
    while text.utf16.count < characters {
      n += 1
      text += "Note \(n): bus route \(n % 41) runs every \(5 + (n % 7)) minutes and carries about \(100 + (n * 13) % 400) riders per hour.\n"
    }
    return text
  }

  struct Arm {
    let record: NativeRouteIdentityProbe.Record
    let text: String
    let outputTokens: Int
  }

  /// Where two arms first differ. Every count is over bytes (digests), not over token choices.
  static func compare(_ left: Arm, _ right: Arm) -> [String: Any] {
    let a = left.record, b = right.record
    var recurrent = 0, recurrentEqual = 0, attention = 0, attentionEqual = 0
    for index in 0 ..< min(a.layerDigests.count, b.layerDigests.count) {
      let equal = a.layerDigests[index] == b.layerDigests[index]
      if a.layerKinds[index] == "MambaCache" {
        recurrent += 1
        if equal { recurrentEqual += 1 }
      } else {
        attention += 1
        if equal { attentionEqual += 1 }
      }
    }
    let rows = min(a.rows.count, b.rows.count)
    let firstRow = (0 ..< rows).first { a.rows[$0].digest != b.rows[$0].digest }
    let firstToken = (0 ..< rows).first { a.rows[$0].token != b.rows[$0].token }
    var result: [String: Any] = [
      "left": a.route, "right": b.route, "leftModel": a.model, "rightModel": b.model,
      "promptTokens": [a.promptTokens, b.promptTokens],
      "schedules": [a.schedule ?? "model", b.schedule ?? "model"], "prefillSteps": [a.prefillStep, b.prefillStep],
      "layers": [a.layerDigests.count, b.layerDigests.count],
      "layerOffsetsEqual": a.layerOffsets == b.layerOffsets,
      "recurrentLayers": recurrent, "recurrentLayersEqual": recurrentEqual,
      "attentionLayers": attention, "attentionLayersEqual": attentionEqual,
      "rowsCompared": rows, "rowCounts": [a.rows.count, b.rows.count],
      "logitRowsEqual": firstRow == nil ? rows : firstRow!,
      "firstDifferingLogitRow": firstRow ?? -1, "firstDifferingToken": firstToken ?? -1,
      "textEqual": left.text == right.text, "outputTokens": [left.outputTokens, right.outputTokens],
    ]
    if let firstRow {
      result["atFirstDifferingRow"] = [
        "left": ["token": a.rows[firstRow].token, "top": Double(a.rows[firstRow].top), "second": Double(a.rows[firstRow].second)],
        "right": ["token": b.rows[firstRow].token, "top": Double(b.rows[firstRow].top), "second": Double(b.rows[firstRow].second)],
      ]
    }
    return result
  }

  static func identical(_ comparison: [String: Any]) -> Bool {
    comparison["recurrentLayersEqual"] as? Int == comparison["recurrentLayers"] as? Int
      && comparison["attentionLayersEqual"] as? Int == comparison["attentionLayers"] as? Int
      && comparison["layerOffsetsEqual"] as? Bool == true
      && (comparison["layers"] as? [Int]).map { $0[0] == $0[1] && $0[0] > 0 } == true
      && comparison["firstDifferingLogitRow"] as? Int == -1
      && (comparison["rowsCompared"] as? Int ?? 0) > 0
      && comparison["textEqual"] as? Bool == true
  }

  @Test func mtpReplyIsThePlainReplyBitForBit() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let folder = environment["ORVLET_ROW2311_FOLDER"] else {
      print("skipped: set ORVLET_ROW2311_FOLDER to a hybrid Qwen3.8 MLX folder with its MTP sidecar")
      return
    }
    let contexts = (environment["ORVLET_ROW2311_CONTEXTS"] ?? "1024,4096").split(separator: ",").compactMap { Int($0) }
    let maximumTokens = environment["ORVLET_ROW2311_TOKENS"].flatMap(Int.init) ?? 256
    let depth = environment["ORVLET_ROW2311_DEPTH"].flatMap(Int.init) ?? 3
    let reuseModes: [Bool] = switch environment["ORVLET_ROW2311_REUSE"] {
    case "0": [false]
    case "1": [true]
    default: [false, true]
    }
    var receipt: [String: Any] = ["folder": folder, "contexts": contexts, "maximumTokens": maximumTokens, "depth": depth]
    var comparisons: [[String: Any]] = []
    var failures: [String] = []

    for promptReuse in reuseModes {
      var options = EngineOptions()
      options.home = "/nonexistent"
      options.idleUnloadSeconds = 0
      options.promptReuse = promptReuse
      options.libraryFolders = [.init(id: "row2311", path: folder)]
      let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
      let probe = NativeRouteIdentityProbe()
      NativeRouteIdentityProbe.install(probe)
      defer { NativeRouteIdentityProbe.install(nil) }
      do {
        let target = try #require(await host.models().first { $0.libraryFolderId == "row2311" })
        func run(_ context: Int, partition: String) async throws -> Arm {
          var request = LocalInferenceRequest(
            messages: [.init(role: .user, content: Self.prompt(budget: context, tag: "row2311-\(context)-0"))],
            tools: [], toolChoice: .none, parallelTools: false, maxTokens: maximumTokens, temperature: 0)
          request.thinking = false
          request.sampling.presencePenalty = 0
          request.sampling.frequencyPenalty = 0
          // A partition of its own keeps every arm a cold prompt when prompt reuse is on.
          request.cachePartition = PromptCachePartition.forCaller(key: partition, salt: nil)
          let reply = try await host.complete(model: target.id, request: request)
          return Arm(record: probe.end(), text: reply.text, outputTokens: reply.outputTokens)
        }
        var plain: [Int: [Arm]] = [:], drafted: [Int: [Arm]] = [:]
        _ = try await host.load(target.id, profile: NativeLoadProfile())
        for context in contexts {
          plain[context] = [try await run(context, partition: "plain-a-\(context)"),
            try await run(context, partition: "plain-b-\(context)")]
        }
        _ = try await host.unload()
        var profile = NativeLoadProfile()
        profile.mtpDepth = depth
        _ = try await host.load(target.id, profile: profile)
        for context in contexts {
          drafted[context] = [try await run(context, partition: "mtp-a-\(context)"),
            try await run(context, partition: "mtp-b-\(context)")]
        }
        _ = try await host.unload()
        await host.shutdown()

        for context in contexts {
          guard let plainArms = plain[context], let draftedArms = drafted[context] else { continue }
          func note(_ name: String, _ left: Arm, _ right: Arm, required: Bool) {
            var comparison = Self.compare(left, right)
            comparison["check"] = name
            comparison["context"] = context
            comparison["promptReuse"] = promptReuse
            comparison["identical"] = Self.identical(comparison)
            comparison["mtpWidths"] = right.record.widths.reduce(into: [String: Int]()) { $0[String($1), default: 0] += 1 }
            comparisons.append(comparison)
            let data = try! JSONSerialization.data(withJSONObject: comparison, options: [.sortedKeys])
            print("[row2311-identity] " + String(decoding: data, as: UTF8.self))
            if required, !Self.identical(comparison) {
              failures.append("\(name) context \(context) promptReuse \(promptReuse)")
            }
          }
          // The baseline first: plain decoding must repeat itself, or no identity can be judged.
          note("plainRepeats", plainArms[0], plainArms[1], required: true)
          note("mtpRepeats", draftedArms[0], draftedArms[1], required: true)
          note("mtpEqualsPlain", plainArms[0], draftedArms[0], required: true)
          #expect(draftedArms[0].record.route == "mtp", "the MTP load did not serve the request on the MTP route")
          #expect(draftedArms[0].record.widths.contains { $0 > 0 }, "the MTP arm never drafted")
        }
      } catch {
        await host.shutdown()
        throw error
      }
    }
    receipt["comparisons"] = comparisons
    receipt["failures"] = failures
    if let path = environment["ORVLET_ROW2311_RECEIPT"] {
      try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: path))
    }
    #expect(failures.isEmpty, "not bit-identical: \(failures.joined(separator: "; "))")
  }
}
