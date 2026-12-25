import Foundation
import Testing
@testable import OrvletWidgetsCore

/// specs/macos-widgets.md: strict snapshot decoding, presentation per size, and the reset text.
/// Nothing here registers a widget or reads a real group container.

func snapshotJSON(tasks: String = "", locked: Bool = false, limits: String = "", version: Int = 1) -> Data {
    Data("""
    {"version":\(version),"generatedAt":"2026-10-20T12:00:00.000Z","locked":\(locked),"tasks":[\(tasks)],"limits":[\(limits)]}
    """.utf8)
}

let task1 = #"{"taskId":"task-1","title":"Fix flaky upload test","status":"running","host":"This Mac","link":"orvlet://shortcuts/open-task?id=task-1"}"#
let task2 = #"{"taskId":"task-2","title":"Release notes","status":"waiting","host":"build-server","link":"orvlet://shortcuts/open-task?id=task-2"}"#
let task3 = #"{"taskId":"task-3","title":"Docs","status":"recent","host":"This Mac","link":"orvlet://shortcuts/open-task?id=task-3"}"#
let task4 = #"{"taskId":"task-4","title":"Lint","status":"unread","host":"This Mac","link":"orvlet://shortcuts/open-task?id=task-4"}"#
let limit1 = #"{"provider":"openai","label":"Weekly","remainingPercent":42,"resetsAt":"2026-10-20T14:05:00.000Z"}"#

@Suite struct SnapshotDecodingTests {
    @Test func decodesAValidSnapshot() throws {
        let snapshot = try WidgetSnapshotReader.decode(snapshotJSON(tasks: [task1, task2].joined(separator: ","), limits: limit1))
        #expect(snapshot.tasks.map(\.taskId) == ["task-1", "task-2"])
        #expect(snapshot.limits.first?.remainingPercent == 42)
    }

    @Test func refusesUnknownVersionsBadLinksAndBadIds() {
        #expect(throws: WidgetSnapshotError.unsupportedVersion) { try WidgetSnapshotReader.decode(snapshotJSON(version: 2)) }
        let foreignLink = #"{"taskId":"task-1","title":"x","status":"running","host":"h","link":"https://example.com/open-task?id=task-1"}"#
        #expect(throws: WidgetSnapshotError.invalid("task link")) { try WidgetSnapshotReader.decode(snapshotJSON(tasks: foreignLink)) }
        let mismatched = #"{"taskId":"task-1","title":"x","status":"running","host":"h","link":"orvlet://shortcuts/open-task?id=task-9"}"#
        #expect(throws: WidgetSnapshotError.invalid("task link")) { try WidgetSnapshotReader.decode(snapshotJSON(tasks: mismatched)) }
        let badId = #"{"taskId":"../x y","title":"x","status":"running","host":"h","link":"orvlet://shortcuts/open-task?id=x"}"#
        #expect(throws: WidgetSnapshotError.invalid("task id")) { try WidgetSnapshotReader.decode(snapshotJSON(tasks: badId)) }
        #expect(throws: WidgetSnapshotError.unreadable) { try WidgetSnapshotReader.decode(Data("not json".utf8)) }
        #expect(throws: WidgetSnapshotError.unreadable) { try WidgetSnapshotReader.decode(Data(repeating: 32, count: 70_000)) }
    }

    @Test func readsFromTheGroupContainerPath() throws {
        let container = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-widget-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: container) }
        let url = WidgetSnapshotReader.snapshotURL(groupContainer: container)
        #expect(url.path.hasSuffix("Library/Application Support/Orvlet/widget-snapshot.json"))
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try snapshotJSON(tasks: task1).write(to: url)
        #expect(try WidgetSnapshotReader.read(groupContainer: container).tasks.count == 1)
    }
}

@Suite struct PresentationTests {
    @Test func sizesShowOneThreeOrSixTasks() throws {
        let snapshot = try WidgetSnapshotReader.decode(snapshotJSON(tasks: [task1, task2, task3, task4].joined(separator: ","), limits: limit1))
        #expect(WidgetPresentation.make(snapshot, size: .small).tasks.map(\.taskId) == ["task-1"])
        let medium = WidgetPresentation.make(snapshot, size: .medium)
        #expect(medium.tasks.map(\.taskId) == ["task-1", "task-2", "task-3"])
        #expect(medium.limits.count == 1)
        #expect(WidgetPresentation.make(snapshot, size: .large).tasks.count == 4)
    }

    @Test func lockedMissingAndEmptyStates() throws {
        #expect(WidgetPresentation.make(nil, size: .medium).message == "Open Orvlet to see your tasks.")
        let locked = try WidgetSnapshotReader.decode(snapshotJSON(locked: true))
        #expect(WidgetPresentation.make(locked, size: .medium).message == "Orvlet is locked.")
        let empty = try WidgetSnapshotReader.decode(snapshotJSON())
        #expect(WidgetPresentation.make(empty, size: .large).message == "No recent tasks.")
    }

    @Test func resetText() {
        let now = ISO8601DateFormatter().date(from: "2026-10-20T12:00:00Z")!
        #expect(WidgetText.resetsIn("2026-10-20T14:05:00.000Z", now: now) == "Resets in 2 h 5 min")
        #expect(WidgetText.resetsIn("2026-10-20T12:00:30Z", now: now) == "Resets in 1 min")
        #expect(WidgetText.resetsIn("2026-10-20T11:00:00Z", now: now) == nil)
        #expect(WidgetText.resetsIn(nil, now: now) == nil)
        #expect(WidgetText.status(.waiting) == "Needs you")
    }
}
