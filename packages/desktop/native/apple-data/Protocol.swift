// Orvlet Apple data helper: MCP protocol, tool definitions, argument parsing and result
// formatting. Everything here is free of EventKit and Contacts calls so it can be unit tested on
// its own (see protocol-tests.swift) against a fake data source. The behavior is specified in
// specs/apple-connectors.md; keep the two in step.
//
// Transport: the agent runtime starts `orvlet-apple-data mcp --connectors <ids>` as a stdio MCP
// server. JSON-RPC 2.0 messages arrive on stdin and leave on stdout, one per line. Diagnostics go
// to stderr. There is no socket and no network listener.

import Foundation

let appleDataHelperVersion = "1.0.0"
let appleDataServerName = "orvlet-apple-data"
let modernMcpProtocolVersion = "2026-07-28"
let supportedMcpProtocolVersions = [modernMcpProtocolVersion, "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
let legacyMcpProtocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
let mcpProtocolVersionMetaKey = "io.modelcontextprotocol/protocolVersion"
let mcpMaxToolInputElements = 10_000
let mcpStaticListTtlMs = 300_000
let maximumEventRangeDays = 62
let maximumNotesCharacters = 1000

// MARK: - JSON value

enum JSONValue: Codable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let value): try container.encode(value)
        case .number(let value):
            if value.rounded() == value, abs(value) < 9_007_199_254_740_992 {
                try container.encode(Int64(value))
            } else {
                try container.encode(value)
            }
        case .string(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        }
    }

    var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }
}

// MARK: - Connectors and authorization

enum Connector: String, CaseIterable {
    case calendar, reminders, contacts, notes, mail, messages, maps, music, shortcuts

    var label: String {
        switch self {
        case .calendar: return "Calendar"
        case .reminders: return "Reminders"
        case .contacts: return "Contacts"
        case .notes: return "Notes"
        case .mail: return "Mail"
        case .messages: return "Messages"
        case .maps: return "Maps"
        case .music: return "Music"
        case .shortcuts: return "Shortcuts"
        }
    }
}

/// Apps the helper controls with Apple Events (macOS Automation permission, one per app).
enum AutomationTarget: String, CaseIterable {
    case notes = "com.apple.Notes"
    case mail = "com.apple.mail"
    case music = "com.apple.Music"
    case messages = "com.apple.MobileSMS"

    var label: String {
        switch self {
        case .notes: return "Notes"
        case .mail: return "Mail"
        case .music: return "Music"
        case .messages: return "Messages"
        }
    }
}

/// What a tool needs before it may run.
enum ToolPermission: Equatable {
    /// The EventKit or Contacts privacy permission of the connector.
    case privacy(Connector)
    /// Automation (Apple Events) permission for one app.
    case automation(AutomationTarget)
    /// Full Disk Access, which macOS never prompts for (reading ~/Library/Messages).
    case fullDiskAccess
    /// Nothing (Maps search, Shortcuts through the shortcuts command).
    case none
}

enum AuthorizationState: String {
    /// `unknown`: an Automation permission cannot be read while its app is not running.
    case notDetermined, granted, writeOnly, denied, restricted, unknown
}

struct HelperFailure: Error, Equatable {
    let message: String
}

/// Parses `--connectors calendar,reminders`. Unknown or empty lists are rejected.
func parseConnectors(_ value: String) throws -> [Connector] {
    let parts = value.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    if parts.isEmpty { throw HelperFailure(message: "No connector was given.") }
    var result: [Connector] = []
    for part in parts {
        guard let connector = Connector(rawValue: part) else {
            throw HelperFailure(message: "Unknown connector '\(part)'.")
        }
        if !result.contains(connector) { result.append(connector) }
    }
    return Connector.allCases.filter { result.contains($0) }
}

/// The English message a tool returns when its permission is missing.
func permissionMessage(_ permission: ToolPermission, _ state: AuthorizationState) -> String? {
    switch permission {
    case .none:
        return nil
    case .privacy(let connector):
        return authorizationMessage(connector, state)
    case .automation(let target):
        switch state {
        case .granted: return nil
        case .notDetermined, .writeOnly, .unknown:
            return "Orvlet has not been allowed to control \(target.label) yet. Open Settings → Connectors in Orvlet and choose Request access next to \(target.label)."
        case .denied:
            return "Orvlet is not allowed to control \(target.label). Allow it in System Settings → Privacy & Security → Automation → Orvlet, then restart the task."
        case .restricted:
            return "Controlling \(target.label) is restricted on this Mac (for example by a device management profile)."
        }
    case .fullDiskAccess:
        switch state {
        case .granted: return nil
        default:
            return "Reading Messages needs Full Disk Access for Orvlet, which also lets Orvlet read every other file on this Mac. If you want that, add Orvlet in System Settings → Privacy & Security → Full Disk Access (Settings → Connectors → Open System Settings), then restart Orvlet."
        }
    }
}

/// The English message a tool returns when its connector is not authorized.
func authorizationMessage(_ connector: Connector, _ state: AuthorizationState) -> String? {
    switch state {
    case .granted:
        return nil
    case .notDetermined:
        return "\(connector.label) access has not been granted to Orvlet. Open Settings → Connectors in Orvlet and choose Request access."
    case .writeOnly:
        return "Orvlet has add-only access to \(connector.label). Allow full access in System Settings → Privacy & Security → \(connector.label) (Settings → Connectors → Open System Settings)."
    case .denied:
        return "\(connector.label) access was denied. Allow Orvlet in System Settings → Privacy & Security → \(connector.label) (Settings → Connectors → Open System Settings), then restart the task."
    case .restricted:
        return "\(connector.label) access is restricted on this Mac (for example by a device management profile)."
    case .unknown:
        return "\(connector.label) access could not be checked. Open Settings → Connectors in Orvlet and choose Request access."
    }
}

// MARK: - Records

struct EventRecord: Equatable {
    let id: String
    let title: String
    let start: Date
    let end: Date
    let allDay: Bool
    let calendar: String
    let location: String?
    let notes: String?
    let url: String?
}

struct ReminderRecord: Equatable {
    let id: String
    let title: String
    let list: String
    let due: Date?
    let dueHasTime: Bool
    let completed: Bool
    let priority: Int
    let notes: String?
}

struct ContactRecord: Equatable {
    let id: String
    let name: String
    let organization: String?
    let jobTitle: String?
    let emails: [String]
    let phones: [String]
}

// MARK: - Queries

struct EventQuery: Equatable {
    let start: Date
    let end: Date
    let calendar: String?
    let text: String?
    let limit: Int
}

struct ReminderListQuery: Equatable {
    let list: String?
    let includeCompleted: Bool
    let dueBefore: Date?
    let limit: Int
}

struct ReminderDraft: Equatable {
    let title: String
    let list: String?
    let due: Date?
    let dueHasTime: Bool
    let notes: String?
    let priority: Int
}

struct ContactQuery: Equatable {
    let text: String
    let limit: Int
}

/// Where tools read and write. The real implementation uses EventKit and Contacts (main.swift).
protocol AppleDataSource {
    func authorization(_ connector: Connector) -> AuthorizationState
    /// The state of any tool permission; the default covers privacy connectors and `.none`.
    func permissionState(_ permission: ToolPermission) -> AuthorizationState
    func events(_ query: EventQuery) throws -> [EventRecord]
    func reminders(_ query: ReminderListQuery) throws -> [ReminderRecord]
    func createReminder(_ draft: ReminderDraft) throws -> ReminderRecord
    func contacts(_ query: ContactQuery) throws -> [ContactRecord]
    // App connectors (AppleApps.swift); defaults throw "not available".
    func notes(_ query: NoteQuery) throws -> [NoteRecord]
    func note(id: String) throws -> NoteRecord
    func createNote(_ draft: NoteDraft) throws -> NoteRecord
    func mailMessages(_ query: MailQuery) throws -> [MailRecord]
    func mailMessage(id: String) throws -> MailRecord
    func createMailDraft(_ draft: MailDraft) throws -> String
    func chats(limit: Int) throws -> [ChatRecord]
    func chatMessages(chatId: Int64, limit: Int) throws -> [ChatMessageRecord]
    func sendMessage(_ draft: MessageDraft) throws
    func places(_ query: PlaceQuery) throws -> [PlaceRecord]
    func nowPlaying() throws -> NowPlaying
    func musicControl(_ action: MusicAction) throws
    func shortcuts() throws -> [String]
    func runShortcut(name: String, input: String?) throws -> ShortcutRunResult
    func createEvent(_ draft: EventDraft) throws -> EventRecord
}

// MARK: - Dates

/// Parses an ISO 8601 date (`2026-09-25`) or date-time (with or without seconds and offset).
/// Date-times without an offset use `timeZone`.
func parseISODate(_ raw: String, timeZone: TimeZone) -> (date: Date, hasTime: Bool)? {
    let value = raw.trimmingCharacters(in: .whitespaces)
    if value.isEmpty || value.count > 40 { return nil }
    let posix = Locale(identifier: "en_US_POSIX")
    if value.count == 10 {
        let formatter = DateFormatter()
        formatter.locale = posix
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        formatter.isLenient = false
        if let date = formatter.date(from: value) { return (date, false) }
        return nil
    }
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime]
    if let date = iso.date(from: value) { return (date, true) }
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = iso.date(from: value) { return (date, true) }
    for format in ["yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd HH:mm"] {
        let formatter = DateFormatter()
        formatter.locale = posix
        formatter.timeZone = timeZone
        formatter.dateFormat = format
        formatter.isLenient = false
        if let date = formatter.date(from: value) { return (date, true) }
    }
    return nil
}

func formatISODateTime(_ date: Date, timeZone: TimeZone) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.timeZone = timeZone
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.string(from: date)
}

func formatISODay(_ date: Date, timeZone: TimeZone) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = timeZone
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter.string(from: date)
}

// MARK: - Argument parsing

func stringArgument(_ args: [String: JSONValue], _ key: String, maxLength: Int) throws -> String? {
    guard let value = args[key], value != .null else { return nil }
    guard case .string(let text) = value else { throw HelperFailure(message: "'\(key)' must be a string.") }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }
    if trimmed.count > maxLength { throw HelperFailure(message: "'\(key)' is longer than \(maxLength) characters.") }
    return trimmed
}

func intArgument(_ args: [String: JSONValue], _ key: String, range: ClosedRange<Int>, default fallback: Int) throws -> Int {
    guard let value = args[key], value != .null else { return fallback }
    guard case .number(let number) = value, number.rounded() == number else {
        throw HelperFailure(message: "'\(key)' must be a whole number.")
    }
    let integer = Int(number)
    if !range.contains(integer) {
        throw HelperFailure(message: "'\(key)' must be between \(range.lowerBound) and \(range.upperBound).")
    }
    return integer
}

func boolArgument(_ args: [String: JSONValue], _ key: String, default fallback: Bool) throws -> Bool {
    guard let value = args[key], value != .null else { return fallback }
    guard case .bool(let flag) = value else { throw HelperFailure(message: "'\(key)' must be true or false.") }
    return flag
}

func dateArgument(_ args: [String: JSONValue], _ key: String, timeZone: TimeZone) throws -> (date: Date, hasTime: Bool)? {
    guard let text = try stringArgument(args, key, maxLength: 40) else { return nil }
    guard let parsed = parseISODate(text, timeZone: timeZone) else {
        throw HelperFailure(message: "'\(key)' must be an ISO 8601 date (2026-09-25) or date-time (2026-09-25T14:30).")
    }
    return parsed
}

func rejectUnknown(_ args: [String: JSONValue], allowed: Set<String>) throws {
    for key in args.keys where !allowed.contains(key) {
        throw HelperFailure(message: "Unknown argument '\(key)'.")
    }
}

func parseEventQuery(_ args: [String: JSONValue], now: Date, timeZone: TimeZone) throws -> EventQuery {
    try rejectUnknown(args, allowed: ["start", "end", "calendar", "query", "limit"])
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone
    let startArgument = try dateArgument(args, "start", timeZone: timeZone)
    let start = startArgument?.date ?? calendar.startOfDay(for: now)
    let end: Date
    if let endArgument = try dateArgument(args, "end", timeZone: timeZone) {
        // A date-only end includes that whole day.
        end = endArgument.hasTime ? endArgument.date : calendar.date(byAdding: .day, value: 1, to: endArgument.date)!
    } else {
        end = calendar.date(byAdding: .day, value: 1, to: startArgument?.hasTime == true ? start : calendar.startOfDay(for: start))!
    }
    if end <= start { throw HelperFailure(message: "'end' must be after 'start'.") }
    if end.timeIntervalSince(start) > Double(maximumEventRangeDays) * 86_400 {
        throw HelperFailure(message: "The range can be at most \(maximumEventRangeDays) days.")
    }
    return EventQuery(
        start: start,
        end: end,
        calendar: try stringArgument(args, "calendar", maxLength: 200),
        text: try stringArgument(args, "query", maxLength: 200),
        limit: try intArgument(args, "limit", range: 1...200, default: 50)
    )
}

func parseReminderListQuery(_ args: [String: JSONValue], timeZone: TimeZone) throws -> ReminderListQuery {
    try rejectUnknown(args, allowed: ["list", "include_completed", "due_before", "limit"])
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone
    var dueBefore: Date?
    if let due = try dateArgument(args, "due_before", timeZone: timeZone) {
        dueBefore = due.hasTime ? due.date : calendar.date(byAdding: .day, value: 1, to: due.date)
    }
    return ReminderListQuery(
        list: try stringArgument(args, "list", maxLength: 200),
        includeCompleted: try boolArgument(args, "include_completed", default: false),
        dueBefore: dueBefore,
        limit: try intArgument(args, "limit", range: 1...200, default: 50)
    )
}

func parseReminderDraft(_ args: [String: JSONValue], timeZone: TimeZone) throws -> ReminderDraft {
    try rejectUnknown(args, allowed: ["title", "list", "due", "notes", "priority"])
    guard let title = try stringArgument(args, "title", maxLength: 500) else {
        throw HelperFailure(message: "'title' is required.")
    }
    let due = try dateArgument(args, "due", timeZone: timeZone)
    return ReminderDraft(
        title: title,
        list: try stringArgument(args, "list", maxLength: 200),
        due: due?.date,
        dueHasTime: due?.hasTime ?? false,
        notes: try stringArgument(args, "notes", maxLength: 4000),
        priority: try intArgument(args, "priority", range: 0...9, default: 0)
    )
}

func parseContactQuery(_ args: [String: JSONValue]) throws -> ContactQuery {
    try rejectUnknown(args, allowed: ["query", "limit"])
    guard let text = try stringArgument(args, "query", maxLength: 200) else {
        throw HelperFailure(message: "'query' is required.")
    }
    return ContactQuery(text: text, limit: try intArgument(args, "limit", range: 1...100, default: 20))
}

// MARK: - Tools

struct ToolDefinition {
    let name: String
    let connector: Connector
    let title: String
    let description: String
    let inputSchema: JSONValue
    let readOnly: Bool
    /// Absent: the connector's privacy permission.
    var permission: ToolPermission? = nil
    /// Absent: every tool that is not read-only is destructive.
    var destructive: Bool? = nil
    /// Reaches beyond this Mac (Maps search, sending a message, running a shortcut).
    var openWorld: Bool = false

    var effectivePermission: ToolPermission { permission ?? .privacy(connector) }
    var isDestructive: Bool { destructive ?? !readOnly }

    var json: JSONValue {
        .object([
            "name": .string(name),
            "title": .string(title),
            "description": .string(description),
            "inputSchema": inputSchema,
            "annotations": .object([
                "title": .string(title),
                "readOnlyHint": .bool(readOnly),
                "destructiveHint": .bool(isDestructive),
                "idempotentHint": .bool(readOnly),
                "openWorldHint": .bool(openWorld),
            ]),
        ])
    }
}

func schema(_ properties: [String: JSONValue], required: [String] = []) -> JSONValue {
    .object([
        "type": .string("object"),
        "properties": .object(properties),
        "required": .array(required.map { .string($0) }),
        "additionalProperties": .bool(false),
    ])
}

func prop(_ type: String, _ description: String, extra: [String: JSONValue] = [:]) -> JSONValue {
    var object: [String: JSONValue] = ["type": .string(type), "description": .string(description)]
    for (key, value) in extra { object[key] = value }
    return .object(object)
}

let coreToolDefinitions: [ToolDefinition] = [
    ToolDefinition(
        name: "calendar_list_events",
        connector: .calendar,
        title: "List calendar events",
        description: "List events from the user's calendars on this Mac between two dates (default: today). Returns title, start, end, calendar, location and notes.",
        inputSchema: schema([
            "start": prop("string", "Start as an ISO 8601 date (2026-09-25) or date-time. Default: start of today."),
            "end": prop("string", "End as an ISO 8601 date (inclusive day) or date-time. Default: one day after start. At most 62 days after start."),
            "calendar": prop("string", "Only events from calendars with this name."),
            "query": prop("string", "Only events whose title, location or notes contain this text."),
            "limit": prop("integer", "Maximum number of events (1-200, default 50).", extra: ["minimum": .number(1), "maximum": .number(200)]),
        ]),
        readOnly: true
    ),
    ToolDefinition(
        name: "reminders_list",
        connector: .reminders,
        title: "List reminders",
        description: "List reminders from the user's Reminders lists on this Mac. By default only incomplete reminders.",
        inputSchema: schema([
            "list": prop("string", "Only reminders in the list with this name."),
            "include_completed": prop("boolean", "Include completed reminders (default false)."),
            "due_before": prop("string", "Only reminders due before this ISO 8601 date (inclusive day) or date-time."),
            "limit": prop("integer", "Maximum number of reminders (1-200, default 50).", extra: ["minimum": .number(1), "maximum": .number(200)]),
        ]),
        readOnly: true
    ),
    ToolDefinition(
        name: "reminders_create",
        connector: .reminders,
        title: "Create a reminder",
        description: "Create one reminder in the user's Reminders on this Mac. Asks for approval unless the user allowed it.",
        inputSchema: schema([
            "title": prop("string", "Reminder title (1-500 characters)."),
            "list": prop("string", "Name of the Reminders list. Default: the user's default list."),
            "due": prop("string", "Due ISO 8601 date (2026-09-25) or date-time (2026-09-25T14:30)."),
            "notes": prop("string", "Notes (at most 4000 characters)."),
            "priority": prop("integer", "Priority 0 (none) to 9; 1 is highest.", extra: ["minimum": .number(0), "maximum": .number(9)]),
        ], required: ["title"]),
        readOnly: false
    ),
    ToolDefinition(
        name: "contacts_search",
        connector: .contacts,
        title: "Search contacts",
        description: "Search the user's contacts on this Mac by name, organization, email address or phone number. Returns names, organization, job title, email addresses and phone numbers.",
        inputSchema: schema([
            "query": prop("string", "Text to search for (1-200 characters)."),
            "limit": prop("integer", "Maximum number of contacts (1-100, default 20).", extra: ["minimum": .number(1), "maximum": .number(100)]),
        ], required: ["query"]),
        readOnly: true
    ),
]

/// Every tool, in connector order (Calendar, Reminders, Contacts, then the app connectors).
var allToolDefinitions: [ToolDefinition] {
    let tools = coreToolDefinitions + appToolDefinitions
    return Connector.allCases.flatMap { connector in tools.filter { $0.connector == connector } }
}

func toolDefinitions(for connectors: [Connector]) -> [ToolDefinition] {
    allToolDefinitions.filter { connectors.contains($0.connector) }
}

// MARK: - Result formatting

func truncatedNotes(_ notes: String?) -> String? {
    guard let notes = notes?.trimmingCharacters(in: .whitespacesAndNewlines), !notes.isEmpty else { return nil }
    if notes.count <= maximumNotesCharacters { return notes }
    return String(notes.prefix(maximumNotesCharacters)) + "…"
}

func optional(_ value: String?) -> JSONValue {
    if let value { return .string(value) }
    return .null
}

func eventJSON(_ event: EventRecord, timeZone: TimeZone) -> JSONValue {
    .object([
        "id": .string(event.id),
        "title": .string(event.title),
        "start": .string(event.allDay ? formatISODay(event.start, timeZone: timeZone) : formatISODateTime(event.start, timeZone: timeZone)),
        "end": .string(event.allDay ? formatISODay(event.end, timeZone: timeZone) : formatISODateTime(event.end, timeZone: timeZone)),
        "all_day": .bool(event.allDay),
        "calendar": .string(event.calendar),
        "location": optional(event.location),
        "notes": optional(truncatedNotes(event.notes)),
        "url": optional(event.url),
    ])
}

func reminderJSON(_ reminder: ReminderRecord, timeZone: TimeZone) -> JSONValue {
    var due: JSONValue = .null
    if let date = reminder.due {
        due = .string(reminder.dueHasTime ? formatISODateTime(date, timeZone: timeZone) : formatISODay(date, timeZone: timeZone))
    }
    return .object([
        "id": .string(reminder.id),
        "title": .string(reminder.title),
        "list": .string(reminder.list),
        "due": due,
        "completed": .bool(reminder.completed),
        "priority": .number(Double(reminder.priority)),
        "notes": optional(truncatedNotes(reminder.notes)),
    ])
}

func contactJSON(_ contact: ContactRecord) -> JSONValue {
    .object([
        "id": .string(contact.id),
        "name": .string(contact.name),
        "organization": optional(contact.organization),
        "job_title": optional(contact.jobTitle),
        "emails": .array(contact.emails.map { .string($0) }),
        "phones": .array(contact.phones.map { .string($0) }),
    ])
}

func describeEvents(_ events: [EventRecord], timeZone: TimeZone) -> String {
    if events.isEmpty { return "No events in this range." }
    return events.map { event in
        let when = event.allDay
            ? "\(formatISODay(event.start, timeZone: timeZone)) (all day)"
            : "\(formatISODateTime(event.start, timeZone: timeZone)) – \(formatISODateTime(event.end, timeZone: timeZone))"
        var line = "- \(when): \(event.title) [\(event.calendar)]"
        if let location = event.location, !location.isEmpty { line += " @ \(location)" }
        return line
    }.joined(separator: "\n")
}

func describeReminders(_ reminders: [ReminderRecord], timeZone: TimeZone) -> String {
    if reminders.isEmpty { return "No reminders found." }
    return reminders.map { reminder in
        var line = "- \(reminder.completed ? "[x]" : "[ ]") \(reminder.title) [\(reminder.list)]"
        if let due = reminder.due {
            line += " due \(reminder.dueHasTime ? formatISODateTime(due, timeZone: timeZone) : formatISODay(due, timeZone: timeZone))"
        }
        return line
    }.joined(separator: "\n")
}

func describeContacts(_ contacts: [ContactRecord]) -> String {
    if contacts.isEmpty { return "No contacts found." }
    return contacts.map { contact in
        var parts = [contact.name]
        if let organization = contact.organization, !organization.isEmpty { parts.append(organization) }
        if !contact.emails.isEmpty { parts.append(contact.emails.joined(separator: ", ")) }
        if !contact.phones.isEmpty { parts.append(contact.phones.joined(separator: ", ")) }
        return "- " + parts.joined(separator: " | ")
    }.joined(separator: "\n")
}

// MARK: - MCP server

struct IncomingMessage {
    let id: JSONValue?
    let method: String
    let params: JSONValue?
}

enum MessageParseError: Error, Equatable {
    case parse
    case invalid
}

func parseMessage(_ line: String) throws -> IncomingMessage {
    guard let data = line.data(using: .utf8),
          let value = try? JSONDecoder().decode(JSONValue.self, from: data) else {
        throw MessageParseError.parse
    }
    guard case .object(let object) = value, case .string(let method)? = object["method"] else {
        throw MessageParseError.invalid
    }
    return IncomingMessage(id: object["id"], method: method, params: object["params"])
}

private let lineEncoder: JSONEncoder = {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return encoder
}()

func encodeJSONLine(_ value: JSONValue) -> String {
    guard let data = try? lineEncoder.encode(value), let text = String(data: data, encoding: .utf8) else {
        return #"{"error":{"code":-32603,"message":"Response encoding failed."},"id":null,"jsonrpc":"2.0"}"#
    }
    return text
}

final class AppleDataMcpServer {
    let connectors: [Connector]
    let source: AppleDataSource
    let now: () -> Date
    let timeZone: TimeZone

    init(connectors: [Connector], source: AppleDataSource, now: @escaping () -> Date = Date.init, timeZone: TimeZone = .current) {
        self.connectors = connectors
        self.source = source
        self.now = now
        self.timeZone = timeZone
    }

    /// Handles one input line and returns the response line, or nil for notifications.
    func handle(line: String) -> String? {
        let message: IncomingMessage
        do {
            message = try parseMessage(line)
        } catch MessageParseError.parse {
            return errorLine(id: .null, code: -32700, message: "Parse error")
        } catch {
            return errorLine(id: .null, code: -32600, message: "Invalid request")
        }
        guard let id = message.id else { return nil }
        let metaVersion = extractMetaProtocolVersion(message.params)
        let isModern = message.method == "server/discover" || metaVersion != nil
        if isModern, let metaVersion, metaVersion != modernMcpProtocolVersion {
            return errorLine(
                id: id,
                code: -32022,
                message: "Unsupported MCP protocol version: \(metaVersion)",
                data: .object(["supportedVersions": .array(supportedMcpProtocolVersions.map { .string($0) })])
            )
        }
        switch message.method {
        case "server/discover":
            return resultLine(id: id, result: discoverResult(), modern: true)
        case "initialize":
            return resultLine(id: id, result: initializeResult(message.params))
        case "ping":
            return resultLine(id: id, result: .object([:]), modern: isModern)
        case "tools/list":
            var listObject: [String: JSONValue] = [
                "tools": .array(toolDefinitions(for: connectors).map(\.json)),
            ]
            if isModern {
                listObject["ttlMs"] = .number(Double(mcpStaticListTtlMs))
                listObject["cacheScope"] = .string("private")
            }
            return resultLine(id: id, result: .object(listObject), modern: isModern)
        case "tools/call":
            return callTool(id: id, params: message.params, modern: isModern)
        default:
            return errorLine(id: id, code: -32601, message: "Method not found: \(message.method)")
        }
    }

    private func extractMetaProtocolVersion(_ params: JSONValue?) -> String? {
        guard case .object(let object)? = params,
              case .object(let meta)? = object["_meta"] else { return nil }
        return meta[mcpProtocolVersionMetaKey]?.stringValue
    }

    private func discoverResult() -> JSONValue {
        .object([
            "ttlMs": .number(Double(mcpStaticListTtlMs)),
            "cacheScope": .string("private"),
            "supportedVersions": .array(supportedMcpProtocolVersions.map { .string($0) }),
            "capabilities": .object(["tools": .object(["listChanged": .bool(false)])]),
            "instructions": .string("Works with the user's \(connectors.map(\.label).joined(separator: ", ")) on this Mac. Dates use the Mac's time zone (\(timeZone.identifier))."),
            "_meta": .object([
                "io.modelcontextprotocol/serverInfo": .object([
                    "name": .string(appleDataServerName),
                    "version": .string(appleDataHelperVersion),
                ]),
            ]),
        ])
    }

    private func initializeResult(_ params: JSONValue?) -> JSONValue {
        var requested: String?
        if case .object(let object)? = params { requested = object["protocolVersion"]?.stringValue }
        let version = requested.flatMap { legacyMcpProtocolVersions.contains($0) ? $0 : nil } ?? legacyMcpProtocolVersions[0]
        return .object([
            "protocolVersion": .string(version),
            "capabilities": .object(["tools": .object(["listChanged": .bool(false)])]),
            "serverInfo": .object(["name": .string(appleDataServerName), "version": .string(appleDataHelperVersion)]),
            "instructions": .string("Works with the user's \(connectors.map(\.label).joined(separator: ", ")) on this Mac. Dates use the Mac's time zone (\(timeZone.identifier))."),
        ])
    }

    private func exceedsInputElements(_ value: JSONValue, limit: Int = mcpMaxToolInputElements) -> Bool {
        var count = 0
        var stack: [JSONValue] = [value]
        while let current = stack.popLast() {
            switch current {
            case .array(let items):
                for item in items {
                    count += 1
                    if count > limit { return true }
                    if case .array = item { stack.append(item) }
                    else if case .object = item { stack.append(item) }
                }
            case .object(let fields):
                for (_, child) in fields {
                    count += 1
                    if count > limit { return true }
                    if case .array = child { stack.append(child) }
                    else if case .object = child { stack.append(child) }
                }
            default:
                continue
            }
        }
        return false
    }

    private func callTool(id: JSONValue, params: JSONValue?, modern: Bool = false) -> String {
        guard case .object(let object)? = params, case .string(let name)? = object["name"] else {
            return errorLine(id: id, code: -32602, message: "tools/call needs a tool name.")
        }
        guard let tool = toolDefinitions(for: connectors).first(where: { $0.name == name }) else {
            return errorLine(id: id, code: -32602, message: "Unknown tool: \(name)")
        }
        var args: [String: JSONValue] = [:]
        if let raw = object["arguments"], raw != .null {
            if exceedsInputElements(raw) {
                return errorLine(id: id, code: -32602, message: "Invalid arguments for tool \(name): arguments contain more than the maximum of \(mcpMaxToolInputElements) elements")
            }
            guard case .object(let values) = raw else {
                return resultLine(id: id, result: toolError("Arguments must be an object."), modern: modern)
            }
            args = values
        }
        if let problem = permissionMessage(tool.effectivePermission, source.permissionState(tool.effectivePermission)) {
            return resultLine(id: id, result: toolError(problem), modern: modern)
        }
        do {
            return resultLine(id: id, result: try runTool(tool.name, args), modern: modern)
        } catch let failure as HelperFailure {
            return resultLine(id: id, result: toolError(failure.message), modern: modern)
        } catch {
            return resultLine(id: id, result: toolError("The request failed: \(error.localizedDescription)"), modern: modern)
        }
    }

    private func runTool(_ name: String, _ args: [String: JSONValue]) throws -> JSONValue {
        switch name {
        case "calendar_list_events":
            let query = try parseEventQuery(args, now: now(), timeZone: timeZone)
            let events = try source.events(query)
            return toolResult(text: describeEvents(events, timeZone: timeZone), structured: [
                "range": .object([
                    "start": .string(formatISODateTime(query.start, timeZone: timeZone)),
                    "end": .string(formatISODateTime(query.end, timeZone: timeZone)),
                ]),
                "events": .array(events.map { eventJSON($0, timeZone: timeZone) }),
            ])
        case "reminders_list":
            let reminders = try source.reminders(try parseReminderListQuery(args, timeZone: timeZone))
            return toolResult(text: describeReminders(reminders, timeZone: timeZone), structured: [
                "reminders": .array(reminders.map { reminderJSON($0, timeZone: timeZone) }),
            ])
        case "reminders_create":
            let reminder = try source.createReminder(try parseReminderDraft(args, timeZone: timeZone))
            return toolResult(text: "Created reminder “\(reminder.title)” in \(reminder.list).", structured: [
                "reminder": reminderJSON(reminder, timeZone: timeZone),
            ])
        case "contacts_search":
            let contacts = try source.contacts(try parseContactQuery(args))
            return toolResult(text: describeContacts(contacts), structured: [
                "contacts": .array(contacts.map(contactJSON)),
            ])
        default:
            return try runAppTool(name, args)
        }
    }

    func toolResult(text: String, structured: [String: JSONValue]) -> JSONValue {
        .object([
            "content": .array([.object(["type": .string("text"), "text": .string(text)])]),
            "structuredContent": .object(structured),
            "isError": .bool(false),
        ])
    }

    func toolError(_ message: String) -> JSONValue {
        .object([
            "content": .array([.object(["type": .string("text"), "text": .string(message)])]),
            "isError": .bool(true),
        ])
    }

    private func resultLine(id: JSONValue, result: JSONValue, modern: Bool = false) -> String {
        let payload: JSONValue
        if modern, case .object(var fields) = result {
            fields["resultType"] = .string("complete")
            payload = .object(fields)
        } else {
            payload = result
        }
        return encodeJSONLine(.object(["jsonrpc": .string("2.0"), "id": id, "result": payload]))
    }

    private func errorLine(id: JSONValue, code: Int, message: String, data: JSONValue? = nil) -> String {
        var errorObject: [String: JSONValue] = [
            "code": .number(Double(code)),
            "message": .string(message),
        ]
        if let data {
            errorObject["data"] = data
        }
        return encodeJSONLine(.object([
            "jsonrpc": .string("2.0"),
            "id": id,
            "error": .object(errorObject),
        ]))
    }
}

/// The JSON line printed by `status` and `request`.
func statusLine(_ states: [Connector: AuthorizationState], extra: [String: AuthorizationState] = [:]) -> String {
    var object: [String: JSONValue] = extra.mapValues { .string($0.rawValue) }
    for connector in Connector.allCases {
        object[connector.rawValue] = .string((states[connector] ?? .notDetermined).rawValue)
    }
    return encodeJSONLine(.object(object))
}
