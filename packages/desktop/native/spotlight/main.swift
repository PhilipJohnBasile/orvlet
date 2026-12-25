import CoreSpotlight
import Foundation
import UniformTypeIdentifiers

/// Orvlet Spotlight helper (specs/shortcuts-and-spotlight.md). Reads one request line from stdin,
/// applies it to the Core Spotlight index and writes one answer line. `--dry-run` applies it to an
/// in-memory index instead and prints what it would have done; tests always use `--dry-run`.
///
/// The helper is bundled at Contents/Resources/spotlight/orvlet-spotlight with an embedded
/// Info.plist whose CFBundleIdentifier is the app's, so Core Spotlight files the items under Orvlet
/// and opening one continues `com.apple.corespotlight.searchableitem` in the app.

final class CoreSpotlightIndex: SpotlightIndexing {
    private let index = CSSearchableIndex.default()

    private func wait(_ body: (@escaping (Error?) -> Void) -> Void) throws {
        let semaphore = DispatchSemaphore(value: 0)
        var failure: Error?
        body { error in
            failure = error
            semaphore.signal()
        }
        if semaphore.wait(timeout: .now() + 10) == .timedOut {
            throw SpotlightProtocolError.invalid("Spotlight did not answer in time.")
        }
        if let failure { throw failure }
    }

    func index(_ items: [SpotlightItem]) throws {
        let searchable = items.map { item -> CSSearchableItem in
            let attributes = CSSearchableItemAttributeSet(contentType: UTType.text)
            attributes.title = item.title
            attributes.displayName = item.title
            let label = item.scope.label
            attributes.contentDescription = item.projectName.isEmpty ? "Orvlet \(label)" : "Orvlet \(label) in \(item.projectName)"
            attributes.thumbnailData = item.thumbnail
            attributes.keywords = ["Orvlet", label] + (item.projectName.isEmpty ? [] : [item.projectName])
            if let updatedAt = item.updatedAt { attributes.contentModificationDate = updatedAt }
            let entry = CSSearchableItem(uniqueIdentifier: item.id, domainIdentifier: item.scope.domain, attributeSet: attributes)
            entry.expirationDate = Date().addingTimeInterval(TimeInterval(item.expiresInDays) * 86_400)
            return entry
        }
        try wait { done in index.indexSearchableItems(searchable, completionHandler: done) }
    }

    func delete(ids: [String]) throws {
        try wait { done in index.deleteSearchableItems(withIdentifiers: ids, completionHandler: done) }
    }

    func deleteDomain(_ domain: String) throws {
        try wait { done in index.deleteSearchableItems(withDomainIdentifiers: [domain], completionHandler: done) }
    }
}

let dryRun = CommandLine.arguments.contains("--dry-run")
// Read one bounded line, without allocating arbitrarily large caller input.
var input = Data()
while let chunk = try? FileHandle.standardInput.read(upToCount: 8 * 1024) {
    if let newline = chunk.firstIndex(of: 10) {
        input.append(chunk[..<newline])
        break
    }
    input.append(chunk)
    if input.count > spotlightMaxRequestBytes { break }
}
let line = input.count <= spotlightMaxRequestBytes ? (String(data: input, encoding: .utf8) ?? "") : ""
if dryRun {
    let memory = MemorySpotlightIndex()
    let answer = handleSpotlightLine(line, index: memory)
    print(answer)
    FileHandle.standardError.write(Data("dry run: \(memory.operations.joined(separator: ", "))\n".utf8))
} else {
    print(handleSpotlightLine(line, index: CoreSpotlightIndex()))
}
