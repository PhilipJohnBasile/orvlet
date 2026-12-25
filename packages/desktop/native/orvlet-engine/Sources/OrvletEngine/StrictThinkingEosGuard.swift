// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/// Pure-CPU strict-thinking EOS guard (row 3454), mirroring
/// `evaluateStrictThinkingEosGuard` in `packages/shared/src/dec2026-audit-hardening.ts`.
///
/// Blocks premature `<eos>` inside an unclosed `<think>` block and forces `</think>`
/// once premature EOS is attempted or the configured thinking-token cap is reached.
/// Bound into OrvletEngine decoding through `NativeReasoningBudgetLoopProcessorRow1703`,
/// controlled via process CLI `--strict-thinking` and per-request `strict_thinking`.
enum StrictThinkingEosGuard {
  /// Process CLI flag (`--strict-thinking`, `--strict-thinking=true|false|1|0`).
  static let flag = "--strict-thinking"

  /// Process-wide default configured by `OrvletEngineMain.start` from `--strict-thinking`.
  /// Per-request `LocalInferenceRequest.strictThinking` overrides this when non-nil.
  nonisolated(unsafe) static var processDefaultEnabled: Bool = false

  struct State: Equatable {
    var insideThinkBlock: Bool
    var thinkingTokensGenerated: Int
    var maxThinkingTokens: Int?
    var candidateIsEos: Bool
    var strictThinking: Bool
  }

  struct Verdict: Equatable {
    var suppressEos: Bool
    var forceCloseThinkTag: Bool
    var reason: String
  }

  static func resolveEnabled(requestOverride: Bool?) -> Bool {
    requestOverride ?? processDefaultEnabled
  }

  /// Parses `--strict-thinking` (or `--strict-thinking=true|false|1|0`) from CLI arguments.
  /// Absent defaults to `false`. Unknown values or conflicting duplicate flags fail closed.
  static func parse(arguments: [String]) throws -> Bool {
    var chosen: Bool?
    for argument in arguments {
      let parsed: Bool
      if argument == flag {
        parsed = true
      } else if argument.hasPrefix(flag + "=") {
        let raw = String(argument.dropFirst(flag.count + 1)).lowercased()
        switch raw {
        case "true", "1": parsed = true
        case "false", "0": parsed = false
        default:
          throw CoreFailure(
            code: "invalid_input",
            message: "Unknown value \(String(reflecting: raw)) for \(flag). Use \(flag) or \(flag)=true|false.")
        }
      } else {
        continue
      }
      if let existing = chosen, existing != parsed {
        throw CoreFailure(
          code: "invalid_input",
          message: "\(flag) was given twice with conflicting values.")
      }
      chosen = parsed
    }
    return chosen ?? false
  }

  /// Strips `--strict-thinking` / `--strict-thinking=...` so subcommand parsers do not reject it.
  static func removingFlag(from arguments: [String]) -> [String] {
    arguments.filter { $0 != flag && !$0.hasPrefix(flag + "=") }
  }

  static func evaluate(_ state: State) -> Verdict {
    if !state.insideThinkBlock {
      return Verdict(suppressEos: false, forceCloseThinkTag: false, reason: "Outside think block.")
    }
    if let maxThinkingTokens = state.maxThinkingTokens, maxThinkingTokens > 0,
      state.thinkingTokensGenerated >= maxThinkingTokens {
      return Verdict(
        suppressEos: state.candidateIsEos,
        forceCloseThinkTag: true,
        reason: "Thinking budget reached (\(state.thinkingTokensGenerated)/\(maxThinkingTokens)); inject </think> and emit answer.")
    }
    if state.strictThinking && state.candidateIsEos {
      return Verdict(
        suppressEos: true,
        forceCloseThinkTag: true,
        reason: "Blocked premature <eos> inside unclosed <think> block (--strict-thinking).")
    }
    return Verdict(suppressEos: false, forceCloseThinkTag: false, reason: "Continue thinking.")
  }
}
