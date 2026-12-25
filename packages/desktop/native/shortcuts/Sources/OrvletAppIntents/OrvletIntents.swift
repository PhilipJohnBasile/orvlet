import AppIntents
import AppKit
import Foundation
import OrvletShortcutsCore

/// The App Intents Orvlet offers to Shortcuts, Siri and Spotlight
/// (specs/shortcuts-and-spotlight.md, "App Intents"). They only open `orvlet://shortcuts/...` links
/// or read through the local MCP bridge; none of them starts a task, answers an approval or chooses
/// a permission mode. The system registers them only from a signed build (see the spec).

struct WorkspaceLinkOpener: LinkOpener {
    func open(_ url: URL) throws {
        guard NSWorkspace.shared.open(url) else { throw BridgeError.notRunning }
    }
}

enum OrvletBridge {
    /// An optional registered App Group supplied by the signed extension's build configuration.
    /// Ask and Run do not need it; without an authorized shared container, Search opens in Orvlet.
    static var appGroup: String? {
        guard let identifier = Bundle.main.object(forInfoDictionaryKey: "OrvletAppGroupIdentifier") as? String,
              identifier == identifier.trimmingCharacters(in: .whitespacesAndNewlines),
              identifier.range(of: #"^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$"#, options: .regularExpression) != nil,
              identifier.contains(".")
        else { return nil }
        return identifier
    }

    /// A client when the bridge file exists and passes the file checks; nil when the bridge is off.
    static func client() throws -> BridgeClient? {
        let manager = FileManager.default
        for path in BridgeFileCheck.candidatePaths(
            environment: ProcessInfo.processInfo.environment,
            home: NSHomeDirectory(),
            appGroup: appGroup
        ) {
            guard let attributes = try? manager.attributesOfItem(atPath: path) else { continue }
            let facts = BridgeFileFacts(
                isRegularFile: (attributes[.type] as? FileAttributeType) == .typeRegular,
                ownerUID: (attributes[.ownerAccountID] as? NSNumber)?.uint32Value ?? UInt32.max,
                permissions: (attributes[.posixPermissions] as? NSNumber)?.uint16Value ?? 0o777
            )
            if let problem = BridgeFileCheck.validate(facts, currentUID: getuid()) { throw problem }
            let file = try BridgeFileCheck.parse(try Data(contentsOf: URL(fileURLWithPath: path)))
            return BridgeClient(file: file) { try UnixSocketConnection(path: file.socketPath) }
        }
        return nil
    }
}

struct OrvletIntentError: Error, CustomLocalizedStringResourceConvertible {
    let message: String
    var localizedStringResource: LocalizedStringResource { LocalizedStringResource(stringLiteral: message) }
}

// MARK: Entities

public struct OrvletTaskEntity: AppEntity {
    public static let typeDisplayRepresentation: TypeDisplayRepresentation = "Orvlet Task"
    public static let defaultQuery = OrvletTaskQuery()

    public let id: String
    let title: String
    let project: String

    public var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(title)", subtitle: "\(project)")
    }
}

public struct OrvletTaskQuery: EntityStringQuery {
    public init() {}

    private func tasks() throws -> [BridgeTask] {
        guard let client = try OrvletBridge.client() else {
            throw OrvletIntentError(message: BridgeError.notRunning.message)
        }
        return try client.listTasks()
    }

    private func entity(_ task: BridgeTask) -> OrvletTaskEntity {
        OrvletTaskEntity(id: task.taskId, title: task.title, project: task.project)
    }

    public func entities(for identifiers: [String]) async throws -> [OrvletTaskEntity] {
        try tasks().filter { identifiers.contains($0.taskId) }.map(entity)
    }

    public func entities(matching string: String) async throws -> [OrvletTaskEntity] {
        TaskSearch.filter(try tasks(), query: string).map(entity)
    }

    public func suggestedEntities() async throws -> [OrvletTaskEntity] {
        TaskSearch.filter(try tasks(), query: "").map(entity)
    }
}

// MARK: Intents

public struct AskOrvletIntent: AppIntent {
    public init() {}

    public static let title: LocalizedStringResource = "Ask Orvlet"
    public static let description = IntentDescription(
        "Starts a task in one of your Orvlet projects after you confirm it in Orvlet. The task runs in Ask before changes, or plans first."
    )
    public static let openAppWhenRun = true

    @Parameter(title: "Project", description: "The project's name or folder path, as Orvlet shows it.")
    var project: String

    @Parameter(title: "Prompt")
    var prompt: String

    @Parameter(title: "Plan first", default: false)
    var planFirst: Bool

    public func perform() async throws -> some IntentResult {
        do {
            try IntentActions.askOrvlet(project: project, prompt: prompt, planFirst: planFirst, opener: WorkspaceLinkOpener())
        } catch let error as ShortcutLinkError {
            throw OrvletIntentError(message: error.message)
        }
        return .result()
    }
}

public struct RunOrvletAgentIntent: AppIntent {
    public init() {}

    public static let title: LocalizedStringResource = "Run Agent"
    public static let description = IntentDescription(
        "Starts a task in one of your Orvlet projects after you confirm it in Orvlet. It runs in Ask before changes."
    )
    public static let openAppWhenRun = true

    @Parameter(title: "Project", description: "The project's name or folder path, as Orvlet shows it.")
    var project: String

    @Parameter(title: "Prompt")
    var prompt: String

    public func perform() async throws -> some IntentResult {
        do {
            try IntentActions.runAgent(project: project, prompt: prompt, opener: WorkspaceLinkOpener())
        } catch let error as ShortcutLinkError {
            throw OrvletIntentError(message: error.message)
        }
        return .result()
    }
}

public struct OpenOrvletTaskIntent: AppIntent {
    public init() {}

    public static let title: LocalizedStringResource = "Open Task"
    public static let description = IntentDescription("Opens one of your Orvlet tasks.")
    public static let openAppWhenRun = true

    @Parameter(title: "Task")
    var task: OrvletTaskEntity

    public func perform() async throws -> some IntentResult {
        try IntentActions.openTask(taskId: task.id, opener: WorkspaceLinkOpener())
        return .result()
    }
}

public struct SearchOrvletTasksIntent: AppIntent {
    public init() {}

    public static let title: LocalizedStringResource = "Search Tasks"
    public static let description = IntentDescription(
        "Finds Orvlet tasks by title. Returns them when “Use Orvlet from other apps” is on; otherwise opens the search in Orvlet."
    )

    @Parameter(title: "Search for", default: "")
    var query: String

    public func perform() async throws -> some IntentResult & ReturnsValue<[OrvletTaskEntity]> {
        let outcome = try IntentActions.searchTasks(query: query, client: try OrvletBridge.client(), opener: WorkspaceLinkOpener())
        switch outcome {
        case .results(let tasks):
            return .result(value: tasks.map { OrvletTaskEntity(id: $0.taskId, title: $0.title, project: $0.project) })
        case .openedInOrvlet:
            return .result(value: [])
        }
    }
}

public struct SearchKnowledgeIntent: AppIntent {
    public init() {}

    public static let title: LocalizedStringResource = "Search Knowledge"
    public static let description = IntentDescription("Searches knowledge collections through Orvlet's authorized local bridge.")

    @Parameter(title: "Search for")
    var query: String

    public func perform() async throws -> some IntentResult & ReturnsValue<[String]> {
        guard let client = try OrvletBridge.client() else {
            throw OrvletIntentError(message: "Knowledge search requires Orvlet's enabled local bridge and an authorized shared container.")
        }
        do {
            return .result(value: try client.searchKnowledge(query: query))
        } catch let error as ShortcutLinkError {
            throw OrvletIntentError(message: error.message)
        }
    }
}

public struct StartDictationIntent: AppIntent {
    public init() {}

    public static let title: LocalizedStringResource = "Start Dictation"
    public static let description = IntentDescription("Opens Orvlet Quick Entry. Use its microphone control to start dictating.")
    public static let openAppWhenRun = true

    public func perform() async throws -> some IntentResult {
        if #available(macOS 15.0, *) {
            try await requestConfirmation(dialog: "Open Orvlet Quick Entry for dictation?")
        } else {
            try await requestConfirmation()
        }
        try WorkspaceLinkOpener().open(URL(string: "orvlet://shortcuts/quick-entry")!)
        return .result()
    }
}

/// Makes intent declarations in this Swift package discoverable to the Xcode extension target's
/// App Intents metadata extraction step.
public enum OrvletAppIntentsPackage: AppIntentsPackage {}
