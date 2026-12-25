import Foundation

/// The snapshot written by the app (`packages/shared/src/widget-snapshot.ts`). Decoding is strict:
/// an unknown version, a malformed task id, a link that is not an `orvlet://shortcuts/open-task`
/// link or an oversized list makes the whole file unreadable, and the widget shows its empty state.
public struct WidgetSnapshot: Codable, Equatable, Sendable {
    public struct Task: Codable, Equatable, Sendable {
        public enum Status: String, Codable, Sendable {
            case waiting, running, unread, recent
        }
        public let taskId: String
        public let title: String
        public let status: Status
        public let host: String
        public let link: String
    }

    public struct Limit: Codable, Equatable, Sendable {
        public let provider: String
        public let label: String
        public let remainingPercent: Double?
        public let resetsAt: String?
    }

    public let version: Int
    public let generatedAt: String
    public let locked: Bool
    public let tasks: [Task]
    public let limits: [Limit]
}

public enum WidgetSnapshotError: Error, Equatable, Sendable {
    case unreadable
    case unsupportedVersion
    case invalid(String)
}

public enum WidgetSnapshotReader {
    public static let fileName = "widget-snapshot.json"
    public static let maxBytes = 64 * 1024
    public static let maxTasks = 6
    public static let maxLimits = 4

    /// `<group container>/Library/Application Support/Orvlet/widget-snapshot.json`.
    public static func snapshotURL(groupContainer: URL) -> URL {
        groupContainer
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Application Support", isDirectory: true)
            .appendingPathComponent("Orvlet", isDirectory: true)
            .appendingPathComponent(fileName, isDirectory: false)
    }

    static func isValidTaskId(_ value: String) -> Bool {
        !value.isEmpty && value.count <= 256
            && value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "._:-".contains($0)) }
    }

    public static func decode(_ data: Data) throws -> WidgetSnapshot {
        guard data.count <= maxBytes else { throw WidgetSnapshotError.unreadable }
        let snapshot: WidgetSnapshot
        do {
            snapshot = try JSONDecoder().decode(WidgetSnapshot.self, from: data)
        } catch {
            throw WidgetSnapshotError.unreadable
        }
        guard snapshot.version == 1 else { throw WidgetSnapshotError.unsupportedVersion }
        guard snapshot.tasks.count <= maxTasks, snapshot.limits.count <= maxLimits else {
            throw WidgetSnapshotError.invalid("too many entries")
        }
        for task in snapshot.tasks {
            guard isValidTaskId(task.taskId) else { throw WidgetSnapshotError.invalid("task id") }
            guard !task.title.isEmpty, task.title.count <= 80, task.host.count <= 60 else {
                throw WidgetSnapshotError.invalid("task text")
            }
            guard let url = URL(string: task.link), url.scheme == "orvlet", url.host == "shortcuts",
                  url.path == "/open-task",
                  URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "id" })?.value == task.taskId
            else { throw WidgetSnapshotError.invalid("task link") }
        }
        for limit in snapshot.limits {
            if let percent = limit.remainingPercent, !(0...100).contains(percent) {
                throw WidgetSnapshotError.invalid("limit percent")
            }
        }
        return snapshot
    }

    public static func read(groupContainer: URL) throws -> WidgetSnapshot {
        let url = snapshotURL(groupContainer: groupContainer)
        guard let data = try? Data(contentsOf: url, options: [.uncached]) else { throw WidgetSnapshotError.unreadable }
        return try decode(data)
    }
}

/// What a widget of a given size shows.
public struct WidgetPresentation: Equatable, Sendable {
    public enum Size: Sendable { case small, medium, large }
    public let tasks: [WidgetSnapshot.Task]
    public let limits: [WidgetSnapshot.Limit]
    public let message: String?

    public static func make(_ snapshot: WidgetSnapshot?, size: Size) -> WidgetPresentation {
        guard let snapshot else {
            return WidgetPresentation(tasks: [], limits: [], message: "Open Orvlet to see your tasks.")
        }
        if snapshot.locked {
            return WidgetPresentation(tasks: [], limits: [], message: "Orvlet is locked.")
        }
        let taskCount: Int
        let limitCount: Int
        switch size {
        case .small: taskCount = 1; limitCount = 0
        case .medium: taskCount = 3; limitCount = 1
        case .large: taskCount = 6; limitCount = 4
        }
        let tasks = Array(snapshot.tasks.prefix(taskCount))
        return WidgetPresentation(
            tasks: tasks,
            limits: Array(snapshot.limits.prefix(limitCount)),
            message: tasks.isEmpty ? "No recent tasks." : nil
        )
    }
}

public enum WidgetText {
    public static func status(_ status: WidgetSnapshot.Task.Status) -> String {
        switch status {
        case .waiting: return "Needs you"
        case .running: return "Running"
        case .unread: return "Finished"
        case .recent: return "Recent"
        }
    }

    /// "Resets in 2 h 5 min" from an ISO time, relative to `now`; nil when unknown or past.
    public static func resetsIn(_ iso: String?, now: Date) -> String? {
        guard let iso else { return nil }
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return nil }
        let seconds = Int(date.timeIntervalSince(now))
        guard seconds > 0 else { return nil }
        let hours = seconds / 3600
        let minutes = (seconds % 3600) / 60
        if hours > 0 { return minutes > 0 ? "Resets in \(hours) h \(minutes) min" : "Resets in \(hours) h" }
        return "Resets in \(max(minutes, 1)) min"
    }
}
