import Foundation

public enum WindowShortcutCommand: String, CaseIterable, Sendable {
    case openSettings
    case toggleSidebar
    case openCommandCenter
    case toggleTerminal
    case findInTask
    case openAgentManager
    case openNotificationCenter
    case showKeyboardShortcuts
}

public struct PendingDeepLink: Codable, Equatable, Sendable {
    public let id: String
    public let receivedAt: Double
    public let url: String

    public init(id: String, receivedAt: Double, url: String) {
        self.id = id
        self.receivedAt = receivedAt
        self.url = url
    }
}

public enum DeepLinkPolicy {
    public static let maxLength = 96 * 1024
    public static let maxQueueSize = 10

    /// Validates an untrusted `orvlet://` URL before queueing it for the renderer's confirmation sheet.
    public static func validate(_ raw: String) -> String? {
        guard !raw.isEmpty,
              raw == raw.trimmingCharacters(in: .whitespacesAndNewlines),
              BridgeValue.isText(raw, maxLength: maxLength),
              let components = URLComponents(string: raw),
              components.scheme?.lowercased() == "orvlet",
              components.user == nil,
              components.password == nil,
              components.port == nil else { return nil }
        let hasHost = !(components.host ?? "").isEmpty
        let hasPath = !components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).isEmpty
        guard hasHost || hasPath else { return nil }
        return raw
    }
}

public struct ShortcutAskLink: Equatable, Sendable {
    public enum Mode: String, Equatable, Sendable {
        case ask
        case plan
    }

    public let project: String
    public let prompt: String
    public let mode: Mode

    public init(project: String, prompt: String, mode: Mode) {
        self.project = project
        self.prompt = prompt
        self.mode = mode
    }
}

public enum ShortcutLinkPolicy {
    public static let maxProjectChars = 4096
    public static let maxPromptChars = 20_000
    public static let maxSearchQueryChars = 500

    public static func isShortcutURL(_ raw: String) -> Bool {
        guard let validated = DeepLinkPolicy.validate(raw),
              let components = URLComponents(string: validated) else { return false }
        return components.host?.lowercased() == "shortcuts"
    }

    /// Parses and validates `orvlet://shortcuts/ask?project=...&prompt=...&mode=ask|plan`.
    public static func parseAsk(_ raw: String) -> ShortcutAskLink? {
        guard let validated = DeepLinkPolicy.validate(raw),
              let components = URLComponents(string: validated),
              components.host?.lowercased() == "shortcuts" else { return nil }
        let action = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
        guard action == "ask" else { return nil }

        let items = components.queryItems ?? []
        let project = (items.first { $0.name == "project" }?.value ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let rawPrompt = (items.first { $0.name == "prompt" }?.value ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let rawMode = (items.first { $0.name == "mode" }?.value ?? "ask")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()

        guard !project.isEmpty,
              project.count <= maxProjectChars,
              BridgeValue.isText(project, maxLength: maxProjectChars * 4),
              !rawPrompt.isEmpty,
              rawPrompt.count <= maxPromptChars,
              !rawPrompt.unicodeScalars.contains("\0"),
              let mode = ShortcutAskLink.Mode(rawValue: rawMode) else {
            return nil
        }

        let prompt = stripDisallowedControls(rawPrompt)
        guard !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return ShortcutAskLink(project: project, prompt: prompt, mode: mode)
    }

    /// Parses `orvlet://shortcuts/search?q=...` and returns a sanitized query string.
    public static func parseSearch(_ raw: String) -> String? {
        guard let validated = DeepLinkPolicy.validate(raw),
              let components = URLComponents(string: validated),
              components.host?.lowercased() == "shortcuts" else { return nil }
        let action = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
        guard action == "search" else { return nil }
        let rawQuery = components.queryItems?.first { $0.name == "q" }?.value ?? ""
        let collapsed = stripDisallowedControls(rawQuery)
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
        guard collapsed.count <= maxSearchQueryChars else { return nil }
        return collapsed
    }

    private static func stripDisallowedControls(_ value: String) -> String {
        String(value.unicodeScalars.filter { scalar in
            !CharacterSet.controlCharacters.contains(scalar) || "\n\r\t".unicodeScalars.contains(scalar)
        })
    }
}

public enum OrvletIncomingURL: Equatable, Sendable {
    case localFile(path: String)
    case orvletLink(url: String)
    case unsupported

    public static func classify(_ url: URL) -> Self {
        if url.isFileURL {
            let path = url.path
            return BridgeValue.isAbsolutePath(path) ? .localFile(path: path) : .unsupported
        }
        if let validated = DeepLinkPolicy.validate(url.absoluteString) {
            return .orvletLink(url: validated)
        }
        return .unsupported
    }
}

public struct OrvletDeepLinkQueue: Sendable {
    private var entries: [PendingDeepLink] = []

    public init() {}

    public var isEmpty: Bool { entries.isEmpty }
    public var count: Int { entries.count }

    @discardableResult
    public mutating func enqueue(
        _ rawURL: String,
        now: Date = Date(),
        id: String = UUID().uuidString
    ) -> PendingDeepLink? {
        guard let validated = DeepLinkPolicy.validate(rawURL) else { return nil }
        let entry = PendingDeepLink(
            id: id,
            receivedAt: (now.timeIntervalSince1970 * 1000).rounded(),
            url: validated
        )
        entries.append(entry)
        if entries.count > DeepLinkPolicy.maxQueueSize {
            entries.removeFirst(entries.count - DeepLinkPolicy.maxQueueSize)
        }
        return entry
    }

    public mutating func drain() -> [PendingDeepLink] {
        guard !entries.isEmpty else { return [] }
        let drained = entries
        entries.removeAll(keepingCapacity: true)
        return drained
    }
}

public enum OpenedPathKind: Equatable, Sendable {
    case file
    case folder
    case missing
}

public struct OpenedFilesQueue: Sendable {
    public static let maxQueueSize = 20

    private var entries: [String] = []

    public init() {}

    public var isEmpty: Bool { entries.isEmpty }
    public var count: Int { entries.count }

    public static func isOpenedFileCandidate(_ path: String) -> Bool {
        guard BridgeValue.isAbsolutePath(path) else { return false }
        let ext = (path as NSString).pathExtension.lowercased()
        return ext != "mcpb" && ext != "dxt"
    }

    public static func classifyPathOnDisk(
        _ path: String,
        fileManager: FileManager = .default
    ) -> OpenedPathKind {
        guard isOpenedFileCandidate(path) else { return .missing }
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: path, isDirectory: &isDirectory) else { return .missing }
        if isDirectory.boolValue { return .folder }
        let url = URL(fileURLWithPath: path)
        let values = try? url.resourceValues(forKeys: [.isRegularFileKey])
        return values?.isRegularFile == true ? .file : .missing
    }

    public static func filterExistingRegularFiles(
        _ paths: [String],
        fileManager: FileManager = .default
    ) -> [String] {
        paths.filter { classifyPathOnDisk($0, fileManager: fileManager) == .file }
    }

    @discardableResult
    public mutating func enqueue(_ paths: [String]) -> Bool {
        var added = false
        for path in paths where Self.isOpenedFileCandidate(path) {
            if !entries.contains(path) {
                entries.append(path)
                added = true
            }
        }
        if entries.count > Self.maxQueueSize {
            entries.removeFirst(entries.count - Self.maxQueueSize)
        }
        return added
    }

    public mutating func drain() -> [String] {
        guard !entries.isEmpty else { return [] }
        let drained = entries
        entries.removeAll(keepingCapacity: true)
        return drained
    }
}

public struct PendingWorkspaceFolderQueue: Sendable {
    public static let maxQueueSize = 10

    private var entries: [String] = []

    public init() {}

    public var isEmpty: Bool { entries.isEmpty }
    public var count: Int { entries.count }

    @discardableResult
    public mutating func enqueue(_ path: String) -> Bool {
        guard BridgeValue.isAbsolutePath(path) else { return false }
        guard !entries.contains(path) else { return false }
        entries.append(path)
        if entries.count > Self.maxQueueSize {
            entries.removeFirst(entries.count - Self.maxQueueSize)
        }
        return true
    }

    public mutating func drain() -> [String] {
        guard !entries.isEmpty else { return [] }
        let drained = entries
        entries.removeAll(keepingCapacity: true)
        return drained
    }
}

public enum ServicesTextPolicy {
    public static let maxTextBytes = 1024 * 1024
    public static let selectionFileName = "Selected text.txt"

    /// Validates and normalizes plain text received from macOS Services before writing a draft attachment.
    public static func sanitize(_ raw: String) -> String? {
        guard !raw.unicodeScalars.contains("\0") else { return nil }
        let cleaned = String(raw.unicodeScalars.filter { scalar in
            !CharacterSet.controlCharacters.contains(scalar) || "\n\r\t".unicodeScalars.contains(scalar)
        })
        guard !cleaned.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        guard cleaned.utf8.count <= maxTextBytes else { return nil }
        return cleaned
    }

    /// Writes validated Services selection text into a private 0700 folder with 0600 file permissions.
    public static func writeTemporarySelectionFile(
        _ rawText: String,
        baseDirectory: URL = FileManager.default.temporaryDirectory,
        id: String = UUID().uuidString,
        fileManager: FileManager = .default
    ) -> URL? {
        guard let sanitized = sanitize(rawText) else { return nil }
        let folder = baseDirectory.appending(path: "orvlet-service-text-\(id)", directoryHint: .isDirectory)
        let fileURL = folder.appending(path: selectionFileName, directoryHint: .notDirectory)
        do {
            try fileManager.createDirectory(
                at: folder,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            let created = fileManager.createFile(
                atPath: fileURL.path,
                contents: Data(sanitized.utf8),
                attributes: [.posixPermissions: 0o600]
            )
            guard created else {
                try? fileManager.removeItem(at: folder)
                return nil
            }
            return fileURL
        } catch {
            try? fileManager.removeItem(at: folder)
            return nil
        }
    }
}

public enum HandoffPolicy {
    public static let taskActivityType = "app.orvlet.task"
    public static let spotlightActivityType = "com.apple.corespotlight.searchableitem"
    public static let spotlightIdentifierKey = "kCSSearchableItemActivityIdentifier"
    public static let spotlightTaskPrefix = "orvlet-task:"
    public static let maxTaskIDLength = 256

    public static func isValidTaskID(_ value: String) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty
            && trimmed == value
            && BridgeValue.isText(value, maxLength: maxTaskIDLength)
    }

    public static func parseContinuedTaskID(
        activityType: String,
        userInfo: [AnyHashable: Any]?
    ) -> String? {
        guard let userInfo else { return nil }
        if activityType == spotlightActivityType,
           let identifier = userInfo[spotlightIdentifierKey] as? String,
           identifier.hasPrefix(spotlightTaskPrefix) {
            let taskID = String(identifier.dropFirst(spotlightTaskPrefix.count))
            return isValidTaskID(taskID) ? taskID : nil
        }
        guard activityType == taskActivityType,
              let taskID = userInfo["taskId"] as? String else {
            return nil
        }
        return isValidTaskID(taskID) ? taskID : nil
    }
}
