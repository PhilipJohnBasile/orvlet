// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// `orvlet-engine chip-profile` (row 3010): prints the detected chip profile, the policy and the
/// tuned defaults as JSON, and the power policy at each thermal state. With `--brand` it evaluates
/// a named chip (a simulated profile) so the MacBook Neo row can be checked without the hardware.
enum EngineChipProfileCommand {
  static let usage = """
    usage: orvlet-engine chip-profile [--brand "Apple A18 Pro"] [--memory-bytes N] [--gpu-cores N]
                                      [--performance-cores N] [--efficiency-cores N] [--os-major N]
    """

  struct Arguments: Equatable {
    var brand: String?
    var memoryBytes: UInt64?
    var gpuCores: Int?
    var performanceCores: Int?
    var efficiencyCores: Int?
    var osMajor: Int?
  }

  static func parse(_ arguments: [String]) throws -> Arguments {
    var result = Arguments()
    var index = 0
    func value() throws -> String {
      index += 1
      guard index < arguments.count else {
        throw CoreFailure(code: "invalid_input", message: "\(arguments[index - 1]) needs a value.\n\(usage)")
      }
      return arguments[index]
    }
    func number() throws -> Int {
      let text = try value()
      guard let number = Int(text) else {
        throw CoreFailure(code: "invalid_input", message: "\(arguments[index - 1]) needs a number, not \(text).")
      }
      return number
    }
    while index < arguments.count {
      switch arguments[index] {
      case "--brand": result.brand = try value()
      case "--memory-bytes": result.memoryBytes = UInt64(max(0, try number()))
      case "--gpu-cores": result.gpuCores = try number()
      case "--performance-cores": result.performanceCores = try number()
      case "--efficiency-cores": result.efficiencyCores = try number()
      case "--os-major": result.osMajor = try number()
      default: throw CoreFailure(code: "invalid_input", message: "Unknown option \(arguments[index]).\n\(usage)")
      }
      index += 1
    }
    return result
  }

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    do {
      let parsed = try parse(arguments)
      let profile: ChipProfile
      let source: String
      if let brand = parsed.brand {
        profile = ChipProfile.make(brand: brand, gpuCores: parsed.gpuCores, memoryBytes: parsed.memoryBytes,
          performanceCores: parsed.performanceCores, efficiencyCores: parsed.efficiencyCores,
          osMajor: parsed.osMajor ?? ProcessInfo.processInfo.operatingSystemVersion.majorVersion, simulated: true)
        source = "simulated"
      } else {
        profile = .current
        source = profile.simulated ? "simulated" : "this-mac"
      }
      let tuning = parsed.brand == nil ? ChipTuning.current : ChipTuning.for(profile)
      let policy = ChipPolicy.for(profile, tensorOpsVerified: tuning.source == .measured && tuning.matrixUnitPrefill)
      var power: [[String: Any]] = []
      for state in UInt32(0)...3 {
        let conditions = EnginePowerConditions(thermalState: state, lowPowerMode: false, powerSource: .ac)
        let resolved = EnginePowerPolicy.resolveTuned(mode: .balanced, conditions: conditions, tuning: tuning)
        power.append([
          "thermalState": Int(state), "dutyCycle": resolved.dutyCycle,
          "decodeSlotLimit": resolved.decodeSlotLimit as Any, "backgroundPaused": resolved.backgroundPaused,
          "reasons": resolved.reasons,
        ])
      }
      var profileDict: [String: Any] = [
        "name": profile.name, "family": String(describing: profile.family), "tier": profile.tier.rawValue,
        "gpuCores": profile.gpuCores as Any, "memoryBytes": profile.memoryBytes as Any,
        "performanceCores": profile.performanceCores as Any, "efficiencyCores": profile.efficiencyCores as Any,
        "osMajor": profile.osMajor, "simulated": profile.simulated, "isMacBookNeo": profile.isMacBookNeo,
        "hasGPUTensorOps": profile.hasGPUTensorOps, "hasNativeFP8TensorOps": profile.hasNativeFP8TensorOps,
        "hasAMX": profile.hasAMX, "hasSME": profile.hasSME,
        "hasNeuralEngine": profile.hasNeuralEngine, "supportsHybridANEGPU": profile.supportsHybridANEGPU,
      ]
      if let perfLevel0Name = profile.perfLevel0Name { profileDict["perfLevel0Name"] = perfLevel0Name }
      if let perfLevel1Name = profile.perfLevel1Name { profileDict["perfLevel1Name"] = perfLevel1Name }
      if let hardwareCapabilities = profile.hardwareCapabilities {
        profileDict["hardwareCapabilities"] = hardwareCapabilities.dictionary
      }
      let object: [String: Any] = [
        "object": "orvlet.chip-profile",
        "source": source,
        "profile": profileDict,
        "policy": [
          "densePrefill": policy.densePrefill.rawValue, "matrixUnit": policy.matrixUnit.rawValue,
          "reasons": policy.reasons,
        ],
        "tuning": [
          "weightBits": tuning.weightBits as Any, "kvBits": tuning.kvBits as Any,
          "kvGroupSize": tuning.kvGroupSize as Any, "contextTokens": tuning.contextTokens as Any,
          "parallel": tuning.parallel as Any, "prefillChunk": tuning.prefillChunk as Any,
          "thermalStartsAtState": tuning.thermal.startsAtState,
          "fairDutyCycle": tuning.thermal.fairDutyCycle,
          "seriousDutyCycle": tuning.thermal.seriousDutyCycle,
          "criticalDutyCycle": tuning.thermal.criticalDutyCycle,
          "reasons": tuning.reasons,
        ],
        "powerBalanced": power,
      ]
      let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
      write(String(decoding: data, as: UTF8.self))
      return 0
    } catch {
      write("orvlet-engine chip-profile: \(LocalModelServer.message(for: error))")
      return 1
    }
  }
}
