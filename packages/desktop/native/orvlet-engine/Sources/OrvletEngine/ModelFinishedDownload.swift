// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

/// Existing download owner: an exact completed transaction may satisfy another waiting window.
/// This checks recorded identity and current file metadata; it does not rehash every weight.
enum ModelFinishedDownload {
  private struct Record: Decodable {
    let source: ModelHubSource?
    let runPlan: NativeDownloadRunPlan?
    let repository: String
    let revision: String
    let format: String
    let variant: String?
    let files: [HubFile]
    let drafter: Drafter?
  }
  private struct Drafter: Decodable {
    let kind: String?
    let files: [HubFile]
    let licenseEvidence: HubCompanionLicense?
    let licenseAcceptance: String?
  }

  static func validate(_ download: ModelDownload, destination: URL, models: URL?) throws {
    func refuse() -> CoreFailure {
      CoreFailure(code: "download_conflict", message: "The existing model destination does not match this download transaction; the existing folder and waiting attempt were preserved.")
    }
    guard let models else { throw refuse() }
    let root = destination.resolvingSymlinksInPath().standardizedFileURL
    guard root.path.hasPrefix(models.resolvingSymlinksInPath().standardizedFileURL.path + "/") else { throw refuse() }
    let manifest = root.appendingPathComponent(".orvlet-model.json")
    guard let metadata = try? manifest.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey]),
      metadata.isRegularFile == true, metadata.isSymbolicLink != true,
      let count = metadata.fileSize, count > 0, count <= 8 * 1024 * 1024,
      let data = try? Data(contentsOf: manifest), data.count == count,
      let record = try? JSONDecoder().decode(Record.self, from: data),
      (record.source ?? .huggingface) == download.hubSource, record.repository == download.repository,
      record.revision == download.revision, record.format == download.format, record.variant == download.variant,
      record.runPlan == download.runPlan,
      record.files.sorted(by: { $0.path < $1.path }) == download.files.sorted(by: { $0.path < $1.path }),
      (record.drafter?.files ?? []).sorted(by: { $0.path < $1.path }) == (download.drafterFiles ?? []).sorted(by: { $0.path < $1.path }),
      record.drafter?.licenseEvidence == download.drafterLicenseEvidence,
      record.drafter?.licenseAcceptance == download.drafterLicenseAcceptance,
      record.drafter?.kind == (download.drafterFiles == nil ? nil : download.drafterKind ?? "unclassified") else { throw refuse() }
    let files = download.allFiles
    guard Set(files.map(\.path)).count == files.count else { throw refuse() }
    for file in files {
      let url = root.appendingPathComponent(file.path)
      guard HubCatalog.safePath(file.path), file.size >= 0,
        url.resolvingSymlinksInPath().standardizedFileURL.path.hasPrefix(root.path + "/"),
        let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey]),
        values.isRegularFile == true, values.isSymbolicLink != true,
        Int64(values.fileSize ?? -1) == file.size else { throw refuse() }
    }
  }
}
