import Foundation

@main
struct MeetingCalendarTests {
    static func main() throws {
        let start = 1_791_388_800_000.0
        let valid = "{\"start\":\(start),\"end\":\(start + 86_400_000),\"calendarIds\":[\"google\",\"exchange\"]}"
        let parsed = try MeetingCalendarQuery.parse(valid)
        precondition(parsed.calendarIds == ["google", "exchange"])
        for invalid in ["{}", "{\"start\":10,\"end\":9,\"calendarIds\":[]}",
                        "{\"start\":0,\"end\":99999999999,\"calendarIds\":[]}",
                        "{\"start\":0,\"end\":1000,\"calendarIds\":[\"\"]}"] {
            do { _ = try MeetingCalendarQuery.parse(invalid); fatalError("An invalid request was accepted") }
            catch { }
        }
        let original = Date(timeIntervalSince1970: start / 1000)
        precondition(meetingOccurrenceIdentifier(repeating: false, originalDate: original).isEmpty)
        precondition(meetingOccurrenceIdentifier(repeating: true, originalDate: original) == "1791388800000")
        precondition(meetingOccurrenceIdentifier(repeating: true, originalDate: original.addingTimeInterval(86_400)) != meetingOccurrenceIdentifier(repeating: true, originalDate: original))
        print("Meeting calendar native protocol: 8 assertions passed; no calendar store or permissions accessed.")
    }
}
