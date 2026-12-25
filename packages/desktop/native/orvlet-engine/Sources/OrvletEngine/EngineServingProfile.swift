// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The engine's arithmetic serving profile (row 3357, specs/orvlet-engine.md, "Serving profiles").
///
/// `exact` is the default and keeps strict deterministic parity: greedy output is bit-identical to
/// the reference path, so parity, quality and promotion receipts measure it. `fast` is an explicit
/// opt-in that may use peak-throughput kernels whose results can differ in the last bits (long
/// prefill kernels, M5 NAX TF32 matmul, wide quantized matrix-vector, fused masked verify). The two
/// are never conflated: the active profile is part of the load settings, every status and response
/// reports it, and a request cannot switch it.
enum EngineServingProfile: String, Codable, Sendable, CaseIterable, Equatable {
  case exact
  case fast

  static let `default`: EngineServingProfile = .exact
  /// The profile this engine process was started with. Set once by `OrvletEngineMain.start` before
  /// MLX initializes; every later reader (status, response headers, load checks) sees the same value.
  nonisolated(unsafe) static var active: EngineServingProfile = .default
  /// The command-line flag (`--profile exact|fast`).
  static let flag = "--profile"

  /// Parses a profile name exactly (`exact` or `fast`); nil (absent) is the default. Anything else,
  /// including other spellings, fails closed.
  init(name: String?) throws {
    guard let name else { self = .default; return }
    guard let profile = EngineServingProfile(rawValue: name) else {
      throw CoreFailure(
        code: "invalid_serving_profile",
        message: "Unknown serving profile \(String(reflecting: name)). Choose exact (strict deterministic parity, the default) or fast.")
    }
    self = profile
  }

  /// Reads `--profile exact|fast` (or `--profile=fast`) from command-line arguments. Absent is
  /// `exact`; a missing value, an unknown name or two different values fail closed.
  static func parse(arguments: [String]) throws -> EngineServingProfile {
    var chosen: EngineServingProfile?
    var index = arguments.startIndex
    while index < arguments.endIndex {
      let argument = arguments[index]
      var value: String?
      if argument == flag {
        let next = arguments.index(after: index)
        guard next < arguments.endIndex, !arguments[next].hasPrefix("-") else {
          throw CoreFailure(code: "invalid_serving_profile", message: "\(flag) needs exact or fast.")
        }
        value = arguments[next]
        index = next
      } else if argument.hasPrefix(flag + "=") {
        value = String(argument.dropFirst(flag.count + 1))
      }
      if let value {
        let profile = try EngineServingProfile(name: value)
        if let chosen, chosen != profile {
          throw CoreFailure(code: "invalid_serving_profile", message: "\(flag) was given twice with different values.")
        }
        chosen = profile
      }
      index = arguments.index(after: index)
    }
    return chosen ?? .default
  }

  /// The arguments without `--profile <value>` / `--profile=<value>`, so subcommands (`bench`, …) that
  /// parse their own flags never see the process-wide profile flag `parse` already consumed.
  static func removingFlag(from arguments: [String]) -> [String] {
    var kept: [String] = []
    var index = arguments.startIndex
    while index < arguments.endIndex {
      let argument = arguments[index]
      if argument == flag {
        index = arguments.index(index, offsetBy: 2, limitedBy: arguments.endIndex) ?? arguments.endIndex
        continue
      }
      if !argument.hasPrefix(flag + "=") { kept.append(argument) }
      index = arguments.index(after: index)
    }
    return kept
  }

  /// A request may restate the loaded profile but never change it (a loopback request never changes
  /// the settings of the loaded model).
  static func resolve(requested: String?, loaded: EngineServingProfile) throws -> EngineServingProfile {
    guard let requested else { return loaded }
    let profile = try EngineServingProfile(name: requested)
    guard profile == loaded else {
      throw CoreFailure(
        code: "serving_profile_mismatch",
        message: "The loaded model serves the \(loaded.rawValue) profile; load it with \(flag) \(profile.rawValue) to use \(profile.rawValue).")
    }
    return profile
  }

  /// Greedy output must be bit-identical to the reference path.
  var requiresBitExactParity: Bool { self == .exact }
  /// M5 Neural Accelerator TF32 matrix multiply.
  var allowsTF32: Bool { self == .fast }
  /// Upstream wide quantized matrix-vector kernels (`qmv_wide`). Not wired yet: the pinned MLX
  /// patch keeps `qmv_wide` off for every profile (row 1120), so no profile reports it.
  var allowsWideQuantizedMatmul: Bool { false }
  /// Fused masked speculative verification. Not wired yet for any profile.
  var allowsFusedMaskedVerify: Bool { false }
  /// Long-context (32K–81K) prefill kernels that reorder reductions. Not wired yet for any profile.
  var allowsLongContextPrefillKernels: Bool { false }

  /// The peak-throughput kernels this profile may use, in a stable order.
  var enabledKernels: [String] {
    var kernels: [String] = []
    if allowsLongContextPrefillKernels { kernels.append("long-context-prefill") }
    if allowsTF32 { kernels.append("nax-tf32") }
    if allowsWideQuantizedMatmul { kernels.append("qmv-wide") }
    if allowsFusedMaskedVerify { kernels.append("fused-masked-verify") }
    return kernels
  }

  /// Applies the profile's process-wide MLX switches before MLX initializes. `fast` turns on the
  /// M5 Neural Accelerator TF32 matrix multiply (`MLX_ENABLE_TF32=1`) unless the process already set
  /// a precision explicitly; `exact` keeps the engine's full float32 default. Returns false when the
  /// environment could not be written.
  func configureProcessEnvironment() -> Bool {
    guard allowsTF32, getenv("MLX_ENABLE_TF32") == nil else { return true }
    return setenv("MLX_ENABLE_TF32", "1", 0) == 0
  }

  /// `fast` cannot be combined with settings that promise deterministic results.
  func loadProblem(batchInvariant: Bool) -> String? {
    guard self == .fast, batchInvariant else { return nil }
    return "The fast serving profile cannot be combined with batch-invariant results; use the exact profile."
  }

  /// Status and response metadata, so a client can never mistake one profile for the other.
  var metadata: EngineServingProfileMetadata {
    EngineServingProfileMetadata(servingProfile: rawValue, bitExactParity: requiresBitExactParity, enabledKernels: enabledKernels)
  }
}

/// The serving profile as reported in `status`, load results and response metadata.
struct EngineServingProfileMetadata: Codable, Equatable, Sendable {
  let servingProfile: String
  let bitExactParity: Bool
  let enabledKernels: [String]
}
