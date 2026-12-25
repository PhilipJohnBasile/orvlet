// Orvlet hardware buddy helper: the pure part. The GATT profile a maker device implements, the
// JSON-lines commands Main sends on stdin, the events the helper prints on stdout, the status
// payload written to the device and the button codes it notifies. No CoreBluetooth here, so it is
// unit tested on its own (buddy-tests.swift). Behavior: specs/ble-hardware-buddy.md.

import Foundation

/// Orvlet Buddy GATT profile, version 1.
enum BuddyProfile {
    static let service = "4F52564C-0001-4B55-4444-590000000001"
    /// Written by Orvlet: UTF-8 JSON status, at most `maximumStatusBytes`.
    static let status = "4F52564C-0002-4B55-4444-590000000001"
    /// Notified by the device: one byte, a `BuddyButton` code.
    static let button = "4F52564C-0003-4B55-4444-590000000001"
    static let maximumStatusBytes = 180
}

/// Button codes. A Bluetooth device is not authenticated, so no button can answer an approval:
/// codes 1 and 2 are reserved and ignored.
enum BuddyButton: UInt8 {
    case open = 3
    case show = 4

    var name: String {
        switch self {
        case .open: return "open"
        case .show: return "show"
        }
    }
}

/// The minimum GATT properties needed for an Orvlet Buddy connection to be useful.
/// Keep this pure so the helper's acceptance rule can be tested without a radio.
struct BuddyGattCapabilities: Equatable {
    let statusWrite: Bool
    let statusWriteWithoutResponse: Bool
    let buttonNotify: Bool
    let buttonIndicate: Bool

    var hasWritableStatus: Bool { statusWrite || statusWriteWithoutResponse }
    var canReportButtonPresses: Bool { buttonNotify || buttonIndicate }
    var isUsable: Bool { hasWritableStatus && canReportButtonPresses }
}

enum BuddyCommand: Equatable {
    case scan(seconds: Int)
    case connect(id: String)
    case disconnect
    case status(mood: String, running: Int, needsYou: Int, title: String)
    case quit
}

struct BuddyCommandError: Error, Equatable {
    let message: String
}

private let moods: Set<String> = ["idle", "working", "waiting", "error"]

func parseBuddyCommand(_ line: String) throws -> BuddyCommand {
    guard let data = line.data(using: .utf8),
          let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let command = object["cmd"] as? String else {
        throw BuddyCommandError(message: "Not a command.")
    }
    switch command {
    case "scan":
        let seconds = (object["seconds"] as? Int) ?? 10
        guard (1...60).contains(seconds) else { throw BuddyCommandError(message: "seconds must be 1-60.") }
        return .scan(seconds: seconds)
    case "connect":
        guard let id = object["id"] as? String, UUID(uuidString: id) != nil else {
            throw BuddyCommandError(message: "connect needs a device id.")
        }
        return .connect(id: id)
    case "disconnect":
        return .disconnect
    case "status":
        guard let mood = object["mood"] as? String, moods.contains(mood) else {
            throw BuddyCommandError(message: "status needs a mood.")
        }
        let running = max(0, min(9999, (object["running"] as? Int) ?? 0))
        let needsYou = max(0, min(9999, (object["needsYou"] as? Int) ?? 0))
        return .status(mood: mood, running: running, needsYou: needsYou, title: (object["title"] as? String) ?? "")
    case "quit":
        return .quit
    default:
        throw BuddyCommandError(message: "Unknown command '\(command)'.")
    }
}

private func jsonLine(_ object: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]),
          let text = String(data: data, encoding: .utf8) else {
        return #"{"event":"error","message":"encoding failed"}"#
    }
    return text
}

/// The status bytes written to the device: compact JSON, the title shortened (by whole characters)
/// until it fits in `maximumStatusBytes`.
func encodeBuddyStatus(mood: String, running: Int, needsYou: Int, title: String) -> Data {
    var clipped = String(title.prefix(80))
    while true {
        let text = jsonLine(["v": 1, "mood": mood, "run": running, "need": needsYou, "t": clipped])
        let data = Data(text.utf8)
        if data.count <= BuddyProfile.maximumStatusBytes || clipped.isEmpty { return data }
        clipped = String(clipped.dropLast())
    }
}

/// A button notification: exactly one known byte.
func decodeBuddyButton(_ data: Data) -> BuddyButton? {
    guard data.count == 1, let first = data.first else { return nil }
    return BuddyButton(rawValue: first)
}

func stateEvent(_ bluetooth: String) -> String { jsonLine(["event": "state", "bluetooth": bluetooth]) }
func deviceEvent(id: String, name: String, rssi: Int) -> String {
    jsonLine(["event": "device", "id": id, "name": String(name.prefix(64)), "rssi": rssi])
}
func connectedEvent(id: String, name: String) -> String { jsonLine(["event": "connected", "id": id, "name": String(name.prefix(64))]) }
func disconnectedEvent(_ reason: String) -> String { jsonLine(["event": "disconnected", "reason": reason]) }
func buttonEvent(_ button: BuddyButton) -> String { jsonLine(["event": "button", "action": button.name]) }
func scanDoneEvent() -> String { jsonLine(["event": "scan-done"]) }
func errorEvent(_ message: String) -> String { jsonLine(["event": "error", "message": message]) }
