// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// An attached vault image: the whole-disk device and where its APFS volume is mounted.
public struct VaultAttachment: Codable, Equatable, Sendable {
  public let device: String
  public let mountPoint: String
}

/// macOS disk images through `diskutil image` (AES-256 encrypted APFS sparsebundles). Passphrases go
/// to the tool on stdin only, never as arguments or into output; tool output stays out of errors.
public struct DiskImageTool: Sendable {
  public let diskutil: String
  public let hdiutil: String

  public init(diskutil: String = "/usr/sbin/diskutil", hdiutil: String = "/usr/bin/hdiutil") {
    self.diskutil = diskutil
    self.hdiutil = hdiutil
  }

  /// Creates a blank AES-256 encrypted APFS sparsebundle. It is not left attached.
  public func create(at image: URL, volumeName: String, sizeBytes: UInt64, passphrase: Data) throws {
    guard !FileManager.default.fileExists(atPath: image.path) else { throw VaultError.imageExists }
    let result = try run(diskutil, ["image", "create", "blank", "--encrypt", "--stdinpassphrase", "--plist",
      "--format", "UDSB", "--size", String(sizeBytes), "--volumeName", volumeName, "--fs", "APFS", image.path],
      secrets: [passphrase], timeout: 600)
    guard result.status == 0 else { throw VaultError.imageCreateFailed }
  }

  /// Attaches the image hidden from the Finder (`--nobrowse`) at `mountPoint`, without set-user-id,
  /// devices or executables. Returns the attachment only when that exact mount point holds its APFS volume.
  public func attach(_ image: URL, at mountPoint: URL, passphrase: Data) throws -> VaultAttachment {
    guard FileManager.default.fileExists(atPath: image.path) else { throw VaultError.imageMissing }
    let result = try run(diskutil, ["image", "attach", "--stdinpassphrase", "--plist", "--nobrowse",
      "--mountPoint", mountPoint.path, "--mountOptions", "nosuid,nodev,noexec", image.path],
      secrets: [passphrase], timeout: 120)
    if result.status != 0 {
      throw result.stderr.localizedCaseInsensitiveContains("incorrect passphrase")
        ? VaultError.incorrectPassphrase : VaultError.imageAttachFailed
    }
    guard let attachment = Self.attachment(fromPlist: result.stdout, mountPoint: mountPoint.path) else {
      // Mounted somewhere else or not as expected: never leave it attached.
      if let device = Self.wholeDisk(fromPlist: result.stdout) { _ = try? eject(device) }
      throw VaultError.imageAttachFailed
    }
    return attachment
  }

  /// Ejects the whole disk. Fails (and leaves it attached) when files on it are still open.
  public func eject(_ device: String) throws {
    guard device.range(of: "^disk[0-9]+$", options: .regularExpression) != nil else { throw VaultError.invalidRequest }
    let result = try run(diskutil, ["eject", device], secrets: [], timeout: 120)
    guard result.status == 0 else { throw VaultError.imageAttachFailed }
  }

  /// Replaces the image's passphrase (its data key is unchanged; only the wrapping changes).
  public func changePassphrase(_ image: URL, from old: Data, to new: Data) throws {
    guard FileManager.default.fileExists(atPath: image.path) else { throw VaultError.imageMissing }
    let result = try run(hdiutil, ["chpass", "-oldstdinpass", "-newstdinpass", image.path], secrets: [old, new], timeout: 120)
    guard result.status == 0 else {
      throw result.stderr.localizedCaseInsensitiveContains("passphrase") || result.stderr.localizedCaseInsensitiveContains("authentication")
        ? VaultError.incorrectPassphrase : VaultError.passphraseChangeFailed
    }
  }

  /// Whether the image is encrypted, read from its header without a passphrase.
  public func isEncrypted(_ image: URL) throws -> Bool {
    let result = try run(hdiutil, ["isencrypted", "-plist", image.path], secrets: [], timeout: 60)
    guard result.status == 0, let plist = try? PropertyListSerialization.propertyList(from: Data(result.stdout.utf8), format: nil) as? [String: Any] else {
      throw VaultError.imageMissing
    }
    return plist["encrypted"] as? Bool ?? false
  }

  /// Images attached now whose backing file is `image` (after a crash they may still be attached).
  public func attachedDevices(of image: URL) throws -> [String] {
    let result = try run(hdiutil, ["info", "-plist"], secrets: [], timeout: 60)
    guard result.status == 0, let plist = try? PropertyListSerialization.propertyList(from: Data(result.stdout.utf8), format: nil) as? [String: Any],
      let images = plist["images"] as? [[String: Any]] else { throw VaultError.ioFailed }
    let target = image.resolvingSymlinksInPath().standardizedFileURL.path
    return images.compactMap { entry in
      guard let path = entry["image-path"] as? String,
        URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path == target,
        let entities = entry["system-entities"] as? [[String: Any]] else { return nil }
      return entities.compactMap { $0["dev-entry"] as? String }
        .compactMap { $0.split(separator: "/").last.map(String.init) }
        .first { $0.range(of: "^disk[0-9]+$", options: .regularExpression) != nil }
    }
  }

  // MARK: Parsing

  static func attachment(fromPlist text: String, mountPoint: String) -> VaultAttachment? {
    guard let plist = try? PropertyListSerialization.propertyList(from: Data(text.utf8), format: nil) as? [String: Any],
      let entities = plist["system-entities"] as? [[String: Any]] else { return nil }
    let expected = URL(fileURLWithPath: mountPoint).standardizedFileURL.path
    guard let volume = entities.first(where: {
      ($0["mount-point"] as? String).map { URL(fileURLWithPath: $0).standardizedFileURL.path } == expected
    }), (volume["content-hint"] as? String)?.hasPrefix("Apple_APFS") == true,
      let whole = wholeDisk(fromPlist: text) else { return nil }
    return VaultAttachment(device: whole, mountPoint: expected)
  }

  static func wholeDisk(fromPlist text: String) -> String? {
    guard let plist = try? PropertyListSerialization.propertyList(from: Data(text.utf8), format: nil) as? [String: Any],
      let entities = plist["system-entities"] as? [[String: Any]] else { return nil }
    return entities.compactMap { $0["dev-entry"] as? String }
      .map { $0.split(separator: "/").last.map(String.init) ?? $0 }
      .first { $0.range(of: "^disk[0-9]+$", options: .regularExpression) != nil }
  }

  // MARK: Processes

  struct Result { let status: Int32; let stdout: String; let stderr: String }

  /// Runs a tool with the secrets written to its stdin, each followed by a NUL, then closed.
  func run(_ tool: String, _ arguments: [String], secrets: [Data], timeout: TimeInterval) throws -> Result {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: tool)
    process.arguments = arguments
    let input = Pipe(), output = Pipe(), errors = Pipe()
    process.standardInput = input
    process.standardOutput = output
    process.standardError = errors
    var environment = ProcessInfo.processInfo.environment
    environment["LC_ALL"] = "C"
    process.environment = environment
    do { try process.run() } catch { throw VaultError.ioFailed }
    var payload = Data()
    for secret in secrets { payload.append(secret); payload.append(0) }
    input.fileHandleForWriting.write(payload)
    payload.withUnsafeMutableBytes { if let base = $0.baseAddress { _ = memset_s(base, $0.count, 0, $0.count) } }
    try? input.fileHandleForWriting.close()
    let collector = OutputCollector()
    let group = DispatchGroup()
    for (pipe, isError) in [(output, false), (errors, true)] {
      group.enter()
      DispatchQueue.global().async {
        let data = (try? pipe.fileHandleForReading.readToEnd()) ?? Data()
        collector.store(data.prefix(1 << 20), error: isError)
        group.leave()
      }
    }
    let deadline = Date().addingTimeInterval(timeout)
    while process.isRunning, Date() < deadline { usleep(20_000) }
    if process.isRunning {
      process.terminate()
      process.waitUntilExit()
      _ = group.wait(timeout: .now() + 5)
      throw VaultError.ioFailed
    }
    process.waitUntilExit()
    _ = group.wait(timeout: .now() + 5)
    return Result(status: process.terminationStatus, stdout: collector.stdout, stderr: collector.stderr)
  }
}

private final class OutputCollector: @unchecked Sendable {
  private let lock = NSLock()
  private var out = Data(), err = Data()
  func store(_ data: Data, error: Bool) { lock.withLock { if error { err = data } else { out = data } } }
  var stdout: String { lock.withLock { String(decoding: out, as: UTF8.self) } }
  var stderr: String { lock.withLock { String(decoding: err, as: UTF8.self) } }
}
