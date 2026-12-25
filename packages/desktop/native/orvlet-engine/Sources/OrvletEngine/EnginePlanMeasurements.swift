// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

/// Derived projections of the existing benchmark receipts; never a second performance store.
enum EnginePlanMeasurements {
  struct Artifact: Codable, Equatable, Sendable {
    let source: ModelHubSource
    let repository: String
    let revision: String
    let format: String
    let variant: String?
    let files: [HubFile]
  }
  struct Evidence: Codable, Equatable, Sendable {
    let artifact: Artifact
    let loadedIdentity: String
    let budgetBytes: UInt64
    let contextTokens: Int
    let kvBits: Int
    let residency: String
    var runtimeIdentity: String? = nil
  }
  struct Point: Codable, Equatable, Sendable {
    let source: ModelHubSource
    let repository: String
    let revision: String
    let variant: String?
    let contextTokens: Int
    let kvBits: Int
    let budgetBytes: UInt64
    let residency: String
    let tokensPerSecond: Double
    let promptTokens: Int
    let outputTokens: Int
    let visibleOutputCharacters: Int
    let cachePolicy: String
    let requestResidency: String
    let measuredAt: String
    let machine: String
  }
  struct Snapshot: Equatable, Sendable {
    let evidence: Evidence
    let epoch: Date
    let modelID: String
    let root: URL
    let files: [LocalMLXModel.FileIdentity]
  }
  private struct Record: Decodable {
    let source: ModelHubSource?
    let repository: String
    let revision: String
    let format: String
    let variant: String?
    let files: [HubFile]
  }

  static func standardProfile(_ profile: NativeLoadProfile, model: String? = nil) -> Bool {
    var profile = profile
    profile.context = .automatic
    var baseline = NativeLoadProfile()
    ChipTuning.current.apply(to: &baseline, model: model)
    baseline.context = .automatic
    return profile == baseline
  }

  private static func read(_ url: URL, limit: Int) throws -> Data {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    let data = try handle.read(upToCount: limit + 1) ?? Data()
    guard !data.isEmpty, data.count <= limit else { throw EngineBenchmark.invalid("Measurement metadata exceeds its read limit.") }
    return data
  }

  static func runtimeIdentity() async throws -> String {
    let executable = (Bundle.main.executableURL ?? URL(fileURLWithPath: CommandLine.arguments[0])).resolvingSymlinksInPath()
    let root = executable.deletingLastPathComponent()
    let candidates = ["mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib", "mlx-swift_Cmlx.bundle/default.metallib"]
    guard let metal = candidates.map({ root.appendingPathComponent($0) }).first(where: { FileManager.default.fileExists(atPath: $0.path) }) else {
      throw EngineBenchmark.invalid("The Engine's core Metal resource could not be identified.")
    }
    let urls = [executable, metal]
    return try await LocalMLXModel.contentIdentity(urls: urls, identities: urls.map { try LocalMLXModel.fileIdentity($0) })
  }

  static func artifact(at location: URL) throws -> (Artifact, URL)? {
    var root = location.hasDirectoryPath || location.pathExtension != "gguf" ? location : location.deletingLastPathComponent()
    for _ in 0..<8 {
      let manifest = root.appendingPathComponent(".orvlet-model.json")
      if FileManager.default.fileExists(atPath: manifest.path) {
        let meta = try manifest.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard meta.isRegularFile == true, meta.isSymbolicLink != true,
          let count = meta.fileSize, count > 0, count <= 8 * 1024 * 1024 else { return nil }
        let record = try JSONDecoder().decode(Record.self, from: read(manifest, limit: count))
        guard HubCatalog.validHash(record.revision, length: 40), !record.files.isEmpty, record.files.count <= 4096,
          Set(record.files.map(\.path)).count == record.files.count,
          record.files.allSatisfy({ HubCatalog.safePath($0.path) && $0.size >= 0 &&
            ($0.sha256.map { HubCatalog.validHash($0, length: 64) } == true || $0.gitOid.map { HubCatalog.validHash($0, length: 40) } == true) }) else { return nil }
        let artifact = Artifact(source: record.source ?? .huggingface, repository: record.repository,
          revision: record.revision, format: record.format, variant: record.variant, files: record.files.sorted { $0.path < $1.path })
        return (artifact, root.resolvingSymlinksInPath().standardizedFileURL)
      }
      let parent = root.deletingLastPathComponent()
      if parent.path == root.path { break }
      root = parent
    }
    return nil
  }

  static func pins(_ artifact: Artifact, root: URL) throws -> [LocalMLXModel.FileIdentity] {
    try artifact.files.map { file in
      let url = root.appendingPathComponent(file.path)
      let meta = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
      guard meta.isRegularFile == true, meta.isSymbolicLink != true,
        url.resolvingSymlinksInPath().path.hasPrefix(root.path + "/") else { throw EngineBenchmark.invalid("The measured artifact is no longer a regular contained file.") }
      let pin = try LocalMLXModel.fileIdentity(url)
      guard pin.size == UInt64(file.size) else { throw EngineBenchmark.invalid("The measured artifact size changed.") }
      return pin
    }
  }

  static func matches(_ artifact: Artifact, details: HubModelDetails) -> Bool {
    guard artifact.source == details.source, artifact.repository == details.id,
      artifact.revision == details.revision, artifact.format == details.format else { return false }
    let files: [HubFile]
    if details.format == "gguf" {
      guard let variant = details.variants.first(where: { $0.name == artifact.variant }) else { return false }
      // GGUF embeds its tokenizer/configuration. Extra GGUFs (e.g. projectors) are distinct inputs.
      files = artifact.files.filter { $0.path.lowercased().hasSuffix(".gguf") }
      return files == variant.files.sorted { $0.path < $1.path }
    }
    files = details.files.sorted { $0.path < $1.path }
    return artifact.variant == nil && artifact.files == files
  }

  static func points(_ receipt: EngineBenchmark.Receipt, details: HubModelDetails,
    chip: String, memoryBytes: UInt64, os: String, version: String, runtimeIdentity: String) -> [Point] {
    guard receipt.version == version, receipt.machine.chip == chip, receipt.machine.memoryBytes == memoryBytes,
      receipt.machine.osVersion == os, let evidence = receipt.planEvidence, evidence.runtimeIdentity == runtimeIdentity,
      matches(evidence.artifact, details: details), evidence.contextTokens == receipt.model.contextTokens,
      evidence.kvBits == receipt.model.kvBits, [4, 8, 16].contains(evidence.kvBits),
      evidence.contextTokens > 0, evidence.contextTokens <= 1_048_576,
      evidence.budgetBytes > 0, evidence.budgetBytes <= 9_007_199_254_740_991,
      !receipt.createdAt.isEmpty, receipt.createdAt.utf8.count <= 64,
      ["resident", "streaming-routed-experts"].contains(evidence.residency) else { return [] }
    return receipt.runs.compactMap { run in
      guard run.followUp != true, run.cachePolicyMismatch != true, run.repetitionLoop != true,
        (run.visibleOutputCharacters ?? -1) >= 0, run.promptTokens > 0, run.outputTokens > 0,
        ["cold", "resident"].contains(run.residency ?? ""), let stages = run.stages, let tokens = stages.decodeTokens,
        tokens > 0, tokens <= run.outputTokens, let ms = stages.decodeMs, ms.isFinite, ms > 0,
        ms <= run.durationMs, ["fresh_kv", "reused_kv"].contains(run.cachePolicy ?? "") else { return nil }
      let rate = Double(tokens) * 1000 / ms
      guard rate.isFinite, rate > 0 else { return nil }
      return Point(source: evidence.artifact.source, repository: evidence.artifact.repository,
        revision: evidence.artifact.revision, variant: evidence.artifact.variant, contextTokens: evidence.contextTokens,
        kvBits: evidence.kvBits, budgetBytes: evidence.budgetBytes, residency: evidence.residency,
        tokensPerSecond: rate, promptTokens: run.promptTokens, outputTokens: run.outputTokens, visibleOutputCharacters: run.visibleOutputCharacters!,
        cachePolicy: run.cachePolicy!, requestResidency: run.residency!, measuredAt: receipt.createdAt, machine: chip)
    }
  }

  struct Projection: Sendable { var measured: [Point] = []; var calibrated: [EnginePlanCalibration.Point] = [] }
  static func saved(details: HubModelDetails, stateDirectory: String?) async -> [Point] {
    await savedProjection(details: details, stateDirectory: stateDirectory).measured
  }
  static func savedProjection(details: HubModelDetails, stateDirectory: String?) async -> Projection {
    guard let stateDirectory else { return Projection() }
    let work = Task.detached(priority: .utility) { () -> Projection in
      let directory = URL(fileURLWithPath: stateDirectory).appendingPathComponent("benchmarks")
      guard let entries = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey], options: [.skipsSubdirectoryDescendants, .skipsHiddenFiles]) else { return Projection() }
      let urls = entries.prefix(512).compactMap { $0 as? URL }
      var bytes = 0
      var result = Projection()
      var runtime: String?
      for url in urls.filter({ $0.pathExtension == "json" }).sorted(by: { $0.lastPathComponent > $1.lastPathComponent }).prefix(128) {
        guard !Task.isCancelled, let meta = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
          meta.isRegularFile == true, meta.isSymbolicLink != true, let size = meta.fileSize, size > 0,
          size <= 2 * 1024 * 1024, bytes + size <= 16 * 1024 * 1024 else { continue }
        bytes += size
        guard let data = try? read(url, limit: size), data.count == size,
          let receipt = try? JSONDecoder().decode(EngineBenchmark.Receipt.self, from: data),
          let evidence = receipt.planEvidence, evidence.runtimeIdentity != nil,
          (matches(evidence.artifact, details: details) || receipt.planCalibration.map { matches($0.target, details: details) } == true) else { continue }
        if runtime == nil { runtime = try? await runtimeIdentity() }
        guard let runtime else { return Projection() }
        result.measured += points(receipt, details: details, chip: EngineBenchmark.chip(), memoryBytes: ProcessInfo.processInfo.physicalMemory,
          os: ProcessInfo.processInfo.operatingSystemVersionString, version: OrvletEngineMain.version, runtimeIdentity: runtime)
        if let point = EnginePlanCalibration.projected(receipt, details: details, chip: EngineBenchmark.chip(), memory: ProcessInfo.processInfo.physicalMemory,
          os: ProcessInfo.processInfo.operatingSystemVersionString, runtime: runtime) { result.calibrated.append(point) }
        if result.measured.count >= 32 || result.calibrated.count >= 32 { break }
      }
      result.measured = Array(result.measured.prefix(32)); result.calibrated = Array(result.calibrated.prefix(32))
      return result
    }
    return await withTaskCancellationHandler { await work.value } onCancel: { work.cancel() }
  }
}

extension EngineModelHost {
  func preparePlanBenchmark(_ name: String) async throws -> EnginePlanMeasurements.Snapshot? {
    guard let slot = slots.values.first(where: { $0.entry.id == name || $0.alias == name }) else {
      throw CoreFailure(code: "plan_measurement_unqualified", message: "Load the exact model before recording plan-speed evidence.")
    }
    guard EnginePlanMeasurements.standardProfile(slot.profile, model: slot.entry.id) else {
      throw CoreFailure(code: "plan_measurement_unqualified", message: "This effective load profile differs from this Mac's normal control-load defaults.")
    }
    guard !(try await chatTemplates.hasOverrides(model: slot.entry.id, format: slot.entry.format)) else {
      throw CoreFailure(code: "plan_measurement_unqualified", message: "A custom chat template prevents reuse as the default pre-download plan.")
    }
    let work = Task.detached(priority: .utility) { () throws -> (EnginePlanMeasurements.Artifact, URL, [LocalMLXModel.FileIdentity])? in
      guard let (artifact, root) = try EnginePlanMeasurements.artifact(at: slot.entry.location), artifact.format == slot.entry.format else { return nil }
      let selected = slot.entry.location.resolvingSymlinksInPath().standardizedFileURL
      guard artifact.format == "gguf" ? artifact.files.contains(where: { root.appendingPathComponent($0.path).resolvingSymlinksInPath() == selected }) : selected == root else { return nil }
      let inspected = try await LocalMLXModel.inspect(slot.entry.location)
      guard inspected.identity == slot.identity else { return nil }
      let before = try EnginePlanMeasurements.pins(artifact, root: root)
      // Explicit benchmark preparation, outside timed generation; reuse the checksum owner.
      for file in artifact.files { try await ModelDownloadManager.verify(file, at: root.appendingPathComponent(file.path)) }
      guard before == (try EnginePlanMeasurements.pins(artifact, root: root)) else { return nil }
      return (artifact, root, before)
    }
    guard let (artifact, root, before) = try await withTaskCancellationHandler(operation: { try await work.value }, onCancel: { work.cancel() }),
      slots[slot.entry.id]?.at == slot.at, slots[slot.entry.id]?.profile == slot.profile else { return nil }
    let state = await status()
    guard let model = state.model, model.id == slot.entry.id, let residency = model.weightResidency else { return nil }
    let runtime = Task.detached(priority: .utility) { try await EnginePlanMeasurements.runtimeIdentity() }
    let runtimeIdentity = try await withTaskCancellationHandler { try await runtime.value } onCancel: { runtime.cancel() }
    return .init(evidence: .init(artifact: artifact, loadedIdentity: slot.identity, budgetBytes: state.memory.budgetBytes,
      contextTokens: model.contextTokens, kvBits: model.kvBits ?? 16, residency: residency, runtimeIdentity: runtimeIdentity), epoch: slot.at, modelID: slot.entry.id, root: root, files: before)
  }

  func finishPlanBenchmark(_ snapshot: EnginePlanMeasurements.Snapshot) async -> EnginePlanMeasurements.Evidence? {
    let work = Task.detached(priority: .utility) {
      let identity = try? await EnginePlanMeasurements.runtimeIdentity()
      return identity == snapshot.evidence.runtimeIdentity && (try? EnginePlanMeasurements.pins(snapshot.evidence.artifact, root: snapshot.root)) == snapshot.files
    }
    let unchanged = await withTaskCancellationHandler { await work.value } onCancel: { work.cancel() }
    guard unchanged, !Task.isCancelled,
      let slot = slots[snapshot.modelID], slot.at == snapshot.epoch, slot.identity == snapshot.evidence.loadedIdentity,
      EnginePlanMeasurements.standardProfile(slot.profile, model: slot.entry.id) else { return nil }
    let state = await status()
    guard slots[snapshot.modelID]?.at == snapshot.epoch, state.model?.id == slot.entry.id, state.model?.contextTokens == snapshot.evidence.contextTokens,
      state.model?.weightResidency == snapshot.evidence.residency, (state.model?.kvBits ?? 16) == snapshot.evidence.kvBits, state.memory.budgetBytes == snapshot.evidence.budgetBytes else { return nil }
    return snapshot.evidence
  }
}
