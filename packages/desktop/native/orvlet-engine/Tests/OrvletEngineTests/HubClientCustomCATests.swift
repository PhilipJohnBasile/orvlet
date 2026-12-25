// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Regression for the custom Hub certificate authority (specs/orvlet-engine.md, "Network"):
/// Hub metadata requests (`HubClient.data`) must trust `caCertificatePath`. The async
/// `URLSession.bytes(for:)` API only asks a delegate passed with the request for server trust, so
/// without it the setting was silently ignored. A throwaway CA and server certificate are created
/// with the system `openssl` in a temporary directory and served by `openssl s_server` on loopback;
/// nothing is added to the Keychain.
@Suite(.serialized) struct HubClientCustomCATests {
  private struct TLSServer {
    let directory: URL
    let process: Process
    let port: Int
    var caPath: String { directory.appendingPathComponent("ca.pem").path }
    func stop() {
      if process.isRunning { process.terminate(); process.waitUntilExit() }
      try? FileManager.default.removeItem(at: directory)
    }
  }

  private static let openssl = "/usr/bin/openssl"

  @discardableResult
  private static func run(_ arguments: [String], in directory: URL) throws -> Int32 {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: openssl)
    process.arguments = arguments
    process.currentDirectoryURL = directory
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
      throw CoreFailure(code: "test", message: "openssl \(arguments.first ?? "") failed")
    }
    return process.terminationStatus
  }

  private static func freePort() -> Int {
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    defer { close(descriptor) }
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    _ = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    _ = withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      getsockname(descriptor, $0, &length) } }
    return Int(UInt16(bigEndian: address.sin_port))
  }

  private static func listening(_ port: Int) -> Bool {
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    defer { close(descriptor) }
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = UInt16(port).bigEndian
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    return withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 } }
  }

  /// A fresh CA, a `localhost`/127.0.0.1 server certificate it signed, and `s_server -www`.
  private static func startServer() throws -> TLSServer {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-hub-ca-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try Data("""
      basicConstraints=critical,CA:FALSE
      keyUsage=critical,digitalSignature,keyEncipherment
      extendedKeyUsage=serverAuth
      subjectAltName=DNS:localhost,IP:127.0.0.1
      """.utf8).write(to: directory.appendingPathComponent("server.ext"))
    try Data("""
      [req]
      distinguished_name=dn
      x509_extensions=ca
      [dn]
      [ca]
      basicConstraints=critical,CA:TRUE
      keyUsage=critical,keyCertSign,cRLSign
      subjectKeyIdentifier=hash
      """.utf8).write(to: directory.appendingPathComponent("ca.cnf"))
    try run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2",
      "-subj", "/CN=Orvlet Test Hub CA", "-config", "ca.cnf"], in: directory)
    try run(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "server.key", "-out", "server.csr",
      "-subj", "/CN=localhost", "-config", "ca.cnf"], in: directory)
    try run(["x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
      "-out", "server.pem", "-days", "2", "-sha256", "-extfile", "server.ext"], in: directory)
    let port = freePort()
    let process = Process()
    process.executableURL = URL(fileURLWithPath: openssl)
    process.arguments = ["s_server", "-accept", String(port), "-cert", "server.pem", "-key", "server.key", "-www", "-quiet"]
    process.currentDirectoryURL = directory
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    try process.run()
    let server = TLSServer(directory: directory, process: process, port: port)
    let deadline = Date().addingTimeInterval(10)
    while !listening(port) {
      guard Date() < deadline, process.isRunning else {
        server.stop()
        throw CoreFailure(code: "test", message: "openssl s_server did not start")
      }
      usleep(50_000)
    }
    return server
  }

  @Test func metadataRequestsTrustTheConfiguredCertificateAuthority() async throws {
    guard FileManager.default.isExecutableFile(atPath: Self.openssl) else { return }
    let server = try Self.startServer()
    defer { server.stop() }
    let base = URL(string: "https://localhost:\(server.port)")!

    let trusted = HubClient(base: base, network: HubNetworkOptions(caCertificatePath: server.caPath))
    defer { trusted.invalidate() }
    let body = try await trusted.data(trusted.url(["status"]), maximumBytes: 1 << 20)
    #expect(!body.isEmpty, "the server's status page is read over TLS with the configured CA")

    // Without the CA the same server is untrusted: the success above came from the setting.
    let untrusted = HubClient(base: base)
    defer { untrusted.invalidate() }
    await #expect(throws: (any Error).self) {
      _ = try await untrusted.data(untrusted.url(["status"]), maximumBytes: 1 << 20)
    }

    // A different CA in the setting is not trusted either.
    let other = try Self.startServer()
    defer { other.stop() }
    let mismatched = HubClient(base: base, network: HubNetworkOptions(caCertificatePath: other.caPath))
    defer { mismatched.invalidate() }
    await #expect(throws: (any Error).self) {
      _ = try await mismatched.data(mismatched.url(["status"]), maximumBytes: 1 << 20)
    }
  }
}
