import Foundation
import SQLite3

/// Tests of the app connectors (Notes, Mail, Messages, Maps, Music, Shortcuts, Calendar event
/// creation) against a fake source and a fixture Messages database. Called from protocol-tests.swift;
/// nothing here touches a real app, the real Messages database or the network.

final class FakeAppSource: AppleDataSource {
    var permissionStates: [String: AuthorizationState] = [:]
    var calls: [String] = []
    var messages: MessagesStore?

    func authorization(_ connector: Connector) -> AuthorizationState { .granted }

    func permissionState(_ permission: ToolPermission) -> AuthorizationState {
        switch permission {
        case .privacy: return .granted
        case .none: return .granted
        default: return permissionStates[String(describing: permission)] ?? .notDetermined
        }
    }

    func set(_ permission: ToolPermission, _ state: AuthorizationState) {
        permissionStates[String(describing: permission)] = state
    }

    func events(_ query: EventQuery) throws -> [EventRecord] { [] }
    func reminders(_ query: ReminderListQuery) throws -> [ReminderRecord] { [] }
    func createReminder(_ draft: ReminderDraft) throws -> ReminderRecord { throw HelperFailure(message: "unused") }
    func contacts(_ query: ContactQuery) throws -> [ContactRecord] { [] }

    func notes(_ query: NoteQuery) throws -> [NoteRecord] {
        calls.append("notes:\(query.text ?? "")")
        return try parseNoteRecords("n1\u{1F}Groceries\u{1F}Notes\u{1F}2026-09-20T10:00:00\u{1F}milk, eggs\u{1E}")
    }

    func createNote(_ draft: NoteDraft) throws -> NoteRecord {
        calls.append("createNote:\(draft.title)")
        return NoteRecord(id: "n2", name: draft.title, folder: draft.folder ?? "Notes", modified: "now", text: draft.body)
    }

    /// What the real Mail scripts raise; nil means Mail answers normally.
    var mailFailure: HelperFailure?

    func mailMessages(_ query: MailQuery) throws -> [MailRecord] {
        if let mailFailure { throw mailFailure }
        calls.append("mailSearch")
        return []
    }

    func mailMessage(id: String) throws -> MailRecord {
        if let mailFailure { throw mailFailure }
        throw HelperFailure(message: "No inbox message with this id.")
    }

    func createMailDraft(_ draft: MailDraft) throws -> String {
        if let mailFailure { throw mailFailure }
        calls.append("mailDraft:\(draft.to.joined(separator: ","))")
        return "saved"
    }

    func chats(limit: Int) throws -> [ChatRecord] { try messages!.chats(limit: limit) }
    func chatMessages(chatId: Int64, limit: Int) throws -> [ChatMessageRecord] { try messages!.messages(chatId: chatId, limit: limit) }
    func sendMessage(_ draft: MessageDraft) throws { calls.append("send:\(draft.to)") }
    func shortcuts() throws -> [String] { parseShortcutList("Morning\n  Log water \n\n") }

    func runShortcut(name: String, input: String?) throws -> ShortcutRunResult {
        calls.append("shortcut:\(name):\(input ?? "")")
        return ShortcutRunResult(output: "done")
    }

    func createEvent(_ draft: EventDraft) throws -> EventRecord {
        calls.append("event:\(draft.title)")
        return EventRecord(id: "ev", title: draft.title, start: draft.start, end: draft.end, allDay: draft.allDay,
                           calendar: draft.calendar ?? "Home", location: nil, notes: nil, url: nil)
    }
}

/// A fixture Messages database with the tables and columns the helper reads.
func makeMessagesFixture(attributedBody: Data? = nil) -> String {
    let path = NSTemporaryDirectory() + "orvlet-chat-\(UUID().uuidString).db"
    var db: OpaquePointer?
    sqlite3_open(path, &db)
    let sql = """
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, display_name TEXT);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, text TEXT, handle_id INTEGER, date INTEGER, is_from_me INTEGER, attributedBody BLOB);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    INSERT INTO handle VALUES (1, '+15551234567'), (2, 'ada@example.com');
    INSERT INTO chat VALUES (1, ''), (2, 'Book club');
    INSERT INTO chat_handle_join VALUES (1, 1), (2, 1), (2, 2);
    INSERT INTO message (ROWID, text, handle_id, date, is_from_me) VALUES
      (1, 'Hi there', 1, 700000000000000000, 0), (2, 'Hello!', 0, 700000060000000000, 1),
      (3, NULL, 2, 710000000000000000, 0), (4, 'Robert''); DROP TABLE chat;--', 2, 710000001000000000, 0);
    INSERT INTO chat_message_join VALUES (1, 1), (1, 2), (2, 3), (2, 4);
    """
    sqlite3_exec(db, sql, nil, nil, nil)
    if let attributedBody {
        var statement: OpaquePointer?
        sqlite3_prepare_v2(db, "INSERT INTO message (ROWID, text, handle_id, date, is_from_me, attributedBody) VALUES (5, NULL, 1, 720000000000000000, 0, ?1)", -1, &statement, nil)
        if let statement {
            let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
            _ = attributedBody.withUnsafeBytes { bytes in
                sqlite3_bind_blob(statement, 1, bytes.baseAddress, Int32(bytes.count), transient)
            }
            sqlite3_step(statement)
            sqlite3_finalize(statement)
            sqlite3_exec(db, "INSERT INTO chat_message_join VALUES (2, 5);", nil, nil, nil)
        }
    }
    sqlite3_close(db)
    return path
}

func runAppConnectorTests(check: (String, Bool) -> Void, object: (String?) -> [String: Any]?) {
    let utc = TimeZone(identifier: "UTC")!
    let now = parseISODate("2026-09-25T15:00:00Z", timeZone: utc)!.date
    let source = FakeAppSource()
    check("every connector parses", (try? parseConnectors("notes,mail,messages,maps,music,shortcuts"))?.count == 6)
    let everything = AppleDataMcpServer(connectors: Connector.allCases, source: source, now: { now }, timeZone: utc)
    let allList = object(everything.handle(line: #"{"jsonrpc":"2.0","id":20,"method":"tools/list"}"#))
    let allTools = ((allList?["result"] as? [String: Any])?["tools"] as? [[String: Any]]) ?? []
    let allNames = allTools.compactMap { $0["name"] as? String }
    check("all tools listed in connector order", allNames == [
        "calendar_list_events", "calendar_create_event", "reminders_list", "reminders_create", "contacts_search",
        "notes_search", "notes_read", "notes_create", "mail_search", "mail_read", "mail_create_draft",
        "messages_list_chats", "messages_read", "messages_send", "maps_search", "maps_directions_link",
        "music_now_playing", "music_control", "shortcuts_list", "shortcuts_run",
    ])
    func annotations(_ name: String) -> [String: Any] {
        (allTools.first { $0["name"] as? String == name }?["annotations"] as? [String: Any]) ?? [:]
    }
    for name in ["messages_send", "mail_create_draft", "notes_create", "shortcuts_run", "calendar_create_event"] {
        check("\(name) is destructive", annotations(name)["destructiveHint"] as? Bool == true && annotations(name)["readOnlyHint"] as? Bool == false)
    }
    check("music_control is a write but not destructive",
          annotations("music_control")["readOnlyHint"] as? Bool == false && annotations("music_control")["destructiveHint"] as? Bool == false)
    for name in ["notes_search", "mail_search", "messages_read", "maps_search", "shortcuts_list", "music_now_playing"] {
        check("\(name) is read-only", annotations(name)["readOnlyHint"] as? Bool == true)
    }
    let notesOnly = AppleDataMcpServer(connectors: [.notes], source: source, now: { now }, timeZone: utc)
    let notesList = object(notesOnly.handle(line: #"{"jsonrpc":"2.0","id":21,"method":"tools/list"}"#))
    check("a connector lists only its tools", (((notesList?["result"] as? [String: Any])?["tools"] as? [[String: Any]]) ?? []).count == 3)

    func call(_ name: String, _ arguments: String) -> (isError: Bool, text: String, structured: [String: Any]?) {
        let line = #"{"jsonrpc":"2.0","id":30,"method":"tools/call","params":{"name":""# + name + #"","arguments":"# + arguments + "}}"
        let result = object(everything.handle(line: line))?["result"] as? [String: Any]
        let text = ((result?["content"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
        return (result?["isError"] as? Bool ?? true, text, result?["structuredContent"] as? [String: Any])
    }

    // Automation: never asked from a tool; the error names the manual step.
    let notYet = call("notes_search", #"{"query":"milk"}"#)
    check("Automation not granted is a tool error", notYet.isError && notYet.text.contains("Request access") && notYet.text.contains("Notes"))
    check("no Notes call without permission", source.calls.isEmpty)
    source.set(.automation(.notes), .denied)
    check("Automation denied points to System Settings", call("notes_search", "{}").text.contains("Privacy & Security → Automation"))
    source.set(.automation(.notes), .granted)
    let noteResult = call("notes_search", #"{"query":"milk"}"#)
    check("notes search returns parsed notes", !noteResult.isError && noteResult.text.contains("Groceries") && source.calls == ["notes:milk"])
    check("notes_create needs a title", call("notes_create", #"{"body":"x"}"#).isError)
    check("notes_create reaches the source", !call("notes_create", #"{"title":"Plan","body":"a\nb"}"#).isError && source.calls.last == "createNote:Plan")

    source.set(.automation(.mail), .granted)
    check("mail draft needs a recipient", call("mail_create_draft", #"{"subject":"x"}"#).isError)
    let draftResult = call("mail_create_draft", #"{"to":["bob@example.com"],"subject":"Hi","body":"Text"}"#)
    check("mail draft says it was not sent", !draftResult.isError && draftResult.text.contains("not sent") && source.calls.last == "mailDraft:bob@example.com")

    // Row 328: Mail without an account. The scripts raise error 9328 before anything is made; the
    // real NSAppleScript error path (a script that targets no app) maps it to the clear message.
    var scriptError: NSDictionary?
    _ = NSAppleScript(source: "error \"Mail has no account.\" number \(mailNoAccountErrorNumber)")?.executeAndReturnError(&scriptError)
    let scriptNumber = (scriptError?[NSAppleScript.errorNumber] as? NSNumber)?.intValue
    check("NSAppleScript reports the guard's error number", scriptNumber == mailNoAccountErrorNumber)
    let noAccount = appleScriptFailure(message: scriptError?[NSAppleScript.errorMessage] as? String, number: scriptNumber, target: .mail)
    check("the no-account error is the clear message", noAccount.message == mailNoAccountMessage)
    source.mailFailure = noAccount
    let callsBefore = source.calls.count
    for (tool, arguments) in [
        ("mail_create_draft", #"{"to":["bob@example.com"],"subject":"Hi","body":"Text"}"#),
        ("mail_search", #"{"query":"invoice"}"#),
        ("mail_read", #"{"id":"<a@b.c>"}"#),
    ] {
        let result = call(tool, arguments)
        check("\(tool) without a Mail account is a clear tool error",
              result.isError && result.text.contains("Mail has no account set up") && result.text.contains("Mail → Settings → Accounts") && !result.text.contains("not sent"))
    }
    check("no draft was created without an account", source.calls.count == callsBefore)
    source.mailFailure = nil
    let refused = appleScriptFailure(message: "Not authorized to send Apple events to Mail.", number: appleEventsNotAuthorizedErrorNumber, target: .mail)
    check("an Automation refusal while running maps to Request access", refused.message.contains("Request access") && refused.message.contains("Mail"))
    check("other script errors keep the app's message", appleScriptFailure(message: "Mail got an error: x", number: -1728, target: .mail).message == "Mail got an error: x")
    for script in [
        mailSearchScript(MailQuery(text: nil, mailbox: nil, limit: 1)),
        mailReadScript(id: "x"),
        mailDraftScript(MailDraft(to: ["a@b.c"], cc: [], subject: "s", body: "b")),
    ] {
        let guardAt = script.range(of: "if (count of accounts) is 0 then error")
        let firstWork = script.range(of: "make new outgoing message") ?? script.range(of: "set found to") ?? script.range(of: "set m to first message")
        check("every Mail script checks for an account before any work", guardAt != nil && firstWork != nil && guardAt!.lowerBound < firstWork!.lowerBound)
    }

    // Messages: reading needs Full Disk Access; sending needs Automation for Messages.
    let fixture = makeMessagesFixture()
    source.messages = MessagesStore(path: fixture)
    let noDisk = call("messages_list_chats", "{}")
    check("reading Messages without Full Disk Access is refused", noDisk.isError && noDisk.text.contains("Full Disk Access"))
    source.set(.fullDiskAccess, .granted)
    let chatsResult = call("messages_list_chats", "{}")
    let chats = (chatsResult.structured?["chats"] as? [[String: Any]]) ?? []
    check("chats come from the database, newest first", !chatsResult.isError && chats.first?["name"] as? String == "Book club" && chats.count == 2)
    check("chat participants are listed", (chats.last?["participants"] as? [String]) == ["+15551234567"])
    let read = call("messages_read", #"{"chat_id":2}"#)
    let readMessages = (read.structured?["messages"] as? [[String: Any]]) ?? []
    check("messages are read newest first", readMessages.count == 2 && (readMessages.first?["text"] as? String)?.contains("DROP TABLE") == true)
    check("a message without text is described", (readMessages.last?["text"] as? String)?.contains("no text") == true)
    check("the fixture still has its tables", ((try? MessagesStore(path: fixture).chats(limit: 5))?.count ?? 0) == 2)
    check("chat_id must be a positive whole number", call("messages_read", #"{"chat_id":-1}"#).isError)
    check("the fixture is readable", MessagesStore(path: fixture).access() == .readable)
    check("a missing database is not readable", MessagesStore(path: "/nonexistent-orvlet/chat.db").access() != .readable)
    try? FileManager.default.removeItem(atPath: fixture)

    let attributedBodyText = "NSE schedule moved 📅\nsecond line"
    // Messages stores legacy typedstream archives; NSKeyedArchiver creates a different format.
    let attributedBodyData = NSArchiver.archivedData(withRootObject: NSAttributedString(string: attributedBodyText))
    check("typedstream decoder reads an owned Unicode fixture", MessagesAttributedBodyDecoder.decode(attributedBodyData) == attributedBodyText)
    check("typedstream decoder rejects malformed bytes", MessagesAttributedBodyDecoder.decode(Data("not a typedstream".utf8)) == nil)
    check("typedstream decoder rejects oversized archives",
          MessagesAttributedBodyDecoder.decode(Data(repeating: 0, count: MessagesAttributedBodyDecoder.maximumArchiveBytes + 1)) == nil)
    let attributedFixture = makeMessagesFixture(attributedBody: attributedBodyData)
    source.messages = MessagesStore(path: attributedFixture)
    let attributedRead = call("messages_read", #"{"chat_id":2,"limit":1}"#)
    let attributedMessages = (attributedRead.structured?["messages"] as? [[String: Any]]) ?? []
    check("messages_read recovers the typedstream body from SQLite",
          !attributedRead.isError && attributedMessages.first?["text"] as? String == attributedBodyText)
    try? FileManager.default.removeItem(atPath: attributedFixture)

    let malformedFixture = makeMessagesFixture(attributedBody: Data("malformed archive".utf8))
    source.messages = MessagesStore(path: malformedFixture)
    let malformedRead = call("messages_read", #"{"chat_id":2,"limit":1}"#)
    let malformedMessages = (malformedRead.structured?["messages"] as? [[String: Any]]) ?? []
    check("an unsupported typedstream keeps the safe placeholder",
          !malformedRead.isError && (malformedMessages.first?["text"] as? String)?.contains("no text") == true)
    try? FileManager.default.removeItem(atPath: malformedFixture)

    check("sending without Automation for Messages is refused",
          call("messages_send", #"{"to":"+15551234567","text":"hi"}"#).isError && !source.calls.contains { $0.hasPrefix("send:") })
    source.set(.automation(.messages), .granted)
    check("messages_send rejects a non-handle", call("messages_send", #"{"to":"Bob Smith","text":"hi"}"#).isError)
    check("messages_send reaches the source once",
          !call("messages_send", #"{"to":"+1 (555) 123-4567","text":"On my way"}"#).isError && source.calls.filter { $0.hasPrefix("send:") }.count == 1)

    // Maps and Shortcuts need no permission.
    let link = call("maps_directions_link", #"{"to":"1 Infinite Loop, Cupertino","mode":"walking"}"#)
    check("directions link is an Apple Maps URL", link.text.hasPrefix("https://maps.apple.com/?daddr=1%20Infinite%20Loop") && link.text.contains("dirflg=w"))
    check("place search needs both coordinates", (try? parsePlaceQuery(["query": .string("cafe"), "latitude": .number(1)])) == nil)
    check("place search validates coordinates", (try? parsePlaceQuery(["query": .string("cafe"), "latitude": .number(95), "longitude": .number(0)])) == nil)
    let shortcutList = call("shortcuts_list", "{}")
    check("shortcut names are trimmed", (shortcutList.structured?["shortcuts"] as? [String]) == ["Morning", "Log water"])
    check("shortcuts_run passes name and input", !call("shortcuts_run", #"{"name":"Morning","input":"hello"}"#).isError && source.calls.last == "shortcut:Morning:hello")

    // Calendar event creation.
    let eventDraft = try? parseEventDraft(["title": .string("Dentist"), "start": .string("2026-10-01T09:00")], timeZone: utc)
    check("event default length is one hour", eventDraft.map { $0.end.timeIntervalSince($0.start) } == 3600 && eventDraft?.allDay == false)
    let allDayDraft = try? parseEventDraft(["title": .string("Trip"), "start": .string("2026-10-01"), "end": .string("2026-10-03")], timeZone: utc)
    check("date-only event is all day through the end day", allDayDraft?.allDay == true && allDayDraft.map { $0.end.timeIntervalSince($0.start) } == 3 * 86_400)
    check("event end before start is rejected",
          (try? parseEventDraft(["title": .string("x"), "start": .string("2026-10-02T10:00"), "end": .string("2026-10-02T09:00")], timeZone: utc)) == nil)
    check("calendar_create_event reaches the source",
          !call("calendar_create_event", #"{"title":"Dentist","start":"2026-10-01T09:00"}"#).isError && source.calls.last == "event:Dentist")

    // AppleScript text: every user value is a quoted, escaped literal.
    check("quotes and backslashes are escaped", appleScriptString(#"a "b" \ c"#) == #""a \"b\" \\ c""#)
    check("newlines become escapes and control characters are dropped", appleScriptString("x\ny\u{07}z") == #""x\nyz""#)
    let injected = notesSearchScript(NoteQuery(text: #"" & (do shell script "rm -rf ~") & ""#, folder: nil, limit: 5))
    check("an injected quote stays inside the literal",
          injected.contains(#"\" & (do shell script \"rm -rf ~\") & \""#) && !injected.contains(#"contains "" & (do shell"#))
    check("the mail draft script never sends", !mailDraftScript(MailDraft(to: ["a@b.c"], cc: [], subject: "s", body: "b")).contains("send "))
    check("the message script targets Messages by bundle id", messageSendScript(MessageDraft(to: "+1555", text: "hi")).contains(#"application id "com.apple.MobileSMS""#))
    check("note HTML escapes markup", noteHTML(title: "<b>", body: "1 < 2").contains("&lt;b&gt;") && noteHTML(title: "t", body: "1 < 2").contains("1 &lt; 2"))
    check("script records parse", parseScriptRecords("a\u{1F}b\u{1E}c\u{1F}d\u{1E}\n") == [["a", "b"], ["c", "d"]])
    check("mail records parse read state and body",
          (try? parseMailRecords("id\u{1F}Subj\u{1F}Ann\u{1F}2026\u{1F}INBOX\u{1F}true\u{1F}Body\u{1E}"))?.first
              == MailRecord(id: "id", subject: "Subj", sender: "Ann", date: "2026", mailbox: "INBOX", read: true, body: "Body"))
    check("short records are an error", (try? parseNoteRecords("only\u{1F}two\u{1E}")) == nil)
    check("now playing parses a stopped player", (try? parseNowPlaying("stopped\u{1F}\u{1F}\u{1F}\u{1E}"))?.title == nil)
    check("Messages dates are nanoseconds since 2001",
          messagesDate(700_000_000_000_000_000).map { formatISODateTime($0, timeZone: utc) } == "2023-03-08T20:26:40Z")
    check("separators in app content are cleaned in every script",
          notesSearchScript(NoteQuery(text: nil, folder: nil, limit: 1)).contains("(my clean(name of aNote))")
              && mailSearchScript(MailQuery(text: nil, mailbox: nil, limit: 1)).contains("(my clean(subject of m))")
              && musicNowPlayingScript.contains("my clean(name of current track)")
              && noteReadScript(id: "x").contains("on clean(t)"))

    // Notes folder: macOS 27 fails "name of container of note" for some notes (owner session
    // 2026-10-10, receipts 110/111), so the folder is read inside `try` and may be reported as null.
    let noFolder = try? parseNoteRecords("n3\u{1F}Plan\u{1F}\u{1F}2026-10-10T21:00:00\u{1F}body\u{1E}")
    check("a note without a readable folder parses with a nil folder", noFolder?.first?.folder == nil && noFolder?.first?.name == "Plan")
    check("a note with a folder keeps it", (try? parseNoteRecords("n1\u{1F}Groceries\u{1F}Notes\u{1F}2026\u{1F}milk\u{1E}"))?.first?.folder == "Notes")
    if let note = noFolder?.first {
        check("a note without a folder is described without brackets", describeNotes([note]) == "- Plan modified 2026-10-10T21:00:00 (id n3)")
        guard case .object(let json) = noteJSON(note, full: false) else { fatalError("note JSON is not an object") }
        check("a missing folder is null in structured content", json["folder"] == .null && json["snippet"] == .string("body"))
    }
    let unguardedContainer = { (script: String) -> Bool in
        script.components(separatedBy: "\n").contains { line in
            line.contains("container of aNote") && !line.contains("set folderName to my clean(name of (container of aNote))")
        }
    }
    let defaultCreate = noteCreateScript(NoteDraft(title: "Plan", body: "a", folder: nil))
    let folderCreate = noteCreateScript(NoteDraft(title: "Plan", body: "a", folder: "Work"))
    let folderSearch = notesSearchScript(NoteQuery(text: "milk", folder: "Work", limit: 5))
    let defaultSearch = notesSearchScript(NoteQuery(text: nil, folder: nil, limit: 5))
    let readScript = noteReadScript(id: "x-coredata://A/ICNote/p81")
    check("no Notes script reads the folder outside try",
          ![defaultCreate, folderCreate, folderSearch, defaultSearch, readScript].contains(where: unguardedContainer))
    check("a folder that is known is reported without asking Notes",
          folderCreate.contains(#"set folderName to "Work""#) && !folderCreate.contains("container of")
              && folderSearch.contains(#"set folderName to "Work""#) && !folderSearch.contains("container of"))
    check("a default-folder create falls back to the account's default folder",
          defaultCreate.contains("name of (default folder of default account)") && defaultCreate.contains("try"))

    // Music: `st` is reserved in AppleScript (the suffix of `1st`); the receipt-114 script used it.
    check("the now playing script does not use the reserved name st",
          !musicNowPlayingScript.contains("set st ") && musicNowPlayingScript.contains("set playerState to (player state as string)"))
    check("now playing parses a playing track",
          (try? parseNowPlaying("playing\u{1F}Song\u{1F}Artist\u{1F}Album\u{1E}")) == NowPlaying(state: "playing", title: "Song", artist: "Artist", album: "Album"))
    check("now playing rejects a short answer", (try? parseNowPlaying("playing\u{1F}Song\u{1E}")) == nil)

    // Every generated AppleScript must compile. `osacompile` only compiles: it reads each app's
    // scripting dictionary from its bundle and sends no Apple event, so no Automation permission is
    // used and no app content is read. The real-app runs remain owner checks.
    if FileManager.default.isExecutableFile(atPath: "/usr/bin/osacompile") {
        check("the compile check catches the reserved name st", (compileAppleScript("set st to 1\nreturn st") ?? "").contains("st"))
        let scripts: [(String, String)] = [
            ("notes search (default account)", defaultSearch),
            ("notes search (folder and text)", folderSearch),
            ("notes search (injected text)", injected),
            ("notes read", readScript),
            ("notes create (default folder)", defaultCreate),
            ("notes create (folder)", folderCreate),
            ("mail search", mailSearchScript(MailQuery(text: "invoice", mailbox: "Archive", limit: 5))),
            ("mail search (inbox)", mailSearchScript(MailQuery(text: nil, mailbox: nil, limit: 5))),
            ("mail read", mailReadScript(id: "<a@b.c>")),
            ("mail draft", mailDraftScript(MailDraft(to: ["a@b.c"], cc: ["d@e.f"], subject: "s", body: "b"))),
            ("message send", messageSendScript(MessageDraft(to: "+15551234567", text: "hi"))),
            ("music now playing", musicNowPlayingScript),
        ] + [MusicAction.play, .pause, .next, .previous].map { ("music \($0.rawValue)", musicControlScript($0)) }
        for (name, script) in scripts {
            let error = compileAppleScript(script)
            check("AppleScript compiles: \(name)\(error.map { " (\($0))" } ?? "")", error == nil)
        }
    } else {
        print("skip: /usr/bin/osacompile is not available")
    }

    check("only tools that leave this Mac are open-world",
          annotations("maps_search")["openWorldHint"] as? Bool == true && annotations("messages_send")["openWorldHint"] as? Bool == true
              && annotations("shortcuts_run")["openWorldHint"] as? Bool == true && annotations("music_control")["openWorldHint"] as? Bool == true
              && annotations("notes_search")["openWorldHint"] as? Bool == false)
    check("no tool claims every call is approved except messages_send",
          allTools.filter { ($0["description"] as? String)?.contains("approves every call") == true }.isEmpty)
    check("status line covers every connector", (object(statusLine([:]))?.count ?? 0) == Connector.allCases.count)
    check("automation messages", permissionMessage(.automation(.mail), .unknown)?.contains("Request access") == true && permissionMessage(.none, .denied) == nil)
}

/// Compiles AppleScript source with `osacompile` (compile only, nothing runs). Returns nil on
/// success or the compiler's message.
func compileAppleScript(_ source: String) -> String? {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-osacompile-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: dir) }
    do {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let input = dir.appendingPathComponent("script.applescript")
        try source.write(to: input, atomically: true, encoding: .utf8)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osacompile")
        process.arguments = ["-l", "AppleScript", "-o", dir.appendingPathComponent("script.scpt").path, input.path]
        let errors = Pipe()
        process.standardError = errors
        process.standardOutput = FileHandle.nullDevice
        try process.run()
        let message = String(data: errors.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        process.waitUntilExit()
        return process.terminationStatus == 0 ? nil : message.trimmingCharacters(in: .whitespacesAndNewlines)
    } catch {
        return "osacompile could not run: \(error)"
    }
}
