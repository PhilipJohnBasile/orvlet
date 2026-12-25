// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Network
import Security

/// HTTPS for LAN sharing (specs/orvlet-engine-lan-sharing.md, "HTTPS"): the self-signed identity Main
/// made, loaded from its PKCS#12 file into this process's memory only (never a keychain), and the
/// bridge from a TLS connection to the gateway's socket-based request handling.
struct LANTLSParameters: Decodable, Sendable {
  let p12Path: String
  let passphrase: String
}

/// A loaded identity. `SecIdentity` is an immutable reference, safe to share across threads.
final class LANTLSIdentity: @unchecked Sendable {
  static let maximumFileBytes = 64 * 1024

  let identity: SecIdentity

  private init(identity: SecIdentity) { self.identity = identity }

  private static func invalid(_ message: String) -> CoreFailure { CoreFailure(code: "invalid_input", message: message) }

  /// Reads the `.p12` (an absolute path to a regular file of this user, readable by nobody else) and
  /// imports it with `kSecImportToMemoryOnly`: nothing is added to a keychain, so there is no prompt.
  static func load(_ parameters: LANTLSParameters) throws -> LANTLSIdentity {
    let path = parameters.p12Path
    guard path.hasPrefix("/"), !path.contains("\0"), !parameters.passphrase.isEmpty, parameters.passphrase.utf8.count <= 256 else {
      throw invalid("HTTPS needs the certificate file's absolute path and its passphrase.")
    }
    var info = stat()
    guard lstat(path, &info) == 0 else { throw invalid("The HTTPS certificate file is missing. Regenerate the certificate in Orvlet.") }
    guard info.st_mode & S_IFMT == S_IFREG, info.st_uid == getuid() else {
      throw invalid("The HTTPS certificate must be a regular file owned by you.")
    }
    guard info.st_mode & 0o077 == 0 else {
      throw invalid("The HTTPS certificate file is readable by other users; it was not used. Regenerate the certificate in Orvlet.")
    }
    guard info.st_size > 0, info.st_size <= maximumFileBytes, let data = FileManager.default.contents(atPath: path) else {
      throw invalid("The HTTPS certificate file cannot be read.")
    }
    var items: CFArray?
    let options: [String: Any] = [kSecImportExportPassphrase as String: parameters.passphrase, kSecImportToMemoryOnly as String: true]
    let status = SecPKCS12Import(data as CFData, options as CFDictionary, &items)
    guard status == errSecSuccess, let array = items as? [[String: Any]], let first = array.first,
      let value = first[kSecImportItemIdentity as String] else {
      throw invalid(status == errSecAuthFailed ? "The HTTPS certificate's passphrase is wrong. Regenerate the certificate in Orvlet."
        : "The HTTPS certificate could not be loaded (\(status)). Regenerate the certificate in Orvlet.")
    }
    return LANTLSIdentity(identity: value as! SecIdentity)
  }

  /// TLS 1.2 or later with this identity.
  func options() -> NWProtocolTLS.Options {
    let options = NWProtocolTLS.Options()
    if let secIdentity = sec_identity_create(identity) {
      sec_protocol_options_set_local_identity(options.securityProtocolOptions, secIdentity)
    }
    sec_protocol_options_set_min_tls_protocol_version(options.securityProtocolOptions, .TLSv12)
    return options
  }
}

/// Settles a TLS handshake once: completed, failed or timed out, whichever comes first.
final class LANTLSHandshake: @unchecked Sendable {
  private let lock = NSLock()
  private var done = false
  func finish() -> Bool { lock.withLock { defer { done = true }; return !done } }
}

/// Carries one TLS connection's bytes to and from a local socket the gateway serves like any
/// accepted TCP connection. Either side ending ends both.
final class LANTLSBridge: @unchecked Sendable {
  private let connection: NWConnection
  private let descriptor: Int32
  private let lock = NSLock()
  private var ended = false
  private static let queue = DispatchQueue(label: "orvlet-engine.lan-tls", attributes: .concurrent)

  private let onEnd: (@Sendable () -> Void)?
  /// Both directions use the descriptor; it is closed only after both stopped. Closing it while a
  /// receive callback could still write to or shut it down would let that callback touch whatever
  /// socket next reuses the number (seen as a corrupted fresh llama.cpp RPC connection, row 502).
  private var runningDirections = 2

  /// `onEnd` runs once, after both directions stopped and the descriptor is closed.
  init(connection: NWConnection, descriptor: Int32, onEnd: (@Sendable () -> Void)? = nil) {
    self.connection = connection; self.descriptor = descriptor; self.onEnd = onEnd
  }

  /// Starts both directions. The descriptor is closed when the bridge ends.
  func start() {
    receive()
    Thread.detachNewThread { [self] in sendLoop() }
  }

  private var isEnded: Bool { lock.withLock { ended } }

  /// Shuts the descriptor down (never closes it) and cancels the connection, which completes any
  /// pending receive, so both directions stop.
  private func end() {
    let first = lock.withLock { () -> Bool in defer { ended = true }; return !ended }
    guard first else { return }
    shutdown(descriptor, SHUT_RDWR)
    connection.cancel()
  }

  /// One direction stopped; the last one closes the descriptor and reports the end.
  private func directionStopped() {
    let last = lock.withLock { () -> Bool in runningDirections -= 1; return runningDirections == 0 }
    guard last else { return }
    close(descriptor)
    onEnd?()
  }

  /// TLS → socket. Every path that does not ask for more data stops this direction.
  private func receive() {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, complete, error in
      if let data, !data.isEmpty, !isEnded {
        guard LANGateway.write(descriptor, data) else { end(); directionStopped(); return }
      }
      if error != nil { end(); directionStopped(); return }
      if complete { shutdown(descriptor, SHUT_WR); directionStopped(); return }
      if isEnded { directionStopped(); return }
      receive()
    }
  }

  /// Socket → TLS, waiting for each send so a slow device slows the relay instead of buffering.
  private func sendLoop() {
    defer { end(); directionStopped() }
    var chunk = [UInt8](repeating: 0, count: 65_536)
    while !isEnded {
      let count = recv(descriptor, &chunk, chunk.count, 0)
      if count < 0, errno == EINTR { continue }
      if count <= 0 { break }
      let sent = DispatchSemaphore(value: 0)
      nonisolated(unsafe) var failed = false
      connection.send(content: Data(chunk.prefix(count)), completion: .contentProcessed { error in
        failed = error != nil
        sent.signal()
      })
      if sent.wait(timeout: .now() + 300) == .timedOut || failed { return }
    }
    // The gateway finished its reply: close the TLS stream properly before cancelling.
    let flushed = DispatchSemaphore(value: 0)
    connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in flushed.signal() })
    _ = flushed.wait(timeout: .now() + 2)
  }

  static func peerAddress(_ connection: NWConnection) -> String {
    if case .hostPort(let host, _) = connection.endpoint, case .ipv4(let address) = host {
      return String(address.debugDescription.prefix { $0 != "%" })
    }
    return "unknown"
  }

  static var bridgeQueue: DispatchQueue { queue }
}
