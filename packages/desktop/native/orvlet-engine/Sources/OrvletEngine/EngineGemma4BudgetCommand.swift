// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// `orvlet-engine gemma4-ssd-budget --model <folder> --context <tokens> [--budget-gb <n>]`
/// (specs/gemma4-expert-streaming-row-1975.md). Prints the resident and streaming budget for a
/// Gemma 4 26B-A4B expert pack as one JSON object, and fails when the pack does not fit.
enum EngineGemma4BudgetCommand {
  static let usage = "Usage: orvlet-engine gemma4-ssd-budget --model <folder> --context <tokens> [--budget-gb <n>] [--pool-slots <n>]"

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    do {
      var model: String?
      var context = 0
      var budgetGB = 8.0
      var poolSlots = NativeGemma4ExpertStore.minimumSlots
      var index = 0
      while index < arguments.count {
        switch arguments[index] {
        case "--model": index += 1; model = index < arguments.count ? arguments[index] : nil
        case "--context":
          index += 1
          context = index < arguments.count ? Int(arguments[index]) ?? 0 : 0
        case "--budget-gb":
          index += 1
          budgetGB = index < arguments.count ? Double(arguments[index]) ?? 8 : 8
        case "--pool-slots":
          index += 1
          poolSlots = index < arguments.count ? Int(arguments[index]) ?? poolSlots : poolSlots
        case "--help", "-h": write(usage); return 0
        default:
          throw CoreFailure(code: "invalid_input", message: "Unknown argument \(arguments[index]).\n\(usage)")
        }
        index += 1
      }
      guard let model, context > 0 else {
        throw CoreFailure(code: "invalid_input", message: "gemma4-ssd-budget needs --model and a positive --context.")
      }
      let directory = URL(fileURLWithPath: model, isDirectory: true).standardizedFileURL
      let configURL = directory.appendingPathComponent("config.json")
      guard let data = try? Data(contentsOf: configURL), data.count <= 8 << 20,
        let configuration = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else {
        throw CoreFailure(code: "invalid_input", message: "The model folder has no readable config.json.")
      }
      if NativeGemma4ExpertStore.supports(directory: directory) {
        // An MLX-quantized pack is priced from its real tensor sizes (row 1975).
        let measured = try NativeGemma4ExpertBudget.measured(
          directory: directory, contextTokens: context, poolSlots: poolSlots)
        let budget = Int(budgetGB * 1_000_000_000)
        let object: [String: Any] = [
          "object": "orvlet.gemma4-ssd-budget", "model": directory.path, "layout": "mlx-quantized",
          "coreBytes": measured.coreBytes, "otherModalityBytes": measured.otherModalityBytes,
          "expertPackBytes": measured.expertPackBytes, "bytesPerExpert": measured.bytesPerExpert,
          "streamedBytesPerToken": measured.perTokenExpertBytes, "keyValueBytes": measured.keyValueBytes,
          "workspaceBytes": measured.workspaceBytes, "poolSlots": measured.poolSlots,
          "poolBytes": measured.poolBytes, "residentBytes": measured.residentBytes,
          "budgetBytes": budget, "headroomBytes": budget - measured.residentBytes,
          "contextTokens": context, "fits": measured.residentBytes <= budget,
        ]
        let encoded = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        write(String(decoding: encoded, as: UTF8.self))
        return measured.residentBytes <= budget ? 0 : 1
      }
      let plan = try NativeGemma4ExpertBudget.plan(directory: directory, configuration: configuration,
        contextTokens: context, budgetBytes: Int(budgetGB * 1_000_000_000))
      let object: [String: Any] = [
        "object": "orvlet.gemma4-ssd-budget",
        "model": directory.path,
        "layers": plan.geometry.layers,
        "experts": plan.geometry.experts,
        "expertsPerToken": plan.geometry.expertsPerToken,
        "coreParameters": plan.coreParameters,
        "expertParameters": plan.expertParameters,
        "coreBits": plan.coreStorage.bits,
        "expertBits": plan.expertStorage.bits,
        "coreBytes": plan.coreBytes,
        "keyValueBytes": plan.keyValueBytes,
        "workspaceBytes": plan.workspaceBytes,
        "residentBytes": plan.residentBytes,
        "budgetBytes": plan.budgetBytes,
        "headroomBytes": plan.headroomBytes,
        "expertPackBytes": plan.expertPackBytes,
        "streamedBytesPerToken": plan.streamedBytesPerToken,
        "contextTokens": plan.contextTokens,
        "fits": plan.fits,
      ]
      let encoded = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
      write(String(decoding: encoded, as: UTF8.self))
      return plan.fits ? 0 : 1
    } catch {
      let failure = error as? CoreFailure
      write("{\"object\":\"orvlet.gemma4-ssd-budget\",\"error\":\"\(failure?.code ?? "failed")\","
        + "\"message\":\"\((failure?.message ?? error.localizedDescription).replacingOccurrences(of: "\"", with: "'"))\"}")
      return 1
    }
  }
}
