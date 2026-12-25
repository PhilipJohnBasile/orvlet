// Saved-password source for the built-in browser's credential fill
// (specs/browser-credential-fill-v153-row1376.md, "Saved passwords"). One JSON request per run on
// stdin, one JSON line on stdout, started by Main only:
//   {"op":"accounts","server":"example.com","port":443}
//     -> {"ok":true,"accounts":["tess@example.com"]}   (attributes only; never shows a prompt)
//   {"op":"password","server":"example.com","port":443,"account":"tess@example.com"}
//     -> {"ok":true,"password":"…"}                     (macOS may ask the user to allow access)
//   {"op":"probe"} -> {"ok":true}                       (no Keychain access)
// Only `https` internet-password items of the exact server and port are matched. Nothing is ever
// written, listed across servers, or logged. Items synced by the Passwords app (iCloud Keychain)
// belong to Apple's access group and are not readable by other apps; this reads the login keychain.
import Foundation
import Security
import Darwin
import LocalAuthentication

private let maxInputBytes = 16 * 1024
private let maxAccounts = 20

private struct Request: Decodable {
  let op: String
  let server: String?
  let port: Int?
  let account: String?
}

private func emit(_ value: [String: Any]) -> Never {
  if let bytes = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
     let line = String(data: bytes, encoding: .utf8) {
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
  } else {
    FileHandle.standardOutput.write(Data("{\"ok\":false,\"error\":\"invalid\"}\n".utf8))
  }
  exit(EXIT_SUCCESS)
}

private func fail(_ code: String) -> Never {
  emit(["ok": false, "error": code])
}

/// A DNS host name or IP literal without scheme, path, credentials or wildcards.
private func validServer(_ value: String?) -> String? {
  guard let value, !value.isEmpty, value.count <= 253 else { return nil }
  let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-:[]")
  guard value.unicodeScalars.allSatisfy({ allowed.contains($0) }) else { return nil }
  return value.lowercased()
}

private func baseQuery(server: String, port: Int) -> [String: Any] {
  var query: [String: Any] = [
    kSecClass as String: kSecClassInternetPassword,
    kSecAttrServer as String: server,
    kSecAttrProtocol as String: kSecAttrProtocolHTTPS,
  ]
  // Items saved for the default HTTPS port often carry port 0 (unspecified): match both then.
  if port != 443 { query[kSecAttrPort as String] = port }
  return query
}

private func accounts(server: String, port: Int) -> Never {
  var query = baseQuery(server: server, port: port)
  query[kSecReturnAttributes as String] = true
  query[kSecMatchLimit as String] = kSecMatchLimitAll
  // Attribute reads must never show UI; a protected item is simply skipped.
  let context = LAContext()
  context.interactionNotAllowed = true
  query[kSecUseAuthenticationContext as String] = context
  var result: CFTypeRef?
  let status = SecItemCopyMatching(query as CFDictionary, &result)
  if status == errSecItemNotFound { emit(["ok": true, "accounts": [String]()]) }
  guard status == errSecSuccess, let items = result as? [[String: Any]] else {
    fail(status == errSecInteractionNotAllowed ? "denied" : "unavailable")
  }
  var names: [String] = []
  for item in items {
    if let itemPort = item[kSecAttrPort as String] as? Int, itemPort != 0, itemPort != port { continue }
    guard let account = item[kSecAttrAccount as String] as? String, !account.isEmpty, account.count <= 256 else { continue }
    if !names.contains(account) { names.append(account) }
    if names.count >= maxAccounts { break }
  }
  emit(["ok": true, "accounts": names])
}

private func password(server: String, port: Int, account: String) -> Never {
  var query = baseQuery(server: server, port: port)
  query[kSecAttrAccount as String] = account
  query[kSecReturnData as String] = true
  query[kSecMatchLimit as String] = kSecMatchLimitOne
  var result: CFTypeRef?
  let status = SecItemCopyMatching(query as CFDictionary, &result)
  switch status {
  case errSecSuccess:
    guard let data = result as? Data, let value = String(data: data, encoding: .utf8), !value.isEmpty, value.count <= 4096 else {
      fail("unavailable")
    }
    emit(["ok": true, "password": value])
  case errSecItemNotFound:
    fail("not_found")
  case errSecUserCanceled, errSecAuthFailed, errSecInteractionNotAllowed:
    fail("denied")
  default:
    fail("unavailable")
  }
}

let input = FileHandle.standardInput.readData(ofLength: maxInputBytes + 1)
guard input.count <= maxInputBytes, let request = try? JSONDecoder().decode(Request.self, from: input) else { fail("invalid") }
switch request.op {
case "probe":
  emit(["ok": true])
case "accounts":
  guard let server = validServer(request.server), let port = request.port, (1...65535).contains(port) else { fail("invalid") }
  accounts(server: server, port: port)
case "password":
  guard let server = validServer(request.server), let port = request.port, (1...65535).contains(port),
        let account = request.account, !account.isEmpty, account.count <= 256 else { fail("invalid") }
  password(server: server, port: port, account: account)
default:
  fail("invalid")
}
