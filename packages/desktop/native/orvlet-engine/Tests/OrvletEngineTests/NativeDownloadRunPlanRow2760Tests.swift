import Foundation
import Testing
@testable import OrvletEngine

@Suite struct NativeDownloadRunPlanRow2760Tests {
  let revision = String(repeating: "a", count: 40)
  func plan(context: Int = 4096, budget: UInt64 = 32 << 30, mode: String = "resident") -> NativeDownloadRunPlan {
    .init(revision: revision, variant: nil, contextTokens: context, budgetBytes: budget, expectedResidency: mode)
  }
  @Test func strictIntentAndOutcome() throws {
    #expect(try plan().validated(budget: 32 << 30) == plan())
    #expect(throws: CoreFailure.self) { try plan(context: 0).validated() }
    #expect(throws: CoreFailure.self) { try plan(budget: 0).validated() }
    #expect(throws: CoreFailure.self) { try plan(mode: "unknown").validated() }
    #expect(throws: CoreFailure.self) { try plan().validated(budget: 16 << 30) }
    #expect(throws: CoreFailure.self) { try plan().validated(revision: String(repeating: "b", count: 40)) }
    #expect(throws: CoreFailure.self) { try plan().validateOutcome(context: 8192, residency: "resident") }
    #expect(throws: CoreFailure.self) { try plan().validateOutcome(context: 4096, residency: "streaming-routed-experts") }
    try plan().validateOutcome(context: 4096, residency: "resident")
  }
  @Test func recordOwnershipLegacyAndMalformed() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("download-plan-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let manifest = root.appendingPathComponent(".orvlet-model.json")
    var record: [String: Any] = ["revision": revision, "format": "mlx", "files": [], "variant": NSNull()]
    try JSONSerialization.data(withJSONObject: record).write(to: manifest)
    #expect(try await NativeDownloadRunPlan.read(at: root) == nil)
    record["runPlan"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(plan()))
    try JSONSerialization.data(withJSONObject: record).write(to: manifest)
    #expect(try await NativeDownloadRunPlan.read(at: root) == plan())
    let child = root.appendingPathComponent("draft", isDirectory: true)
    try FileManager.default.createDirectory(at: child, withIntermediateDirectories: true)
    await #expect(throws: CoreFailure.self) { try await NativeDownloadRunPlan.read(at: child) }
    record["revision"] = String(repeating: "b", count: 40)
    try JSONSerialization.data(withJSONObject: record).write(to: manifest)
    await #expect(throws: CoreFailure.self) { try await NativeDownloadRunPlan.read(at: root) }
  }
  @Test func downloadOwnerRetainsIntentAcrossRestart() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("plan-owner-" + UUID().uuidString, isDirectory: true)
    let models = root.appendingPathComponent("models", isDirectory: true), state = root.appendingPathComponent("state", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let details = HubModelDetails(source: .huggingface, id: "owner/model", revision: revision, format: "mlx", gated: "false",
      license: HubLicense.classify(id: "apache-2.0"), pipelineTag: nil,
      files: [.init(path: "model.safetensors", size: 10, sha256: String(repeating: "b", count: 64), gitOid: nil)],
      totalBytes: 10, variants: [], weightBytes: 10, contextTokens: 8192, quantization: "4-bit", shape: nil, capabilities: [])
    let first = ModelDownloadManager(clients: [:], stateDirectory: state, modelsDirectory: models, home: root, freeSpace: { _ in 1 << 40 })
    let download = try await first.start(details: details, variant: nil, acceptLicense: nil, catalog: [], runPlan: plan())
    #expect(download.runPlan == plan())
    await first.shutdown()
    let restored = ModelDownloadManager(clients: [:], stateDirectory: state, modelsDirectory: models, home: root)
    let rows = try await restored.list(); #expect(rows.first?.runPlan == plan())
    await restored.shutdown()
  }
  @Test func ggufContainerUpgradeKeepsIntentWithoutAdmittingAForeignModel() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("plan-gguf-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let selected = root.appendingPathComponent("model.gguf"); try Data([1]).write(to: selected)
    let intent = NativeDownloadRunPlan(revision: revision, variant: "model.gguf", contextTokens: 512, budgetBytes: 8 << 30, expectedResidency: "resident")
    let record: [String: Any] = ["revision": revision, "variant": "model.gguf", "format": "gguf", "files": [["path": "model.gguf", "size": 1]],
      "runPlan": try JSONSerialization.jsonObject(with: JSONEncoder().encode(intent))]
    try JSONSerialization.data(withJSONObject: record).write(to: root.appendingPathComponent(".orvlet-model.json"))
    #expect(try await NativeDownloadRunPlan.read(at: selected) == intent)
    #expect(try await NativeDownloadRunPlan.read(at: root, container: true) == intent)
    await #expect(throws: CoreFailure.self) { try await NativeDownloadRunPlan.read(at: root) }
    #expect(intent.rebinding(revision: String(repeating: "b", count: 40)).contextTokens == intent.contextTokens)
  }

}
