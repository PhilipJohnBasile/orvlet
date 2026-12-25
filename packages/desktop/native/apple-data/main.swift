// Orvlet Apple data helper: EventKit and Contacts access and the command-line entry point.
// See Protocol.swift for the MCP protocol and specs/apple-connectors.md for the behavior.
//
//   orvlet-apple-data status                       print the privacy state of every connector
//   orvlet-apple-data request <connector>          show the macOS prompt for one connector
//   orvlet-apple-data mcp --connectors <ids>       run the stdio MCP server
//
// The MCP server never asks for permission; only `request`, run by Orvlet when the user presses
// Request access in Settings → Connectors, does.

import AppKit
import ApplicationServices
import Contacts
import EventKit
import Foundation
import MapKit

func writeLine(_ line: String) {
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

func writeDiagnostic(_ message: String) {
    FileHandle.standardError.write(Data(("[orvlet-apple-data] " + message + "\n").utf8))
}

// MARK: - Authorization

func eventKitState(_ status: EKAuthorizationStatus) -> AuthorizationState {
    switch status {
    case .notDetermined: return .notDetermined
    case .restricted: return .restricted
    case .denied: return .denied
    case .fullAccess: return .granted
    case .writeOnly: return .writeOnly
    @unknown default: return .denied
    }
}

func contactsState(_ status: CNAuthorizationStatus) -> AuthorizationState {
    switch status {
    case .notDetermined: return .notDetermined
    case .restricted: return .restricted
    case .denied: return .denied
    case .authorized: return .granted
    @unknown default: return .granted
    }
}

// MARK: - Automation (Apple Events) permission

func isRunning(_ target: AutomationTarget) -> Bool {
    !NSRunningApplication.runningApplications(withBundleIdentifier: target.rawValue).isEmpty
}

/// Reads (or, with `ask`, requests) the Automation permission for one app. macOS can only answer
/// while the app runs; otherwise the state is `unknown`.
func automationState(_ target: AutomationTarget, ask: Bool) -> AuthorizationState {
    if !isRunning(target) { return .unknown }
    var address = AEAddressDesc()
    let created = target.rawValue.withCString { pointer in
        AECreateDesc(DescType(typeApplicationBundleID), pointer, strlen(pointer), &address)
    }
    guard created == noErr else { return .unknown }
    defer { AEDisposeDesc(&address) }
    let status = AEDeterminePermissionToAutomateTarget(&address, AEEventClass(typeWildCard), AEEventID(typeWildCard), ask)
    switch status {
    case noErr: return .granted
    case OSStatus(errAEEventNotPermitted): return .denied
    case OSStatus(errAEEventWouldRequireUserConsent): return .notDetermined
    default: return .unknown
    }
}

/// Starts the app hidden and in the background (as `open -gj` would) and waits until it runs.
func launchHidden(_ target: AutomationTarget) -> Bool {
    if isRunning(target) { return true }
    guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: target.rawValue) else { return false }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = false
    configuration.hides = true
    configuration.addsToRecentItems = false
    _ = waitForCompletion(timeout: 15) { done in
        NSWorkspace.shared.openApplication(at: url, configuration: configuration) { _, _ in done() }
    }
    let deadline = Date().addingTimeInterval(10)
    while Date() < deadline {
        if isRunning(target) { return true }
        Thread.sleep(forTimeInterval: 0.1)
    }
    return isRunning(target)
}

func automationTarget(for connector: Connector) -> AutomationTarget? {
    switch connector {
    case .notes: return .notes
    case .mail: return .mail
    case .music: return .music
    case .messages: return .messages
    default: return nil
    }
}

func currentState(_ connector: Connector) -> AuthorizationState {
    switch connector {
    case .calendar: return eventKitState(EKEventStore.authorizationStatus(for: .event))
    case .reminders: return eventKitState(EKEventStore.authorizationStatus(for: .reminder))
    case .contacts: return contactsState(CNContactStore.authorizationStatus(for: .contacts))
    case .notes: return automationState(.notes, ask: false)
    case .mail: return automationState(.mail, ask: false)
    case .music: return automationState(.music, ask: false)
    // Reading needs Full Disk Access (no prompt exists); sending needs Automation for Messages.
    case .messages: return MessagesStore(path: MessagesStore.defaultPath).access() == .readable ? .granted : .denied
    case .maps, .shortcuts: return .granted
    }
}

func allStates() -> [Connector: AuthorizationState] {
    var states: [Connector: AuthorizationState] = [:]
    for connector in Connector.allCases { states[connector] = currentState(connector) }
    return states
}

/// Waits for an asynchronous completion while keeping the main run loop responsive.
func waitForCompletion(timeout: TimeInterval, _ start: (@escaping () -> Void) -> Void) -> Bool {
    let lock = NSLock()
    var finished = false
    start {
        lock.lock()
        finished = true
        lock.unlock()
    }
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        lock.lock()
        let done = finished
        lock.unlock()
        if done { return true }
        if Thread.isMainThread {
            RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.05))
        } else {
            Thread.sleep(forTimeInterval: 0.02)
        }
    }
    return false
}

func requestAccess(_ connector: Connector) {
    if let target = automationTarget(for: connector) {
        // Only on the user's Request access click: start the app hidden, then let macOS ask.
        if launchHidden(target) { _ = automationState(target, ask: true) }
        return
    }
    if connector == .maps || connector == .shortcuts { return }
    let store = EKEventStore()
    let contactStore = CNContactStore()
    _ = waitForCompletion(timeout: 300) { done in
        switch connector {
        case .calendar:
            store.requestFullAccessToEvents { _, error in
                if let error { writeDiagnostic("calendar request: \(error.localizedDescription)") }
                done()
            }
        case .reminders:
            store.requestFullAccessToReminders { _, error in
                if let error { writeDiagnostic("reminders request: \(error.localizedDescription)") }
                done()
            }
        case .contacts:
            contactStore.requestAccess(for: .contacts) { _, error in
                if let error { writeDiagnostic("contacts request: \(error.localizedDescription)") }
                done()
            }
        default:
            done()
        }
    }
}

// MARK: - Data source

final class SystemAppleDataSource: AppleDataSource {
    private let eventStore = EKEventStore()
    private let contactStore = CNContactStore()

    func authorization(_ connector: Connector) -> AuthorizationState {
        currentState(connector)
    }

    func permissionState(_ permission: ToolPermission) -> AuthorizationState {
        switch permission {
        case .privacy(let connector): return currentState(connector)
        case .none: return .granted
        case .fullDiskAccess: return messagesStore.access() == .readable ? .granted : .denied
        case .automation(let target):
            // A tool call may start the app (hidden); it never shows the permission prompt.
            if !launchHidden(target) { return .unknown }
            return automationState(target, ask: false)
        }
    }

    private let messagesStore = MessagesStore(path: MessagesStore.defaultPath)

    private func runAppleScript(_ source: String, target: AutomationTarget? = nil) throws -> String {
        var output: String?
        var failure: HelperFailure?
        let work = {
            var error: NSDictionary?
            guard let script = NSAppleScript(source: source) else {
                failure = HelperFailure(message: "The script could not be prepared.")
                return
            }
            let result = script.executeAndReturnError(&error)
            if let error {
                failure = appleScriptFailure(
                    message: error[NSAppleScript.errorMessage] as? String,
                    number: (error[NSAppleScript.errorNumber] as? NSNumber)?.intValue,
                    target: target
                )
            } else {
                output = result.stringValue ?? ""
            }
        }
        if Thread.isMainThread { work() } else { DispatchQueue.main.sync(execute: work) }
        if let failure { throw failure }
        return output ?? ""
    }

    func notes(_ query: NoteQuery) throws -> [NoteRecord] {
        try parseNoteRecords(try runAppleScript(notesSearchScript(query)))
    }

    func note(id: String) throws -> NoteRecord {
        guard let note = try parseNoteRecords(try runAppleScript(noteReadScript(id: id))).first else {
            throw HelperFailure(message: "No note with this id.")
        }
        return note
    }

    func createNote(_ draft: NoteDraft) throws -> NoteRecord {
        guard let note = try parseNoteRecords(try runAppleScript(noteCreateScript(draft))).first else {
            throw HelperFailure(message: "Notes did not confirm the new note.")
        }
        return note
    }

    func mailMessages(_ query: MailQuery) throws -> [MailRecord] {
        try parseMailRecords(try runAppleScript(mailSearchScript(query), target: .mail))
    }

    func mailMessage(id: String) throws -> MailRecord {
        guard let message = try parseMailRecords(try runAppleScript(mailReadScript(id: id), target: .mail)).first else {
            throw HelperFailure(message: "No inbox message with this id.")
        }
        return message
    }

    func createMailDraft(_ draft: MailDraft) throws -> String {
        try runAppleScript(mailDraftScript(draft), target: .mail)
    }

    func chats(limit: Int) throws -> [ChatRecord] {
        try messagesStore.chats(limit: limit)
    }

    func chatMessages(chatId: Int64, limit: Int) throws -> [ChatMessageRecord] {
        try messagesStore.messages(chatId: chatId, limit: limit)
    }

    func sendMessage(_ draft: MessageDraft) throws {
        _ = try runAppleScript(messageSendScript(draft))
    }

    func nowPlaying() throws -> NowPlaying {
        try parseNowPlaying(try runAppleScript(musicNowPlayingScript))
    }

    func musicControl(_ action: MusicAction) throws {
        _ = try runAppleScript(musicControlScript(action))
    }

    func places(_ query: PlaceQuery) throws -> [PlaceRecord] {
        let request = MKLocalSearch.Request()
        request.naturalLanguageQuery = query.text
        if let near = query.near {
            request.region = MKCoordinateRegion(
                center: CLLocationCoordinate2D(latitude: near.latitude, longitude: near.longitude),
                latitudinalMeters: 20_000,
                longitudinalMeters: 20_000
            )
        }
        var items: [MKMapItem] = []
        var failure: Error?
        let finished = waitForCompletion(timeout: 20) { done in
            DispatchQueue.main.async {
                MKLocalSearch(request: request).start { response, error in
                    items = response?.mapItems ?? []
                    failure = error
                    done()
                }
            }
        }
        if !finished { throw HelperFailure(message: "Apple Maps did not answer in time.") }
        if let failure, items.isEmpty { throw HelperFailure(message: "Apple Maps search failed: \(failure.localizedDescription)") }
        return items.prefix(query.limit).map { item in
            let mark = item.placemark
            let address = [mark.subThoroughfare, mark.thoroughfare, mark.locality, mark.administrativeArea, mark.postalCode, mark.country]
                .compactMap { $0 }
                .joined(separator: " ")
            return PlaceRecord(
                name: item.name ?? address,
                address: address,
                latitude: mark.coordinate.latitude,
                longitude: mark.coordinate.longitude,
                phone: item.phoneNumber,
                url: item.url?.absoluteString
            )
        }
    }

    private func runShortcutsCommand(_ arguments: [String], timeout: TimeInterval) throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/shortcuts")
        process.arguments = arguments
        let out = Pipe()
        let err = Pipe()
        process.standardOutput = out
        process.standardError = err
        process.standardInput = FileHandle.nullDevice
        try process.run()
        let deadline = Date().addingTimeInterval(timeout)
        while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
        if process.isRunning {
            process.terminate()
            throw HelperFailure(message: "The shortcut did not finish within \(Int(timeout)) seconds.")
        }
        let output = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        if process.terminationStatus != 0 {
            let message = String(data: err.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            throw HelperFailure(message: "shortcuts failed: \(message.trimmingCharacters(in: .whitespacesAndNewlines).prefix(500))")
        }
        return output
    }

    func shortcuts() throws -> [String] {
        parseShortcutList(try runShortcutsCommand(["list"], timeout: 30))
    }

    func runShortcut(name: String, input: String?) throws -> ShortcutRunResult {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-shortcut-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: folder) }
        let outputFile = folder.appendingPathComponent("output.txt")
        var arguments = ["run", "--output-path", outputFile.path, "--output-type", "public.plain-text"]
        if let input {
            let inputFile = folder.appendingPathComponent("input.txt")
            try input.write(to: inputFile, atomically: true, encoding: .utf8)
            arguments += ["--input-path", inputFile.path]
        }
        // The name last, after "--", so a name starting with "-" is never read as an option.
        arguments += ["--", name]
        _ = try runShortcutsCommand(arguments, timeout: 300)
        let output = (try? String(contentsOf: outputFile, encoding: .utf8)) ?? ""
        return ShortcutRunResult(output: output)
    }

    func createEvent(_ draft: EventDraft) throws -> EventRecord {
        let event = EKEvent(eventStore: eventStore)
        event.title = draft.title
        event.startDate = draft.start
        event.endDate = draft.end
        event.isAllDay = draft.allDay
        event.location = draft.location
        event.notes = draft.notes
        if let name = draft.calendar {
            guard let calendar = try matchingCalendars(name, for: .event)?.first(where: { $0.allowsContentModifications }) else {
                throw HelperFailure(message: "The calendar '\(name)' cannot be changed.")
            }
            event.calendar = calendar
        } else if let calendar = eventStore.defaultCalendarForNewEvents {
            event.calendar = calendar
        } else {
            throw HelperFailure(message: "There is no default calendar.")
        }
        do {
            try eventStore.save(event, span: .thisEvent, commit: true)
        } catch {
            throw HelperFailure(message: "The event could not be saved: \(error.localizedDescription)")
        }
        return EventRecord(
            id: event.calendarItemIdentifier,
            title: event.title ?? draft.title,
            start: event.startDate,
            end: event.endDate,
            allDay: event.isAllDay,
            calendar: event.calendar?.title ?? "",
            location: event.location,
            notes: event.notes,
            url: nil
        )
    }

    private func matchingCalendars(_ name: String?, for entity: EKEntityType) throws -> [EKCalendar]? {
        guard let name else { return nil }
        let calendars = eventStore.calendars(for: entity).filter {
            $0.title.compare(name, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
        }
        if calendars.isEmpty {
            let available = eventStore.calendars(for: entity).map(\.title).sorted().joined(separator: ", ")
            let kind = entity == .event ? "calendar" : "Reminders list"
            throw HelperFailure(message: "No \(kind) named '\(name)'. Available: \(available)")
        }
        return calendars
    }

    func events(_ query: EventQuery) throws -> [EventRecord] {
        let calendars = try matchingCalendars(query.calendar, for: .event)
        let predicate = eventStore.predicateForEvents(withStart: query.start, end: query.end, calendars: calendars)
        let needle = query.text?.lowercased()
        return eventStore.events(matching: predicate)
            .filter { event in
                guard let needle else { return true }
                return [event.title, event.location, event.notes].contains { $0?.lowercased().contains(needle) == true }
            }
            .sorted { $0.startDate < $1.startDate }
            .prefix(query.limit)
            .map { event in
                EventRecord(
                    id: event.calendarItemIdentifier,
                    title: event.title ?? "(no title)",
                    start: event.startDate,
                    end: event.endDate,
                    allDay: event.isAllDay,
                    calendar: event.calendar?.title ?? "",
                    location: event.location,
                    notes: event.notes,
                    url: event.url?.absoluteString
                )
            }
    }

    private func reminderRecord(_ reminder: EKReminder) -> ReminderRecord {
        let components = reminder.dueDateComponents
        let dueDate = components.flatMap { Calendar.current.date(from: $0) }
        return ReminderRecord(
            id: reminder.calendarItemIdentifier,
            title: reminder.title ?? "(no title)",
            list: reminder.calendar?.title ?? "",
            due: dueDate,
            dueHasTime: components?.hour != nil,
            completed: reminder.isCompleted,
            priority: reminder.priority,
            notes: reminder.notes
        )
    }

    func reminders(_ query: ReminderListQuery) throws -> [ReminderRecord] {
        let calendars = try matchingCalendars(query.list, for: .reminder)
        let predicate = query.includeCompleted
            ? eventStore.predicateForReminders(in: calendars)
            : eventStore.predicateForIncompleteReminders(withDueDateStarting: nil, ending: query.dueBefore, calendars: calendars)
        var fetched: [EKReminder] = []
        let finished = waitForCompletion(timeout: 20) { done in
            self.eventStore.fetchReminders(matching: predicate) { reminders in
                fetched = reminders ?? []
                done()
            }
        }
        if !finished { throw HelperFailure(message: "Reminders did not answer in time.") }
        var records = fetched.map(reminderRecord)
        if query.includeCompleted, let dueBefore = query.dueBefore {
            records = records.filter { ($0.due ?? .distantFuture) < dueBefore }
        }
        return records
            .sorted { ($0.due ?? .distantFuture, $0.title) < ($1.due ?? .distantFuture, $1.title) }
            .prefix(query.limit)
            .map { $0 }
    }

    func createReminder(_ draft: ReminderDraft) throws -> ReminderRecord {
        let reminder = EKReminder(eventStore: eventStore)
        reminder.title = draft.title
        if let list = draft.list {
            guard let calendar = try matchingCalendars(list, for: .reminder)?.first(where: { $0.allowsContentModifications }) else {
                throw HelperFailure(message: "The Reminders list '\(list)' cannot be changed.")
            }
            reminder.calendar = calendar
        } else if let calendar = eventStore.defaultCalendarForNewReminders() {
            reminder.calendar = calendar
        } else {
            throw HelperFailure(message: "There is no default Reminders list.")
        }
        reminder.notes = draft.notes
        reminder.priority = draft.priority
        if let due = draft.due {
            let units: Set<Calendar.Component> = draft.dueHasTime
                ? [.year, .month, .day, .hour, .minute, .timeZone]
                : [.year, .month, .day]
            reminder.dueDateComponents = Calendar.current.dateComponents(units, from: due)
        }
        do {
            try eventStore.save(reminder, commit: true)
        } catch {
            throw HelperFailure(message: "The reminder could not be saved: \(error.localizedDescription)")
        }
        return reminderRecord(reminder)
    }

    func contacts(_ query: ContactQuery) throws -> [ContactRecord] {
        let keys: [CNKeyDescriptor] = [
            CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
            CNContactIdentifierKey as CNKeyDescriptor,
            CNContactOrganizationNameKey as CNKeyDescriptor,
            CNContactJobTitleKey as CNKeyDescriptor,
            CNContactEmailAddressesKey as CNKeyDescriptor,
            CNContactPhoneNumbersKey as CNKeyDescriptor,
        ]
        let needle = query.text.lowercased()
        let digits = query.text.filter(\.isNumber)
        var results: [ContactRecord] = []
        let request = CNContactFetchRequest(keysToFetch: keys)
        request.sortOrder = .userDefault
        try contactStore.enumerateContacts(with: request) { contact, stop in
            let name = CNContactFormatter.string(from: contact, style: .fullName) ?? ""
            let emails = contact.emailAddresses.map { String($0.value) }
            let phones = contact.phoneNumbers.map { $0.value.stringValue }
            let matches = name.lowercased().contains(needle)
                || contact.organizationName.lowercased().contains(needle)
                || emails.contains { $0.lowercased().contains(needle) }
                || (digits.count >= 3 && phones.contains { $0.filter(\.isNumber).contains(digits) })
            guard matches else { return }
            results.append(ContactRecord(
                id: contact.identifier,
                name: name.isEmpty ? (contact.organizationName.isEmpty ? "(no name)" : contact.organizationName) : name,
                organization: contact.organizationName.isEmpty ? nil : contact.organizationName,
                jobTitle: contact.jobTitle.isEmpty ? nil : contact.jobTitle,
                emails: emails,
                phones: phones
            ))
            if results.count >= query.limit { stop.pointee = true }
        }
        return results
    }
}

// MARK: - Entry point

func runMcpServer(connectors: [Connector]) {
    let server = AppleDataMcpServer(connectors: connectors, source: SystemAppleDataSource())
    let thread = Thread {
        while let line = readLine(strippingNewline: true) {
            if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            if let response = server.handle(line: line) { writeLine(response) }
        }
        exit(0)
    }
    thread.name = "apple-data-mcp"
    thread.start()
    RunLoop.main.run()
}

func usage() -> Never {
    writeDiagnostic("usage: orvlet-apple-data status | request <connector> | mcp --connectors <ids>")
    exit(64)
}

signal(SIGPIPE, SIG_IGN)
let arguments = Array(CommandLine.arguments.dropFirst())
switch arguments.first {
case "status":
    writeLine(statusLine(allStates(), extra: ["messages_send": automationState(.messages, ask: false)]))
case "request":
    guard arguments.count == 2, let connector = Connector(rawValue: arguments[1]) else { usage() }
    requestAccess(connector)
    writeLine(statusLine(allStates(), extra: ["messages_send": automationState(.messages, ask: false)]))
case "mcp":
    guard arguments.count == 3, arguments[1] == "--connectors" else { usage() }
    do {
        runMcpServer(connectors: try parseConnectors(arguments[2]))
    } catch let failure as HelperFailure {
        writeDiagnostic(failure.message)
        exit(64)
    }
case "meeting-calendars":
    guard arguments.count == 2 else { usage() }
    do {
        let result = try meetingCalendarSnapshot(MeetingCalendarQuery.parse(arguments[1]))
        let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
        writeLine(String(decoding: data, as: UTF8.self))
    } catch {
        writeDiagnostic("Calendar snapshot unavailable. Check Calendar access and the selected date range.")
        exit(1)
    }
case "--version":
    writeLine(appleDataHelperVersion)
default:
    usage()
}
