import Foundation

/// Unit tests for the buddy helper's pure protocol. Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos14.0 BuddyProtocol.swift buddy-tests.swift -o /tmp/buddy-tests && /tmp/buddy-tests
/// CoreBluetooth is not used; the real radio path needs the Bluetooth permission and a device.

@main struct BuddyTests {
    static func main() {
        var failures: [String] = []
        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }
        func object(_ line: String) -> [String: Any]? {
            (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any]
        }

        check("scan defaults to 10 s", (try? parseBuddyCommand(#"{"cmd":"scan"}"#)) == .scan(seconds: 10))
        check("scan longer than 60 s is refused", (try? parseBuddyCommand(#"{"cmd":"scan","seconds":600}"#)) == nil)
        let id = "0B2C4D6E-8F10-4A12-B314-516171819202"
        check("connect takes a UUID", (try? parseBuddyCommand(#"{"cmd":"connect","id":"\#(id)"}"#)) == .connect(id: id))
        check("connect without a UUID is refused", (try? parseBuddyCommand(#"{"cmd":"connect","id":"x"}"#)) == nil)
        check("status parses and clamps counts",
              (try? parseBuddyCommand(#"{"cmd":"status","mood":"waiting","running":-3,"needsYou":20000,"title":"Deploy"}"#))
                  == .status(mood: "waiting", running: 0, needsYou: 9999, title: "Deploy"))
        check("unknown mood is refused", (try? parseBuddyCommand(#"{"cmd":"status","mood":"sleepy"}"#)) == nil)
        check("unknown command is refused", (try? parseBuddyCommand(#"{"cmd":"format"}"#)) == nil)
        check("garbage is refused", (try? parseBuddyCommand("nope")) == nil)
        check("quit and disconnect parse", (try? parseBuddyCommand(#"{"cmd":"quit"}"#)) == .quit && (try? parseBuddyCommand(#"{"cmd":"disconnect"}"#)) == .disconnect)

        let status = encodeBuddyStatus(mood: "working", running: 2, needsYou: 0, title: "Fix login")
        let decoded = (try? JSONSerialization.jsonObject(with: status)) as? [String: Any]
        check("status payload is compact JSON", decoded?["mood"] as? String == "working" && decoded?["run"] as? Int == 2 && decoded?["t"] as? String == "Fix login" && decoded?["v"] as? Int == 1)
        let long = encodeBuddyStatus(mood: "waiting", running: 1, needsYou: 1, title: String(repeating: "ü", count: 200))
        check("long titles are shortened to fit", long.count <= BuddyProfile.maximumStatusBytes && ((try? JSONSerialization.jsonObject(with: long)) as? [String: Any]) != nil)

        check("open and show decode", decodeBuddyButton(Data([3])) == .open && decodeBuddyButton(Data([4])) == .show)
        check("approve and deny codes are ignored", decodeBuddyButton(Data([1])) == nil && decodeBuddyButton(Data([2])) == nil)
        check("unknown or long button payloads are ignored", decodeBuddyButton(Data([9])) == nil && decodeBuddyButton(Data([1, 2])) == nil && decodeBuddyButton(Data()) == nil)
        check("events are single JSON lines", object(buttonEvent(.open))?["action"] as? String == "open" && !deviceEvent(id: id, name: "a\nb", rssi: -40).contains("\n"))
        check("device names are capped", (object(deviceEvent(id: id, name: String(repeating: "x", count: 300), rssi: -1))?["name"] as? String)?.count == 64)
        check("profile UUIDs are valid", [BuddyProfile.service, BuddyProfile.status, BuddyProfile.button].allSatisfy { UUID(uuidString: $0) != nil })

        check("GATT accepts a writable status and button notifications",
              BuddyGattCapabilities(statusWrite: true, statusWriteWithoutResponse: false, buttonNotify: true, buttonIndicate: false).isUsable)
        check("GATT accepts write without response and button indications",
              BuddyGattCapabilities(statusWrite: false, statusWriteWithoutResponse: true, buttonNotify: false, buttonIndicate: true).isUsable)
        check("GATT rejects a status characteristic without a write property",
              !BuddyGattCapabilities(statusWrite: false, statusWriteWithoutResponse: false, buttonNotify: true, buttonIndicate: false).isUsable)
        check("GATT rejects a button characteristic without notifications or indications",
              !BuddyGattCapabilities(statusWrite: true, statusWriteWithoutResponse: false, buttonNotify: false, buttonIndicate: false).isUsable)

        if failures.isEmpty {
            print("ble-buddy protocol tests passed.")
            exit(0)
        }
        print("\(failures.count) failed: \(failures.joined(separator: ", "))")
        exit(1)
    }
}
