import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EnginePlanMeasurementsRow2760Tests {
  let file = HubFile(path: "model.gguf", size: 100, sha256: String(repeating: "b", count: 64), gitOid: nil)
  func details() -> HubModelDetails {
    .init(source: .huggingface, id: "owner/model", revision: String(repeating: "a", count: 40),
      format: "gguf", gated: "false", license: HubLicense.classify(id: "apache-2.0"), pipelineTag: nil,
      files: [], totalBytes: 100, variants: [.init(name: "model.gguf", quantization: "Q8_0", files: [file], totalBytes: 100, unavailableReason: nil)],
      weightBytes: 100, contextTokens: 512, quantization: "Q8_0", shape: nil, capabilities: [])
  }
  func receipt() -> EngineBenchmark.Receipt {
    var run = EngineBenchmark.Run(promptTokens: 24, cachedTokens: 0, outputTokens: 20, timeToFirstTokenMs: 10,
      promptTokensPerSecond: 10, generationTokensPerSecond: 999999, durationMs: 2000)
    run.stages = .init(decodeMs: 1000, decodeTokens: 10)
    run.cachePolicy = "fresh_kv"; run.residency = "resident"; run.visibleOutputCharacters = 20
    var result = EngineBenchmark.Receipt(version: "test", createdAt: "2026-11-18T00:00:00Z",
      machine: .init(chip: "Test Mac", memoryBytes: 128, osVersion: "test-os"),
      model: .init(id: "local/model", format: "gguf", weightsBytes: 100, contextTokens: 512, kvBits: 16, draftModel: nil, draftTokens: nil),
      settings: .init(promptTokens: 24, maxTokens: 20, runs: 1, temperature: 0, followUp: false),
      runs: [run], summary: .init(medianTimeToFirstTokenMs: 10, medianPromptTokensPerSecond: 10), draftAcceptance: nil)
    result.planEvidence = .init(artifact: .init(source: .huggingface, repository: "owner/model", revision: details().revision,
      format: "gguf", variant: "model.gguf", files: [file]), loadedIdentity: "digest", budgetBytes: 64,
      contextTokens: 512, kvBits: 16, residency: "resident", runtimeIdentity: "runtime")
    return result
  }
  func points(_ receipt: EngineBenchmark.Receipt, details: HubModelDetails? = nil) -> [EnginePlanMeasurements.Point] {
    EnginePlanMeasurements.points(receipt, details: details ?? self.details(), chip: "Test Mac", memoryBytes: 128, os: "test-os", version: "test", runtimeIdentity: "runtime")
  }
  func changingRun(_ change: (inout EngineBenchmark.Run) -> Void) -> EngineBenchmark.Receipt {
    let old = receipt(); var run = old.runs[0]; change(&run)
    var result = EngineBenchmark.Receipt(version: old.version, createdAt: old.createdAt, machine: old.machine,
      model: old.model, settings: old.settings, runs: [run], summary: old.summary, draftAcceptance: nil)
    result.planEvidence = old.planEvidence
    return result
  }
  @Test func exactArtifactAndStageRatesOnly() {
    let r = receipt(); let p = points(r)
    #expect(p.count == 1); #expect(p.first?.tokensPerSecond == 10)
    var changed = details(); changed = .init(source: .modelscope, id: changed.id, revision: changed.revision, format: changed.format,
      gated: changed.gated, license: changed.license, pipelineTag: nil, files: changed.files, totalBytes: changed.totalBytes,
      variants: changed.variants, weightBytes: nil, contextTokens: nil, quantization: nil, shape: nil, capabilities: [])
    #expect(points(r, details: changed).isEmpty)
    var artifact = r.planEvidence!.artifact
    artifact = .init(source: artifact.source, repository: artifact.repository, revision: String(repeating: "c", count: 40),
      format: artifact.format, variant: artifact.variant, files: artifact.files)
    #expect(!EnginePlanMeasurements.matches(artifact, details: details()))
    artifact = .init(source: .huggingface, repository: "owner/model", revision: details().revision, format: "gguf", variant: "model.gguf",
      files: [.init(path: file.path, size: file.size, sha256: String(repeating: "d", count: 64), gitOid: nil)])
    #expect(!EnginePlanMeasurements.matches(artifact, details: details()))
  }
  @Test func legacyAndDifferentRuntimeOrUnobservedStagesRefuse() {
    let r = receipt()
    #expect(EnginePlanMeasurements.points(r, details: details(), chip: "Other", memoryBytes: 128, os: "test-os", version: "test", runtimeIdentity: "runtime").isEmpty)
    #expect(EnginePlanMeasurements.points(r, details: details(), chip: "Test Mac", memoryBytes: 256, os: "test-os", version: "test", runtimeIdentity: "runtime").isEmpty)
    #expect(EnginePlanMeasurements.points(r, details: details(), chip: "Test Mac", memoryBytes: 128, os: "new-os", version: "test", runtimeIdentity: "runtime").isEmpty)
    #expect(EnginePlanMeasurements.points(r, details: details(), chip: "Test Mac", memoryBytes: 128, os: "test-os", version: "new", runtimeIdentity: "runtime").isEmpty)
    let badClock = changingRun { $0.stages = .init(decodeMs: .infinity, decodeTokens: 10) }; #expect(points(badClock).isEmpty)
    let excess = changingRun { $0.stages = .init(decodeMs: 3000, decodeTokens: 10) }; #expect(points(excess).isEmpty)
    let noResidency = changingRun { $0.residency = nil }; #expect(points(noResidency).isEmpty)
    #expect(EnginePlanMeasurements.points(r, details: details(), chip: "Test Mac", memoryBytes: 128, os: "test-os", version: "test", runtimeIdentity: "changed").isEmpty)
    var legacy = r; legacy.planEvidence = nil; #expect(points(legacy).isEmpty)
    let noStage = changingRun { $0.stages = nil }; #expect(points(noStage).isEmpty)
    let empty = changingRun { $0.visibleOutputCharacters = 0 }; #expect(points(empty).first?.visibleOutputCharacters == 0)
    let unknownVisible = changingRun { $0.visibleOutputCharacters = nil }; #expect(points(unknownVisible).isEmpty)
    let loop = changingRun { $0.repetitionLoop = true }; #expect(points(loop).isEmpty)
    let mismatch = changingRun { $0.cachePolicyMismatch = true }; #expect(points(mismatch).isEmpty)
  }
  @Test func onlyDefaultExecutionProfileQualifies() {
    var profile = NativeLoadProfile(); ChipTuning.current.apply(to: &profile); profile.context = .tokens(512)
    #expect(EnginePlanMeasurements.standardProfile(profile))
    profile.mtpDepth = 2; #expect(!EnginePlanMeasurements.standardProfile(profile))
    profile.mtpDepth = nil; profile.draftModel = "draft"; #expect(!EnginePlanMeasurements.standardProfile(profile))
  }
  @Test func recordedArtifactChecksAndChecksumOwner() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("plan-measurement-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let location = root.appendingPathComponent("model.gguf")
    let bytes = Data(repeating: 7, count: 100); try bytes.write(to: location)
    let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    var record: [String: Any] = ["source": "huggingface", "repository": "owner/model", "revision": String(repeating: "a", count: 40),
      "format": "gguf", "variant": "model.gguf", "files": [["path": "model.gguf", "size": 100, "sha256": digest]]]
    let manifest = root.appendingPathComponent(".orvlet-model.json")
    try JSONSerialization.data(withJSONObject: record).write(to: manifest)
    let artifact = try EnginePlanMeasurements.artifact(at: location)
    let admitted = try #require(artifact)
    let before = try EnginePlanMeasurements.pins(admitted.0, root: admitted.1)
    try await ModelDownloadManager.verify(admitted.0.files[0], at: location)
    try Data(repeating: 8, count: 100).write(to: location)
    #expect((try EnginePlanMeasurements.pins(admitted.0, root: admitted.1)) != before)
    do { try await ModelDownloadManager.verify(admitted.0.files[0], at: location); Issue.record("Changed bytes must not retain upstream provenance") }
    catch { #expect((error as? CoreFailure)?.code == "checksum") }
    record["files"] = [["path": "../escape.gguf", "size": 100, "sha256": digest]]
    try JSONSerialization.data(withJSONObject: record).write(to: manifest)
    #expect(try EnginePlanMeasurements.artifact(at: location) == nil)
  }

}
