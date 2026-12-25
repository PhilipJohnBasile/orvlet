import Foundation

public struct TaskMenuEntry: Codable, Equatable, Sendable {
    public let taskId: String
    public let title: String

    public init(taskId: String, title: String) {
        self.taskId = taskId
        self.title = title
    }
}

public struct WindowTaskMenuSummary: Codable, Equatable, Sendable {
    public static let maxEntriesPerSection = 10
    public static let maxTitleLength = 80
    public static let maxTaskIDLength = 512

    public static let empty = WindowTaskMenuSummary(waiting: [], running: [], unread: [], recent: [])

    public let waiting: [TaskMenuEntry]
    public let running: [TaskMenuEntry]
    public let unread: [TaskMenuEntry]
    public let recent: [TaskMenuEntry]

    public init(
        waiting: [TaskMenuEntry],
        running: [TaskMenuEntry],
        unread: [TaskMenuEntry],
        recent: [TaskMenuEntry]
    ) {
        self.waiting = waiting
        self.running = running
        self.unread = unread
        self.recent = recent
    }

    public static func isValidSection(_ entries: [TaskMenuEntry]) -> Bool {
        guard entries.count <= maxEntriesPerSection else { return false }
        return entries.allSatisfy { entry in
            !entry.taskId.isEmpty
                && BridgeValue.isText(entry.taskId, maxLength: maxTaskIDLength)
                && BridgeValue.isText(entry.title, maxLength: maxTitleLength)
        }
    }

    public var isValid: Bool {
        Self.isValidSection(waiting)
            && Self.isValidSection(running)
            && Self.isValidSection(unread)
            && Self.isValidSection(recent)
    }
}

public enum TaskMenuItemModel: Equatable, Sendable {
    public enum ActionKind: Equatable, Sendable {
        case newTask
        case openOrvlet
        case openTask(taskID: String)
        case toggleQuickEntry
        case quit
    }

    case header(String)
    case separator
    case action(title: String, kind: ActionKind)
}

public enum TaskMenuModel {
    public static let sectionDisplayLimit = 5

    public static func dockMenuItems(
        summary: WindowTaskMenuSummary,
        quickEntryAvailable: Bool = false
    ) -> [TaskMenuItemModel] {
        var used = Set<String>()
        let waiting = takeUnique(summary.waiting, excluding: &used, limit: sectionDisplayLimit)
        let recent = takeUnique(summary.recent, excluding: &used, limit: sectionDisplayLimit)

        var primary: [TaskMenuItemModel] = [.action(title: "New Task", kind: .newTask)]
        if quickEntryAvailable {
            primary.append(.action(title: "Quick Entry…", kind: .toggleQuickEntry))
        }

        let waitingGroup = waitingSection(entries: waiting, totalCount: summary.waiting.count)
        let recentGroup = taskSection(header: "Recent Tasks", entries: recent)
        return joinGroups([primary, waitingGroup, recentGroup])
    }

    public static func statusMenuItems(
        summary: WindowTaskMenuSummary,
        quickEntryAvailable: Bool = false
    ) -> [TaskMenuItemModel] {
        var used = Set<String>()
        let waiting = takeUnique(summary.waiting, excluding: &used, limit: sectionDisplayLimit)
        let running = takeUnique(summary.running, excluding: &used, limit: sectionDisplayLimit)
        let unread = takeUnique(summary.unread, excluding: &used, limit: sectionDisplayLimit)

        let taskGroups = joinGroups([
            waitingSection(entries: waiting, totalCount: summary.waiting.count),
            taskSection(header: "Running", entries: running),
            taskSection(header: "Unread", entries: unread),
        ])
        let taskSectionItems: [TaskMenuItemModel] = taskGroups.isEmpty
            ? [.header("No active tasks")]
            : taskGroups

        var actions: [TaskMenuItemModel] = [.action(title: "New Task", kind: .newTask)]
        if quickEntryAvailable {
            actions.append(.action(title: "Quick Entry…", kind: .toggleQuickEntry))
        }
        actions.append(.action(title: "Open Orvlet", kind: .openOrvlet))

        return joinGroups([
            taskSectionItems,
            actions,
            [.action(title: "Quit Orvlet", kind: .quit)],
        ])
    }

    public static func statusItemTitle(summary: WindowTaskMenuSummary) -> String {
        summary.waiting.isEmpty ? "" : "\(summary.waiting.count)"
    }

    public static func statusItemTooltip(summary: WindowTaskMenuSummary) -> String {
        if !summary.waiting.isEmpty {
            let count = summary.waiting.count
            return count == 1 ? "Orvlet — 1 task waiting for you" : "Orvlet — \(count) tasks waiting for you"
        }
        if !summary.running.isEmpty {
            let count = summary.running.count
            return count == 1 ? "Orvlet — 1 task running" : "Orvlet — \(count) tasks running"
        }
        if !summary.unread.isEmpty {
            let count = summary.unread.count
            return count == 1 ? "Orvlet — 1 unread task" : "Orvlet — \(count) unread tasks"
        }
        return "Orvlet"
    }

    private static func takeUnique(
        _ entries: [TaskMenuEntry],
        excluding used: inout Set<String>,
        limit: Int
    ) -> [TaskMenuEntry] {
        var picked: [TaskMenuEntry] = []
        for entry in entries {
            guard picked.count < limit else { break }
            guard used.insert(entry.taskId).inserted else { continue }
            picked.append(entry)
        }
        return picked
    }

    private static func displayTitle(for entry: TaskMenuEntry) -> String {
        let trimmed = entry.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Untitled task" : trimmed
    }

    private static func waitingSection(entries: [TaskMenuEntry], totalCount: Int) -> [TaskMenuItemModel] {
        guard !entries.isEmpty else { return [] }
        var items: [TaskMenuItemModel] = [.header("Waiting for You (\(totalCount))")]
        for entry in entries {
            items.append(.action(title: displayTitle(for: entry), kind: .openTask(taskID: entry.taskId)))
        }
        let overflow = max(0, totalCount - entries.count)
        if overflow > 0 {
            items.append(.action(title: "+\(overflow) more waiting in Orvlet…", kind: .openOrvlet))
        }
        return items
    }

    private static func taskSection(header: String, entries: [TaskMenuEntry]) -> [TaskMenuItemModel] {
        guard !entries.isEmpty else { return [] }
        var items: [TaskMenuItemModel] = [.header(header)]
        for entry in entries {
            items.append(.action(title: displayTitle(for: entry), kind: .openTask(taskID: entry.taskId)))
        }
        return items
    }

    private static func joinGroups(_ groups: [[TaskMenuItemModel]]) -> [TaskMenuItemModel] {
        let nonEmpty = groups.filter { !$0.isEmpty }
        var result: [TaskMenuItemModel] = []
        for (index, group) in nonEmpty.enumerated() {
            if index > 0 { result.append(.separator) }
            result.append(contentsOf: group)
        }
        return result
    }
}

public enum LoginItemServiceStatus: Equatable, Sendable {
    case enabled
    case notRegistered
    case requiresApproval
    case notFound
}

public struct BridgeOpenAtLoginState: Codable, Equatable, Sendable {
    public let supported: Bool
    public let openAtLogin: Bool
    public let requiresApproval: Bool

    public init(supported: Bool, openAtLogin: Bool, requiresApproval: Bool) {
        self.supported = supported
        self.openAtLogin = openAtLogin
        self.requiresApproval = requiresApproval
    }
}

public enum LoginItemPolicy {
    public static func isPackagedAppBundle(bundlePath: String) -> Bool {
        bundlePath.hasSuffix(".app")
    }

    public static func resolveState(
        isPackagedApp: Bool,
        status: LoginItemServiceStatus
    ) -> BridgeOpenAtLoginState {
        guard isPackagedApp else {
            return BridgeOpenAtLoginState(supported: false, openAtLogin: false, requiresApproval: false)
        }
        switch status {
        case .enabled:
            return BridgeOpenAtLoginState(supported: true, openAtLogin: true, requiresApproval: false)
        case .requiresApproval:
            return BridgeOpenAtLoginState(supported: true, openAtLogin: true, requiresApproval: true)
        case .notRegistered, .notFound:
            return BridgeOpenAtLoginState(supported: true, openAtLogin: false, requiresApproval: false)
        }
    }
}
