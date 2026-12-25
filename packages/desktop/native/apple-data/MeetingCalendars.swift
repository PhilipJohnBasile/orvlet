import EventKit
import Foundation

struct MeetingCalendarQuery: Decodable {
    let start: Double
    let end: Double
    let calendarIds: [String]

    static func parse(_ text: String) throws -> MeetingCalendarQuery {
        guard text.utf8.count <= 200_000, let data = text.data(using: .utf8) else {
            throw HelperFailure(message: "The calendar request is too large.")
        }
        let query = try JSONDecoder().decode(MeetingCalendarQuery.self, from: data)
        guard query.start.isFinite, query.end.isFinite, query.start >= 0,
              query.end > query.start, query.end - query.start <= 62 * 86_400_000,
              query.end <= 8_640_000_000_000_000, query.calendarIds.count <= 64,
              query.calendarIds.allSatisfy({ !$0.isEmpty && $0.utf16.count <= 2048 }) else {
            throw HelperFailure(message: "Choose at most 64 calendars and a date range of at most 62 days.")
        }
        return query
    }
}

/// EventKit uses one external ID for an entire recurring series; keep its original occurrence.
func meetingOccurrenceIdentifier(repeating: Bool, originalDate: Date?) -> String {
    guard repeating, let originalDate else { return "" }
    return String(Int64((originalDate.timeIntervalSince1970 * 1000).rounded()))
}

private func boundedCalendarText(_ text: String?, _ limit: Int) -> String {
    String(decoding: Array((text ?? "").utf16.prefix(limit)), as: UTF16.self)
}

private func meetingSourceType(_ type: EKSourceType) -> String {
    switch type {
    case .local: return "local"
    case .exchange: return "exchange"
    case .calDAV: return "caldav"
    case .subscribed: return "subscription"
    default: return "other"
    }
}

/// One local-store snapshot, without permission prompts, upstream refresh, attendee data or writes.
func meetingCalendarSnapshot(_ query: MeetingCalendarQuery) throws -> [String: Any] {
    guard EKEventStore.authorizationStatus(for: .event) == .fullAccess else {
        throw HelperFailure(message: "Calendar access has not been granted. Connect calendars in Meetings and allow Calendar access in System Settings.")
    }
    let store = EKEventStore()
    let calendars = store.calendars(for: .event)
    guard calendars.count <= 512 else { throw HelperFailure(message: "Too many calendars are connected to this Mac.") }
    let selectedIds = Set(query.calendarIds)
    let selected = calendars.filter { selectedIds.contains($0.calendarIdentifier) }
    let calendarRows: [[String: Any]] = calendars.map { calendar in
        ["id": calendar.calendarIdentifier, "title": boundedCalendarText(calendar.title, 500),
         "sourceId": calendar.source.sourceIdentifier, "sourceName": boundedCalendarText(calendar.source.title, 500),
         "sourceType": meetingSourceType(calendar.source.sourceType)]
    }.sorted { ($0["sourceName"] as? String ?? "", $0["title"] as? String ?? "") < ($1["sourceName"] as? String ?? "", $1["title"] as? String ?? "") }
    var rows: [[String: Any]] = []
    var truncated = false
    if !selected.isEmpty {
        let start = Date(timeIntervalSince1970: query.start / 1000)
        let end = Date(timeIntervalSince1970: query.end / 1000)
        let predicate = store.predicateForEvents(withStart: start, end: end, calendars: selected)
        store.enumerateEvents(matching: predicate) { event, stop in
            guard rows.count < 500 else { truncated = true; stop.pointee = true; return }
            guard let calendar = event.calendar else { return }
            let external = event.calendarItemExternalIdentifier
            let eventId = (external?.isEmpty == false ? "external:\(external!)" : "local:\(event.calendarItemIdentifier)")
            let occurrence = meetingOccurrenceIdentifier(repeating: event.hasRecurrenceRules || event.isDetached, originalDate: event.occurrenceDate)
            rows.append([
                "calendarId": calendar.calendarIdentifier, "calendarName": boundedCalendarText(calendar.title, 500),
                "sourceId": calendar.source.sourceIdentifier, "sourceName": boundedCalendarText(calendar.source.title, 500),
                "eventId": eventId, "occurrence": occurrence, "title": boundedCalendarText(event.title, 500),
                "start": Int64((event.startDate.timeIntervalSince1970 * 1000).rounded()),
                "end": Int64((event.endDate.timeIntervalSince1970 * 1000).rounded()),
                "allDay": event.isAllDay, "timeZone": event.timeZone?.identifier ?? TimeZone.current.identifier,
                "location": boundedCalendarText(event.location, 2000), "url": boundedCalendarText(event.url?.absoluteString, 4096),
                "status": event.status == .canceled ? "cancelled" : (event.status == .tentative ? "tentative" : "confirmed"),
            ])
        }
    }
    rows.sort { ($0["start"] as? Int64 ?? 0) < ($1["start"] as? Int64 ?? 0) }
    return ["calendars": calendarRows, "events": rows, "start": query.start, "end": query.end,
            "fetchedAt": Int64((Date().timeIntervalSince1970 * 1000).rounded()), "truncated": truncated]
}
