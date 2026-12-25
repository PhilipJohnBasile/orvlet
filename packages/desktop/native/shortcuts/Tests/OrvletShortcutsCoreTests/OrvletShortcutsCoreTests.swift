import Foundation
import Testing
@testable import OrvletShortcutsCore

/// specs/shortcuts-and-spotlight.md, "App Intents": the links the intents open (the "Ask Orvlet"
/// intent → Orvlet's confirmation sheet path), the bridge client against a scripted connection, the
/// bridge file checks and the search filter. Nothing here opens a link or registers anything.

final class RecordingOpener: LinkOpener {
    var opened: [URL] = []
    func open(_ url: URL) throws { opened.append(url) }
}

final class ScriptedConnection: BridgeConnection {
    var answers: [String]
    var sent: [String] = []
    var closed = false
    init(answers: [String]) { self.answers = answers }
    func send(line: String) throws { sent.append(line) }
    func receiveLine() throws -> String? { answers.isEmpty ? nil : answers.removeFirst() }
    func close() { closed = true }
}

func queryItems(_ url: URL) -> [String: String] {
    var items: [String: String] = [:]
    for item in URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? [] {
        // URLSearchParams decoding: `+` is a space.
        items[item.name] = item.value?.replacingOccurrences(of: "+", with: " ").removingPercentEncoding
    }
    return items
}

@Suite struct ShortcutLinkTests {
    @Test func askLinkCarriesProjectPromptAndMode() throws {
        let url = try ShortcutLinks.url(for: .ask(project: "My App", prompt: "Fix the tests & ship", mode: .ask))
        #expect(url.scheme == "orvlet")
        #expect(url.host == "shortcuts")
        #expect(url.path == "/ask")
        #expect(queryItems(url) == ["project": "My App", "prompt": "Fix the tests & ship", "mode": "ask"])
        #expect(url.absoluteString == "orvlet://shortcuts/ask?project=My+App&prompt=Fix+the+tests+%26+ship&mode=ask")
    }

    @Test func planFirstUsesPlanModeAndNothingElse() throws {
        let opener = RecordingOpener()
        try IntentActions.askOrvlet(project: "/Users/u/app", prompt: "Plan the migration", planFirst: true, opener: opener)
        #expect(opener.opened.count == 1)
        #expect(queryItems(opener.opened[0])["mode"] == "plan")
        #expect(queryItems(opener.opened[0])["project"] == "/Users/u/app")
    }

    @Test func runAgentUsesTheConfirmedAskRoute() throws {
        let opener = RecordingOpener()
        try IntentActions.runAgent(project: "My App", prompt: "Fix the failing tests", opener: opener)
        #expect(opener.opened.count == 1)
        #expect(opener.opened[0].path == "/ask")
        #expect(queryItems(opener.opened[0]) == [
            "project": "My App",
            "prompt": "Fix the failing tests",
            "mode": "ask",
        ])
    }

    @Test func askNeverOpensAnInvalidRequest() {
        let opener = RecordingOpener()
        #expect(throws: ShortcutLinkError.emptyPrompt) {
            try IntentActions.askOrvlet(project: "app", prompt: "   ", planFirst: false, opener: opener)
        }
        #expect(throws: ShortcutLinkError.emptyProject) {
            try IntentActions.askOrvlet(project: "", prompt: "x", planFirst: false, opener: opener)
        }
        #expect(throws: ShortcutLinkError.promptTooLong(limit: 20_000)) {
            try IntentActions.askOrvlet(project: "app", prompt: String(repeating: "a", count: 20_001), planFirst: false, opener: opener)
        }
        #expect(opener.opened.isEmpty)
    }

    @Test func openTaskValidatesTheId() throws {
        #expect(try ShortcutLinks.url(for: .openTask(taskId: "sess_1:a-b.c")).absoluteString == "orvlet://shortcuts/open-task?id=sess_1%3Aa-b.c")
        #expect(throws: ShortcutLinkError.invalidTaskId) { try ShortcutLinks.url(for: .openTask(taskId: "../x")) }
        #expect(throws: ShortcutLinkError.invalidTaskId) { try ShortcutLinks.url(for: .openTask(taskId: "")) }
    }

    @Test func searchCollapsesWhitespace() throws {
        let url = try ShortcutLinks.url(for: .search(query: "  release\n notes "))
        #expect(queryItems(url)["q"] == "release notes")
    }
}

@Suite struct BridgeTests {
    let file = BridgeFile(socketPath: "/tmp/x.sock", token: "secret-token")

    @Test func requestSendsHelloThenRequestAndReturnsTasks() throws {
        let connection = ScriptedConnection(answers: [
            #"{"type":"welcome","version":1,"host":{"name":"Orvlet","version":"3"}}"#,
            #"{"type":"response","id":"1","ok":true,"result":{"tasks":[{"taskId":"t1","title":"Fix login","project":"app","workspace":"/w/app","status":"idle","since":1}]}}"#,
        ])
        let client = BridgeClient(file: file) { connection }
        let tasks = try client.listTasks()
        #expect(tasks == [BridgeTask(taskId: "t1", title: "Fix login", project: "app", workspace: "/w/app", status: "idle")])
        #expect(connection.sent.count == 2)
        #expect(connection.sent[0].contains(#""type":"hello""#) && connection.sent[0].contains("secret-token"))
        #expect(connection.sent[1].contains(#""method":"tasks.list""#))
        #expect(!connection.sent[1].contains("secret-token"), "the token is sent only in hello")
        #expect(connection.closed)
    }

    @Test func knowledgeSearchUsesTheReadOnlyBridge() throws {
        let connection = ScriptedConnection(answers: [
            #"{"type":"welcome","version":1}"#,
            #"{"type":"response","id":"1","ok":true,"result":{"results":[{"title":"Release","snippet":"Testing notes"}]}}"#,
        ])
        let client = BridgeClient(file: file) { connection }
        #expect(try client.searchKnowledge(query: "  release  ") == ["Release\nTesting notes"])
        #expect(connection.sent.count == 2)
        let request = try BridgeClient.decode(connection.sent[1])
        #expect(request["method"] as? String == "knowledge.search")
        #expect((request["params"] as? [String: Any])?["query"] as? String == "release")
        #expect(connection.closed)
        #expect(throws: ShortcutLinkError.invalidKnowledgeQuery) { try client.searchKnowledge(query: " ") }
        #expect(connection.sent.count == 2)
    }

    @Test func refusedHelloAndErrorsAreReported() {
        let unauthorized = BridgeClient(file: file) { ScriptedConnection(answers: [#"{"type":"error","code":"unauthorized"}"#]) }
        #expect(throws: BridgeError.refused(code: "unauthorized", message: "Orvlet refused the connection.")) { try unauthorized.listTasks() }
        let refused = BridgeClient(file: file) {
            ScriptedConnection(answers: [
                #"{"type":"welcome","version":1,"host":{"name":"Orvlet","version":"3"}}"#,
                #"{"type":"response","id":"1","ok":false,"error":{"code":"unavailable","message":"No Orvlet window is open."}}"#,
            ])
        }
        #expect(throws: BridgeError.refused(code: "unavailable", message: "No Orvlet window is open.")) { try refused.listTasks() }
        let silent = BridgeClient(file: file) { ScriptedConnection(answers: []) }
        #expect(throws: BridgeError.protocolError("no answer")) { try silent.listTasks() }
    }

    @Test func projectsLeaveOutNoProject() throws {
        let client = BridgeClient(file: file) {
            ScriptedConnection(answers: [
                #"{"type":"welcome","version":1,"host":{"name":"Orvlet","version":"3"}}"#,
                #"{"type":"response","id":"1","ok":true,"result":{"workspaces":[{"name":"app","workspace":"/w/app","remote":false,"noProject":false},{"name":"No project","workspace":"/d","remote":false,"noProject":true},{"name":"srv","workspace":"remote:ssh:box:/srv","remote":true,"noProject":false}]}}"#,
            ])
        }
        #expect(try client.listProjects().map(\.workspace) == ["/w/app", "remote:ssh:box:/srv"])
    }

    @Test func searchReturnsResultsOrOpensTheSearchInOrvlet() throws {
        let opener = RecordingOpener()
        let client = BridgeClient(file: file) {
            ScriptedConnection(answers: [
                #"{"type":"welcome","version":1,"host":{"name":"Orvlet","version":"3"}}"#,
                #"{"type":"response","id":"1","ok":true,"result":{"tasks":[{"taskId":"a","title":"Fix login bug","project":"app","workspace":"/w","status":"idle"},{"taskId":"b","title":"Docs","project":"site","workspace":"/s","status":"idle"}]}}"#,
            ])
        }
        let found = try IntentActions.searchTasks(query: "LOGIN", client: client, opener: opener)
        #expect(found == .results([BridgeTask(taskId: "a", title: "Fix login bug", project: "app", workspace: "/w", status: "idle")]))
        #expect(opener.opened.isEmpty)

        let offline = BridgeClient(file: file) { throw BridgeError.notRunning }
        #expect(try IntentActions.searchTasks(query: "login", client: offline, opener: opener) == .openedInOrvlet)
        #expect(try IntentActions.searchTasks(query: "docs", client: nil, opener: opener) == .openedInOrvlet)
        #expect(opener.opened.map(\.absoluteString) == ["orvlet://shortcuts/search?q=login", "orvlet://shortcuts/search?q=docs"])
    }

    @Test func bridgeFileChecksMatchTheCli() throws {
        #expect(BridgeFileCheck.validate(BridgeFileFacts(isRegularFile: true, ownerUID: 501, permissions: 0o600), currentUID: 501) == nil)
        #expect(BridgeFileCheck.validate(BridgeFileFacts(isRegularFile: true, ownerUID: 501, permissions: 0o644), currentUID: 501) != nil)
        #expect(BridgeFileCheck.validate(BridgeFileFacts(isRegularFile: true, ownerUID: 0, permissions: 0o600), currentUID: 501) != nil)
        #expect(BridgeFileCheck.validate(BridgeFileFacts(isRegularFile: false, ownerUID: 501, permissions: 0o600), currentUID: 501) != nil)
        let parsed = try BridgeFileCheck.parse(Data(#"{"version":1,"socketPath":"/tmp/o/bridge.sock","token":"t","pid":1}"#.utf8))
        #expect(parsed == BridgeFile(socketPath: "/tmp/o/bridge.sock", token: "t"))
        #expect(throws: BridgeError.self) { try BridgeFileCheck.parse(Data(#"{"version":1,"socketPath":"relative","token":"t"}"#.utf8)) }
        #expect(BridgeFileCheck.candidatePaths(environment: [:], home: "/Users/u", appGroup: "group.x") == [
            "/Users/u/Library/Group Containers/group.x/mcp-bridge/bridge.json",
            "/Users/u/Library/Application Support/Orvlet/mcp-bridge/bridge.json",
        ])
    }

    @Test func bridgeErrorMessagesNeverContainTheToken() {
        for error in [BridgeError.notRunning, .unsafeFile("x"), .refused(code: "c", message: "m"), .protocolError("p")] {
            #expect(!error.message.contains("secret-token"))
        }
    }
}
