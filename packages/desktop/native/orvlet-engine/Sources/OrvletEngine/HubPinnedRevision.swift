// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Reading a repository at one pinned commit (row 2131, specs/flint-model-library.md). A pin that the
/// Hub cannot serve fails with `revision_unavailable`; no other commit is ever used instead. A packaged pin
/// (row 2464, `PinnedModelCatalog`) is answered from the compiled digests without any Hub request.
enum HubPinnedRevision {
  static func details(client: HubClient, repository: String, format: String, card: Bool, revision: String,
    catalog: PinnedModelCatalog = .packaged) async throws -> HubModelDetails
  {
    let name = client.source.displayName
    guard let pin = HubModelFiles.immutableRevision(revision) else {
      throw CoreFailure(code: "invalid_input", message: "A pinned revision is a full 40-character commit id.")
    }
    // A packaged pin carries the revision, files and digests, so a configured mirror can finish the pull
    // without reading Hugging Face first. The card is not part of the pull.
    if let packaged = catalog.details(repository: repository, format: format, revision: pin, source: client.source) {
      return packaged
    }
    guard client.source == .huggingface else {
      throw CoreFailure(code: "revision_unavailable",
        message: "\(name) cannot serve the pinned revision \(pin.prefix(8)) of \(repository), so nothing was downloaded.")
    }
    let parts = repository.split(separator: "/").map(String.init)
    var details: HubModelDetails
    do {
      let object = try await client.json(client.url(["api", "models"] + parts + ["revision", pin], query: [URLQueryItem(name: "blobs", value: "true")]))
      details = try HubCatalog.parseDetails(object, repository: repository, format: format, source: client.source)
    } catch {
      let reason = (error as? CoreFailure)?.message ?? error.localizedDescription
      throw CoreFailure(code: "revision_unavailable",
        message: "The pinned revision \(pin.prefix(8)) of \(repository) is not available from \(name) (\(reason)). Orvlet will not use another revision.")
    }
    guard details.revision == pin else {
      throw CoreFailure(code: "revision_unavailable",
        message: "\(name) answered with revision \(details.revision.prefix(8)) instead of the pinned \(pin.prefix(8)) for \(repository). Orvlet will not use another revision.")
    }
    guard card else { return details }
    if format == "mlx", details.files.contains(where: { $0.path == "config.json" }) {
      let config = try? await client.json(client.fileURL(repository: repository, revision: pin, path: "config.json"), maximumBytes: 1 << 20)
      HubCatalog.applyConfig(config, to: &details)
    }
    if let readme = try? await client.data(client.fileURL(repository: repository, revision: pin, path: "README.md"), maximumBytes: 4 << 20) {
      let text = HubLicense.cardBody(String(decoding: readme, as: UTF8.self))
      details.card = String(text.prefix(512 * 1024))
      details.cardTruncated = text.count > 512 * 1024
    }
    return details
  }
}
