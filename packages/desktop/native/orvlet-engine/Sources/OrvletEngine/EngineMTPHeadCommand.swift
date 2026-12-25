// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// `orvlet-engine mtp-head-report --model <folder>` (specs/mtp-head-admission-rows-2010-2013.md).
/// Prints the MTP head plan for a native checkpoint as one JSON object: the tensors the head needs,
/// the ones the folder is missing, its stored bytes and its per-token cache. A folder with no head
/// tensor reports `"head": null` instead of failing, so the command is safe to point at any pack.
///
/// This is a diagnostic surface. The load path is unchanged: building the MLX head and the Metal
/// drafting pass is the follow-up, and the plan is its input.
enum EngineMTPHeadCommand {
  static let usage = "Usage: orvlet-engine mtp-head-report --model <folder>"

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    do {
      var model: String?
      var index = 0
      while index < arguments.count {
        switch arguments[index] {
        case "--model": index += 1; model = index < arguments.count ? arguments[index] : nil
        case "--help", "-h": write(usage); return 0
        default:
          throw CoreFailure(code: "invalid_input", message: "Unknown argument \(arguments[index]).\n\(usage)")
        }
        index += 1
      }
      guard let model else {
        throw CoreFailure(code: "invalid_input", message: "mtp-head-report needs --model <folder>.")
      }
      let directory = URL(fileURLWithPath: model, isDirectory: true).standardizedFileURL
      let configURL = directory.appendingPathComponent("config.json")
      guard let data = try? Data(contentsOf: configURL), data.count <= 16 << 20,
        let configuration = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else {
        throw CoreFailure(code: "invalid_input", message: "The model folder has no readable config.json.")
      }
      let plan = try NativeMTPHeadAdmission.plan(directory: directory, configuration: configuration)
      var object: [String: Any] = ["object": "orvlet.mtp-head-report", "model": directory.path]
      if let plan {
        object["head"] = [
          "family": plan.family.rawValue,
          "complete": plan.complete,
          "tensors": plan.tensors.count,
          "missing": plan.missing,
          "residentBytes": plan.residentBytes,
          "cacheBytesPerToken": plan.cacheBytesPerToken,
          "proposals": plan.proposals,
          "blocks": plan.blocks.map { ["index": $0.index, "kind": $0.kind] },
        ] as [String: Any]
      } else {
        object["head"] = NSNull()
      }
      let encoded = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
      write(String(decoding: encoded, as: UTF8.self))
      return 0
    } catch {
      let failure = error as? CoreFailure
      write("{\"object\":\"orvlet.mtp-head-report\",\"error\":\"\(failure?.code ?? "failed")\","
        + "\"message\":\"\((failure?.message ?? error.localizedDescription).replacingOccurrences(of: "\"", with: "'"))\"}")
      return 1
    }
  }
}
