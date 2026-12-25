// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// One JSON request on stdin, one JSON answer on stdout (specs/encrypted-model-vaults.md, "Helper").
/// Answers carry stable codes and attachment facts only: never a passphrase, a key or tool output.
public enum VaultCommandLine {
  struct Request: Decodable {
    let op: String
    let vaultId: String?
    let imagePath: String?
    let envelopePath: String?
    let pendingEnvelopePath: String?
    let mountPoint: String?
    let volumeName: String?
    let sizeBytes: UInt64?
  }

  public static func run(service: VaultService) -> Never {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard input.count <= 64 * 1024, let request = try? JSONDecoder().decode(Request.self, from: input) else {
      reply(["ok": false, "code": VaultError.invalidRequest.code])
    }
    do {
      switch request.op {
      case "availability":
        let availability = service.availability()
        reply(["ok": true, "secureEnclave": availability.secureEnclave, "authentication": availability.authentication])
      case "create":
        let attachment = try service.create(vaultId: try id(request), image: try path(request.imagePath),
          envelope: try path(request.envelopePath), mountPoint: try path(request.mountPoint),
          volumeName: try volumeName(request.volumeName), sizeBytes: request.sizeBytes ?? (1 << 40))
        reply(["ok": true, "device": attachment.device, "mountPoint": attachment.mountPoint])
      case "unlock":
        let attachment = try service.unlock(vaultId: try id(request), image: try path(request.imagePath),
          envelope: try path(request.envelopePath), pending: try request.pendingEnvelopePath.map { try path($0) },
          mountPoint: try path(request.mountPoint))
        reply(["ok": true, "device": attachment.device, "mountPoint": attachment.mountPoint])
      case "rotate":
        try service.rotate(vaultId: try id(request), image: try path(request.imagePath),
          envelope: try path(request.envelopePath), pending: try path(request.pendingEnvelopePath))
        reply(["ok": true])
      case "attached":
        let devices = try service.images.attachedDevices(of: try path(request.imagePath))
        reply(["ok": true, "devices": devices])
      case "detach":
        // Ejects every attachment of this image (also one left behind by a crash). Fails, leaving it
        // attached, while files on the volume are open. Needs no authentication: locking only removes access.
        let image = try path(request.imagePath)
        let devices = try service.images.attachedDevices(of: image)
        for device in devices { try service.images.eject(device) }
        reply(["ok": true, "detached": devices.count])
      case "isEncrypted":
        reply(["ok": true, "encrypted": try service.images.isEncrypted(try path(request.imagePath))])
      default:
        throw VaultError.invalidRequest
      }
    } catch {
      reply(["ok": false, "code": VaultError.classify(error, fallback: .ioFailed).code])
    }
  }

  static func id(_ request: Request) throws -> String {
    guard let id = request.vaultId, VaultIdentifier.valid(id) else { throw VaultError.invalidRequest }
    return id
  }

  /// Absolute, normalized paths without control characters or `..` components.
  static func path(_ value: String?) throws -> URL {
    guard let value, value.hasPrefix("/"), value.utf8.count <= 4096,
      !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
      !value.split(separator: "/").contains("..") else { throw VaultError.invalidRequest }
    return URL(fileURLWithPath: value).standardizedFileURL
  }

  static func volumeName(_ value: String?) throws -> String {
    let name = value ?? "Orvlet Private Models"
    guard (1...64).contains(name.count), !name.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
      !name.contains("/") else { throw VaultError.invalidRequest }
    return name
  }

  static func reply(_ value: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]))
      ?? Data("{\"code\":\"io_failed\",\"ok\":false}".utf8)
    FileHandle.standardOutput.write(data + Data([0x0A]))
    exit((value["ok"] as? Bool) == true ? EXIT_SUCCESS : EXIT_FAILURE)
  }
}
