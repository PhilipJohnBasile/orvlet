// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import LocalAuthentication
import OrvletMacKitCore
import XCTest

final class OrvletMacKitTests: XCTestCase {
  private func parseJSONObject(_ line: String) throws -> [String: Any] {
    let data = Data(line.trimmingCharacters(in: .whitespacesAndNewlines).utf8)
    let raw = try JSONSerialization.jsonObject(with: data)
    guard let dict = raw as? [String: Any] else {
      XCTFail("Expected JSON object, got: \(line)")
      return [:]
    }
    return dict
  }

  func testCLIHelpAndVersionAndUnknownSubcommand() throws {
    let help = OrvletMacKitCLI.dispatch(arguments: ["--help"])
    XCTAssertEqual(help.exitCode, 0)
    XCTAssertTrue(help.stdout.contains("auth"))
    XCTAssertTrue(help.stdout.contains("quicklook"))
    XCTAssertTrue(help.stdout.contains("haptics"))
    XCTAssertTrue(help.stdout.contains("system-qos"))

    let shortHelp = OrvletMacKitCLI.dispatch(arguments: ["-h"])
    XCTAssertEqual(shortHelp.exitCode, 0)
    XCTAssertEqual(shortHelp.stdout, help.stdout)

    let version = OrvletMacKitCLI.dispatch(arguments: ["--version"])
    XCTAssertEqual(version.exitCode, 0)
    XCTAssertEqual(version.stdout, "orvlet-mac-kit \(OrvletMacKitCLI.version)\n")

    let missing = OrvletMacKitCLI.dispatch(arguments: [])
    XCTAssertEqual(missing.exitCode, 64)
    let missingJSON = try parseJSONObject(missing.stdout)
    XCTAssertEqual(missingJSON["ok"] as? Bool, false)
    XCTAssertEqual(missingJSON["error"] as? String, "usage")

    let unknown = OrvletMacKitCLI.dispatch(arguments: ["nonexistent-cmd"])
    XCTAssertEqual(unknown.exitCode, 64)
    let unknownJSON = try parseJSONObject(unknown.stdout)
    XCTAssertEqual(unknownJSON["ok"] as? Bool, false)
    XCTAssertEqual(unknownJSON["error"] as? String, "unknown-subcommand")
  }

  func testAuthArgumentParsingAndProtocolFormattingWithoutInteractiveUI() throws {
    XCTAssertEqual(
      AuthCommand.parseArguments(["status"]),
      .success(AuthRequest(format: .appLock, action: .status))
    )
    XCTAssertEqual(
      AuthCommand.parseArguments(["authenticate"]),
      .success(AuthRequest(format: .appLock, action: .authenticate(reason: AuthCommand.defaultReason)))
    )
    XCTAssertEqual(
      AuthCommand.parseArguments(["authenticate", "--reason", "unlock workspace"]),
      .success(AuthRequest(format: .appLock, action: .authenticate(reason: "unlock workspace")))
    )
    XCTAssertEqual(
      AuthCommand.parseArguments(["--format", "device-owner", "status"]),
      .success(AuthRequest(format: .deviceOwner, action: .status))
    )
    XCTAssertEqual(
      AuthCommand.parseArguments(["--format", "device-owner", "authenticate", "unlock Orvlet"]),
      .success(AuthRequest(format: .deviceOwner, action: .authenticate(reason: "unlock Orvlet")))
    )

    // Invalid auth arguments fail closed without touching LocalAuthentication UI.
    XCTAssertEqual(AuthCommand.parseArguments([]), .failure(.missingAction))
    XCTAssertEqual(AuthCommand.parseArguments(["--format", "invalid", "status"]), .failure(.invalidFormat("invalid")))
    XCTAssertEqual(AuthCommand.parseArguments(["--format", "device-owner", "authenticate"]), .failure(.invalidReason))
    XCTAssertEqual(AuthCommand.parseArguments(["authenticate", ""]), .failure(.invalidReason))
    XCTAssertEqual(
      AuthCommand.parseArguments(["authenticate", String(repeating: "x", count: 201)]),
      .failure(.invalidReason)
    )
    XCTAssertEqual(AuthCommand.parseArguments(["status", "extra"]), .failure(.unexpectedArguments))

    // Protocol formatting for app-lock and device-owner formats.
    let appLockStatus = AuthCommand.formatStatusPayload(format: .appLock, available: true, method: "touchID")
    XCTAssertEqual(appLockStatus["ok"] as? Bool, true)
    XCTAssertEqual(appLockStatus["available"] as? Bool, true)
    XCTAssertEqual(appLockStatus["method"] as? String, "touchID")

    let appLockUnavailable = AuthCommand.formatStatusPayload(format: .appLock, available: false, method: "touchID")
    XCTAssertEqual(appLockUnavailable["method"] as? String, "none")

    let deviceOwnerStatus = AuthCommand.formatStatusPayload(format: .deviceOwner, available: true, method: "opticID")
    XCTAssertEqual(deviceOwnerStatus["available"] as? Bool, true)
    XCTAssertEqual(deviceOwnerStatus["biometry"] as? String, "other")

    let (appLockSuccess, appLockCode) = AuthCommand.formatAuthenticateSuccess(format: .appLock, methodLabel: "device-owner")
    XCTAssertEqual(appLockCode, 0)
    XCTAssertEqual(appLockSuccess["ok"] as? Bool, true)

    let (deviceSuccess, deviceCode) = AuthCommand.formatAuthenticateSuccess(
      format: .deviceOwner,
      methodLabel: "biometrics-or-companion"
    )
    XCTAssertEqual(deviceCode, 0)
    XCTAssertEqual(deviceSuccess["result"] as? String, "success")
    XCTAssertEqual(deviceSuccess["method"] as? String, "biometrics-or-companion")

    let (cancelPayload, cancelExit) = AuthCommand.formatAuthenticateFailure(
      format: .deviceOwner,
      category: "cancelled",
      laErrorCode: LAError.Code.userCancel.rawValue
    )
    XCTAssertEqual(cancelExit, 1)
    XCTAssertEqual(cancelPayload["result"] as? String, "cancelled")

    let (unavailPayload, unavailExit) = AuthCommand.formatAuthenticateFailure(
      format: .deviceOwner,
      category: "unavailable",
      laErrorCode: LAError.Code.passcodeNotSet.rawValue
    )
    XCTAssertEqual(unavailExit, 3)
    XCTAssertEqual(unavailPayload["result"] as? String, "unavailable")

    XCTAssertEqual(AuthCommand.classifyLAErrorCode(.userCancel), "cancelled")
    XCTAssertEqual(AuthCommand.classifyLAErrorCode(.systemCancel), "cancelled")
    XCTAssertEqual(AuthCommand.classifyLAErrorCode(.passcodeNotSet), "unavailable")
    XCTAssertEqual(AuthCommand.classifyLAErrorCode(.authenticationFailed), "failed")

    // Invalid auth dispatch returns exit 64 JSON without invoking LAContext.
    let badDispatch = OrvletMacKitCLI.dispatch(arguments: ["auth", "bogus"])
    XCTAssertEqual(badDispatch.exitCode, 64)
    let badJSON = try parseJSONObject(badDispatch.stdout)
    XCTAssertEqual(badJSON["ok"] as? Bool, false)
    XCTAssertEqual(badJSON["error"] as? String, "usage")
  }

  func testQuickLookFailClosedPathAndDimensionValidation() throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-mac-kit-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let sampleFile = tempDir.appendingPathComponent("sample.txt")
    try Data("hello quicklook".utf8).write(to: sampleFile)

    let brokenLink = tempDir.appendingPathComponent("broken-link")
    try FileManager.default.createSymbolicLink(atPath: brokenLink.path, withDestinationPath: "/nonexistent/orvlet-target")

    let outputSymlink = tempDir.appendingPathComponent("out-link.png")
    try FileManager.default.createSymbolicLink(atPath: outputSymlink.path, withDestinationPath: sampleFile.path)

    // Relative path rejected.
    if case .failure(let err) = QuickLookCommand.parseAndValidate(["relative/file.pdf"]) {
      XCTAssertEqual(err.code, "invalid-path")
    } else {
      XCTFail("Expected relative path rejection")
    }

    // Traversal segment rejected.
    if case .failure(let err) = QuickLookCommand.parseAndValidate(["/tmp/../etc/passwd"]) {
      XCTAssertEqual(err.code, "invalid-path")
    } else {
      XCTFail("Expected path traversal rejection")
    }

    // Directory rejected (must be regular file).
    if case .failure(let err) = QuickLookCommand.parseAndValidate([tempDir.path]) {
      XCTAssertEqual(err.code, "not-regular-file")
    } else {
      XCTFail("Expected directory rejection")
    }

    // Broken symlink rejected.
    if case .failure(let err) = QuickLookCommand.parseAndValidate([brokenLink.path]) {
      XCTAssertEqual(err.code, "file-not-found")
    } else {
      XCTFail("Expected broken symlink rejection")
    }

    // Size bounds enforced (64..2048).
    if case .failure(let err) = QuickLookCommand.parseAndValidate([sampleFile.path, "--size", "32"]) {
      XCTAssertEqual(err.code, "invalid-size")
    } else {
      XCTFail("Expected too-small size rejection")
    }

    if case .failure(let err) = QuickLookCommand.parseAndValidate([sampleFile.path, "--size", "4096"]) {
      XCTAssertEqual(err.code, "invalid-size")
    } else {
      XCTFail("Expected too-large size rejection")
    }

    // Scale bounds enforced (1..3).
    if case .failure(let err) = QuickLookCommand.parseAndValidate([sampleFile.path, "--scale", "0.5"]) {
      XCTAssertEqual(err.code, "invalid-scale")
    } else {
      XCTFail("Expected scale rejection")
    }

    // Output symlink rejected.
    if case .failure(let err) = QuickLookCommand.parseAndValidate([sampleFile.path, "--output", outputSymlink.path]) {
      XCTAssertEqual(err.code, "invalid-output-path")
    } else {
      XCTFail("Expected output symlink rejection")
    }

    // Conflicting --output and --base64 rejected.
    let validOutput = tempDir.appendingPathComponent("preview.png").path
    if case .failure(let err) = QuickLookCommand.parseAndValidate([sampleFile.path, "--output", validOutput, "--base64"]) {
      XCTAssertEqual(err.code, "conflicting-output-mode")
    } else {
      XCTFail("Expected conflicting output mode rejection")
    }

    // Valid regular file passes validation with resolved canonical path.
    switch QuickLookCommand.parseAndValidate([sampleFile.path, "--size", "256", "--scale", "2", "--output", validOutput]) {
    case .success(let opts):
      XCTAssertEqual(opts.size, 256)
      XCTAssertEqual(opts.scale, 2.0)
      XCTAssertTrue(opts.inputPath.hasSuffix("/sample.txt"))
      XCTAssertNotNil(opts.outputPath)
    case .failure(let err):
      XCTFail("Unexpected failure: \(err)")
    }

    // Dispatch fails closed with exit 64 JSON on invalid size.
    let cliReject = OrvletMacKitCLI.dispatch(arguments: ["quicklook", sampleFile.path, "--size", "16"])
    XCTAssertEqual(cliReject.exitCode, 64)
    let cliJSON = try parseJSONObject(cliReject.stdout)
    XCTAssertEqual(cliJSON["ok"] as? Bool, false)
    XCTAssertEqual(cliJSON["error"] as? String, "invalid-size")
  }

  func testHapticsArgumentValidation() {
    XCTAssertEqual(HapticsCommand.parsePattern(["alignment"]), .alignment)
    XCTAssertEqual(HapticsCommand.parsePattern(["levelChange"]), .levelChange)
    XCTAssertEqual(HapticsCommand.parsePattern(["generic"]), .generic)
    XCTAssertNil(HapticsCommand.parsePattern([]))
    XCTAssertNil(HapticsCommand.parsePattern(["unknown"]))
    XCTAssertNil(HapticsCommand.parsePattern(["alignment", "extra"]))

    let invalid = OrvletMacKitCLI.dispatch(arguments: ["haptics", "invalid"])
    XCTAssertEqual(invalid.exitCode, 64)
  }

  func testSystemQoSLiveJSONTelemetryOnUtilityQueue() throws {
    let result = OrvletMacKitCLI.dispatch(arguments: ["system-qos"])
    XCTAssertEqual(result.exitCode, 0)

    let json = try parseJSONObject(result.stdout)
    XCTAssertEqual(json["ok"] as? Bool, true)

    let thermalState = json["thermalState"] as? String
    XCTAssertNotNil(thermalState)
    XCTAssertTrue(["nominal", "fair", "serious", "critical"].contains(thermalState ?? ""))

    XCTAssertNotNil(json["isLowPowerModeEnabled"] as? Bool)

    let physicalMemory = (json["physicalMemoryBytes"] as? NSNumber)?.uint64Value ?? 0
    let availableMemory = (json["availableMemoryBytes"] as? NSNumber)?.uint64Value ?? 0
    let activeProcessors = (json["activeProcessorCount"] as? NSNumber)?.intValue ?? 0
    XCTAssertGreaterThan(physicalMemory, 0)
    XCTAssertGreaterThan(availableMemory, 0)
    XCTAssertLessThanOrEqual(availableMemory, physicalMemory)
    XCTAssertGreaterThan(activeProcessors, 0)
    XCTAssertEqual(json["qosClass"] as? String, "utility")

    // Rejects extraneous arguments.
    let badArgs = OrvletMacKitCLI.dispatch(arguments: ["system-qos", "--unexpected"])
    XCTAssertEqual(badArgs.exitCode, 64)
  }
}
