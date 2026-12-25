// Row 968 acceptance fixture: a disposable "other app" and a key presser for the system-wide voice
// mode shortcut (specs/voice-conversation.md, "Entry points"; tests/voice-mode-hotkey-row968.electron.mjs).
//
//   voice-hotkey-fixture other-app
//     A regular AppKit app with one window. It reports, as JSON lines on stdout, when it becomes or
//     stops being the active app and every key event AppKit delivers to it. stdin commands:
//     "activate" (bring itself to the front) and "quit".
//   voice-hotkey-fixture front
//     Prints the frontmost application's pid.
//   voice-hotkey-fixture press <expected-front-pid> <key-code> <cmd,alt,shift,ctrl>
//     Posts one key down/up at the HID event tap, as a keyboard would, only when the expected app is
//     frontmost and this process already may post events (CGPreflightPostEventAccess, which never
//     prompts). It never requests a permission: exit 3 without access, exit 4 when another app is
//     in front (nothing is posted in either case).
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

func emit(_ object: [String: Any]) {
    var record = object
    record["at"] = Int(Date().timeIntervalSince1970 * 1000)
    if let data = try? JSONSerialization.data(withJSONObject: record), let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
    }
}

func frontPid() -> Int32 {
    NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
}

func modifierNames(_ flags: NSEvent.ModifierFlags) -> [String] {
    var names: [String] = []
    if flags.contains(.command) { names.append("cmd") }
    if flags.contains(.option) { names.append("alt") }
    if flags.contains(.shift) { names.append("shift") }
    if flags.contains(.control) { names.append("ctrl") }
    return names
}

final class OtherAppDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(
            contentRect: NSRect(x: 120, y: 120, width: 420, height: 160),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Orvlet row 968 fixture (another app)"
        let label = NSTextField(labelWithString: "Disposable fixture: records the keys it receives.")
        label.frame = NSRect(x: 20, y: 70, width: 380, height: 24)
        window.contentView?.addSubview(label)
        window.makeKeyAndOrderFront(nil)
        // Every key event AppKit hands this app, before any view sees it.
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { event in
            emit([
                "event": event.type == .keyDown ? "keyDown" : "keyUp",
                "keyCode": Int(event.keyCode),
                "characters": event.charactersIgnoringModifiers ?? "",
                "modifiers": modifierNames(event.modifierFlags),
            ])
            return nil
        }
        let center = NotificationCenter.default
        center.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            emit(["event": "active"])
        }
        center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { _ in
            emit(["event": "inactive", "front": Int(frontPid())])
        }
        activate()
        emit(["event": "ready", "pid": Int(ProcessInfo.processInfo.processIdentifier)])
        DispatchQueue.global().async {
            while let line = readLine() {
                let command = line.trimmingCharacters(in: .whitespaces)
                DispatchQueue.main.async {
                    if command == "activate" {
                        self.activate()
                        emit(["event": "activateRequested", "front": Int(frontPid())])
                    } else if command == "quit" {
                        NSApp.terminate(nil)
                    }
                }
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    func activate() {
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.orderFrontRegardless()
    }
}

let arguments = CommandLine.arguments
let mode = arguments.count > 1 ? arguments[1] : ""

switch mode {
case "other-app":
    let app = NSApplication.shared
    let delegate = OtherAppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    app.run()
case "front":
    print(frontPid())
case "press":
    guard arguments.count >= 5, let expected = Int32(arguments[2]), let keyCode = CGKeyCode(arguments[3]) else {
        FileHandle.standardError.write("usage: press <expected-front-pid> <key-code> <modifiers>\n".data(using: .utf8)!)
        exit(2)
    }
    // Preflight only: never CGRequestPostEventAccess, so no permission prompt can appear.
    guard CGPreflightPostEventAccess() else {
        emit(["event": "press", "posted": false, "reason": "no_post_event_access"])
        exit(3)
    }
    let before = frontPid()
    guard before == expected else {
        emit(["event": "press", "posted": false, "reason": "unexpected_front_app", "front": Int(before), "expected": Int(expected)])
        exit(4)
    }
    var flags: CGEventFlags = []
    for name in arguments[4].split(separator: ",") {
        switch name {
        case "cmd": flags.insert(.maskCommand)
        case "alt": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        case "ctrl": flags.insert(.maskControl)
        default: break
        }
    }
    let source = CGEventSource(stateID: .hidSystemState)
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) else {
        emit(["event": "press", "posted": false, "reason": "event_create_failed"])
        exit(5)
    }
    down.flags = flags
    up.flags = flags
    down.post(tap: .cghidEventTap)
    usleep(30_000)
    up.post(tap: .cghidEventTap)
    emit(["event": "press", "posted": true, "front": Int(before), "keyCode": Int(keyCode), "modifiers": arguments[4]])
default:
    FileHandle.standardError.write("usage: other-app | front | press <pid> <key-code> <modifiers>\n".data(using: .utf8)!)
    exit(2)
}
