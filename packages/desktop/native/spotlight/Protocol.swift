import Foundation
import CoreFoundation

/// Protocol and pure logic of the Spotlight helper (specs/shortcuts-and-spotlight.md, "Helper").
///
/// The helper reads one JSON request line from stdin and writes one JSON answer line to stdout:
///   {"op":"index","items":[{"id":"orvlet-task:<id>","title":"…","projectName":"…","updatedAt":1700000000000,"expiresInDays":30}]}
///   {"op":"delete","ids":["orvlet-task:<id>"]}
///   {"op":"deleteAll"}
/// Answer: {"ok":true} or {"ok":false,"error":"…"}.
///
/// Unscoped requests use the task domain. Explicit scopes have a fixed prefix and domain.

enum SpotlightScope: String {
    case tasks, knowledgeCollections, meetingNotes, artifacts

    var domain: String {
        switch self {
        case .tasks: "app.orvlet.tasks"
        case .knowledgeCollections: "app.orvlet.knowledge-collections"
        case .meetingNotes: "app.orvlet.meeting-notes"
        case .artifacts: "app.orvlet.artifacts"
        }
    }

    var prefix: String {
        switch self {
        case .tasks: "orvlet-task:"
        case .knowledgeCollections: "orvlet-collection:"
        case .meetingNotes: "orvlet-meeting-note:"
        case .artifacts: "orvlet-artifact:"
        }
    }

    var label: String {
        switch self {
        case .tasks: "task"
        case .knowledgeCollections: "knowledge collection"
        case .meetingNotes: "meeting note"
        case .artifacts: "artifact"
        }
    }
}

let spotlightMaxItemsPerRequest = 200
let spotlightMaxTitleLength = 500
let spotlightMaxRequestBytes = 2 * 1024 * 1024
let spotlightMaxThumbnailBytes = 64 * 1024

struct SpotlightItem: Equatable {
    let scope: SpotlightScope
    let id: String
    let title: String
    let projectName: String
    let updatedAt: Date?
    let expiresInDays: Int
    let thumbnail: Data?
}

enum SpotlightRequest: Equatable {
    case index([SpotlightItem])
    case delete([String])
    case deleteAll(SpotlightScope)
}

enum SpotlightProtocolError: Error, Equatable {
    case invalid(String)

    var message: String {
        switch self {
        case .invalid(let text): return text
        }
    }
}

/// The index the helper writes to. The real one is Core Spotlight; tests use `MemorySpotlightIndex`.
protocol SpotlightIndexing {
    func index(_ items: [SpotlightItem]) throws
    func delete(ids: [String]) throws
    func deleteDomain(_ domain: String) throws
}

func isValidItemId(_ id: String, scope: SpotlightScope) -> Bool {
    guard id.hasPrefix(scope.prefix) else { return false }
    let itemId = id.dropFirst(scope.prefix.count)
    guard !itemId.isEmpty, itemId.count <= 256 else { return false }
    return itemId.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "._:-".contains($0)) }
}

func parseSpotlightRequest(_ line: String) throws -> SpotlightRequest {
    guard line.utf8.count <= spotlightMaxRequestBytes, let data = line.data(using: .utf8),
          let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let op = object["op"] as? String
    else { throw SpotlightProtocolError.invalid("The request is not valid JSON with an op.") }
    let scope: SpotlightScope
    if let rawScope = object["scope"] {
        guard let name = rawScope as? String, let parsed = SpotlightScope(rawValue: name) else {
            throw SpotlightProtocolError.invalid("Unknown Spotlight scope.")
        }
        scope = parsed
    } else {
        scope = .tasks
    }
    switch op {
    case "index":
        guard scope == .tasks || (object["optIn"] as? Bool == true
              && ((object["optIn"] as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() } ?? false)) else {
            throw SpotlightProtocolError.invalid("Indexing this category requires explicit opt-in.")
        }
        guard let rawItems = object["items"] as? [[String: Any]] else {
            throw SpotlightProtocolError.invalid("index needs items.")
        }
        guard rawItems.count <= spotlightMaxItemsPerRequest else {
            throw SpotlightProtocolError.invalid("Too many items in one request.")
        }
        var items: [SpotlightItem] = []
        let contentKeys: Set<String> = ["id", "title", "projectName", "updatedAt", "expiresInDays", "thumbnailBase64"]
        for raw in rawItems {
            guard scope == .tasks || Set(raw.keys).isSubset(of: contentKeys) else {
                throw SpotlightProtocolError.invalid("Unsupported metadata in this Spotlight category.")
            }
            guard let id = raw["id"] as? String, isValidItemId(id, scope: scope) else {
                throw SpotlightProtocolError.invalid("An item id is missing or does not belong to this Orvlet category.")
            }
            let title = String(((raw["title"] as? String) ?? "").prefix(spotlightMaxTitleLength))
            let project = String(((raw["projectName"] as? String) ?? "").prefix(200))
            let updatedAt = (raw["updatedAt"] as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue / 1000) }
            let days = min(max((raw["expiresInDays"] as? NSNumber)?.intValue ?? 30, 1), 365)
            let thumbnail: Data?
            if let encoded = raw["thumbnailBase64"] {
                guard scope != .tasks, let text = encoded as? String,
                      text.utf8.count <= ((spotlightMaxThumbnailBytes + 2) / 3) * 4,
                      let data = Data(base64Encoded: text), !data.isEmpty, data.count <= spotlightMaxThumbnailBytes else {
                    throw SpotlightProtocolError.invalid("The thumbnail must be bounded inline image data.")
                }
                thumbnail = data
            } else {
                thumbnail = nil
            }
            items.append(SpotlightItem(scope: scope, id: id, title: title, projectName: project,
                updatedAt: updatedAt, expiresInDays: days, thumbnail: thumbnail))
        }
        return .index(items)
    case "delete":
        guard let ids = object["ids"] as? [String], ids.count <= spotlightMaxItemsPerRequest else {
            throw SpotlightProtocolError.invalid("delete needs at most \(spotlightMaxItemsPerRequest) ids.")
        }
        guard ids.allSatisfy({ isValidItemId($0, scope: scope) }) else {
            let message = scope == .tasks ? "Only Orvlet task ids can be deleted." : "Only items from this Orvlet category can be deleted."
            throw SpotlightProtocolError.invalid(message)
        }
        return .delete(ids)
    case "deleteAll":
        return .deleteAll(scope)
    default:
        throw SpotlightProtocolError.invalid("Unknown op.")
    }
}

/// Runs one request line against an index and returns the answer line.
func handleSpotlightLine(_ line: String, index: SpotlightIndexing) -> String {
    do {
        switch try parseSpotlightRequest(line) {
        case .index(let items): try index.index(items)
        case .delete(let ids): try index.delete(ids: ids)
        case .deleteAll(let scope): try index.deleteDomain(scope.domain)
        }
        return #"{"ok":true}"#
    } catch let error as SpotlightProtocolError {
        return answerError(error.message)
    } catch {
        return answerError("Spotlight did not accept the change: \(error.localizedDescription)")
    }
}

func answerError(_ message: String) -> String {
    let data = (try? JSONSerialization.data(withJSONObject: ["ok": false, "error": message])) ?? Data()
    return String(data: data, encoding: .utf8) ?? #"{"ok":false}"#
}

/// In-memory index: `--dry-run` and the tests. Never touches Core Spotlight.
final class MemorySpotlightIndex: SpotlightIndexing {
    private(set) var items: [String: SpotlightItem] = [:]
    private(set) var operations: [String] = []

    func index(_ newItems: [SpotlightItem]) throws {
        for item in newItems { items[item.id] = item }
        operations.append("index \(newItems.count)")
    }

    func delete(ids: [String]) throws {
        for id in ids { items.removeValue(forKey: id) }
        operations.append("delete \(ids.count)")
    }

    func deleteDomain(_ domain: String) throws {
        items = items.filter { $0.value.scope.domain != domain }
        operations.append("deleteDomain \(domain)")
    }
}
