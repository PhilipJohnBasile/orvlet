// Orvlet Apple data helper: the app connectors (Notes, Mail, Messages, Maps, Music, Shortcuts) and
// Calendar event creation. Like Protocol.swift this file is free of system calls: tool definitions,
// argument parsing, the AppleScript text sent to each app (with every user value escaped), the
// parsing of what the scripts print, and result formatting. main.swift runs the scripts, reads the
// Messages database and calls MapKit and the shortcuts command. See specs/apple-connectors.md.

import Foundation

let maximumBodyCharacters = 20_000
/// Field and record separators in AppleScript output (ASCII unit and record separators).
let fieldSeparator: Character = "\u{1F}"
let recordSeparator: Character = "\u{1E}"

// MARK: - Records and requests

struct NoteRecord: Equatable {
    let id: String
    let name: String
    /// nil when Notes cannot report the folder (macOS 27 fails `container of note` for some notes).
    let folder: String?
    let modified: String
    let text: String
}

struct NoteQuery: Equatable {
    let text: String?
    let folder: String?
    let limit: Int
}

struct NoteDraft: Equatable {
    let title: String
    let body: String
    let folder: String?
}

struct MailRecord: Equatable {
    let id: String
    let subject: String
    let sender: String
    let date: String
    let mailbox: String
    let read: Bool
    let body: String?
}

struct MailQuery: Equatable {
    let text: String?
    let mailbox: String?
    let limit: Int
}

struct MailDraft: Equatable {
    let to: [String]
    let cc: [String]
    let subject: String
    let body: String
}

struct ChatRecord: Equatable {
    let id: Int64
    let name: String
    let participants: [String]
    let lastMessageAt: Date?
}

struct ChatMessageRecord: Equatable {
    let fromMe: Bool
    let sender: String
    let date: Date?
    let text: String
}

struct MessageDraft: Equatable {
    let to: String
    let text: String
}

struct PlaceRecord: Equatable {
    let name: String
    let address: String
    let latitude: Double
    let longitude: Double
    let phone: String?
    let url: String?
}

struct PlaceQuery: Equatable {
    let text: String
    let near: (latitude: Double, longitude: Double)?
    let limit: Int

    static func == (lhs: PlaceQuery, rhs: PlaceQuery) -> Bool {
        lhs.text == rhs.text && lhs.limit == rhs.limit && lhs.near?.latitude == rhs.near?.latitude
            && lhs.near?.longitude == rhs.near?.longitude
    }
}

struct NowPlaying: Equatable {
    let state: String
    let title: String?
    let artist: String?
    let album: String?
}

enum MusicAction: String, CaseIterable {
    case play, pause, next, previous
}

struct ShortcutRunResult: Equatable {
    let output: String
}

struct EventDraft: Equatable {
    let title: String
    let start: Date
    let end: Date
    let allDay: Bool
    let calendar: String?
    let location: String?
    let notes: String?
}

// MARK: - Sources

extension AppleDataSource {
    func permissionState(_ permission: ToolPermission) -> AuthorizationState {
        switch permission {
        case .privacy(let connector): return authorization(connector)
        case .none: return .granted
        case .automation, .fullDiskAccess: return .notDetermined
        }
    }

    func notes(_ query: NoteQuery) throws -> [NoteRecord] { throw unavailable("Notes") }
    func note(id: String) throws -> NoteRecord { throw unavailable("Notes") }
    func createNote(_ draft: NoteDraft) throws -> NoteRecord { throw unavailable("Notes") }
    func mailMessages(_ query: MailQuery) throws -> [MailRecord] { throw unavailable("Mail") }
    func mailMessage(id: String) throws -> MailRecord { throw unavailable("Mail") }
    func createMailDraft(_ draft: MailDraft) throws -> String { throw unavailable("Mail") }
    func chats(limit: Int) throws -> [ChatRecord] { throw unavailable("Messages") }
    func chatMessages(chatId: Int64, limit: Int) throws -> [ChatMessageRecord] { throw unavailable("Messages") }
    func sendMessage(_ draft: MessageDraft) throws { throw unavailable("Messages") }
    func places(_ query: PlaceQuery) throws -> [PlaceRecord] { throw unavailable("Maps") }
    func nowPlaying() throws -> NowPlaying { throw unavailable("Music") }
    func musicControl(_ action: MusicAction) throws { throw unavailable("Music") }
    func shortcuts() throws -> [String] { throw unavailable("Shortcuts") }
    func runShortcut(name: String, input: String?) throws -> ShortcutRunResult { throw unavailable("Shortcuts") }
    func createEvent(_ draft: EventDraft) throws -> EventRecord { throw unavailable("Calendar") }
}

private func unavailable(_ app: String) -> HelperFailure {
    HelperFailure(message: "\(app) is not available in this helper.")
}

// MARK: - AppleScript text

/// An AppleScript string literal for any text: backslashes and quotes escaped, control characters
/// other than tab, newline and return removed.
func appleScriptString(_ value: String) -> String {
    var out = "\""
    for scalar in value.unicodeScalars {
        switch scalar {
        case "\\": out += "\\\\"
        case "\"": out += "\\\""
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            if scalar.value < 0x20 || scalar.value == 0x7F { continue }
            out.unicodeScalars.append(scalar)
        }
    }
    return out + "\""
}

private let scriptSeparators = """
set fs to (ASCII character 31)
set rs to (ASCII character 30)
set out to ""
"""

/// Clips to a whole number of characters in AppleScript (`text 1 thru n`).
private func clip(_ expression: String, _ limit: Int) -> String {
    "(my clipText(\(expression), \(limit)))"
}

/// Handlers every script uses: `clean` replaces the two separator characters in app content with
/// spaces so a note, subject or title cannot forge extra fields or records; `clipText` shortens
/// (after cleaning).
private let clipHandler = """
on clean(t)
    set t to t as text
    set saved to AppleScript's text item delimiters
    repeat with sep in {(ASCII character 30), (ASCII character 31)}
        set AppleScript's text item delimiters to sep
        set parts to text items of t
        set AppleScript's text item delimiters to " "
        set t to parts as text
    end repeat
    set AppleScript's text item delimiters to saved
    return t
end clean
on clipText(t, n)
    set t to my clean(t)
    if (length of t) > n then return text 1 thru n of t
    return t
end clipText
"""

/// AppleScript lines that set `folderName` for `aNote`. A known folder (the one searched or created
/// in) is used as is. Otherwise `container of note` is read inside `try`: on macOS 27 Notes answers
/// "Can't get name of container of note id …" for some notes (seen for a newly created note in the
/// default folder), and one such note must not fail the whole search or a create that succeeded.
/// `fallback` is a second expression tried the same way; the folder is reported empty (null) when
/// neither answers.
private func noteFolderLines(known: String?, fallback: String? = nil) -> String {
    if let known { return "set folderName to \(appleScriptString(known))" }
    var lines = """
    set folderName to ""
            try
                set folderName to my clean(name of (container of aNote))
            end try
    """
    if let fallback {
        lines += """

                if folderName is "" then
                    try
                        set folderName to my clean(\(fallback))
                    end try
                end if
        """
    }
    return lines
}

/// One note record: id, title, folder (`folderName`), modification date and clipped plain text.
private func noteRecordExpression(bodyLimit: Int) -> String {
    "(my clean(id of aNote)) & fs & (my clean(name of aNote)) & fs & folderName & fs & ((modification date of aNote) as «class isot» as string) & fs & \(clip("plaintext of aNote", bodyLimit)) & rs"
}

func notesSearchScript(_ query: NoteQuery) -> String {
    let folderFilter = query.folder.map { "folder \(appleScriptString($0))" } ?? "default account"
    let textFilter = query.text.map { " whose (name contains \(appleScriptString($0)) or plaintext contains \(appleScriptString($0)))" } ?? ""
    return """
    \(clipHandler)
    tell application id "com.apple.Notes"
        \(scriptSeparators)
        set found to (every note of \(folderFilter)\(textFilter))
        set n to 0
        repeat with aNote in found
            set n to n + 1
            if n > \(query.limit) then exit repeat
            \(noteFolderLines(known: query.folder))
            set out to out & \(noteRecordExpression(bodyLimit: 500))
        end repeat
        return out
    end tell
    """
}

func noteReadScript(id: String) -> String {
    """
    \(clipHandler)
    tell application id "com.apple.Notes"
        \(scriptSeparators)
        set aNote to note id \(appleScriptString(id))
        \(noteFolderLines(known: nil))
        return \(noteRecordExpression(bodyLimit: maximumBodyCharacters))
    end tell
    """
}

/// Notes stores HTML; the body is escaped and paragraphs become <div> lines.
func noteHTML(title: String, body: String) -> String {
    func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
    }
    let lines = body.split(separator: "\n", omittingEmptySubsequences: false).map { "<div>\(escape(String($0)).isEmpty ? "<br>" : escape(String($0)))</div>" }
    return "<div><h1>\(escape(title))</h1></div>" + lines.joined()
}

func noteCreateScript(_ draft: NoteDraft) -> String {
    let container = draft.folder.map { "folder \(appleScriptString($0))" } ?? "default account"
    // Without a folder Notes files the note in the account's default folder.
    return """
    \(clipHandler)
    tell application id "com.apple.Notes"
        \(scriptSeparators)
        set aNote to make new note at \(container) with properties {body:\(appleScriptString(noteHTML(title: draft.title, body: draft.body)))}
        \(noteFolderLines(known: draft.folder, fallback: draft.folder == nil ? "name of (default folder of default account)" : nil))
        return \(noteRecordExpression(bodyLimit: 500))
    end tell
    """
}

// MARK: - Mail without an account (row 328)

/// AppleScript error number the Mail scripts raise when Mail has no account.
let mailNoAccountErrorNumber = 9328
let mailNoAccountMessage = "Mail has no account set up, so Orvlet cannot search, read or draft mail. Add an account in Mail → Settings → Accounts, then try again. Nothing was created."
/// AppleScript's "not authorized to send Apple events" error.
let appleEventsNotAuthorizedErrorNumber = -1743

/// The first statement inside every `tell application id "com.apple.mail"` block: stop before any
/// message is read or made when Mail has no account.
let mailAccountGuard = "if (count of accounts) is 0 then error \"Mail has no account.\" number \(mailNoAccountErrorNumber)"

/// The tool error for a failed script: Mail's no-account guard and an Automation refusal get clear
/// messages; anything else keeps the app's own message.
func appleScriptFailure(message: String?, number: Int?, target: AutomationTarget?) -> HelperFailure {
    if number == mailNoAccountErrorNumber { return HelperFailure(message: mailNoAccountMessage) }
    if number == appleEventsNotAuthorizedErrorNumber, let target,
       let text = permissionMessage(.automation(target), .notDetermined) {
        return HelperFailure(message: text)
    }
    return HelperFailure(message: message ?? "The app did not answer.")
}

func mailSearchScript(_ query: MailQuery) -> String {
    let mailbox = query.mailbox.map { "(first mailbox whose name is \(appleScriptString($0)))" } ?? "inbox"
    let textFilter = query.text.map { " whose (subject contains \(appleScriptString($0)) or sender contains \(appleScriptString($0)))" } ?? ""
    return """
    \(clipHandler)
    tell application id "com.apple.mail"
        \(mailAccountGuard)
        \(scriptSeparators)
        set found to (messages of \(mailbox)\(textFilter))
        set n to 0
        repeat with m in found
            set n to n + 1
            if n > \(query.limit) then exit repeat
            set out to out & (my clean(message id of m)) & fs & (my clean(subject of m)) & fs & (my clean(sender of m)) & fs & ((date received of m) as «class isot» as string) & fs & (my clean(name of mailbox of m)) & fs & (read status of m as string) & rs
        end repeat
        return out
    end tell
    """
}

func mailReadScript(id: String) -> String {
    """
    \(clipHandler)
    tell application id "com.apple.mail"
        \(mailAccountGuard)
        \(scriptSeparators)
        set m to first message of inbox whose message id is \(appleScriptString(id))
        return (my clean(message id of m)) & fs & (my clean(subject of m)) & fs & (my clean(sender of m)) & fs & ((date received of m) as «class isot» as string) & fs & (my clean(name of mailbox of m)) & fs & (read status of m as string) & fs & \(clip("content of m", maximumBodyCharacters)) & rs
    end tell
    """
}

/// Creates a draft in Mail and saves it; it is never sent (there is no `send` in the script).
func mailDraftScript(_ draft: MailDraft) -> String {
    let recipients = draft.to.map { "make new to recipient at end of to recipients with properties {address:\(appleScriptString($0))}" }
        + draft.cc.map { "make new cc recipient at end of cc recipients with properties {address:\(appleScriptString($0))}" }
    return """
    tell application id "com.apple.mail"
        \(mailAccountGuard)
        set m to make new outgoing message with properties {subject:\(appleScriptString(draft.subject)), content:\(appleScriptString(draft.body)), visible:true}
        tell m
            \(recipients.joined(separator: "\n        "))
        end tell
        save m
        return "saved"
    end tell
    """
}

/// Sends one iMessage/SMS through the Messages app to a phone number or email handle.
func messageSendScript(_ draft: MessageDraft) -> String {
    """
    tell application id "com.apple.MobileSMS"
        set targetService to 1st account whose service type = iMessage
        set targetBuddy to participant \(appleScriptString(draft.to)) of targetService
        send \(appleScriptString(draft.text)) to targetBuddy
        return "sent"
    end tell
    """
}

/// `st` must not be used as a variable name: AppleScript reserves it as the ordinal suffix of `1st`,
/// so `set st to …` fails to compile with "Expected expression but found “st”".
let musicNowPlayingScript = clipHandler + """

tell application id "com.apple.Music"
    set fs to (ASCII character 31)
    set rs to (ASCII character 30)
    set playerState to (player state as string)
    if playerState is "stopped" then return playerState & fs & "" & fs & "" & fs & "" & rs
    return playerState & fs & (my clean(name of current track)) & fs & (my clean(artist of current track)) & fs & (my clean(album of current track)) & rs
end tell
"""

func musicControlScript(_ action: MusicAction) -> String {
    let command: String
    switch action {
    case .play: command = "play"
    case .pause: command = "pause"
    case .next: command = "next track"
    case .previous: command = "previous track"
    }
    return """
    tell application id "com.apple.Music"
        \(command)
        return "ok"
    end tell
    """
}

// MARK: - Script output parsing

/// Splits script output into records of fields.
func parseScriptRecords(_ output: String) -> [[String]] {
    output.split(separator: recordSeparator, omittingEmptySubsequences: true).map { record in
        record.split(separator: fieldSeparator, omittingEmptySubsequences: false).map(String.init)
    }.filter { !($0.count == 1 && $0[0].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) }
}

func parseNoteRecords(_ output: String) throws -> [NoteRecord] {
    try parseScriptRecords(output).map { fields in
        guard fields.count >= 5 else { throw HelperFailure(message: "Notes returned an unexpected answer.") }
        let folder = fields[2].trimmingCharacters(in: .whitespacesAndNewlines)
        return NoteRecord(id: fields[0], name: fields[1], folder: folder.isEmpty ? nil : folder, modified: fields[3], text: fields[4...].joined(separator: String(fieldSeparator)))
    }
}

func parseMailRecords(_ output: String) throws -> [MailRecord] {
    try parseScriptRecords(output).map { fields in
        guard fields.count >= 6 else { throw HelperFailure(message: "Mail returned an unexpected answer.") }
        return MailRecord(
            id: fields[0], subject: fields[1], sender: fields[2], date: fields[3], mailbox: fields[4],
            read: fields[5] == "true", body: fields.count > 6 ? fields[6...].joined(separator: String(fieldSeparator)) : nil
        )
    }
}

func parseNowPlaying(_ output: String) throws -> NowPlaying {
    guard let fields = parseScriptRecords(output).first, fields.count >= 4 else {
        throw HelperFailure(message: "Music returned an unexpected answer.")
    }
    let blank: (String) -> String? = { $0.isEmpty ? nil : $0 }
    return NowPlaying(state: fields[0], title: blank(fields[1]), artist: blank(fields[2]), album: blank(fields[3]))
}

/// `shortcuts list` prints one name per line.
func parseShortcutList(_ output: String) -> [String] {
    output.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
}

// MARK: - Messages database

/// Messages stores dates as nanoseconds (older macOS: seconds) since 2001-01-01.
func messagesDate(_ raw: Int64) -> Date? {
    if raw == 0 { return nil }
    let seconds = raw > 10_000_000_000 ? Double(raw) / 1_000_000_000 : Double(raw)
    return Date(timeIntervalSinceReferenceDate: seconds)
}

let messagesChatsSQL = """
SELECT c.ROWID, COALESCE(NULLIF(c.display_name, ''), ''), \
(SELECT GROUP_CONCAT(h.id, ', ') FROM chat_handle_join chj JOIN handle h ON h.ROWID = chj.handle_id WHERE chj.chat_id = c.ROWID), \
(SELECT MAX(m.date) FROM chat_message_join cmj JOIN message m ON m.ROWID = cmj.message_id WHERE cmj.chat_id = c.ROWID) AS last \
FROM chat c ORDER BY last DESC LIMIT ?1
"""

let messagesInChatSQL = """
SELECT m.is_from_me, COALESCE(h.id, ''), m.date, COALESCE(m.text, ''), m.attributedBody \
FROM chat_message_join cmj JOIN message m ON m.ROWID = cmj.message_id LEFT JOIN handle h ON h.ROWID = m.handle_id \
WHERE cmj.chat_id = ?1 ORDER BY m.date DESC LIMIT ?2
"""

// MARK: - Arguments

private func stringList(_ args: [String: JSONValue], _ key: String, max: Int) throws -> [String] {
    guard let value = args[key], value != .null else { return [] }
    guard case .array(let items) = value else { throw HelperFailure(message: "'\(key)' must be a list of strings.") }
    if items.count > max { throw HelperFailure(message: "'\(key)' can have at most \(max) entries.") }
    return try items.map { item in
        guard case .string(let text) = item else { throw HelperFailure(message: "'\(key)' must be a list of strings.") }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed.count > 320 { throw HelperFailure(message: "Each entry of '\(key)' must be 1-320 characters.") }
        return trimmed
    }
}

private func requireValue(_ value: String?, _ key: String) throws -> String {
    guard let value else { throw HelperFailure(message: "'\(key)' is required.") }
    return value
}

private func looksLikeHandle(_ value: String) -> Bool {
    let digits = value.filter(\.isNumber)
    let phone = value.allSatisfy { $0.isNumber || " +-().".contains($0) } && digits.count >= 3
    let email = value.contains("@") && !value.contains(" ") && value.count <= 320
    return phone || email
}

func parseNoteQuery(_ args: [String: JSONValue]) throws -> NoteQuery {
    try rejectUnknown(args, allowed: ["query", "folder", "limit"])
    return NoteQuery(
        text: try stringArgument(args, "query", maxLength: 200),
        folder: try stringArgument(args, "folder", maxLength: 200),
        limit: try intArgument(args, "limit", range: 1...50, default: 20)
    )
}

func parseNoteDraft(_ args: [String: JSONValue]) throws -> NoteDraft {
    try rejectUnknown(args, allowed: ["title", "body", "folder"])
    return NoteDraft(
        title: try requireValue(try stringArgument(args, "title", maxLength: 200), "title"),
        body: try stringArgument(args, "body", maxLength: maximumBodyCharacters) ?? "",
        folder: try stringArgument(args, "folder", maxLength: 200)
    )
}

func parseMailQuery(_ args: [String: JSONValue]) throws -> MailQuery {
    try rejectUnknown(args, allowed: ["query", "mailbox", "limit"])
    return MailQuery(
        text: try stringArgument(args, "query", maxLength: 200),
        mailbox: try stringArgument(args, "mailbox", maxLength: 200),
        limit: try intArgument(args, "limit", range: 1...50, default: 20)
    )
}

func parseMailDraft(_ args: [String: JSONValue]) throws -> MailDraft {
    try rejectUnknown(args, allowed: ["to", "cc", "subject", "body"])
    let to = try stringList(args, "to", max: 20)
    if to.isEmpty { throw HelperFailure(message: "'to' needs at least one address.") }
    return MailDraft(
        to: to,
        cc: try stringList(args, "cc", max: 20),
        subject: try stringArgument(args, "subject", maxLength: 500) ?? "",
        body: try stringArgument(args, "body", maxLength: maximumBodyCharacters) ?? ""
    )
}

func parseMessageDraft(_ args: [String: JSONValue]) throws -> MessageDraft {
    try rejectUnknown(args, allowed: ["to", "text"])
    let to = try requireValue(try stringArgument(args, "to", maxLength: 320), "to")
    if !looksLikeHandle(to) { throw HelperFailure(message: "'to' must be a phone number or an email address.") }
    return MessageDraft(to: to, text: try requireValue(try stringArgument(args, "text", maxLength: 4000), "text"))
}

func parsePlaceQuery(_ args: [String: JSONValue]) throws -> PlaceQuery {
    try rejectUnknown(args, allowed: ["query", "latitude", "longitude", "limit"])
    let text = try requireValue(try stringArgument(args, "query", maxLength: 200), "query")
    var near: (Double, Double)?
    if case .number(let lat)? = args["latitude"], case .number(let lon)? = args["longitude"] {
        guard (-90...90).contains(lat), (-180...180).contains(lon) else {
            throw HelperFailure(message: "'latitude' and 'longitude' are out of range.")
        }
        near = (lat, lon)
    } else if args["latitude"] != nil || args["longitude"] != nil {
        throw HelperFailure(message: "Give both 'latitude' and 'longitude', as numbers.")
    }
    return PlaceQuery(text: text, near: near.map { (latitude: $0.0, longitude: $0.1) }, limit: try intArgument(args, "limit", range: 1...20, default: 10))
}

func parseEventDraft(_ args: [String: JSONValue], timeZone: TimeZone) throws -> EventDraft {
    try rejectUnknown(args, allowed: ["title", "start", "end", "all_day", "calendar", "location", "notes"])
    let title = try requireValue(try stringArgument(args, "title", maxLength: 500), "title")
    guard let start = try dateArgument(args, "start", timeZone: timeZone) else { throw HelperFailure(message: "'start' is required.") }
    let allDay = try boolArgument(args, "all_day", default: !start.hasTime)
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone
    let end: Date
    if let endArgument = try dateArgument(args, "end", timeZone: timeZone) {
        end = endArgument.hasTime ? endArgument.date : calendar.date(byAdding: .day, value: 1, to: endArgument.date)!
    } else {
        end = allDay ? calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: start.date))! : start.date.addingTimeInterval(3600)
    }
    if end <= start.date { throw HelperFailure(message: "'end' must be after 'start'.") }
    if end.timeIntervalSince(start.date) > 31 * 86_400 { throw HelperFailure(message: "An event can last at most 31 days.") }
    return EventDraft(
        title: title,
        start: allDay ? calendar.startOfDay(for: start.date) : start.date,
        end: end,
        allDay: allDay,
        calendar: try stringArgument(args, "calendar", maxLength: 200),
        location: try stringArgument(args, "location", maxLength: 500),
        notes: try stringArgument(args, "notes", maxLength: 4000)
    )
}

/// A link that opens directions in Apple Maps; nothing is fetched or opened by the helper.
func mapsDirectionsLink(to destination: String, from origin: String?, mode: String) -> String {
    var components = URLComponents(string: "https://maps.apple.com/")!
    var items = [URLQueryItem(name: "daddr", value: destination)]
    if let origin { items.append(URLQueryItem(name: "saddr", value: origin)) }
    items.append(URLQueryItem(name: "dirflg", value: mode == "walking" ? "w" : mode == "transit" ? "r" : "d"))
    components.queryItems = items
    return components.url!.absoluteString
}

// MARK: - Tools

let appToolDefinitions: [ToolDefinition] = [
    ToolDefinition(
        name: "calendar_create_event", connector: .calendar, title: "Create a calendar event",
        description: "Create one event in the user's calendars on this Mac. Asks for approval unless the user allowed it.",
        inputSchema: schema([
            "title": prop("string", "Event title (1-500 characters)."),
            "start": prop("string", "Start: ISO 8601 date-time (2026-09-25T14:30), or a date for an all-day event."),
            "end": prop("string", "End: ISO 8601 date-time or date (inclusive day). Default: one hour after start, or the whole day."),
            "all_day": prop("boolean", "All-day event (default: true when start is a date)."),
            "calendar": prop("string", "Calendar name. Default: the user's default calendar."),
            "location": prop("string", "Location."),
            "notes": prop("string", "Notes (at most 4000 characters)."),
        ], required: ["title", "start"]),
        readOnly: false
    ),
    ToolDefinition(
        name: "notes_search", connector: .notes, title: "Search notes",
        description: "Search the user's notes in the Notes app by title or text. Returns id, title, folder, modification date and the start of the text.",
        inputSchema: schema([
            "query": prop("string", "Text to find in the title or body."),
            "folder": prop("string", "Only notes in the folder with this name."),
            "limit": prop("integer", "Maximum number of notes (1-50, default 20).", extra: ["minimum": .number(1), "maximum": .number(50)]),
        ]),
        readOnly: true, permission: .automation(.notes)
    ),
    ToolDefinition(
        name: "notes_read", connector: .notes, title: "Read a note",
        description: "Read the text of one note by its id (from notes_search).",
        inputSchema: schema(["id": prop("string", "The note id.")], required: ["id"]),
        readOnly: true, permission: .automation(.notes)
    ),
    ToolDefinition(
        name: "notes_create", connector: .notes, title: "Create a note",
        description: "Create a note in the Notes app. Asks for approval unless the user allowed it.",
        inputSchema: schema([
            "title": prop("string", "Note title."),
            "body": prop("string", "Note text; lines become paragraphs."),
            "folder": prop("string", "Folder name. Default: the default account's Notes folder."),
        ], required: ["title"]),
        readOnly: false, permission: .automation(.notes)
    ),
    ToolDefinition(
        name: "mail_search", connector: .mail, title: "Search mail",
        description: "Search messages in the Mail app (the inbox by default) by subject or sender. Returns id, subject, sender, date, mailbox and read state.",
        inputSchema: schema([
            "query": prop("string", "Text to find in the subject or sender."),
            "mailbox": prop("string", "Mailbox name. Default: the inbox."),
            "limit": prop("integer", "Maximum number of messages (1-50, default 20).", extra: ["minimum": .number(1), "maximum": .number(50)]),
        ]),
        readOnly: true, permission: .automation(.mail)
    ),
    ToolDefinition(
        name: "mail_read", connector: .mail, title: "Read a mail message",
        description: "Read one inbox message by its id (from mail_search).",
        inputSchema: schema(["id": prop("string", "The message id.")], required: ["id"]),
        readOnly: true, permission: .automation(.mail)
    ),
    ToolDefinition(
        name: "mail_create_draft", connector: .mail, title: "Create a mail draft",
        description: "Create and open a draft in the Mail app for the user to review and send. It is never sent by this tool. Asks for approval unless the user allowed it.",
        inputSchema: schema([
            "to": prop("array", "Recipient addresses.", extra: ["items": .object(["type": .string("string")])]),
            "cc": prop("array", "Cc addresses.", extra: ["items": .object(["type": .string("string")])]),
            "subject": prop("string", "Subject."),
            "body": prop("string", "Plain text body."),
        ], required: ["to"]),
        readOnly: false, permission: .automation(.mail)
    ),
    ToolDefinition(
        name: "messages_list_chats", connector: .messages, title: "List Messages chats",
        description: "List the user's recent Messages conversations (needs Full Disk Access). Returns chat id, name, participants and the last message time.",
        inputSchema: schema([
            "limit": prop("integer", "Maximum number of chats (1-100, default 20).", extra: ["minimum": .number(1), "maximum": .number(100)]),
        ]),
        readOnly: true, permission: .fullDiskAccess
    ),
    ToolDefinition(
        name: "messages_read", connector: .messages, title: "Read a Messages chat",
        description: "Read the latest messages of one conversation by chat id (from messages_list_chats), newest first.",
        inputSchema: schema([
            "chat_id": prop("integer", "The chat id."),
            "limit": prop("integer", "Maximum number of messages (1-200, default 50).", extra: ["minimum": .number(1), "maximum": .number(200)]),
        ], required: ["chat_id"]),
        readOnly: true, permission: .fullDiskAccess
    ),
    ToolDefinition(
        name: "messages_send", connector: .messages, title: "Send a message",
        description: "Send one iMessage from the Messages app to a phone number or email address. Sending cannot be undone; asks for approval every time.",
        inputSchema: schema([
            "to": prop("string", "Phone number or email address of the recipient."),
            "text": prop("string", "Message text (at most 4000 characters)."),
        ], required: ["to", "text"]),
        readOnly: false, permission: .automation(.messages), openWorld: true
    ),
    ToolDefinition(
        name: "maps_search", connector: .maps, title: "Search places",
        description: "Search places with Apple Maps (the query is sent to Apple). Returns name, address, coordinates, phone and website.",
        inputSchema: schema([
            "query": prop("string", "What to look for, for example 'coffee near Union Square'."),
            "latitude": prop("number", "Search near this latitude (with longitude)."),
            "longitude": prop("number", "Search near this longitude (with latitude)."),
            "limit": prop("integer", "Maximum number of places (1-20, default 10).", extra: ["minimum": .number(1), "maximum": .number(20)]),
        ], required: ["query"]),
        readOnly: true, permission: ToolPermission.none, openWorld: true
    ),
    ToolDefinition(
        name: "maps_directions_link", connector: .maps, title: "Directions link",
        description: "Make an Apple Maps link with directions between two places. Nothing is looked up.",
        inputSchema: schema([
            "to": prop("string", "Destination address or place."),
            "from": prop("string", "Start address or place. Default: the user's location when opened."),
            "mode": prop("string", "driving (default), walking or transit.", extra: ["enum": .array([.string("driving"), .string("walking"), .string("transit")])]),
        ], required: ["to"]),
        readOnly: true, permission: ToolPermission.none
    ),
    ToolDefinition(
        name: "music_now_playing", connector: .music, title: "Now playing",
        description: "What the Music app is playing: state, title, artist and album.",
        inputSchema: schema([:]),
        readOnly: true, permission: .automation(.music)
    ),
    ToolDefinition(
        name: "music_control", connector: .music, title: "Control Music",
        description: "Play, pause, skip to the next or go to the previous track in the Music app.",
        inputSchema: schema([
            "action": prop("string", "play, pause, next or previous.", extra: ["enum": .array(MusicAction.allCases.map { .string($0.rawValue) })]),
        ], required: ["action"]),
        readOnly: false, permission: .automation(.music), destructive: false, openWorld: true
    ),
    ToolDefinition(
        name: "shortcuts_list", connector: .shortcuts, title: "List shortcuts",
        description: "List the names of the user's shortcuts in the Shortcuts app.",
        inputSchema: schema([:]),
        readOnly: true, permission: ToolPermission.none
    ),
    ToolDefinition(
        name: "shortcuts_run", connector: .shortcuts, title: "Run a shortcut",
        description: "Run one of the user's shortcuts by name, optionally with text input, and return its text output. A shortcut can do anything it was built to do; asks for approval unless the user allowed it.",
        inputSchema: schema([
            "name": prop("string", "Exact shortcut name (from shortcuts_list)."),
            "input": prop("string", "Text passed to the shortcut as input (at most 10000 characters)."),
        ], required: ["name"]),
        readOnly: false, permission: ToolPermission.none, openWorld: true
    ),
]

// MARK: - Formatting

func describeNotes(_ notes: [NoteRecord]) -> String {
    if notes.isEmpty { return "No notes found." }
    return notes.map { "- \($0.name)\($0.folder.map { " [\($0)]" } ?? "") modified \($0.modified) (id \($0.id))" }.joined(separator: "\n")
}

func noteJSON(_ note: NoteRecord, full: Bool) -> JSONValue {
    .object([
        "id": .string(note.id),
        "title": .string(note.name),
        "folder": optional(note.folder),
        "modified": .string(note.modified),
        full ? "text" : "snippet": .string(note.text),
    ])
}

func mailJSON(_ mail: MailRecord) -> JSONValue {
    var object: [String: JSONValue] = [
        "id": .string(mail.id),
        "subject": .string(mail.subject),
        "sender": .string(mail.sender),
        "date": .string(mail.date),
        "mailbox": .string(mail.mailbox),
        "read": .bool(mail.read),
    ]
    if let body = mail.body { object["body"] = .string(body) }
    return .object(object)
}

// MARK: - Dispatch

extension AppleDataMcpServer {
    func runAppTool(_ name: String, _ args: [String: JSONValue]) throws -> JSONValue {
        switch name {
        case "calendar_create_event":
            let event = try source.createEvent(try parseEventDraft(args, timeZone: timeZone))
            return toolResult(text: "Created event “\(event.title)” in \(event.calendar).", structured: ["event": eventJSON(event, timeZone: timeZone)])
        case "notes_search":
            let notes = try source.notes(try parseNoteQuery(args))
            return toolResult(text: describeNotes(notes), structured: ["notes": .array(notes.map { noteJSON($0, full: false) })])
        case "notes_read":
            try rejectUnknown(args, allowed: ["id"])
            let note = try source.note(id: try requireValue(try stringArgument(args, "id", maxLength: 500), "id"))
            return toolResult(text: "\(note.name)\n\n\(note.text)", structured: ["note": noteJSON(note, full: true)])
        case "notes_create":
            let note = try source.createNote(try parseNoteDraft(args))
            return toolResult(text: note.folder.map { "Created note “\(note.name)” in \($0)." } ?? "Created note “\(note.name)”.", structured: ["note": noteJSON(note, full: false)])
        case "mail_search":
            let messages = try source.mailMessages(try parseMailQuery(args))
            let text = messages.isEmpty ? "No messages found." : messages.map { "- \($0.date) \($0.sender): \($0.subject) (id \($0.id))" }.joined(separator: "\n")
            return toolResult(text: text, structured: ["messages": .array(messages.map(mailJSON))])
        case "mail_read":
            try rejectUnknown(args, allowed: ["id"])
            let message = try source.mailMessage(id: try requireValue(try stringArgument(args, "id", maxLength: 500), "id"))
            return toolResult(text: "\(message.subject)\nFrom: \(message.sender)\nDate: \(message.date)\n\n\(message.body ?? "")", structured: ["message": mailJSON(message)])
        case "mail_create_draft":
            let draft = try parseMailDraft(args)
            _ = try source.createMailDraft(draft)
            return toolResult(text: "Opened a draft to \(draft.to.joined(separator: ", ")) in Mail. It was not sent.", structured: ["draft": .object(["to": .array(draft.to.map { .string($0) }), "subject": .string(draft.subject)])])
        case "messages_list_chats":
            try rejectUnknown(args, allowed: ["limit"])
            let chats = try source.chats(limit: try intArgument(args, "limit", range: 1...100, default: 20))
            let text = chats.isEmpty ? "No chats found." : chats.map { chat in
                let who = chat.name.isEmpty ? chat.participants.joined(separator: ", ") : chat.name
                let when = chat.lastMessageAt.map { formatISODateTime($0, timeZone: timeZone) } ?? "never"
                return "- \(who) (chat \(chat.id), last \(when))"
            }.joined(separator: "\n")
            return toolResult(text: text, structured: ["chats": .array(chats.map { chat in .object([
                "chat_id": .number(Double(chat.id)),
                "name": .string(chat.name),
                "participants": .array(chat.participants.map { .string($0) }),
                "last_message_at": optional(chat.lastMessageAt.map { formatISODateTime($0, timeZone: timeZone) }),
            ]) })])
        case "messages_read":
            try rejectUnknown(args, allowed: ["chat_id", "limit"])
            guard case .number(let raw)? = args["chat_id"], raw.rounded() == raw, raw > 0 else {
                throw HelperFailure(message: "'chat_id' must be a positive whole number.")
            }
            let messages = try source.chatMessages(chatId: Int64(raw), limit: try intArgument(args, "limit", range: 1...200, default: 50))
            let text = messages.isEmpty ? "No messages in this chat." : messages.map { message in
                let when = message.date.map { formatISODateTime($0, timeZone: timeZone) } ?? ""
                return "- \(when) \(message.fromMe ? "me" : message.sender): \(message.text)"
            }.joined(separator: "\n")
            return toolResult(text: text, structured: ["messages": .array(messages.map { message in .object([
                "from_me": .bool(message.fromMe),
                "sender": .string(message.sender),
                "date": optional(message.date.map { formatISODateTime($0, timeZone: timeZone) }),
                "text": .string(message.text),
            ]) })])
        case "messages_send":
            let draft = try parseMessageDraft(args)
            try source.sendMessage(draft)
            return toolResult(text: "Sent the message to \(draft.to).", structured: ["to": .string(draft.to)])
        case "maps_search":
            let places = try source.places(try parsePlaceQuery(args))
            let text = places.isEmpty ? "No places found." : places.map { "- \($0.name), \($0.address)" }.joined(separator: "\n")
            return toolResult(text: text, structured: ["places": .array(places.map { place in .object([
                "name": .string(place.name),
                "address": .string(place.address),
                "latitude": .number(place.latitude),
                "longitude": .number(place.longitude),
                "phone": optional(place.phone),
                "url": optional(place.url),
            ]) })])
        case "maps_directions_link":
            try rejectUnknown(args, allowed: ["to", "from", "mode"])
            let mode = try stringArgument(args, "mode", maxLength: 20) ?? "driving"
            guard ["driving", "walking", "transit"].contains(mode) else { throw HelperFailure(message: "'mode' must be driving, walking or transit.") }
            let link = mapsDirectionsLink(
                to: try requireValue(try stringArgument(args, "to", maxLength: 500), "to"),
                from: try stringArgument(args, "from", maxLength: 500),
                mode: mode
            )
            return toolResult(text: link, structured: ["url": .string(link)])
        case "music_now_playing":
            try rejectUnknown(args, allowed: [])
            let playing = try source.nowPlaying()
            let text = playing.title.map { "\(playing.state): \($0) — \(playing.artist ?? "") (\(playing.album ?? ""))" } ?? "Music is \(playing.state)."
            return toolResult(text: text, structured: ["state": .string(playing.state), "title": optional(playing.title), "artist": optional(playing.artist), "album": optional(playing.album)])
        case "music_control":
            try rejectUnknown(args, allowed: ["action"])
            guard let raw = try stringArgument(args, "action", maxLength: 20), let action = MusicAction(rawValue: raw) else {
                throw HelperFailure(message: "'action' must be play, pause, next or previous.")
            }
            try source.musicControl(action)
            return toolResult(text: "Music: \(action.rawValue).", structured: ["action": .string(action.rawValue)])
        case "shortcuts_list":
            try rejectUnknown(args, allowed: [])
            let names = try source.shortcuts()
            return toolResult(text: names.isEmpty ? "No shortcuts." : names.map { "- \($0)" }.joined(separator: "\n"), structured: ["shortcuts": .array(names.map { .string($0) })])
        case "shortcuts_run":
            try rejectUnknown(args, allowed: ["name", "input"])
            let shortcutName = try requireValue(try stringArgument(args, "name", maxLength: 200), "name")
            let result = try source.runShortcut(name: shortcutName, input: try stringArgument(args, "input", maxLength: 10_000))
            let output = String(result.output.prefix(maximumBodyCharacters))
            return toolResult(text: output.isEmpty ? "The shortcut “\(shortcutName)” finished with no output." : output, structured: ["name": .string(shortcutName), "output": .string(output)])
        default:
            throw HelperFailure(message: "Unknown tool: \(name)")
        }
    }
}
