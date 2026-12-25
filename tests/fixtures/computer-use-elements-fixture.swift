import AppKit

// Disposable window for the element tools of Computer Use (specs/computer-use.md, "Finding
// controls", "Element actions" and "Action verification"): tests/computer-use-real-elements.test.ts
// and scripts/acceptance/computer-use-real-app.mjs. It reports what AppKit itself observes,
// independently of the helper: button presses, the text field's and the slider's values, clicks on
// a drawn (not accessible) text with the modifier keys held, and the pointer entering a hover area.
// It exits when stdin closes so it never outlives its runner.

func emit(_ fields: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }
}

let drawnText = "INVOICE TOTAL 4217"

/// Text drawn with Core Text into a plain view: not in the accessibility tree, only on screen.
final class CanvasView: NSView {
    var textRect = NSRect.zero
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { false }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.boldSystemFont(ofSize: 26), .foregroundColor: NSColor.black]
        let size = (drawnText as NSString).size(withAttributes: attributes)
        textRect = NSRect(x: 20, y: 20, width: size.width, height: size.height)
        (drawnText as NSString).draw(at: textRect.origin, withAttributes: attributes)
    }
    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let flags = event.modifierFlags
        emit([
            "event": "canvasClick",
            "insideText": textRect.insetBy(dx: -4, dy: -4).contains(point),
            "command": flags.contains(.command),
            "shift": flags.contains(.shift),
            "option": flags.contains(.option),
            "control": flags.contains(.control),
        ])
    }
}

/// A labelled accessible area that reports the pointer entering it.
final class HoverView: NSView {
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "Hover target" }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.systemTeal.setFill()
        bounds.fill()
    }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { emit(["event": "hover"]) }
}

final class FixtureDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var field: NSTextField!
    var secure: NSSecureTextField!
    var slider: NSSlider!
    var popup: NSPopUpButton!
    var notify: NSButton!
    var lastField = ""
    var lastSlider = 50.0
    var presses = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 560, height: 380), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Orvlet elements fixture"
        window.isReleasedWhenClosed = false
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 560, height: 380))

        let canvas = CanvasView(frame: NSRect(x: 0, y: 290, width: 560, height: 90))
        content.addSubview(canvas)

        let save = NSButton(title: "Save Report", target: self, action: #selector(pressed(_:)))
        save.frame = NSRect(x: 20, y: 240, width: 140, height: 30)
        content.addSubview(save)
        // Decoys, so a search has to look further than the first controls.
        for index in 1...24 {
            let decoy = NSButton(title: "Item \(index)", target: self, action: #selector(pressed(_:)))
            decoy.frame = NSRect(x: 180 + Double((index - 1) % 6) * 60, y: 240 - Double((index - 1) / 6) * 26, width: 58, height: 24)
            decoy.font = NSFont.systemFont(ofSize: 9)
            content.addSubview(decoy)
        }

        field = NSTextField(frame: NSRect(x: 20, y: 120, width: 220, height: 24))
        field.placeholderString = "Customer name"
        field.setAccessibilityIdentifier("fixture-customer-name")
        content.addSubview(field)

        secure = NSSecureTextField(frame: NSRect(x: 20, y: 86, width: 220, height: 24))
        secure.placeholderString = "Fixture password"
        content.addSubview(secure)

        slider = NSSlider(value: 50, minValue: 0, maxValue: 100, target: self, action: #selector(slid(_:)))
        slider.frame = NSRect(x: 20, y: 50, width: 220, height: 24)
        slider.setAccessibilityLabel("Volume")
        content.addSubview(slider)

        popup = NSPopUpButton(frame: NSRect(x: 20, y: 160, width: 140, height: 26), pullsDown: false)
        popup.addItems(withTitles: ["Low", "Medium", "High"])
        popup.setAccessibilityLabel("Quality")
        popup.target = self
        popup.action = #selector(chose(_:))
        content.addSubview(popup)

        notify = NSButton(checkboxWithTitle: "Notify me", target: self, action: #selector(toggled(_:)))
        notify.frame = NSRect(x: 180, y: 160, width: 120, height: 24)
        content.addSubview(notify)

        let hover = HoverView(frame: NSRect(x: 300, y: 40, width: 200, height: 80))
        content.addSubview(hover)

        window.contentView = content
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        // Values set through Accessibility do not send the controls' actions; poll what AppKit holds.
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
            if self.field.stringValue != self.lastField {
                self.lastField = self.field.stringValue
                emit(["event": "field", "value": self.lastField])
            }
            if abs(self.slider.doubleValue - self.lastSlider) > 0.0001 {
                self.lastSlider = self.slider.doubleValue
                emit(["event": "slider", "value": self.lastSlider])
            }
        }
        FileHandle.standardInput.readabilityHandler = { handle in
            if handle.availableData.isEmpty {
                handle.readabilityHandler = nil
                DispatchQueue.main.async { NSApp.terminate(nil) }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            emit(["event": "ready", "pid": Int(ProcessInfo.processInfo.processIdentifier), "title": self.window.title])
        }
    }

    @objc func pressed(_ sender: NSButton) {
        presses += 1
        emit(["event": "button", "title": sender.title, "count": presses])
    }

    @objc func chose(_ sender: NSPopUpButton) {
        emit(["event": "popup", "value": sender.titleOfSelectedItem ?? ""])
    }

    @objc func toggled(_ sender: NSButton) {
        emit(["event": "checkbox", "value": sender.state == .on ? "on" : "off"])
    }

    @objc func slid(_ sender: NSSlider) {
        lastSlider = sender.doubleValue
        emit(["event": "slider", "value": lastSlider])
    }

    /// The secure field's contents are never reported; only whether it is still empty.
    func applicationWillTerminate(_ notification: Notification) {
        emit(["event": "exit", "secureEmpty": secure.stringValue.isEmpty])
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = FixtureDelegate()
app.delegate = delegate
app.run()
