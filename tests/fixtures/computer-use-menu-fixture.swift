import AppKit

// Disposable window for tests/computer-use-real-menus-zoom-batch.test.ts (specs/computer-use.md,
// "Menus", "Zoom", "Batches", `listApps`). It reports what AppKit itself observes, independently of
// the Accessibility reads and presses the Computer Use helper performs: menu actions, typed text,
// Return, clicks in window content, and its own window number and frame. It exits when stdin
// closes so it never outlives the test.
//
// `--mean-color <image file>` prints the mean RGB of an image as JSON and exits; the test uses it
// to check what the helper's zoom returned, without a third-party image library.

func emit(_ fields: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }
}

let arguments = CommandLine.arguments
if let flag = arguments.firstIndex(of: "--mean-color"), flag + 1 < arguments.count {
    guard let data = FileManager.default.contents(atPath: arguments[flag + 1]),
          let rep = NSBitmapImageRep(data: data) else {
        emit(["error": "unreadable image"])
        exit(1)
    }
    var red = 0.0, green = 0.0, blue = 0.0
    var count = 0.0
    for y in 0..<rep.pixelsHigh {
        for x in 0..<rep.pixelsWide {
            guard let color = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
            red += Double(color.redComponent)
            green += Double(color.greenComponent)
            blue += Double(color.blueComponent)
            count += 1
        }
    }
    emit(["width": rep.pixelsWide, "height": rep.pixelsHigh, "red": red / max(count, 1), "green": green / max(count, 1), "blue": blue / max(count, 1)])
    exit(0)
}

// Left half pure red, right half pure blue; clicks are reported in view coordinates (top-left origin).
final class ColorView: NSView {
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        NSColor(srgbRed: 1, green: 0, blue: 0, alpha: 1).setFill()
        NSRect(x: 0, y: 0, width: bounds.width / 2, height: bounds.height).fill()
        NSColor(srgbRed: 0, green: 0, blue: 1, alpha: 1).setFill()
        NSRect(x: bounds.width / 2, y: 0, width: bounds.width / 2, height: bounds.height).fill()
    }
    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        emit(["event": "click", "x": Double(point.x), "y": Double(point.y)])
    }
}

final class FixtureDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate {
    var window: NSWindow!
    var field: NSTextField!
    var counter = 0

    func globalTopLeftFrame() -> [String: Double] {
        let frame = window.frame
        let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
        return [
            "x": Double(frame.minX),
            "y": Double(primaryHeight - frame.maxY),
            "width": Double(frame.width),
            "height": Double(frame.height),
        ]
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(
            contentRect: NSRect(x: 160, y: 160, width: 480, height: 320),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Orvlet menu fixture"
        window.isReleasedWhenClosed = false
        window.delegate = self
        let content = ColorView(frame: NSRect(x: 0, y: 0, width: 480, height: 320))
        field = NSTextField(frame: NSRect(x: 20, y: 20, width: 200, height: 24))
        field.placeholderString = "Fixture text"
        field.delegate = self
        content.addSubview(field)
        window.contentView = content
        window.makeKeyAndOrderFront(nil)
        installMenus()
        NSApp.activate(ignoringOtherApps: true)
        FileHandle.standardInput.readabilityHandler = { handle in
            if handle.availableData.isEmpty {
                handle.readabilityHandler = nil
                DispatchQueue.main.async { NSApp.terminate(nil) }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            emit([
                "event": "ready",
                "pid": Int(ProcessInfo.processInfo.processIdentifier),
                "windowNumber": self.window.windowNumber,
                "frame": self.globalTopLeftFrame(),
                "title": self.window.title,
            ])
        }
    }

    func item(_ title: String, action: Selector? = #selector(menuAction(_:)), key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = self
        return item
    }

    func installMenus() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "Orvlet menu fixture")
        let quit = NSMenuItem(title: "Quit Orvlet menu fixture", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenu.addItem(quit)
        appItem.submenu = appMenu
        main.addItem(appItem)

        let fileItem = NSMenuItem()
        let file = NSMenu(title: "File")
        let ping = item("Fixture Ping", key: "p")
        ping.keyEquivalentModifierMask = [.command, .option]
        file.addItem(ping)
        file.addItem(item("Fixture Counter"))
        let disabled = item("Fixture Disabled", action: nil)
        disabled.isEnabled = false
        file.addItem(disabled)
        let checked = item("Fixture Checked")
        checked.state = .on
        file.addItem(checked)
        let more = NSMenuItem(title: "Fixture More", action: nil, keyEquivalent: "")
        let moreMenu = NSMenu(title: "Fixture More")
        moreMenu.addItem(item("Fixture Deep Item"))
        more.submenu = moreMenu
        file.addItem(more)
        fileItem.submenu = file
        main.addItem(fileItem)

        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Edit")
        edit.addItem(item("Fixture Edit Action"))
        editItem.submenu = edit
        main.addItem(editItem)
        NSApp.mainMenu = main
    }

    @objc func menuAction(_ sender: NSMenuItem) {
        counter += 1
        emit(["event": "menu", "title": sender.title, "count": counter])
    }

    func controlTextDidChange(_ obj: Notification) {
        emit(["event": "text", "value": field.stringValue])
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            emit(["event": "return", "value": field.stringValue])
            return true
        }
        return false
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = FixtureDelegate()
app.delegate = delegate
app.run()
