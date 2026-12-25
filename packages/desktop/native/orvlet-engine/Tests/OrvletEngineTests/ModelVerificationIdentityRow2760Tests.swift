import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

@Suite struct ModelVerificationIdentityRow2760Tests {
  @Test func firstVerificationCacheDoesNotChangeTheAdmittedArtifactSet() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("verification-identity-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let bytes = Data([1, 2, 3, 4, 5, 6, 7, 8])
    try bytes.write(to: root.appendingPathComponent("model.safetensors"))
    try Data("{\"model_type\":\"qwen3\"}".utf8).write(to: root.appendingPathComponent("config.json"))
    let sha = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    try JSONSerialization.data(withJSONObject: ["files": [["path": "model.safetensors", "sha256": sha]]])
      .write(to: root.appendingPathComponent(".orvlet-model.json"))
    let names = [".orvlet-model.json", "config.json", "model.safetensors"]
    let selected = LocalMLXModel(directory: root, identity: "fixture", label: "fixture", contextTokens: 512,
      weightsBytes: 8, kvBytesPerToken: 8, files: try names.map { try LocalMLXModel.fileIdentity(root.appendingPathComponent($0)) },
      loader: .language, loadConfiguration: .init(directory: root, label: "fixture", family: "qwen3"))
    try selected.validate()
    let first = try await ModelIntegrity.verify(root)
    #expect(first.hashed == ["model.safetensors"])
    try selected.validate()
    let second = try await ModelIntegrity.verify(root)
    #expect(second.stamped == ["model.safetensors"])
    try selected.validate()
    try Data("{}".utf8).write(to: root.appendingPathComponent(".orvlet-verified-extra.json"))
    #expect(throws: CoreFailure.self) { try selected.validate() }
    try FileManager.default.removeItem(at: root.appendingPathComponent(".orvlet-verified-extra.json"))
    try Data([9, 9, 9, 9, 9, 9, 9, 9]).write(to: root.appendingPathComponent("model.safetensors"))
    #expect(throws: CoreFailure.self) { try selected.validate() }
    await #expect(throws: CoreFailure.self) { try await ModelIntegrity.verify(root) }
  }
}
