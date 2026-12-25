// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct ModelSignatureTests {
  func folder() throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-signature-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    return root
  }
  @discardableResult func sign(_ location: URL, key: Curve25519.Signing.PrivateKey = .init()) throws -> String {
    let (root, sidecar, entrypoint) = ModelArtifactSignature.paths(location)
    let inventory = try ModelArtifactSignature.inventory(root: root, entrypoint: entrypoint)
    let files: [[String: Any]] = try inventory.keys.sorted().map { name in
      let data = try Data(contentsOf: root.appendingPathComponent(name))
      return ["path": name, "size": data.count, "sha256": ModelArtifactSignature.hex(SHA256.hash(data: data))]
    }
    let payload = try ModelArtifactSignature.canonical(["version": 1, "publisher": "Fixture publisher", "entrypoint": entrypoint, "files": files])
    let signature = try key.signature(for: ModelArtifactSignature.domain + payload)
    let envelope = try ModelArtifactSignature.canonical(["version": 1, "algorithm": "Ed25519", "publicKey": key.publicKey.rawRepresentation.base64EncodedString(), "signature": signature.base64EncodedString(), "payload": payload.base64EncodedString()])
    try envelope.write(to: sidecar)
    return ModelArtifactSignature.hex(SHA256.hash(data: key.publicKey.rawRepresentation))
  }
  @Test func unsignedUnknownTrustedRevokedRestartAndDowngrade() async throws {
    let root = try folder(), state = try folder(); defer { try? FileManager.default.removeItem(at: root); try? FileManager.default.removeItem(at: state) }
    try Data("weights".utf8).write(to: root.appendingPathComponent("weights.bin"))
    let owner = ModelSignatureTrust(directory: state.path)
    #expect(await owner.inspect(model: "fixture", location: root).status == "unsigned")
    let fingerprint = try sign(root)
    #expect(await owner.inspect(model: "fixture", location: root).status == "unknown")
    await #expect(throws: CoreFailure.self) { try await owner.admit(model: "fixture", location: root) }
    let trusted = try await owner.decide(model: "fixture", location: root, fingerprint: fingerprint, decision: "trusted")
    #expect(trusted.allowed && trusted.status == "trusted")
    let restart = ModelSignatureTrust(directory: state.path)
    try await restart.admit(model: "fixture", location: root)
    _ = try await restart.decide(model: "fixture", location: root, fingerprint: fingerprint, decision: "revoked")
    #expect(await ModelSignatureTrust(directory: state.path).inspect(model: "fixture", location: root).status == "revoked")
    try FileManager.default.removeItem(at: root.appendingPathComponent(ModelArtifactSignature.filename))
    #expect(await ModelSignatureTrust(directory: state.path).inspect(model: "fixture", location: root).status == "invalid")
  }
  @Test func tamperCoverageSymlinkAndConcurrentReplacement() async throws {
    let root = try folder(); defer { try? FileManager.default.removeItem(at: root) }
    let weights = root.appendingPathComponent("weights.bin")
    try Data("weights".utf8).write(to: weights)
    try sign(root)
    #expect(try await ModelArtifactSignature.verify(root) != nil)
    try Data("extra".utf8).write(to: root.appendingPathComponent("extra.bin"))
    await #expect(throws: CoreFailure.self) { try await ModelArtifactSignature.verify(root) }
    try FileManager.default.removeItem(at: root.appendingPathComponent("extra.bin"))
    await #expect(throws: CoreFailure.self) { try await ModelArtifactSignature.verify(root, onFile: { _ in try? Data("changed".utf8).write(to: weights, options: .atomic) }) }
    try FileManager.default.removeItem(at: weights)
    try FileManager.default.createSymbolicLink(atPath: weights.path, withDestinationPath: "/etc/hosts")
    await #expect(throws: CoreFailure.self) { try await ModelArtifactSignature.verify(root) }
  }
  @Test func signatureForgeryMalformedAndStaleDecision() async throws {
    let root = try folder(), state = try folder(); defer { try? FileManager.default.removeItem(at: root); try? FileManager.default.removeItem(at: state) }
    try Data("weights".utf8).write(to: root.appendingPathComponent("weights.bin"))
    let key = Curve25519.Signing.PrivateKey(), first = try sign(root)
    let owner = ModelSignatureTrust(directory: state.path)
    _ = try sign(root, key: key)
    await #expect(throws: CoreFailure.self) { try await owner.decide(model: "fixture", location: root, fingerprint: first, decision: "trusted") }
    let sidecar = root.appendingPathComponent(ModelArtifactSignature.filename)
    let bytes = try Data(contentsOf: sidecar)
    var value = try #require(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
    value["publicKey"] = Curve25519.Signing.PrivateKey().publicKey.rawRepresentation.base64EncodedString()
    try ModelArtifactSignature.canonical(value).write(to: sidecar)
    await #expect(throws: CoreFailure.self) { try await ModelArtifactSignature.verify(root) }
    value = try #require(JSONSerialization.jsonObject(with: bytes) as? [String: Any]); value["version"] = true
    try ModelArtifactSignature.canonical(value).write(to: sidecar)
    await #expect(throws: CoreFailure.self) { try await ModelArtifactSignature.verify(root) }
    try (Data("{\"version\":1,".utf8) + bytes.dropFirst()).write(to: sidecar)
    await #expect(throws: CoreFailure.self) { try await ModelArtifactSignature.verify(root) }
    #expect(!ModelArtifactSignature.safePath("../escape")); #expect(!ModelArtifactSignature.safePath("a/../b"))
  }
  @Test func revokedEvenAfterTamperAndCorruptStorePreserved() async throws {
    let root = try folder(), state = try folder(); defer { try? FileManager.default.removeItem(at: root); try? FileManager.default.removeItem(at: state) }
    let weights = root.appendingPathComponent("weights.bin")
    try Data("weights".utf8).write(to: weights); let fingerprint = try sign(root)
    let owner = ModelSignatureTrust(directory: state.path)
    _ = try await owner.decide(model: "fixture", location: root, fingerprint: fingerprint, decision: "trusted")
    try Data("tampered".utf8).write(to: weights)
    _ = try await owner.decide(model: "fixture", location: root, fingerprint: fingerprint, decision: "revoked")
    #expect(try await owner.publishers().first?.decision == "revoked")
    let store = state.appendingPathComponent("model-publisher-trust.json"), bad = Data("corrupt".utf8)
    try bad.write(to: store)
    #expect(await ModelSignatureTrust(directory: state.path).inspect(model: "fixture", location: root).status == "invalid")
    #expect(try Data(contentsOf: store) == bad)
  }
  @Test func ggufExactShardSetAndCancellation() async throws {
    let root = try folder(); defer { try? FileManager.default.removeItem(at: root) }
    let first = root.appendingPathComponent("model-00001-of-00002.gguf")
    try Data("first".utf8).write(to: first)
    try Data("second".utf8).write(to: root.appendingPathComponent("model-00002-of-00002.gguf"))
    try Data("another variant".utf8).write(to: root.appendingPathComponent("other.gguf"))
    try sign(first)
    #expect(try await ModelArtifactSignature.verify(first)?.files.count == 2)
    let task = Task { try await ModelArtifactSignature.verify(first, onFile: { _ in withUnsafeCurrentTask { $0?.cancel() } }) }
    await #expect(throws: CancellationError.self) { try await task.value }
  }
  @Test func baseBundlesSignAsOneUnitBesideTheBundle() async throws {
    let root = try folder(); defer { try? FileManager.default.removeItem(at: root) }
    // A `.base` directory bundle: sidecar beside it, bundle name as entrypoint, paths prefixed.
    let bundle = root.appendingPathComponent("thing.base")
    try FileManager.default.createDirectory(at: bundle.appendingPathComponent("sub"), withIntermediateDirectories: true)
    try Data("{}".utf8).write(to: bundle.appendingPathComponent("config.json"))
    try Data("x".utf8).write(to: bundle.appendingPathComponent("sub/w.bin"))
    try Data("unrelated".utf8).write(to: root.appendingPathComponent("other.bin"))
    _ = try sign(bundle)
    let bundlePaths = ModelArtifactSignature.paths(bundle)
    #expect(bundlePaths.entrypoint == "thing.base")
    #expect(bundlePaths.sidecar == root.appendingPathComponent("thing.base" + ModelArtifactSignature.filename))
    #expect(!FileManager.default.fileExists(atPath: bundle.appendingPathComponent(ModelArtifactSignature.filename).path))
    let receipt = try await ModelArtifactSignature.verify(bundle)
    #expect(Set(receipt?.files.keys ?? [:].keys) == ["thing.base/config.json", "thing.base/sub/w.bin"])
    let owner = ModelSignatureTrust(directory: nil)
    #expect(await owner.inspect(model: "fixture", location: bundle).status == "unknown")
    try Data("tampered".utf8).write(to: bundle.appendingPathComponent("sub/w.bin"))
    await #expect(throws: CoreFailure.self) { try await ModelArtifactSignature.verify(bundle) }
    // A single `.base` file uses the filename-plus-sidecar convention like other single files.
    let file = root.appendingPathComponent("model.base")
    try Data("weights".utf8).write(to: file)
    _ = try sign(file)
    #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent("model.base" + ModelArtifactSignature.filename).path))
    #expect(try await ModelArtifactSignature.verify(file)?.files.count == 1)
  }
  @Test func extensionlessGGUFCacheBlobsRemainUnsignedByDefault() async throws {
    let root = try folder(); defer { try? FileManager.default.removeItem(at: root) }
    let blob = root.appendingPathComponent("sha256-example-ollama-blob")
    try Data("GGUF fixture".utf8).write(to: blob)
    let owner = ModelSignatureTrust(directory: nil)
    #expect(await owner.inspect(model: "ollama/example", location: blob).status == "unsigned")
    try await owner.admit(model: "ollama/example", location: blob)
    try sign(blob)
    #expect(try await ModelArtifactSignature.verify(blob)?.files.count == 1)
    #expect(await owner.inspect(model: "ollama/example", location: blob).status == "unknown")
  }

}
