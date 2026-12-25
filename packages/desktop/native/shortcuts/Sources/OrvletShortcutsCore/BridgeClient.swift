import Foundation

/// A client of Orvlet's local MCP bridge (specs/mcp-server-mode.md, "Transport and
/// authentication"), used by "Search Tasks" and the task and project pickers. The bridge exists
/// only while Settings → MCP → "Use Orvlet from other apps" is on; otherwise these features say so
/// and "Search Tasks" opens the search in Orvlet instead.
///
/// Wire: newline-delimited JSON. `hello` with the token → `welcome` → one `request` → one `response`.
/// One connection per request, never retried. The token is never logged or returned.

public struct BridgeFile: Equatable, Sendable {
    public let socketPath: String
    public let token: String
}

public enum BridgeError: Error, Equatable, Sendable {
    case notRunning
    case unsafeFile(String)
    case refused(code: String, message: String)
    case protocolError(String)

    public var message: String {
        switch self {
        case .notRunning:
            return "Orvlet is not running, or “Use Orvlet from other apps” is off (Settings → MCP)."
        case .unsafeFile(let reason): return reason
        case .refused(_, let message): return message
        case .protocolError(let reason): return "Orvlet gave an unexpected answer: \(reason)"
        }
    }
}

/// What the file checks look at; `FileManager` supplies it in the app, tests supply it directly.
public struct BridgeFileFacts: Sendable {
    public let isRegularFile: Bool
    public let ownerUID: UInt32
    public let permissions: UInt16

    public init(isRegularFile: Bool, ownerUID: UInt32, permissions: UInt16) {
        self.isRegularFile = isRegularFile
        self.ownerUID = ownerUID
        self.permissions = permissions
    }
}

public enum BridgeFileCheck {
    /// The same refusal rules as the `orvlet mcp serve` CLI: a regular file of this user, not
    /// readable or writable by group or others.
    public static func validate(_ facts: BridgeFileFacts, currentUID: UInt32) -> BridgeError? {
        guard facts.isRegularFile else { return .unsafeFile("The bridge file is not a regular file.") }
        guard facts.ownerUID == currentUID else { return .unsafeFile("The bridge file belongs to another user.") }
        guard facts.permissions & 0o077 == 0 else {
            return .unsafeFile("The bridge file can be read or changed by other users.")
        }
        return nil
    }

    public static func parse(_ data: Data) throws -> BridgeFile {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              object["version"] as? Int == 1,
              let socketPath = object["socketPath"] as? String, socketPath.hasPrefix("/"),
              let token = object["token"] as? String, !token.isEmpty
        else { throw BridgeError.unsafeFile("The bridge file is not valid.") }
        return BridgeFile(socketPath: socketPath, token: token)
    }

    /// Where the bridge file may be, in order: `ORVLET_MCP_BRIDGE_FILE`, the app group container a
    /// signed build shares with its App Intents extension, then the app's own data folder.
    public static func candidatePaths(environment: [String: String], home: String, appGroup: String?) -> [String] {
        var paths: [String] = []
        if let explicit = environment["ORVLET_MCP_BRIDGE_FILE"], explicit.hasPrefix("/") { paths.append(explicit) }
        if let appGroup { paths.append("\(home)/Library/Group Containers/\(appGroup)/mcp-bridge/bridge.json") }
        paths.append("\(home)/Library/Application Support/Orvlet/mcp-bridge/bridge.json")
        return paths
    }
}

/// One line-oriented connection. The real one is a Unix socket; tests use a scripted fake.
public protocol BridgeConnection: AnyObject {
    func send(line: String) throws
    func receiveLine() throws -> String?
    func close()
}

public struct BridgeTask: Equatable, Sendable {
    public let taskId: String
    public let title: String
    public let project: String
    public let workspace: String
    public let status: String
}

public struct BridgeProject: Equatable, Sendable {
    public let name: String
    public let workspace: String
    public let remote: Bool
}

public final class BridgeClient {
    private let connect: () throws -> BridgeConnection
    private let file: BridgeFile
    private let clientName: String

    public init(file: BridgeFile, clientName: String = "Orvlet Shortcuts", connect: @escaping () throws -> BridgeConnection) {
        self.file = file
        self.clientName = clientName
        self.connect = connect
    }

    static func encode(_ object: [String: Any]) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        guard let line = String(data: data, encoding: .utf8) else { throw BridgeError.protocolError("encoding") }
        return line
    }

    static func decode(_ line: String?) throws -> [String: Any] {
        guard let line, let data = line.data(using: .utf8),
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else { throw BridgeError.protocolError("no answer") }
        return object
    }

    /// Sends one request on a new connection and returns its `result`.
    public func request(method: String, params: [String: Any] = [:]) throws -> Any {
        let connection: BridgeConnection
        do {
            connection = try connect()
        } catch {
            throw BridgeError.notRunning
        }
        defer { connection.close() }
        try connection.send(line: Self.encode([
            "type": "hello", "version": 1, "token": file.token,
            "client": ["name": clientName, "version": "1"],
        ]))
        let welcome = try Self.decode(connection.receiveLine())
        if welcome["type"] as? String == "error" {
            throw BridgeError.refused(code: welcome["code"] as? String ?? "unauthorized", message: "Orvlet refused the connection.")
        }
        guard welcome["type"] as? String == "welcome" else { throw BridgeError.protocolError("no welcome") }
        try connection.send(line: Self.encode(["type": "request", "id": "1", "method": method, "params": params]))
        let response = try Self.decode(connection.receiveLine())
        guard response["type"] as? String == "response", response["id"] as? String == "1" else {
            throw BridgeError.protocolError("unexpected response")
        }
        if response["ok"] as? Bool == true { return response["result"] ?? [:] }
        let error = response["error"] as? [String: Any]
        throw BridgeError.refused(code: error?["code"] as? String ?? "error", message: error?["message"] as? String ?? "Orvlet refused the request.")
    }

    public func searchKnowledge(query: String) throws -> [String] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...500).contains(query.utf16.count) else {
            throw ShortcutLinkError.invalidKnowledgeQuery
        }
        let limit = 10
        guard let result = try request(method: "knowledge.search", params: ["query": query, "limit": limit]) as? [String: Any],
              let rows = result["results"] as? [[String: Any]], rows.count <= limit
        else { throw BridgeError.protocolError("knowledge results") }
        return try rows.map { row in
            guard let title = row["title"] as? String, title.utf16.count <= 500,
                  let snippet = row["snippet"] as? String, snippet.utf16.count <= 4_000
            else { throw BridgeError.protocolError("knowledge passage") }
            return "\(title)\n\(snippet)"
        }
    }

    public func listTasks() throws -> [BridgeTask] {
        guard let result = try request(method: "tasks.list") as? [String: Any],
              let tasks = result["tasks"] as? [[String: Any]]
        else { throw BridgeError.protocolError("tasks") }
        return tasks.compactMap { task in
            guard let taskId = task["taskId"] as? String, let workspace = task["workspace"] as? String else { return nil }
            return BridgeTask(
                taskId: taskId,
                title: task["title"] as? String ?? "",
                project: task["project"] as? String ?? "",
                workspace: workspace,
                status: task["status"] as? String ?? ""
            )
        }
    }

    public func listProjects() throws -> [BridgeProject] {
        guard let result = try request(method: "workspaces.list") as? [String: Any],
              let workspaces = result["workspaces"] as? [[String: Any]]
        else { throw BridgeError.protocolError("workspaces") }
        return workspaces.compactMap { entry in
            guard let workspace = entry["workspace"] as? String, entry["noProject"] as? Bool != true else { return nil }
            return BridgeProject(name: entry["name"] as? String ?? workspace, workspace: workspace, remote: entry["remote"] as? Bool ?? false)
        }
    }
}

public enum TaskSearch {
    /// Tasks whose title or project contains every word of the query (case-insensitive), in the
    /// order Orvlet listed them, at most `limit`. An empty query returns the first `limit` tasks.
    public static func filter(_ tasks: [BridgeTask], query: String, limit: Int = 20) -> [BridgeTask] {
        let words = query.lowercased().split(whereSeparator: { $0.isWhitespace }).map(String.init)
        let matching = tasks.filter { task in
            let haystack = "\(task.title) \(task.project)".lowercased()
            return words.allSatisfy { haystack.contains($0) }
        }
        return Array(matching.prefix(limit))
    }
}
