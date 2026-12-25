import AppKit

// Disposable window for tests/computer-use-real-full-screen.test.ts (specs/computer-use.md, full
// screen). It reports its own full-screen state from AppKit, independently of the Accessibility
// attribute the Computer Use helper writes and reads, and exits when its stdin closes so it never
// outlives the test. Pass --no-full-screen for a window that does not offer full screen.

func emit(_ fields: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }
}

final class FixtureDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let allowsFullScreen: Bool
    var window: NSWindow!

    init(allowsFullScreen: Bool) {
        self.allowsFullScreen = allowsFullScreen
    }

    func report(_ event: String) {
        let frame = window.frame
        let displayId = (window.screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.intValue ?? 0
        emit([
            "event": event,
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "fullScreen": window.styleMask.contains(.fullScreen),
            "width": Double(frame.width),
            "height": Double(frame.height),
            "displayId": displayId,
        ])
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(
            contentRect: NSRect(x: 160, y: 160, width: 480, height: 320),
            styleMask: allowsFullScreen ? [.titled, .closable, .resizable, .miniaturizable] : [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Orvlet full-screen fixture"
        window.isReleasedWhenClosed = false
        window.collectionBehavior = allowsFullScreen ? [.fullScreenPrimary] : [.fullScreenNone]
        window.delegate = self
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        FileHandle.standardInput.readabilityHandler = { handle in
            if handle.availableData.isEmpty {
                handle.readabilityHandler = nil
                DispatchQueue.main.async { NSApp.terminate(nil) }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.report("ready") }
    }

    func windowDidEnterFullScreen(_ notification: Notification) { report("didEnterFullScreen") }
    func windowDidExitFullScreen(_ notification: Notification) { report("didExitFullScreen") }
    func windowDidMove(_ notification: Notification) { report("didMove") }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = FixtureDelegate(allowsFullScreen: !CommandLine.arguments.contains("--no-full-screen"))
app.delegate = delegate
app.run()
