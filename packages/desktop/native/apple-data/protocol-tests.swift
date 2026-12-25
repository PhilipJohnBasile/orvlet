import Foundation

/// Unit tests for the Apple data helper's MCP protocol and pure logic. Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift AppleApps.swift MessagesStore.swift MessagesAttributedBodyDecoder.swift \
///     app-connector-tests.swift protocol-tests.swift -o /tmp/ad-tests && /tmp/ad-tests
///
/// EventKit and Contacts are not exercised here; a fake data source stands in for them. The real
/// access paths need the macOS privacy permission and are covered by the manual steps in
/// specs/apple-connectors.md.

final class FakeSource: AppleDataSource {
    var states: [Connector: AuthorizationState] = [.calendar: .granted, .reminders: .granted, .contacts: .granted]
    var lastEventQuery: EventQuery?
    var createdDrafts: [ReminderDraft] = []
    let base = Date(timeIntervalSince1970: 1_790_000_000)

    func authorization(_ connector: Connector) -> AuthorizationState { states[connector] ?? .notDetermined }

    func events(_ query: EventQuery) throws -> [EventRecord] {
        lastEventQuery = query
        return [
            EventRecord(id: "e1", title: "Standup", start: base, end: base.addingTimeInterval(900), allDay: false,
                        calendar: "Work", location: "Room 4", notes: String(repeating: "n", count: 1500), url: nil),
        ]
    }

    func reminders(_ query: ReminderListQuery) throws -> [ReminderRecord] {
        [ReminderRecord(id: "r1", title: "Buy milk", list: "Home", due: nil, dueHasTime: false, completed: false, priority: 0, notes: nil)]
    }

    func createReminder(_ draft: ReminderDraft) throws -> ReminderRecord {
        createdDrafts.append(draft)
        return ReminderRecord(id: "new", title: draft.title, list: draft.list ?? "Reminders", due: draft.due,
                              dueHasTime: draft.dueHasTime, completed: false, priority: draft.priority, notes: draft.notes)
    }

    func contacts(_ query: ContactQuery) throws -> [ContactRecord] {
        [ContactRecord(id: "c1", name: "Ada Lovelace", organization: "Analytical", jobTitle: nil, emails: ["ada@example.com"], phones: [])]
    }
}

@main struct ProtocolTests {
    static func main() {
        var failures: [String] = []
        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }
        func object(_ line: String?) -> [String: Any]? {
            guard let line, let data = line.data(using: .utf8) else { return nil }
            return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        }
        let utc = TimeZone(identifier: "UTC")!
        let newYork = TimeZone(identifier: "America/New_York")!

        // Connectors.
        check("connectors parse in canonical order", (try? parseConnectors("contacts,calendar")) == [.calendar, .contacts])
        check("duplicate connectors collapse", (try? parseConnectors("calendar,calendar")) == [.calendar])
        check("unknown connector is rejected", (try? parseConnectors("photos")) == nil)
        check("empty connector list is rejected", (try? parseConnectors(" , ")) == nil)

        // Dates.
        let day = parseISODate("2026-09-25", timeZone: newYork)
        check("date-only has no time", day?.hasTime == false)
        check("date-only is local midnight", day.map { formatISODateTime($0.date, timeZone: newYork) } == "2026-09-25T00:00:00-04:00")
        check("date-time with offset", parseISODate("2026-09-25T10:00:00Z", timeZone: newYork).map { formatISODateTime($0.date, timeZone: utc) } == "2026-09-25T10:00:00Z")
        check("local date-time without seconds", parseISODate("2026-09-25T14:30", timeZone: utc)?.hasTime == true)
        check("garbage date is rejected", parseISODate("tomorrow", timeZone: utc) == nil)
        check("invalid day is rejected", parseISODate("2026-02-30", timeZone: utc) == nil)

        // Event queries.
        let now = parseISODate("2026-09-25T15:00:00Z", timeZone: utc)!.date
        if let query = try? parseEventQuery([:], now: now, timeZone: utc) {
            check("default range starts today", formatISODateTime(query.start, timeZone: utc) == "2026-09-25T00:00:00Z")
            check("default range is one day", query.end.timeIntervalSince(query.start) == 86_400)
            check("default limit", query.limit == 50)
        } else {
            check("default event query parses", false)
        }
        if let query = try? parseEventQuery(["start": .string("2026-09-01"), "end": .string("2026-09-02")], now: now, timeZone: utc) {
            check("date-only end includes that day", formatISODateTime(query.end, timeZone: utc) == "2026-09-03T00:00:00Z")
        } else {
            check("explicit event range parses", false)
        }
        check("range longer than 62 days is rejected",
              (try? parseEventQuery(["start": .string("2026-01-01"), "end": .string("2026-06-01")], now: now, timeZone: utc)) == nil)
        check("end before start is rejected",
              (try? parseEventQuery(["start": .string("2026-09-02"), "end": .string("2026-09-01T00:00:00Z")], now: now, timeZone: utc)) == nil)
        check("limit out of range is rejected", (try? parseEventQuery(["limit": .number(500)], now: now, timeZone: utc)) == nil)
        check("fractional limit is rejected", (try? parseEventQuery(["limit": .number(2.5)], now: now, timeZone: utc)) == nil)
        check("unknown argument is rejected", (try? parseEventQuery(["color": .string("red")], now: now, timeZone: utc)) == nil)

        // Reminder drafts.
        check("title is required", (try? parseReminderDraft([:], timeZone: utc)) == nil)
        check("blank title is rejected", (try? parseReminderDraft(["title": .string("   ")], timeZone: utc)) == nil)
        check("long title is rejected", (try? parseReminderDraft(["title": .string(String(repeating: "x", count: 501))], timeZone: utc)) == nil)
        check("priority above 9 is rejected", (try? parseReminderDraft(["title": .string("a"), "priority": .number(10)], timeZone: utc)) == nil)
        let draft = try? parseReminderDraft(["title": .string(" Call Bob "), "due": .string("2026-09-26T09:00"), "priority": .number(1)], timeZone: utc)
        check("draft title is trimmed", draft?.title == "Call Bob")
        check("draft due keeps its time", draft?.dueHasTime == true)
        check("contact query is required", (try? parseContactQuery([:])) == nil)

        // Authorization messages.
        check("granted needs no message", authorizationMessage(.calendar, .granted) == nil)
        check("not determined points to Settings", authorizationMessage(.calendar, .notDetermined)?.contains("Request access") == true)
        check("denied points to System Settings", authorizationMessage(.contacts, .denied)?.contains("System Settings") == true)

        // MCP server.
        let source = FakeSource()
        let server = AppleDataMcpServer(connectors: [.calendar, .reminders], source: source, now: { now }, timeZone: utc)
        let initialize = object(server.handle(line: #"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}"#))
        let initResult = initialize?["result"] as? [String: Any]
        check("initialize echoes a supported version", initResult?["protocolVersion"] as? String == "2025-03-26")
        check("initialize names the server", (initResult?["serverInfo"] as? [String: Any])?["name"] as? String == "orvlet-apple-data")
        let fallback = object(server.handle(line: #"{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}"#))
        check("unknown version falls back to the latest legacy version", (fallback?["result"] as? [String: Any])?["protocolVersion"] as? String == "2025-11-25")
        let discovered = object(server.handle(line: #"{"jsonrpc":"2.0","id":201,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}"#))
        let discoverResult = discovered?["result"] as? [String: Any]
        check("server/discover returns complete resultType", discoverResult?["resultType"] as? String == "complete")
        check("server/discover advertises 2026-07-28", (discoverResult?["supportedVersions"] as? [String])?.contains("2026-07-28") == true)
        check("server/discover sets private cacheScope", discoverResult?["cacheScope"] as? String == "private")
        let badModern = object(server.handle(line: #"{"jsonrpc":"2.0","id":202,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2099-01-01"}}}"#))
        check("unknown modern _meta protocolVersion returns -32022", (badModern?["error"] as? [String: Any])?["code"] as? Int == -32022)
        let modernList = object(server.handle(line: #"{"jsonrpc":"2.0","id":203,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}"#))
        let modernListResult = modernList?["result"] as? [String: Any]
        check("modern tools/list returns complete and cache hints", modernListResult?["resultType"] as? String == "complete" && modernListResult?["cacheScope"] as? String == "private")
        check("notifications get no response", server.handle(line: #"{"jsonrpc":"2.0","method":"notifications/initialized"}"#) == nil)
        check("ping answers", (object(server.handle(line: #"{"jsonrpc":"2.0","id":"p","method":"ping"}"#))?["id"] as? String) == "p")
        let parseError = object(server.handle(line: "{not json"))
        check("parse error is -32700", (parseError?["error"] as? [String: Any])?["code"] as? Int == -32700)
        let unknownMethod = object(server.handle(line: #"{"jsonrpc":"2.0","id":3,"method":"resources/list"}"#))
        check("unknown method is -32601", (unknownMethod?["error"] as? [String: Any])?["code"] as? Int == -32601)

        let list = object(server.handle(line: #"{"jsonrpc":"2.0","id":4,"method":"tools/list"}"#))
        let tools = ((list?["result"] as? [String: Any])?["tools"] as? [[String: Any]]) ?? []
        let names = tools.compactMap { $0["name"] as? String }
        check("only enabled connectors' tools are listed", names == ["calendar_list_events", "calendar_create_event", "reminders_list", "reminders_create"])
        let create = tools.first { $0["name"] as? String == "reminders_create" }
        let createAnnotations = create?["annotations"] as? [String: Any]
        check("reminders_create is not read-only", createAnnotations?["readOnlyHint"] as? Bool == false)
        check("reminders_create is marked destructive", createAnnotations?["destructiveHint"] as? Bool == true)
        let listEvents = tools.first { $0["name"] as? String == "calendar_list_events" }
        check("calendar_list_events is read-only", (listEvents?["annotations"] as? [String: Any])?["readOnlyHint"] as? Bool == true)

        let call = object(server.handle(line: #"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"calendar_list_events","arguments":{}}}"#))
        let callResult = call?["result"] as? [String: Any]
        check("event call succeeds", callResult?["isError"] as? Bool == false)
        let text = ((callResult?["content"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
        check("event text names the event", text.contains("Standup") && text.contains("Room 4"))
        let events = ((callResult?["structuredContent"] as? [String: Any])?["events"] as? [[String: Any]]) ?? []
        check("structured event has ISO start", events.first?["start"] as? String == "2026-09-21T14:13:20Z")
        check("notes are truncated", ((events.first?["notes"] as? String)?.count ?? 0) == maximumNotesCharacters + 1)
        check("query reached the source", source.lastEventQuery?.limit == 50)

        let hidden = object(server.handle(line: #"{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"contacts_search","arguments":{"query":"ada"}}}"#))
        check("tool of a disabled connector is unknown", (hidden?["error"] as? [String: Any])?["code"] as? Int == -32602)

        let badArgs = object(server.handle(line: #"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"reminders_create","arguments":{"title":""}}}"#))
        check("invalid arguments are a tool error", (badArgs?["result"] as? [String: Any])?["isError"] as? Bool == true)
        check("nothing was created for invalid arguments", source.createdDrafts.isEmpty)

        let created = object(server.handle(line: #"{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"reminders_create","arguments":{"title":"Water plants","list":"Home","due":"2026-09-26"}}}"#))
        check("create succeeds", (created?["result"] as? [String: Any])?["isError"] as? Bool == false)
        check("create reached the source once", source.createdDrafts.count == 1 && source.createdDrafts.first?.list == "Home")

        source.states[.calendar] = .notDetermined
        let denied = object(server.handle(line: #"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"calendar_list_events","arguments":{}}}"#))
        let deniedResult = denied?["result"] as? [String: Any]
        check("unauthorized connector returns a tool error", deniedResult?["isError"] as? Bool == true)
        let deniedText = ((deniedResult?["content"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
        check("unauthorized error names the manual step", deniedText.contains("Settings → Connectors"))
        check("no data was read without permission", source.lastEventQuery?.limit == 50)

        let contactsServer = AppleDataMcpServer(connectors: [.contacts], source: source, now: { now }, timeZone: utc)
        let contacts = object(contactsServer.handle(line: #"{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"contacts_search","arguments":{"query":"ada"}}}"#))
        let contactText = ((((contacts?["result"] as? [String: Any])?["content"] as? [[String: Any]])?.first)?["text"] as? String) ?? ""
        check("contact search text", contactText.contains("Ada Lovelace") && contactText.contains("ada@example.com"))

        let status = object(statusLine([.calendar: .granted, .contacts: .denied]))
        check("status line lists every connector", status?["calendar"] as? String == "granted" && status?["reminders"] as? String == "notDetermined" && status?["contacts"] as? String == "denied")
        check("output lines contain no raw newline", !(server.handle(line: #"{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"reminders_list","arguments":{}}}"#) ?? "\n").contains("\n"))

        runAppConnectorTests(check: check, object: object)

        if failures.isEmpty {
            print("apple-data protocol tests passed.")
            exit(0)
        }
        print("\(failures.count) failed: \(failures.joined(separator: ", "))")
        exit(1)
    }
}
