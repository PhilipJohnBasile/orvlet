import AppKit

// Disposable window for tests/computer-use-real-slow-ax.test.ts (specs/computer-use.md, "App
// state"). It reproduces an app whose main thread answers Accessibility slowly: every accessibility
// attribute of its "slow" views blocks the main thread for `--delay` seconds (default 8) before it
// answers, the way a busy app (for example a desktop app whose UI thread is doing other work)
// answers late. Accessibility requests are served one at a time on the main thread, so requests
// that time out still queue up behind the blocked ones.
//
// One ordinary button comes first so a bounded reader still returns a useful partial tree.
// `--delay 0` answers at once. `--minimize` miniaturizes the window after launch, so it exists for
// Accessibility but is not on screen (a window capture has nothing on screen to read).
// `--slow-window` makes the window's own attributes (frame, title, role, children) stall as well, as
// when an app's main thread is busy from the first call after the window is found.
// `--slow-window-frame` stalls only the window's frame and title, so a reader still walks into the
// slow views after waiting on the window. The fixture
// prints `ready` with its pid and exits when stdin closes. It never sends input.

func emit(_ fields: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }
}

let arguments = CommandLine.arguments
let delaySeconds: Double = {
    if let index = arguments.firstIndex(of: "--delay"), index + 1 < arguments.count, let value = Double(arguments[index + 1]) {
        return value
    }
    return 8
}()
let minimize = arguments.contains("--minimize")
let slowWindow = arguments.contains("--slow-window")
let slowWindowFrame = slowWindow || arguments.contains("--slow-window-frame")
var slowAnswers = 0

final class SlowView: NSView {
    let label: String

    init(frame: NSRect, label: String) {
        self.label = label
        super.init(frame: frame)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    private func stall() {
        slowAnswers += 1
        if delaySeconds > 0 { Thread.sleep(forTimeInterval: delaySeconds) }
    }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { stall(); return .staticText }
    override func accessibilityLabel() -> String? { stall(); return label }
    override func accessibilityValue() -> Any? { stall(); return label }
    override func accessibilityTitle() -> String? { stall(); return label }
}

func stallMainThread() {
    slowAnswers += 1
    if delaySeconds > 0 { Thread.sleep(forTimeInterval: delaySeconds) }
}

final class SlowWindow: NSWindow {
    override func accessibilityFrame() -> NSRect { if slowWindowFrame { stallMainThread() }; return super.accessibilityFrame() }
    override func accessibilityTitle() -> String? { if slowWindowFrame { stallMainThread() }; return super.accessibilityTitle() }
    override func accessibilityRole() -> NSAccessibility.Role? { if slowWindow { stallMainThread() }; return super.accessibilityRole() }
    override func accessibilityChildren() -> [Any]? { if slowWindow { stallMainThread() }; return super.accessibilityChildren() }
}

final class FixtureDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = SlowWindow(
            contentRect: NSRect(x: 260, y: 300, width: 420, height: 260),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Orvlet slow accessibility fixture"
        window.isReleasedWhenClosed = false
        let button = NSButton(title: "Responsive button", target: nil, action: nil)
        button.frame = NSRect(x: 20, y: 200, width: 180, height: 28)
        window.contentView?.addSubview(button)
        for index in 0..<6 {
            window.contentView?.addSubview(SlowView(frame: NSRect(x: 20, y: 20 + index * 28, width: 300, height: 24), label: "Slow item \(index + 1)"))
        }
        window.orderFrontRegardless()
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
                if line == "count" {
                    DispatchQueue.main.async { emit(["event": "count", "slowAnswers": slowAnswers]) }
                }
            }
        }
        if minimize { window.miniaturize(nil) }
        DispatchQueue.main.asyncAfter(deadline: .now() + (minimize ? 1.0 : 0.3)) {
            emit(["event": "ready", "pid": Int(ProcessInfo.processInfo.processIdentifier), "delay": delaySeconds, "minimized": self.window.isMiniaturized])
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = FixtureDelegate()
app.delegate = delegate
app.run()
