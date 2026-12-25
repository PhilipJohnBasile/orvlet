import AppKit

// Disposable window for tests/computer-use-real-teach.test.ts (specs/computer-use.md, teach mode).
// One check box ("Make text bold") that the "user" (a line `toggle` on stdin) switches, as a
// person would. The fixture prints, from AppKit and independently of the Computer Use helper, the
// check box frame in global top-left screen points (the space Accessibility uses) and every state
// change, and counts presses that reached the control. A line `move <dx> <dy>` moves the window
// by that many points (right and down, as a person dragging it would) and prints the new frames;
// `close` closes the window. It exits when stdin closes.

func emit(_ fields: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }
}

final class FixtureDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var box: NSButton!
    var presses = 0

    func boxFrame() -> [String: Double] {
        let inWindow = box.convert(box.bounds, to: nil)
        let onScreen = window.convertToScreen(inWindow)
        let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
        return [
            "x": Double(onScreen.minX),
            "y": Double(primaryHeight - onScreen.maxY),
            "width": Double(onScreen.width),
            "height": Double(onScreen.height),
        ]
    }

    func windowFrame() -> [String: Double] {
        let frame = window.frame
        let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
        return [
            "x": Double(frame.minX),
            "y": Double(primaryHeight - frame.maxY),
            "width": Double(frame.width),
            "height": Double(frame.height),
        ]
    }

    @objc func pressed(_ sender: Any?) {
        presses += 1
        emit(["event": "changed", "on": box.state == .on, "presses": presses])
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(
            contentRect: NSRect(x: 220, y: 260, width: 480, height: 320),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Orvlet teach fixture"
        window.isReleasedWhenClosed = false
        box = NSButton(checkboxWithTitle: "Make text bold", target: self, action: #selector(pressed(_:)))
        box.frame = NSRect(x: 40, y: 240, width: 200, height: 24)
        window.contentView?.addSubview(box)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        var pending = ""
        FileHandle.standardInput.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                DispatchQueue.main.async { NSApp.terminate(nil) }
                return
            }
            pending += String(data: data, encoding: .utf8) ?? ""
            while let newline = pending.firstIndex(of: "\n") {
                let line = String(pending[pending.startIndex..<newline])
                pending.removeSubrange(pending.startIndex...newline)
                if line == "toggle" {
                    DispatchQueue.main.async { self.box.performClick(nil) }
                }
                let parts = line.split(separator: " ")
                if parts.count == 3, parts[0] == "move", let dx = Double(parts[1]), let dy = Double(parts[2]) {
                    DispatchQueue.main.async {
                        var origin = self.window.frame.origin
                        origin.x += dx
                        origin.y -= dy // AppKit's y grows upwards; dy moves the window down.
                        self.window.setFrameOrigin(origin)
                        emit(["event": "moved", "box": self.boxFrame(), "window": self.windowFrame()])
                    }
                }
                if line == "close" {
                    DispatchQueue.main.async {
                        self.window.close()
                        emit(["event": "closed"])
                    }
                }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            emit([
                "event": "ready",
                "pid": Int(ProcessInfo.processInfo.processIdentifier),
                "box": self.boxFrame(),
                "window": self.windowFrame(),
                "on": self.box.state == .on,
            ])
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = FixtureDelegate()
app.delegate = delegate
app.run()
