// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// One JSON request on stdin, one JSON answer on stdout (specs/ssh-agent-secure-enclave-v153-row-1155.md,
/// "Helper"). Answers carry public keys, signatures and stable codes only.
public enum SshCommandLine {
  struct Request: Decodable {
    let op: String
    let keyDir: String?
    let id: String?
    let data: String?
  }

  public static func run(service: SshKeyService) -> Never {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard input.count <= 512 * 1024, let request = try? JSONDecoder().decode(Request.self, from: input) else {
      reply(["ok": false, "code": SshKeyError.invalidRequest.code])
    }
    do {
      switch request.op {
      case "availability":
        let availability = service.availability()
        reply(["ok": true, "secureEnclave": availability.secureEnclave, "biometry": availability.biometry])
      case "list":
        let identities = try service.list(store: try store(request))
        reply(["ok": true, "identities": identities.map(encode)])
      case "generate":
        reply(["ok": true, "identity": encode(try service.generate(store: try store(request)))])
      case "sign":
        guard let id = request.id, let encoded = request.data, let data = Data(base64Encoded: encoded) else {
          throw SshKeyError.invalidRequest
        }
        let signature = try service.sign(store: try store(request), id: id, data: data)
        reply(["ok": true, "signature": signature.base64EncodedString()])
      default:
        throw SshKeyError.invalidRequest
      }
    } catch {
      reply(["ok": false, "code": SshKeyError.classify(error, fallback: .ioFailed).code])
    }
  }

  static func encode(_ identity: SshKeyService.Identity) -> [String: String] {
    ["id": identity.id, "publicKey": identity.publicKey, "comment": identity.comment]
  }

  /// An absolute, normalized folder path without control characters or `..` components.
  static func store(_ request: Request) throws -> SshKeyStore {
    guard let value = request.keyDir, value.hasPrefix("/"), value.utf8.count <= 1024,
      !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
      !value.split(separator: "/").contains("..") else { throw SshKeyError.invalidRequest }
    return SshKeyStore(directory: URL(fileURLWithPath: value, isDirectory: true).standardizedFileURL)
  }

  static func reply(_ value: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]))
      ?? Data("{\"code\":\"io_failed\",\"ok\":false}".utf8)
    FileHandle.standardOutput.write(data + Data([0x0A]))
    exit((value["ok"] as? Bool) == true ? EXIT_SUCCESS : EXIT_FAILURE)
  }
}
