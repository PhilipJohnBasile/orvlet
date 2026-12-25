// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Security
import Testing
@testable import OrvletEngine

/// A self-signed P-256 identity made with macOS's own `/usr/bin/openssl` (as Main makes it), in a
/// private temporary folder. Nothing touches a keychain.
struct TestTLSMaterial {
  let folder: URL
  let p12: URL
  let certificateDER: Data
  static let passphrase = "orvlet-test-passphrase"

  static func make() throws -> TestTLSMaterial {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-tls-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    func run(_ arguments: [String]) throws {
      let process = Process()
      process.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
      process.arguments = arguments
      process.currentDirectoryURL = folder
      process.standardOutput = FileHandle.nullDevice
      process.standardError = FileHandle.nullDevice
      try process.run()
      process.waitUntilExit()
      guard process.terminationStatus == 0 else { throw CoreFailure(code: "test", message: "openssl \(arguments.first ?? "") failed") }
    }
    try Data((passphrase + "\n").utf8).write(to: folder.appendingPathComponent("pass"))
    try run(["ecparam", "-name", "prime256v1", "-param_enc", "named_curve", "-genkey", "-noout", "-out", "ec.pem"])
    try run(["pkcs8", "-topk8", "-nocrypt", "-in", "ec.pem", "-out", "key.pem"])
    try run(["req", "-new", "-x509", "-key", "key.pem", "-out", "cert.pem", "-days", "2", "-sha256", "-subj", "/CN=Orvlet test",
      "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "extendedKeyUsage=serverAuth"])
    try run(["pkcs12", "-export", "-inkey", "key.pem", "-in", "cert.pem", "-out", "share.p12", "-passout", "file:pass",
      "-certpbe", "PBE-SHA1-3DES", "-keypbe", "PBE-SHA1-3DES", "-macalg", "sha1"])
    try run(["x509", "-in", "cert.pem", "-outform", "DER", "-out", "cert.der"])
    let p12 = folder.appendingPathComponent("share.p12")
    chmod(p12.path, 0o600)
    return TestTLSMaterial(folder: folder, p12: p12, certificateDER: try Data(contentsOf: folder.appendingPathComponent("cert.der")))
  }

  func remove() { try? FileManager.default.removeItem(at: folder) }
}

/// Trusts exactly one certificate (pinning), nothing from the system store.
final class PinningDelegate: NSObject, URLSessionDelegate, @unchecked Sendable {
  let pinned: Data
  init(pinned: Data) { self.pinned = pinned }
  func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    guard let trust = challenge.protectionSpace.serverTrust,
      let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
      SecCertificateCopyData(leaf) as Data == pinned else {
      completionHandler(.cancelAuthenticationChallenge, nil); return
    }
    completionHandler(.useCredential, URLCredential(trust: trust))
  }
}

private final class ModelsResponder: LocalModelResponding, @unchecked Sendable {
  func modelIdentifiers() async -> [String] { ["loaded-model"] }
  func modelListing() async -> [LocalModelListing] { [.init(id: "loaded-model", loaded: true, format: "mlx", contextTokens: 4096)] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "Hi", promptTokens: 1, outputTokens: 1)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "Hi over TLS", promptTokens: 1, outputTokens: 3)
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
}

private final class TXTRecorder: ServiceAdvertising, @unchecked Sendable {
  private let lock = NSLock()
  private var items: [AdvertisedService] = []
  func advertise(_ service: AdvertisedService) throws { lock.withLock { items.append(service) } }
  func withdrawAll() {}
  var all: [AdvertisedService] { lock.withLock { items } }
}

@Suite(.serialized) struct LANTLSTests {
  static let token = String(repeating: "9", count: 64)
  static let key = "orvlet-lan-" + String(repeating: "d", count: 64)

  @Test func theShareServesHTTPSToAPinnedClientAndRefusesPlainHTTP() async throws {
    let material = try TestTLSMaterial.make()
    defer { material.remove() }
    let identity = try LANTLSIdentity.load(.init(p12Path: material.p12.path, passphrase: TestTLSMaterial.passphrase))
    let server = LocalModelServer(responder: ModelsResponder(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let recorder = TXTRecorder()
    let gateway = LANGateway(configuration: .init(address: "127.0.0.1", preferredPort: 47_760, key: Self.key),
      upstreamPort: UInt16(try #require(server.endpoint?.port)), upstreamToken: Self.token, responder: ModelsResponder(),
      log: EngineLog(directory: nil), advertiser: recorder, allowLoopbackForTesting: true, tls: identity)
    let port = try gateway.start()
    defer { gateway.stop(reason: "test finished") }
    #expect(gateway.scheme == "https")
    #expect(recorder.all.first?.txt["scheme"] == "https")

    let session = URLSession(configuration: .ephemeral, delegate: PinningDelegate(pinned: material.certificateDER), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    var models = URLRequest(url: URL(string: "https://127.0.0.1:\(port)/v1/models")!)
    models.setValue("Bearer \(Self.key)", forHTTPHeaderField: "Authorization")
    let (listing, response) = try await session.data(for: models)
    #expect((response as? HTTPURLResponse)?.statusCode == 200)
    #expect(String(decoding: listing, as: UTF8.self).contains("loaded-model"))

    var chat = URLRequest(url: URL(string: "https://127.0.0.1:\(port)/v1/chat/completions")!)
    chat.httpMethod = "POST"
    chat.setValue("Bearer \(Self.key)", forHTTPHeaderField: "Authorization")
    chat.setValue("application/json", forHTTPHeaderField: "Content-Type")
    chat.httpBody = try JSONSerialization.data(withJSONObject: ["model": "loaded-model", "messages": [["role": "user", "content": "Hi"]]])
    let (answer, chatResponse) = try await session.data(for: chat)
    #expect((chatResponse as? HTTPURLResponse)?.statusCode == 200)
    #expect(String(decoding: answer, as: UTF8.self).contains("Hi over TLS"))

    var unauthorized = URLRequest(url: URL(string: "https://127.0.0.1:\(port)/v1/models")!)
    unauthorized.setValue("Bearer wrong", forHTTPHeaderField: "Authorization")
    let (_, denied) = try await session.data(for: unauthorized)
    #expect((denied as? HTTPURLResponse)?.statusCode == 401, "the LAN key is still required over HTTPS")

    // A client that does not trust the certificate gets no answer.
    let untrusting = URLSession(configuration: .ephemeral)
    defer { untrusting.invalidateAndCancel() }
    await #expect(throws: (any Error).self) { _ = try await untrusting.data(for: models) }

    // Plain HTTP on the HTTPS port: the handshake fails and nothing HTTP comes back.
    let plain = try RawSocket(port: port)
    plain.send("GET /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer \(Self.key)\r\n\r\n")
    var received = Data(), chunk = [UInt8](repeating: 0, count: 4096)
    while true {
      let count = recv(plain.fd, &chunk, chunk.count, 0)
      if count <= 0 { break }
      received.append(contentsOf: chunk.prefix(count))
    }
    #expect(!String(decoding: received, as: UTF8.self).contains("HTTP/1.1"), "no HTTP reply on the HTTPS port")
  }

  @Test func identitiesThatAreNotPrivateOrDoNotOpenAreRefused() throws {
    let material = try TestTLSMaterial.make()
    defer { material.remove() }
    #expect(throws: CoreFailure.self, "wrong passphrase") { _ = try LANTLSIdentity.load(.init(p12Path: material.p12.path, passphrase: "nope")) }
    #expect(throws: CoreFailure.self, "relative path") { _ = try LANTLSIdentity.load(.init(p12Path: "share.p12", passphrase: TestTLSMaterial.passphrase)) }
    #expect(throws: CoreFailure.self, "missing") {
      _ = try LANTLSIdentity.load(.init(p12Path: material.folder.appendingPathComponent("none.p12").path, passphrase: TestTLSMaterial.passphrase))
    }
    chmod(material.p12.path, 0o644)
    #expect(throws: CoreFailure.self, "readable by others") {
      _ = try LANTLSIdentity.load(.init(p12Path: material.p12.path, passphrase: TestTLSMaterial.passphrase))
    }
    chmod(material.p12.path, 0o600)
    _ = try LANTLSIdentity.load(.init(p12Path: material.p12.path, passphrase: TestTLSMaterial.passphrase))
  }
}
