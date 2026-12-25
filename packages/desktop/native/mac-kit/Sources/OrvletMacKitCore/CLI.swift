// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

public struct CommandResult: Sendable, Equatable {
  public let exitCode: Int32
  public let stdout: String
  public let stderr: String

  public init(exitCode: Int32, stdout: String = "", stderr: String = "") {
    self.exitCode = exitCode
    self.stdout = stdout
    self.stderr = stderr
  }
}

public enum OrvletMacKitCLI {
  public static let binaryName = "orvlet-mac-kit"
  public static let version = "1.0.0"

  public static func helpText() -> String {
    """
    \(binaryName) \(version) — consolidated non-TCC macOS utility helper for Orvlet

    USAGE:
      \(binaryName) <subcommand> [options]

    SUBCOMMANDS:
      auth        LocalAuthentication Touch ID / companion / Mac password verification
                  Usage: \(binaryName) auth [--format app-lock|device-owner] <status|authenticate> [reason]
      quicklook   Native macOS Quick Look PNG preview generator (utility QoS)
                  Usage: \(binaryName) quicklook <file-path> [--size 64..2048] [--scale 1..3] [--output <png-path> | --base64]
      haptics     Trigger AppKit NSHapticFeedbackManager feedback
                  Usage: \(binaryName) haptics <alignment|levelChange|generic>
      system-qos  Pure-CPU Apple Silicon thermal, power, and memory telemetry (utility QoS)
                  Usage: \(binaryName) system-qos

    OPTIONS:
      -h, --help     Show this help message and exit
      -v, --version  Show version information and exit
    """
      + "\n"
  }

  public static func versionText() -> String {
    "\(binaryName) \(version)\n"
  }

  public static func encodeJSONLine(_ object: [String: Any]) -> String {
    let options: JSONSerialization.WritingOptions = [.sortedKeys]
    guard
      let data = try? JSONSerialization.data(withJSONObject: object, options: options),
      let text = String(data: data, encoding: .utf8)
    else {
      return "{\"error\":\"encoding-failed\",\"ok\":false}\n"
    }
    return text + "\n"
  }

  public static func dispatch(arguments: [String]) -> CommandResult {
    guard let subcommand = arguments.first else {
      return CommandResult(
        exitCode: 64,
        stdout: encodeJSONLine(["ok": false, "error": "usage", "message": "Missing subcommand."]),
        stderr: "usage: \(binaryName) <auth|quicklook|haptics|system-qos|--help|--version>\n"
      )
    }

    let rest = Array(arguments.dropFirst())
    switch subcommand {
    case "--help", "-h", "help":
      return CommandResult(exitCode: 0, stdout: helpText())
    case "--version", "-v", "version":
      return CommandResult(exitCode: 0, stdout: versionText())
    case "auth":
      return AuthCommand.run(rest)
    case "quicklook":
      return QuickLookCommand.run(rest)
    case "haptics":
      return HapticsCommand.run(rest)
    case "system-qos":
      return SystemQoSCommand.run(rest)
    default:
      return CommandResult(
        exitCode: 64,
        stdout: encodeJSONLine([
          "ok": false,
          "error": "unknown-subcommand",
          "message": "Unknown subcommand: \(subcommand)",
        ]),
        stderr: "error: unknown subcommand '\(subcommand)'\n"
      )
    }
  }

  public static func runAndExit(arguments: [String]) -> Never {
    let result = dispatch(arguments: arguments)
    if !result.stdout.isEmpty {
      FileHandle.standardOutput.write(Data(result.stdout.utf8))
    }
    if !result.stderr.isEmpty {
      FileHandle.standardError.write(Data(result.stderr.utf8))
    }
    exit(result.exitCode)
  }
}
