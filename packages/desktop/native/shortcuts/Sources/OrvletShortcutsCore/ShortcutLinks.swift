import Foundation

/// The `orvlet://shortcuts/...` links the intents open (specs/shortcuts-and-spotlight.md). The app
/// parses them with `parseShortcutUrl` in packages/shared/src/shortcuts-spotlight.ts; the encoding
/// here is the same `application/x-www-form-urlencoded` form the app's `buildShortcutUrl` writes.
public enum ShortcutAction: Equatable, Sendable {
    case ask(project: String, prompt: String, mode: AskMode)
    case openTask(taskId: String)
    case search(query: String)
}

public enum AskMode: String, Sendable {
    /// Ask before changes.
    case ask
    /// Plan first, change nothing.
    case plan
}

public enum ShortcutLinkError: Error, Equatable, Sendable {
    case emptyProject
    case emptyPrompt
    case promptTooLong(limit: Int)
    case invalidTaskId
    case queryTooLong
    case invalidKnowledgeQuery

    public var message: String {
        switch self {
        case .emptyProject: return "Choose the project the task should run in."
        case .emptyPrompt: return "The prompt is empty."
        case .promptTooLong(let limit): return "The prompt is longer than \(limit) characters."
        case .invalidTaskId: return "The task id is missing or invalid."
        case .invalidKnowledgeQuery: return "Enter a knowledge search query of 1 to 500 characters."
        case .queryTooLong: return "The search text is too long."
        }
    }
}

public enum ShortcutLinks {
    /// The same limit as the app and the MCP bridge.
    public static let promptLimit = 20_000
    public static let queryLimit = 500

    static func isValidTaskId(_ value: String) -> Bool {
        !value.isEmpty && value.count <= 256
            && value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "._:-".contains($0)) }
    }

    /// Form encoding as URLSearchParams writes it: letters, digits and `*-._` stay, space is `+`.
    static func formEncode(_ value: String) -> String {
        var result = ""
        for byte in value.utf8 {
            switch byte {
            case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"),
                 UInt8(ascii: "0")...UInt8(ascii: "9"), UInt8(ascii: "*"), UInt8(ascii: "-"),
                 UInt8(ascii: "."), UInt8(ascii: "_"):
                result.append(Character(UnicodeScalar(byte)))
            case UInt8(ascii: " "):
                result.append("+")
            default:
                result.append(String(format: "%%%02X", byte))
            }
        }
        return result
    }

    /// Builds the link, validating what the app would refuse, so a shortcut fails in Shortcuts
    /// with a clear message instead of opening a link Orvlet rejects.
    public static func url(for action: ShortcutAction) throws -> URL {
        let path: String
        var query: [(String, String)] = []
        switch action {
        case let .ask(project, prompt, mode):
            let trimmedProject = project.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedProject.isEmpty else { throw ShortcutLinkError.emptyProject }
            guard !trimmedPrompt.isEmpty else { throw ShortcutLinkError.emptyPrompt }
            guard trimmedPrompt.count <= promptLimit else { throw ShortcutLinkError.promptTooLong(limit: promptLimit) }
            path = "ask"
            query = [("project", trimmedProject), ("prompt", trimmedPrompt), ("mode", mode.rawValue)]
        case let .openTask(taskId):
            guard isValidTaskId(taskId) else { throw ShortcutLinkError.invalidTaskId }
            path = "open-task"
            query = [("id", taskId)]
        case let .search(text):
            let collapsed = text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
            guard collapsed.count <= queryLimit else { throw ShortcutLinkError.queryTooLong }
            path = "search"
            query = [("q", collapsed)]
        }
        let encoded = query.map { "\(formEncode($0.0))=\(formEncode($0.1))" }.joined(separator: "&")
        return URL(string: "orvlet://shortcuts/\(path)?\(encoded)")!
    }
}
