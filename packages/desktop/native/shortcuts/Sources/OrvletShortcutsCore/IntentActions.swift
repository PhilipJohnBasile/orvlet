import Foundation

/// Opens a link in the Orvlet app. In a signed build: `NSWorkspace.shared.open` (or App Intents'
/// `OpenURLIntent`); in tests: a recorder. Nothing here opens anything by itself.
public protocol LinkOpener {
    func open(_ url: URL) throws
}

/// What the intents do, without the App Intents framework, so the behavior is unit-tested.
///
/// "Ask Orvlet" never starts a task: it opens `orvlet://shortcuts/ask`, and Orvlet shows the same
/// "start a task?" sheet the MCP bridge uses. The task runs in Ask before changes (or Plan) only
/// after the user chose Start Task, and every change in it is approved in Orvlet.
public enum IntentActions {
    public static func askOrvlet(project: String, prompt: String, planFirst: Bool, opener: LinkOpener) throws {
        let url = try ShortcutLinks.url(for: .ask(project: project, prompt: prompt, mode: planFirst ? .plan : .ask))
        try opener.open(url)
    }

    /// "Run agent" uses the same in-app Start Task confirmation as "Ask Orvlet" and always starts
    /// in Ask before changes. It does not start a task directly from the system extension.
    public static func runAgent(project: String, prompt: String, opener: LinkOpener) throws {
        let url = try ShortcutLinks.url(for: .ask(project: project, prompt: prompt, mode: .ask))
        try opener.open(url)
    }

    public static func openTask(taskId: String, opener: LinkOpener) throws {
        try opener.open(ShortcutLinks.url(for: .openTask(taskId: taskId)))
    }

    public enum SearchOutcome: Equatable {
        /// Tasks from the running Orvlet (the bridge is on).
        case results([BridgeTask])
        /// The bridge is off or Orvlet is not running: the search opened in Orvlet instead.
        case openedInOrvlet
    }

    /// Returns matching tasks when Orvlet answers through the bridge; otherwise opens the search in
    /// Orvlet. A refused or broken answer is an error, never an empty list.
    public static func searchTasks(query: String, client: BridgeClient?, opener: LinkOpener) throws -> SearchOutcome {
        if let client {
            do {
                return .results(TaskSearch.filter(try client.listTasks(), query: query))
            } catch BridgeError.notRunning {
                // Fall through to opening the search in Orvlet.
            }
        }
        try opener.open(ShortcutLinks.url(for: .search(query: query)))
        return .openedInOrvlet
    }
}
