import AppKit

// Disposable two-window app for the CUA04 replay (scripts/replay-cua04-get-app-state.mjs,
// scripts/verify-computer-use-cua04-real-app.mjs; specs/computer-use.md, "App state"; row 778).
// CUA04 (v218) listed two windows of its target with list_apps, then get_app_state timed out at
// Main's 25 seconds; the target's state was never recorded. Each flag puts the front window into
// one candidate state so a helper can be measured against it:
//
//   (none)              both windows on screen, the app answers Accessibility at once
//   --slow-views <s>    the front window's content views block the main thread <s> seconds per
//                       attribute (a busy app; requests queue behind the blocked thread)
//   --slow-all <s>      every attribute of the front window and its views answers after <s>
//                       seconds (a slow app that still answers each call within the timeout)
//   --hang <s>          one second after `ready` the main thread blocks for <s> seconds (a hung app)
//   --hidden            the app hides itself after launch (Cmd-H)
//   --minimize          the front window is miniaturized
//   --offscreen         the front window sits outside every display
//   --transparent       the front window has alpha 0 (on screen, nothing visible)
//   --ordered-out       the front window is ordered out after it became key (exists, not on screen)
//
// A line `hang <s>` on stdin blocks the main thread for <s> seconds from then on. It prints `ready`
// with its pid and both window frames, never sends input, and exits when stdin closes.

func emit(_ fields: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }
}

let arguments = CommandLine.arguments
func number(after flag: String) -> Double? {
    guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else { return nil }
    return Double(arguments[index + 1])
}
let slowViews = number(after: "--slow-views") ?? 0
let slowAll = number(after: "--slow-all") ?? 0
let hangSeconds = number(after: "--hang") ?? 0
let mode = ["--hidden", "--minimize", "--offscreen", "--transparent", "--ordered-out"].first(where: arguments.contains) ?? "on-screen"

func stall(_ seconds: Double) {
    if seconds > 0 { Thread.sleep(forTimeInterval: seconds) }
}

final class SlowView: NSView {
    let label: String
    init(frame: NSRect, label: String) {
        self.label = label
        super.init(frame: frame)
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { stall(max(slowViews, slowAll)); return .staticText }
    override func accessibilityLabel() -> String? { stall(max(slowViews, slowAll)); return label }
    override func accessibilityValue() -> Any? { stall(max(slowViews, slowAll)); return label }
    override func accessibilityTitle() -> String? { stall(max(slowViews, slowAll)); return label }
    override func accessibilityFrame() -> NSRect { stall(slowAll); return super.accessibilityFrame() }
}

final class FrontWindow: NSWindow {
    override func accessibilityFrame() -> NSRect { stall(slowAll); return super.accessibilityFrame() }
    override func accessibilityTitle() -> String? { stall(slowAll); return super.accessibilityTitle() }
    override func accessibilityRole() -> NSAccessibility.Role? { stall(slowAll); return super.accessibilityRole() }
    override func accessibilityChildren() -> [Any]? { stall(slowAll); return super.accessibilityChildren() }
}

func frame(of window: NSWindow) -> [String: Double] {
    let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
    return ["x": Double(window.frame.minX), "y": Double(primaryHeight - window.frame.maxY), "width": Double(window.frame.width), "height": Double(window.frame.height)]
}

final class FixtureDelegate: NSObject, NSApplicationDelegate {
    var front: NSWindow!
    var back: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        back = NSWindow(contentRect: NSRect(x: 520, y: 220, width: 360, height: 220), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        back.title = "CUA04 target window B"
        back.isReleasedWhenClosed = false
        back.contentView?.addSubview(NSButton(title: "Window B button", target: nil, action: nil))
        back.orderFrontRegardless()

        front = FrontWindow(contentRect: NSRect(x: 240, y: 300, width: 420, height: 260), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        front.title = "CUA04 target window A"
        front.isReleasedWhenClosed = false
        let button = NSButton(title: "Window A button", target: nil, action: nil)
        button.frame = NSRect(x: 20, y: 200, width: 180, height: 28)
        front.contentView?.addSubview(button)
        for index in 0..<6 {
            front.contentView?.addSubview(SlowView(frame: NSRect(x: 20, y: 20 + index * 28, width: 300, height: 24), label: "Item \(index + 1)"))
        }
        front.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        switch mode {
        case "--minimize": front.miniaturize(nil)
        case "--offscreen":
            let union = NSScreen.screens.reduce(NSRect.zero) { $0.union($1.frame) }
            front.setFrameOrigin(NSPoint(x: union.maxX + 4000, y: union.maxY + 4000))
        case "--transparent": front.alphaValue = 0
        case "--ordered-out": front.orderOut(nil)
        default: break
        }
        var pending = ""
        FileHandle.standardInput.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                exit(0)
            }
            pending += String(data: data, encoding: .utf8) ?? ""
            while let newline = pending.firstIndex(of: "\n") {
                let parts = pending[pending.startIndex..<newline].split(separator: " ")
                pending.removeSubrange(pending.startIndex...newline)
                // `hang <s>`: block the main thread now, as --hang does after launch.
                if parts.count == 2, parts[0] == "hang", let seconds = Double(parts[1]) {
                    DispatchQueue.main.async {
                        emit(["event": "hanging", "seconds": seconds])
                        stall(seconds)
                        emit(["event": "answering"])
                    }
                }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
            if mode == "--hidden" { NSApp.hide(nil) }
            emit(["event": "ready", "pid": Int(ProcessInfo.processInfo.processIdentifier), "mode": mode, "slowViews": slowViews, "slowAll": slowAll, "hang": hangSeconds,
                  "windows": [frame(of: self.front), frame(of: self.back)], "frontOnScreen": self.front.isVisible && self.front.occlusionState.contains(.visible)])
            if hangSeconds > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    emit(["event": "hanging", "seconds": hangSeconds])
                    stall(hangSeconds)
                    emit(["event": "answering"])
                }
            }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = FixtureDelegate()
app.delegate = delegate
app.run()
