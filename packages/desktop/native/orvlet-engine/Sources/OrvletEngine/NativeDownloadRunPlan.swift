// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

/// Execution intent retained by the existing download/install record, never support evidence.
struct NativeDownloadRunPlan: Codable, Sendable, Equatable {
  let revision: String
  let variant: String?
  let contextTokens: Int
  let budgetBytes: UInt64
  let expectedResidency: String

  func validated(budget: UInt64? = nil, revision: String? = nil, variant: String? = nil, checkVariant: Bool = false) throws -> Self {
    guard HubCatalog.validHash(self.revision, length: 40), (512...1_048_576).contains(contextTokens),
      budgetBytes > 0, budgetBytes <= 9_007_199_254_740_991,
      self.variant.map({ !$0.isEmpty && $0.utf8.count <= 1024 }) ?? true,
      [NativeWeightResidency.resident, NativeWeightResidency.streamingRoutedExperts].contains(expectedResidency) else {
      throw Self.failure("The saved download plan is malformed. Review the model and its load settings.")
    }
    guard budget == nil || budget == budgetBytes else {
      throw Self.failure("The Engine memory governor changed since this download plan. Restore its budget or choose an explicit context in Load options to override the saved intent.")
    }
    guard revision == nil || revision == self.revision, !checkVariant || variant == self.variant else {
      throw Self.failure("The model revision or variant changed after the run plan. Review Details again.")
    }
    return self
  }
  func rebinding(revision: String) -> Self {
    .init(revision: revision, variant: variant, contextTokens: contextTokens, budgetBytes: budgetBytes, expectedResidency: expectedResidency)
  }
  func validateOutcome(context: Int, residency: String?) throws {
    guard context == contextTokens, residency == expectedResidency else {
      throw Self.failure("The loaded model did not match its download plan's context and weight residency. The candidate load was not accepted; choose explicit Load options to review another execution.")
    }
  }
  static func failure(_ message: String) -> CoreFailure { .init(code: "download_plan_changed", message: message) }

  static func read(at location: URL, container: Bool = false) async throws -> Self? {
    let work = Task.detached(priority: .utility) {
      do { return try readOwnedRecord(at: location, container: container) }
      catch let error as CoreFailure { throw error }
      catch is CancellationError { throw CancellationError() }
      catch { throw failure("The installed model plan record could not be validated. Review Details and Load options.") }
    }
    return try await withTaskCancellationHandler { try await work.value } onCancel: { work.cancel() }
  }
  private struct Record: Decodable {
    let revision: String
    let variant: String?
    let format: String
    let files: [HubFile]
    let runPlan: NativeDownloadRunPlan?
  }
  private static func readOwnedRecord(at location: URL, container: Bool) throws -> Self? {
    let selected = location.resolvingSymlinksInPath().standardizedFileURL
    var root = location.pathExtension == "gguf" ? location.deletingLastPathComponent() : location
    for _ in 0..<8 {
      try Task.checkCancellation()
      let manifest = root.appendingPathComponent(".orvlet-model.json")
      if FileManager.default.fileExists(atPath: manifest.path) {
        let meta = try manifest.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard meta.isRegularFile == true, meta.isSymbolicLink != true, let size = meta.fileSize,
          size > 0, size <= 8 * 1024 * 1024 else { throw failure("The installed model plan record is not a bounded regular file.") }
        let handle = try FileHandle(forReadingFrom: manifest); defer { try? handle.close() }
        let data = try handle.read(upToCount: size + 1) ?? Data()
        guard data.count == size, let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
          throw failure("The installed model plan record could not be read.")
        }
        guard object["runPlan"] != nil else { return nil }
        let record = try JSONDecoder().decode(Record.self, from: data)
        guard ["mlx", "gguf"].contains(record.format), let plan = record.runPlan else { throw failure("The installed model plan is missing its execution intent.") }
        let canonical = root.resolvingSymlinksInPath().standardizedFileURL
        guard selected == canonical || selected.path.hasPrefix(canonical.path + "/") else {
          throw failure("The installed model plan points outside its model directory.")
        }
        guard record.format == "gguf" ? (container && selected == canonical) || record.files.contains(where: { HubCatalog.safePath($0.path) && canonical.appendingPathComponent($0.path).resolvingSymlinksInPath() == selected }) : selected == canonical else {
          throw failure("The installed model plan does not belong to this selected model.")
        }
        return try plan.validated(revision: record.revision, variant: record.variant, checkVariant: true)
      }
      let parent = root.deletingLastPathComponent(); if parent.path == root.path { break }; root = parent
    }
    return nil
  }
}
